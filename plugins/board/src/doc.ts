// The durable-artifact half, pure and injectable so it unit-tests without a live board, session, or things layer.
// When a delegated task reaches a COMPLETED terminal state with a substantial result, the server turns that result
// into a durable Roam Markdown document (a project artifact) so research accumulates as real docs, not only chat.
//
// This module owns only the pure parts: whether a task's result should become a document (`shouldCreateResultDoc`),
// the document's title (`docTitle`), the clickable board link (`boardTaskLink`), and the whole document body
// (`buildResultDoc`). The server (`server.ts`) wires these to `makeThing` and the store; `deliver.ts` orchestrates
// the idempotent, fail-open attempt.

import type { BoardReply, BoardTaskDetail } from "./client.ts";
import type { TrackedTask } from "./deliver.ts";

/** The day (`YYYY-MM-DD`, UTC) of an ISO timestamp, for the document title. */
function dayOf(iso: string): string {
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? iso.slice(0, 10) : date.toISOString().slice(0, 10);
}

/** A single-line, length-bounded snippet of a task's text for the title (newlines folded to spaces). */
function shortTask(text: string, max = 60): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1).trimEnd()}\u2026`;
}

/**
 * The document title: `Board \u00b7 <bot> \u00b7 <short task> \u00b7 <YYYY-MM-DD>`. The bot slug when known, else `task`; the
 * task text folded to one short line; the completion day in UTC. Bounded so a very long task never blows the 200-char
 * name limit the document kind enforces.
 */
export function docTitle(args: {
	readonly bot: string | null;
	readonly task: string;
	readonly completedAtIso: string;
}): string {
	const who = args.bot?.trim() || "task";
	const title = `Board \u00b7 ${who} \u00b7 ${shortTask(args.task)} \u00b7 ${dayOf(args.completedAtIso)}`;
	return title.length <= 200 ? title : `${title.slice(0, 199)}\u2026`;
}

/**
 * The clickable board link for a task: the human-facing (tailnet) board URL, plus the channel and task id so the
 * person can find it in the inspector. `@vercel/board`'s inspector lives at the root (`/`) with no documented
 * per-task deep link, so the link points at the board root and names the task id and channel explicitly.
 */
export function boardTaskLink(boardWebUrl: string, channel: string, taskId: string): string {
	const base = boardWebUrl.replace(/\/+$/, "");
	return `${base}/ (task #${taskId}, channel ${channel})`;
}

/**
 * Whether a terminal task's result should become a document now: the feature is on, no document exists yet for the
 * task (idempotency), the task COMPLETED (failed/canceled are skipped), and the result is at least `minResultChars`
 * long. Pure, so the gate unit-tests directly.
 */
export function shouldCreateResultDoc(args: {
	readonly state: string;
	readonly resultLength: number;
	readonly enabled: boolean;
	readonly minResultChars: number;
	readonly hasDoc: boolean;
}): boolean {
	if (!args.enabled) return false;
	if (args.hasDoc) return false;
	if (args.state !== "completed") return false;
	return args.resultLength >= args.minResultChars;
}

/**
 * The effective content length a task's result carries, for the `minResultChars` threshold: the result text plus its
 * thread replies (a bot sometimes answers in a reply rather than the result field), so a substantial answer that lives
 * only in replies still clears the bar.
 */
export function resultContentLength(detail: BoardTaskDetail): number {
	const result = (detail.result ?? "").trim().length;
	const replies = detail.replies.reduce((sum, r) => sum + r.text.trim().length, 0);
	return result + replies;
}

/** A YAML scalar, quoted and escaped so a value with a colon, quote, or newline is safe in the frontmatter. */
function yaml(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ")}"`;
}

/** The thread replies as a Markdown section, newest last, each quoted verbatim; empty string when there are none. */
function repliesSection(replies: readonly BoardReply[]): string {
	if (replies.length === 0) return "";
	const lines = replies.map((r) => {
		const who = r.author?.trim() || "reply";
		return `**${who}:**\n\n${r.text.trim()}`;
	});
	return `\n\n## Replies\n\n${lines.join("\n\n---\n\n")}`;
}

/** What the document builder needs: the tracked task, its board detail, and the surrounding context. */
export interface ResultDocArgs {
	readonly task: TrackedTask;
	readonly detail: BoardTaskDetail;
	/** The session's resolved Roam project name, or `null` (a scratch session, or flat mode). */
	readonly project: string | null;
	/** The board channel the task lived in. */
	readonly channel: string;
	/** The human-facing (tailnet) board URL for the link. */
	readonly boardWebUrl: string;
	/** When the task completed (ISO); the loop uses the delivery time when the board gives none. */
	readonly completedAtIso: string;
}

/**
 * The durable result document: a title and its Markdown body. The body is YAML frontmatter (task id, bot, channel,
 * project, delegating session, completed-at) + an H1 + a metadata list with a clickable board link + the original
 * task text + the full result + any thread replies. Pure: the server writes the returned Markdown with `makeThing`.
 */
export function buildResultDoc(args: ResultDocArgs): { readonly title: string; readonly markdown: string } {
	const { task, detail, project, channel, boardWebUrl, completedAtIso } = args;
	const bot = task.bot?.trim() || "";
	const title = docTitle({ bot: task.bot, task: task.text, completedAtIso });
	const link = boardTaskLink(boardWebUrl, channel, task.taskId);
	const result = (detail.result ?? "").trim();

	const frontmatter = [
		"---",
		"type: BoardResult",
		`task: ${yaml(task.taskId)}`,
		`bot: ${yaml(bot)}`,
		`channel: ${yaml(channel)}`,
		`project: ${yaml(project ?? "")}`,
		`session: ${yaml(task.session)}`,
		`completedAt: ${yaml(completedAtIso)}`,
		"---",
	].join("\n");

	const metadata = [
		`- **Task id:** ${task.taskId}`,
		`- **Bot:** ${bot || "\u2014"}`,
		`- **Project:** ${project ?? "\u2014"}`,
		`- **Channel:** ${channel}`,
		`- **Delegated by session:** ${task.session}`,
		`- **Completed:** ${completedAtIso}`,
		`- **Board:** ${link}`,
	].join("\n");

	const markdown =
		`${frontmatter}\n\n# ${title}\n\n${metadata}\n\n## Task\n\n${task.text.trim()}\n\n## Result\n\n` +
		`${result || "_(the result arrived in the thread replies below)_"}` +
		`${repliesSection(detail.replies)}\n`;

	return { title, markdown };
}
