// The deliver-back half, pure and injectable so it unit-tests without a live board or session. When a task this plugin
// delegated reaches a terminal state (completed / failed / canceled), the server pushes the result back into the
// ORIGIN Roam session (the one that delegated it) via `SessionControl.send` as this plugin. The board task -> origin
// session map is kept in the store when the task is created.
//
// Everything here is fail-open: a per-task error (a read that throws, a send that throws) is swallowed and the task is
// left undelivered so the next reconcile pass retries it. One slow or broken task never blocks the others.

import type { BoardReply, BoardTaskDetail } from "./client.ts";
import { resultContentLength, shouldCreateResultDoc } from "./doc.ts";

/** The friendly label for a forwarded reply: the task's bot slug when known, else the reply's board actor. */
function replyAuthorLabel(task: TrackedTask, reply: BoardReply): string {
	return task.bot || reply.author || "reply";
}

/**
 * A single progress message forwarded into the origin session for a NEW reply on a still-running task. Kept short and
 * one-line: `board #<id> · <bot or reply author>: <reply text>`. The reply text is quoted verbatim (trimmed, capped).
 */
export function buildReplyMessage(task: TrackedTask, reply: BoardReply): string {
	return `board #${task.taskId} · ${replyAuthorLabel(task, reply)}: ${reply.text.trim()}`.slice(0, 4000);
}

