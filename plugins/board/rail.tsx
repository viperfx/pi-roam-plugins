// The coding-rail Board fold (PR5): an OPTIONAL, quiet row in the coding sidebar showing THIS project's open-task
// count — a glance you can expand to the open (ready + claimed) tasks. It renders only when the coding app is scoped
// to one project (the rail root is a `pi.coding.project` workspace), the board is enabled, and the owner left the fold
// on (`showRailFold`). It reuses the existing reactive `ProjectBoard({ session })` remote (PR4) for its data — keyed
// off the newest session under the project — so it adds NO poller and NO server method; it subscribes exactly as the
// Board pane does. Read-only and fail-open throughout: while the board is loading, unavailable, or the project has no
// session to key off, it renders nothing rather than a broken row. Its head mirrors `viperfx.repos`' Repositories
// line (a board icon, the label, the count, a caret) and its fold state persists per rail root, like that section's.

import { Button, SideNavigation } from "@earendil-works/elanor-react";
import type { SessionId, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { KeyboardArrowDownIcon, TaskAltIcon, useHeld, useMessages, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import type { RailModel, RailRow } from "@earendil-works/pi-roam/v1/web/coding";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useId, useMemo } from "react";
import { BoardPreference, ProjectBoard } from "./contract.ts";
import { RailFoldOpen } from "./contract.web.ts";
import { messages } from "./messages.ts";
import styles from "./rail.module.css";
import { CODING_PROJECT_KIND, openTaskRows, pickSession } from "./src/rail.ts";

/** The reactive member the fold follows: the pushed project board (the same one the pane reads). */
const BOARD_READS = ["board"] as const;

/**
 * The Board fold for the coding rail. Renders nothing unless the rail root is a coding project, the board is on, and
 * the fold is enabled; then a quiet row with this project's open-task count, expandable to those open tasks.
 */
export function BoardRailSection({ root, model }: { readonly root: WorkspaceId; readonly model: RailModel }) {
	const { t } = useMessages(messages);
	const labelId = useId();
	const [config] = usePreference(BoardPreference);
	const [open, setOpen] = usePageSlot(RailFoldOpen, root);

	// All hooks run unconditionally (React's rule), guarding on readiness inside, so the early returns below are safe.
	const facts = model.source.useFacts(root);
	const level = model.source.useLevel(root, model.rootPath);
	// The newest session living directly under the project: the fold keys its board subscription off it (a session's
	// workspace id IS its session id). `null` until the level is ready or when the project has no session yet.
	const session = useMemo<SessionId | null>(() => {
		if (level.kind !== "ready") return null;
		const sessions = model.level(level.value).sessions as readonly RailRow[];
		return pickSession(sessions.map((row) => ({ workspace: row.workspace }))) as SessionId | null;
	}, [level, model]);

	const show = config.enabled && config.showRailFold;
	const isProject = facts.kind === "ready" && facts.value.kind === CODING_PROJECT_KIND;
	// Subscribe only when everything the fold needs is in place; `undefined` params hold nothing (as the pane does).
	const boardHold = useHeld(ProjectBoard, show && isProject && session ? { session } : undefined, BOARD_READS);
	const board = boardHold.kind === "ready" ? boardHold.held.data.board : undefined;

	// Fail-open: render nothing while the fold is off, the root is not a project, there is no session to key off, or
	// the board hasn't resolved (loading / unavailable / failed). A quiet glance never shows a broken or empty shell.
	if (!show || !isProject || session === null || board === undefined) return null;

	const openRows = openTaskRows(board.tasks);
	const count = openRows.length;
	return (
		<SideNavigation.Root aria-labelledby={labelId} data-board-rail={open ? "open" : "folded"}>
			<SideNavigation.List className={styles.rows}>
				<SideNavigation.Item>
					<Button
						aria-expanded={open}
						aria-label={open ? t("railCollapse") : t("railExpand")}
						className={styles.fold}
						hierarchy="tertiary"
						onClick={() => setOpen(!open)}
						type="button"
					>
						<span className={styles.lead}>
							<TaskAltIcon />
						</span>
						<span className={styles.name} id={labelId}>
							{t("railTitle")}
						</span>
						<span className={styles.foldEnd}>
							<span className={`${styles.count}${count === 0 ? ` ${styles.countZero}` : ""}`}>{count}</span>
							<span aria-hidden className={styles.chevron}>
								<KeyboardArrowDownIcon />
							</span>
						</span>
					</Button>
				</SideNavigation.Item>
			</SideNavigation.List>
			{open ? (
				count === 0 ? (
					<div className={styles.note} data-board-rail="empty">
						{t("railEmpty")}
					</div>
				) : (
					<div className={styles.tasks} data-board-rail-tasks="">
						{openRows.map((row) => {
							const meta = [row.bot, row.state].filter((part): part is string => Boolean(part)).join(" · ");
							return (
								<div className={styles.task} data-board-rail-task="" key={row.id} title={row.text}>
									<span className={styles.taskText}>{row.text}</span>
									{meta ? <span className={styles.taskMeta}>{meta}</span> : null}
								</div>
							);
						})}
					</div>
				)
			) : null}
		</SideNavigation.Root>
	);
}
