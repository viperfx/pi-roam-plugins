// Routing a delegated task to its board channel, kept pure and unit-testable. A task is posted either to a
// per-project sub-channel `<base>/<project-slug>` (so each Roam project's work is grouped) or, when per-project
// routing is off or the session resolves to no project, to a flat fallback channel. Bots are unaffected: the executor
// board app lists the `work/` SUBTREE, so a task at `work/<project>` labelled `bot=<slug>` is still claimable by that
// bot (see RUNBOOK.md and `~/board/executor-board-app/index.ts`, `DEFAULT_CHANNEL = "work/"`).

/** The channel mode: `project` routes to `<base>/<slug>` per project; `flat` always uses the fallback channel. */
export type ChannelMode = "project" | "flat";

/** The longest a single project slug may be as one channel segment (keeps channel names bounded). */
const MAX_SLUG_LENGTH = 60;

/**
 * Slugifies a project display name into one channel-safe segment: lowercase, every run of characters outside
 * `[a-z0-9]` collapsed to a single `-`, leading/trailing `-` trimmed, capped at `MAX_SLUG_LENGTH` (trailing `-` from
 * the cap trimmed too). Returns `""` when nothing usable remains, so the caller falls back.
 */
export function slugify(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_SLUG_LENGTH)
		.replace(/-+$/g, "");
	return slug;
}

/**
 * The channel a delegated task should be posted to.
 *   - `flat` mode, or an unresolved project (`null`/blank/unsluggable): the `fallbackChannel`.
 *   - `project` mode with a resolvable project: `<base>/<slug>`, where `base` is `channel` with trailing slashes
 *     stripped (so `work` -> `work/pi-roam-plugins`).
 * Pure: the project name is resolved by the caller and passed in.
 */
export function resolveChannel(args: {
	readonly mode: ChannelMode;
	readonly channel: string;
	readonly fallbackChannel: string;
	readonly project: string | null;
}): string {
	if (args.mode === "flat") return args.fallbackChannel;
	const slug = args.project ? slugify(args.project) : "";
	if (!slug) return args.fallbackChannel;
	const base = args.channel.replace(/\/+$/, "");
	return `${base}/${slug}`;
}
