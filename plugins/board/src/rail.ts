// The pure parts of the coding-rail Board fold (PR5): which rail root is a coding project, picking the session the
// fold keys its reactive board subscription off, and reducing a project's board tasks to the open (ready + claimed)
// ones the fold counts and lists. Kept apart from React so a test reads them without a rail model, a server, or a
// live board. The fold reuses the existing `ProjectBoard({ session })` reactive remote (PR4) for its data; it adds no
// poller and no server method, so the only logic of its own is this shaping.

import type { KindName } from "@earendil-works/pi-roam/v1";
import { groupProjectTasks, type ProjectTaskRow } from "./view.ts";

/**
 * The coding-project workspace kind (`pi.coding.project`). The coding plugin doesn't export its kind token to plugins,
 * so it is named by its string and cast to a `KindName` to compare (the same approach `viperfx.repos` takes). The fold
 * renders only when the rail root is a workspace of this kind — i.e. the coding app is scoped to one project.
 */
export const CODING_PROJECT_KIND = "pi.coding.project" as KindName;

/** A rail row as the fold reads it for picking a session: only its workspace id is needed. */
export interface SessionPick {
	readonly workspace: string;
}

/**
 * The session the fold keys its `ProjectBoard` subscription off: the newest session living directly under the project
 * root (the rail lists sessions newest-first), since a session's workspace id IS its session id. `null` when the
 * project has no sessions yet — the fold can't resolve the project's board channel without one, so it renders nothing.
 */
export function pickSession(sessions: readonly SessionPick[]): string | null {
	return sessions.length > 0 ? sessions[0].workspace : null;
}

/**
 * This project's open tasks — the Ready (queued/open) and Claimed ones, in the pane's own order (Ready oldest-first,
 * then Claimed newest-first) — the fold lists when expanded. Terminal tasks (completed/failed/cancelled) are left out:
 * the fold is a glance at outstanding work. Reuses the pane's `groupProjectTasks` so the two surfaces agree.
 */
export function openTaskRows(tasks: readonly ProjectTaskRow[]): readonly ProjectTaskRow[] {
	const { ready, claimed } = groupProjectTasks(tasks);
	return [...ready, ...claimed];
}

/** How many of a project's tasks are open (ready + claimed): the count the fold's quiet row shows. */
export function openTaskCount(tasks: readonly ProjectTaskRow[]): number {
	return openTaskRows(tasks).length;
}