/** A task this plugin delegated, awaiting its result (stored row). */
export interface TrackedTask {
	readonly taskId: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
	/**
	 * Whether this task's result was already delivered back to its origin session. Set for a task re-opened for a
	 * follow-up (`reopenTask`): the loop then forwards only its NEW bot replies and never re-delivers the result.
	 */
	readonly delivered?: boolean;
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

/**
 * The durable-document seam: whether the feature is on, the threshold, and the three store/things operations. Wired in
 * the server facet to `makeThing` + the board store. Everything here is optional and strictly fail-open — a document
 * that can't be created or recorded never affects deliver-back.
 */
export interface DocSeam {
	readonly enabled: boolean;
	readonly minResultChars: number;
	/** Whether a document already exists for this task (idempotency: never create a second one). */
	readonly hasDoc: (taskId: string) => boolean;
	/** Creates the document for a completed task and returns its id. Throws on failure (caught and retried). */
	readonly create: (task: TrackedTask, detail: BoardTaskDetail) => Promise<string>;
	/** Records the created document's id for the task (clears any pending flag). */
	readonly record: (taskId: string, docId: string) => void;
	/** Flags the task so the loop revisits it next pass when a create attempt failed. */
	readonly markPending: (taskId: string) => void;
}

/**
 * Attempts to turn a terminal task's result into a durable document — idempotent (skipped when one already exists),
 * gated (feature off, wrong state, or too-short result), and fully fail-open (a create/record failure is swallowed and
 * the task flagged for a retry next pass). Independent of delivery, so it runs for a task whether or not its result was
 * already delivered back.
 */
async function maybeCreateDoc(task: TrackedTask, detail: BoardTaskDetail, docs: DocSeam): Promise<void> {
	if (
		!shouldCreateResultDoc({
			state: detail.state,
			resultLength: resultContentLength(detail),
			enabled: docs.enabled,
			minResultChars: docs.minResultChars,
			hasDoc: docs.hasDoc(task.taskId),
		})
	) {
		return;
	}
	try {
		const docId = await docs.create(task, detail);
		docs.record(task.taskId, docId);
	} catch {
		// Fail-open: the document was not created; flag the task so the next reconcile pass retries it.
		try {
			docs.markPending(task.taskId);
		} catch {
			/* a store hiccup here is harmless: the task is retried while it stays tracked */
		}
	}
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
/**
 * Forwards every NEW, not-yet-handled reply on a still-running task into its origin session as a progress message.
 * Fully fail-open and idempotent:
 *   - replies already in `forwardedReplyIds` are skipped (dedup across cycles, persisted);
 *   - a reply authored by the task creator itself (the delegating `pi/<session>` profile) is skipped and marked
 *     handled so it is never forwarded and never re-examined;
 *   - a reply is marked handled ONLY after its `send` resolves, so a failed send is retried next pass (the session
 *     de-duplicates the `requestId`, making a benign re-delivery harmless);
 *   - any error forwarding one reply is swallowed, leaving it unhandled for the next pass.
 */
async function forwardNewReplies(
	task: TrackedTask,
	detail: BoardTaskDetail,
	opts: {
		readonly send: SendFn;
		readonly forwardedReplyIds: (taskId: string) => readonly string[];
		readonly markReplyForwarded: (taskId: string, replyId: string) => void;
	},
): Promise<number> {
	const already = new Set(opts.forwardedReplyIds(task.taskId));
	const creator = detail.creator;
	let forwarded = 0;
	for (const reply of detail.replies) {
		if (!reply.id || already.has(reply.id)) continue;
		// Skip the creator's own replies (the delegating profile). Mark handled so they are not re-examined each pass.
		if (creator && reply.author && reply.author === creator) {
			opts.markReplyForwarded(task.taskId, reply.id);
			continue;
		}
		try {
			await opts.send({
				session: task.session,
				text: buildReplyMessage(task, reply),
				requestId: `board-reply-${task.taskId}-${reply.id}`,
			});
			opts.markReplyForwarded(task.taskId, reply.id);
			forwarded++;
		} catch {
			// Leave this reply unhandled; the next reconcile pass retries it.
		}
	}
	return forwarded;
}

export async function reconcileDeliveries(opts: {
	readonly tracked: readonly TrackedTask[];
	readonly fetchDetail: (taskId: string) => Promise<BoardTaskDetail>;
	readonly send: SendFn;
	readonly markDelivered: (taskId: string) => void;
	readonly maxReplies?: number;
	/** When true (and the reply seams are provided), new replies on running tasks are forwarded as progress. */
	readonly forwardReplies?: boolean;
	/** The persisted dedup set of reply ids already handled for a task. */
	readonly forwardedReplyIds?: (taskId: string) => readonly string[];
	/** Records a reply id as handled for a task (idempotent). */
	readonly markReplyForwarded?: (taskId: string, replyId: string) => void;
	/** Marks a batch of reply ids handled for a task — used at terminal to suppress double-delivery of a result reply. */
	readonly markRepliesHandled?: (taskId: string, replyIds: readonly string[]) => void;
	/** The durable-document seam; when given, a completed task's result is also saved as a Roam document (fail-open). */
	readonly docs?: DocSeam;
}): Promise<{ delivered: string[]; forwarded: number }> {
	const delivered: string[] = [];
	let forwarded = 0;
	const canForward = Boolean(opts.forwardReplies && opts.forwardedReplyIds && opts.markReplyForwarded);
	for (const task of opts.tracked) {
		try {
			const detail = await opts.fetchDetail(task.taskId);
			// Save the result as a durable document first, independent of (and before) delivery: idempotent and fail-open,
			// so it runs for a terminal task whether or not its result was already delivered, and never blocks delivery.
			if (opts.docs && isTerminalState(detail.state)) await maybeCreateDoc(task, detail, opts.docs);
			if (!isTerminalState(detail.state) || task.delivered) {
				// Still running, OR terminal-but-already-delivered (re-opened for a follow-up): in both cases forward any
				// new worker/other replies as progress and never (re-)deliver the result. For a re-opened task the replies
				// present at completion are already in the dedup set (marked at terminal), so only the bot's NEW follow-up
				// reply forwards — no double-post. Gated + fail-open.
				if (canForward && opts.forwardedReplyIds && opts.markReplyForwarded) {
					forwarded += await forwardNewReplies(task, detail, {
						send: opts.send,
						forwardedReplyIds: opts.forwardedReplyIds,
						markReplyForwarded: opts.markReplyForwarded,
					});
				}
				continue;
			}
			// Terminal: deliver the result via the existing path (unchanged), then mark EVERY reply currently on the
			// task handled so a result-bearing reply posted at completion is not also forwarded as progress.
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
			opts.markRepliesHandled?.(
				task.taskId,
				detail.replies.map((r) => r.id).filter((id) => id),
			);
		} catch {
			// Leave this task undelivered; the next reconcile pass retries it.
		}
	}
	return { delivered, forwarded };
}
