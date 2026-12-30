// The deliver-back half, pure and injectable so it unit-tests without a live board or session. When a task this plugin
// delegated reaches a terminal state (completed / failed / canceled), the server pushes the result back into the
// ORIGIN Roam session (the one that delegated it) via `SessionControl.send` as this plugin. The board task -> origin
// session map is kept in the store when the task is created.
//
// Everything here is fail-open: a per-task error (a read that throws, a send that throws) is swallowed and the task is
// left undelivered so the next reconcile pass retries it. One slow or broken task never blocks the others.

import type { BoardReply, BoardTaskDetail } from "./client.ts";

/** A task this plugin delegated, awaiting its result (stored row). */
export interface TrackedTask {
	readonly taskId: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
}

/** Terminal task states: once a task is in one of these, its outcome is final and ready to deliver back. */
const TERMINAL = new Set(["completed", "failed", "canceled"]);

/** Whether a board task state is terminal (its result can be delivered back and the task marked done). */
export function isTerminalState(state: string): boolean {
	return TERMINAL.has(state);
}

/** The most recent reply text, newest last, capped — the bot's answer usually lands as a reply or the task result. */
function repliesSummary(replies: readonly BoardReply[], max: number): string {
	if (replies.length === 0) return "";
	const tail = replies.slice(-max);
	return tail.map((r) => `- ${r.text.trim()}`.slice(0, 2000)).join("\n");
}

/**
 * The in-session message delivered back to the origin session when a delegated task finishes. Plain, framed as a
 * board report so the agent can act on it. The task text and the bot's result/replies are quoted verbatim.
 */
export function buildDeliveryMessage(args: {
	readonly task: TrackedTask;
	readonly detail: BoardTaskDetail;
	readonly maxReplies?: number;
}): string {
	const { task, detail } = args;
	const lines: string[] = [];
	const verb = detail.state === "completed" ? "completed" : detail.state === "failed" ? "failed" : "was canceled";
	lines.push(`Board task #${task.taskId}${task.bot ? ` (bot=${task.bot})` : ""} ${verb}.`);
	lines.push("");
	lines.push(`Task: ${task.text}`);
	if (detail.state === "completed" && detail.result) {
		lines.push("");
		lines.push(`Result: ${detail.result}`);
	}
	if (detail.state === "failed" && detail.reason) {
		lines.push("");
		lines.push(`Reason: ${detail.reason}`);
	}
	const replies = repliesSummary(detail.replies, args.maxReplies ?? 10);
	if (replies) {
		lines.push("");
		lines.push("Replies:");
		lines.push(replies);
	}
	return lines.join("\n");
}

/** What the injected sender needs. Wired to `SessionControl.send` (author = this plugin) in the server facet. */
export interface SendArgs {
	readonly session: string;
	readonly text: string;
	readonly requestId: string;
}
export type SendFn = (args: SendArgs) => Promise<void>;

/**
 * Reconciles the tracked (undelivered) tasks against the board: for each, read its current state; when terminal,
 * deliver the result to its origin session and mark it delivered. Returns the task ids actually delivered this pass.
 *
 * Fail-open: a read or send that throws leaves that task undelivered (not in the returned list) for the next pass.
 * Marking delivered happens only after the send resolves, so a send that fails is retried (the agent's session
 * de-duplicates the `requestId`, so a benign re-delivery of the same completion is idempotent).
 */
export async function reconcileDeliveries(opts: {
	readonly tracked: readonly TrackedTask[];
	readonly fetchDetail: (taskId: string) => Promise<BoardTaskDetail>;
	readonly send: SendFn;
	readonly markDelivered: (taskId: string) => void;
	readonly maxReplies?: number;
}): Promise<string[]> {
	const delivered: string[] = [];
	for (const task of opts.tracked) {
		try {
			const detail = await opts.fetchDetail(task.taskId);
			if (!isTerminalState(detail.state)) continue;
			await opts.send({
				session: task.session,
				text: buildDeliveryMessage({
					task,
					detail,
					...(opts.maxReplies !== undefined ? { maxReplies: opts.maxReplies } : {}),
				}),
				requestId: `board-result-${task.taskId}`,
			});
			opts.markDelivered(task.taskId);
			delivered.push(task.taskId);
		} catch {
			// Leave this task undelivered; the next reconcile pass retries it.
		}
	}
	return delivered;
}
