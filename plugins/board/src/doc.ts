// The durable-artifact half, pure and injectable so it unit-tests without a live session or things layer. When a
// delegated task returns a COMPLETED result with substantial content, the server turns that result into a durable Roam
// Markdown document (a project artifact) so research accumulates as real docs, not only chat.
//
// This module owns only the pure parts: whether a task's result should become a document (`shouldCreateResultDoc`),
// the document's title (`docTitle`), and the whole document body (`buildResultDoc`). The server (`server.ts`) wires
// these to `makeThing` and the store, and builds the document in the native result-callback handler.

/** The task facts the document builder needs (the stored, delegated task). */
export interface DocTask {
	readonly taskId: string;
	readonly session: string;
	readonly bot: string | null;
	readonly text: string;
}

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
 * Whether a terminal task's result should become a document now: the feature is on, no document exists yet for the
 * task (idempotency), the task COMPLETED (a failure is skipped), and the result is at least `minResultChars` long.
 * Pure, so the gate unit-tests directly.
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

/** A YAML scalar, quoted and escaped so a value with a colon, quote, or newline is safe in the frontmatter. */
function yaml(value: string): string {
	return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ")}"`;
}

/** What the document builder needs: the tracked task, its result text, and the surrounding context. */
export interface ResultDocArgs {
	readonly task: DocTask;
	/** The bot's returned result text (a completed task). */
	readonly resultText: string;
	/** The session's resolved Roam project name, or `null` (a scratch session, or flat mode). */
	readonly project: string | null;
	/** The channel (label/grouping) the task lived in, shown in the document metadata. */
	readonly channel: string;
	/** When the task completed (ISO); the handler uses the delivery time. */
	readonly completedAtIso: string;
}

/**
 * The durable result document: a title and its Markdown body. The body is YAML frontmatter (task id, bot, channel,
 * project, delegating session, completed-at) + an H1 + a metadata list + the original task text + the full result.
 * Pure: the server writes the returned Markdown with `makeThing`.
 */
export function buildResultDoc(args: ResultDocArgs): { readonly title: string; readonly markdown: string } {
	const { task, resultText, project, channel, completedAtIso } = args;
	const bot = task.bot?.trim() || "";
	const title = docTitle({ bot: task.bot, task: task.text, completedAtIso });
	const result = resultText.trim();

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
	].join("\n");

	const markdown = `${frontmatter}\n\n# ${title}\n\n${metadata}\n\n## Task\n\n${task.text.trim()}\n\n## Result\n\n${result}\n`;

	return { title, markdown };
}
