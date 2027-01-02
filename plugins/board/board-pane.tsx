// The Board pane: a side entry of a session view (`SessionParts`) showing THIS session's project's live board. It
// SUBSCRIBES to `ProjectBoard({ session })`, a reactive remote the server pushes to: the deliver-back reconcile loop
// refreshes the snapshot for every viewed channel each cycle (and on each doorbell event), so the pane re-renders live
// with NO web-side poll timer. It also holds `BoardService` to keep the server's preference -> store sync alive (as the
// Preferences pane does), as a poll FALLBACK while the reactive member is not ready, AND as the client for the one
// mutation the pane offers: dismissing (archiving) a task from the board. A dismiss pushes a fresh snapshot server-side,
// so the list updates reactively. Fail-open throughout; nothing throws.

import { Button } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type SessionId,
	type ThingId,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import {
	CheckIcon,
	CloseIcon,
	DescriptionIcon,
	ErrorIcon,
	ErrorLine,
	HistoryIcon,
	KeyboardArrowDownIcon,
	RowNote,
	SmartToyIcon,
	useAction,
	useHeld,
	useLinks,
	useMessages,
	WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useEffect, useState } from "react";
import styles from "./board-pane.module.css";
import {
	BoardPreference,
	BoardService,
	ProjectBoard,
	type ProjectTaskRow,
	type ProjectTasksResult,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { formatDuration, groupOf, groupProjectTasks, isStalePending } from "./src/view.ts";

/** How often the FALLBACK poll re-reads the project board while the reactive member is not ready (ms). */
const POLL_MS = 5_000;
/** The service state is empty; the hold follows no member (holding it activates the server's pref -> store sync). */
const NO_READS = [] as const;
/** The reactive member the pane follows: the pushed project board. */
const BOARD_READS = ["board"] as const;

/** A function the cards call to archive tasks from the board; resolves once the dismiss landed. */
type DismissFn = (taskIds: readonly string[], ctx: Context) => Promise<void>;

/** The pane for `session`, keyed by it so nothing from one session's board leaks into another's. */
export function BoardPaneView({ session }: SidePartProps<undefined>) {
	return <BoardPaneBody key={session} session={session} />;
}

function BoardPaneBody({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const [config] = usePreference(BoardPreference);
	const enabled = config.enabled;
	// Holding BoardService keeps the server's preference -> store sync alive, is the poll fallback's client, and is the
	// client for the one mutation the pane offers (dismissing a task).
	const svcHold = useHeld(BoardService, {}, NO_READS);
	// The reactive, server-pushed board. Held only while enabled, so enabling re-activates the server-side follow.
	const boardHold = useHeld(ProjectBoard, enabled ? { session } : undefined, BOARD_READS);
	const reactive = boardHold.kind === "ready" ? boardHold.held.data.board : undefined;
	const reactiveReady = reactive !== undefined;

	const client = svcHold.kind === "ready" ? svcHold.held.plain : undefined;
	const [polled, setPolled] = useState<ProjectTasksResult | null>(null);
	const [pollError, setPollError] = useState<string | undefined>(undefined);

	// Archive tasks from the board. The server pushes a fresh snapshot, so the reactive member updates on its own; the
	// poll fallback picks it up on its next tick. Fail-open: a failed dismiss surfaces via the action, nothing throws.
	const dismiss: DismissFn = async (taskIds, ctx) => {
		if (!client || taskIds.length === 0) return;
		await client.dismissTasks({ session, taskIds: [...taskIds] }, ctx);
	};

	// Poll FALLBACK: runs only while the reactive member is not ready (so a working subscription has no timer), pausing
	// while the page is hidden. Fail-open: an unreachable board sets an error but keeps the last snapshot showing.
	useEffect(() => {
		if (!client || !enabled || reactiveReady) return;
		let cancelled = false;
		let inFlight = false;
		const tick = async () => {
			if (cancelled || inFlight || document.visibilityState !== "visible") return;
			inFlight = true;
			try {
				const next = await client.listProjectTasks({ session }, BACKGROUND_CONTEXT);
				if (!cancelled) {
					setPolled(next);
					setPollError(undefined);
				}
			} catch (err) {
				if (!cancelled) setPollError(err instanceof Error ? err.message : String(err));
			} finally {
				inFlight = false;
			}
		};
		void tick();
		const id = setInterval(() => void tick(), POLL_MS);
		const onVisible = () => {
			if (document.visibilityState === "visible") void tick();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			cancelled = true;
			clearInterval(id);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [client, session, enabled, reactiveReady]);

	if (!enabled)
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "disabled" }}>{t("paneDisabled")}</RowNote>
			</Shell>
		);
	// Owner-only: the reactive hold (while enabled) says whether this person may see the board.
	if (boardHold.kind === "unavailable")
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "unavailable" }}>{boardHold.why ?? t("syncOwnerOnly")}</RowNote>
			</Shell>
		);
	// Reactive subscription is live: trust it, no poll running. (A failed/loading reactive hold falls through to the
	// poll fallback below rather than hard-failing, so the pane always shows data.)
	if (reactiveReady)
		return <Board data={reactive} error={undefined} dismiss={dismiss} staleHours={config.staleHours} />;
	// Fallback: whatever the poll has read so far.
	if (polled === null) {
		if (pollError !== undefined)
			return (
				<Shell>
					<ErrorLine text={t("paneError", pollError)} />
				</Shell>
			);
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "loading" }}>{t("paneLoading")}</RowNote>
			</Shell>
		);
	}
	return <Board data={polled} error={pollError} dismiss={dismiss} staleHours={config.staleHours} />;
}

/** The pane's padded, scrollable frame. */
function Shell({ children }: { readonly children: ReactNode }) {
	return (
		<div className={styles.pane} data-board-pane="">
			{children}
		</div>
	);
}

function Board({
	data,
	error,
	dismiss,
	staleHours,
}: {
	readonly data: ProjectTasksResult;
	readonly error: string | undefined;
	readonly dismiss: DismissFn;
	readonly staleHours: number;
}) {
	const { t } = useMessages(messages);
	const now = Date.now();
	const { pending, completed, failed } = groupProjectTasks(data.tasks);
	const empty = data.tasks.length === 0;

	return (
		<Shell>
			<header className={styles.header} data-board-pane-header="">
				<span className={styles.title}>
					{data.project ? t("paneHeader", data.project) : t("paneHeaderNoProject")}
				</span>
				<span className={styles.subtitle}>{t("paneSubtitle")}</span>
			</header>
			{/* A quiet, non-throwing notice when the board went unreachable but we still have the last snapshot. */}
			{error !== undefined ? <RowNote data={{ "data-board-pane": "stale" }}>{t("paneStale")}</RowNote> : null}
			{empty ? (
				<div className={styles.empty} data-board-pane="empty">
					<span className={styles.emptyTitle}>{t("paneEmptyTitle")}</span>
					<span className={styles.emptyBody}>{t("paneEmptyBody")}</span>
				</div>
			) : (
				<>
					<Group
						id="pending"
						label={t("groupPending")}
						now={now}
						rows={pending}
						dismiss={dismiss}
						staleHours={staleHours}
					/>
					<Group
						id="completed"
						label={t("groupCompleted")}
						now={now}
						rows={completed}
						dismiss={dismiss}
						staleHours={staleHours}
					/>
					<Group
						id="failed"
						label={t("groupFailed")}
						now={now}
						rows={failed}
						dismiss={dismiss}
						staleHours={staleHours}
					/>
				</>
			)}
		</Shell>
	);
}

function Group({
	id,
	label,
	rows,
	now,
	dismiss,
	staleHours,
}: {
	readonly id: string;
	readonly label: string;
	readonly rows: readonly ProjectTaskRow[];
	readonly now: number;
	readonly dismiss: DismissFn;
	readonly staleHours: number;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	// Completed defaults to collapsed (it's reference, not active work); pending and failed open so active/attention items show.
	const [open, setOpen] = useState(id !== "completed");
	if (rows.length === 0) return null;
	const clearAll = () =>
		void action.run((ctx) =>
			dismiss(
				rows.map((row) => row.id),
				ctx,
			),
		);
	return (
		<section className={styles.group} data-board-group={id}>
			<div className={styles.groupHead}>
				<button
					aria-expanded={open}
					className={styles.groupHeadButton}
					onClick={() => setOpen(!open)}
					type="button"
				>
					<span aria-hidden className={styles.groupChevron}>
						<KeyboardArrowDownIcon />
					</span>
					<span>{t("groupCount", label, String(rows.length))}</span>
				</button>
				<span className={styles.groupClear}>
					<Button
						aria-label={t("clearGroupTitle", label)}
						density="compact"
						disabled={action.pending}
						hierarchy="tertiary"
						onClick={clearAll}
						type="button"
					>
						{t("clearGroupLabel")}
					</Button>
				</span>
			</div>
			{open ? (
				<div className={styles.cards}>
					{rows.map((row) => (
						<TaskCard key={row.id} now={now} row={row} dismiss={dismiss} staleHours={staleHours} />
					))}
				</div>
			) : null}
			<ErrorLine text={action.error} />
		</section>
	);
}

function TaskCard({
	row,
	now,
	dismiss,
	staleHours,
}: {
	readonly row: ProjectTaskRow;
	readonly now: number;
	readonly dismiss: DismissFn;
	readonly staleHours: number;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const action = useAction();
	const group = groupOf(row.state);
	const stale = isStalePending(row, now, staleHours);
	const age = formatDuration(now - Date.parse(row.createdAt));
	const docHref =
		row.state !== "failed" && row.docId && row.docWorkspace
			? links.href({ kind: "thing", workspace: row.docWorkspace as WorkspaceId, thing: row.docId as ThingId })
			: undefined;

	return (
		<article
			className={`${styles.card}${row.isMine ? ` ${styles.mine}` : ""}`}
			data-board-task=""
			data-board-state={group}
			data-board-mine={row.isMine ? "" : undefined}
		>
			<div className={styles.cardHead}>
				<span className={styles.botChip}>
					<SmartToyIcon />
					{row.bot ? (
						<span className={styles.botName}>{row.bot}</span>
					) : (
						<span className={styles.botUnassigned}>{t("botUnassigned")}</span>
					)}
				</span>
				<StateBadge group={group} stale={stale} staleHours={staleHours} />
				<span className={styles.headEnd}>
					<span className={styles.time} title={stale ? t("staleHint", String(staleHours)) : undefined}>
						{t("ageAgo", age)}
					</span>
					<span className={styles.dismiss}>
						<Button
							aria-label={t("dismissLabel")}
							density="compact"
							disabled={action.pending}
							hierarchy="tertiary"
							onClick={() => void action.run((ctx) => dismiss([row.id], ctx))}
							type="button"
						>
							<CloseIcon />
						</Button>
					</span>
				</span>
			</div>
			<span className={styles.task} title={row.text}>
				{row.text}
			</span>
			{row.resultSnippet ? (
				<span className={`${styles.outcome}${group === "failed" ? ` ${styles.outcomeFailed}` : ""}`}>
					<span className={styles.outcomeLabel}>{group === "failed" ? t("errorLabel") : t("resultLabel")}</span>
					<span className={styles.outcomeText}>{row.resultSnippet}</span>
				</span>
			) : null}
			{docHref ? (
				<a className={styles.docLink} href={docHref}>
					<DescriptionIcon />
					{t("docLink")}
				</a>
			) : null}
			{row.isMine ? <span className={styles.mineTag}>{t("mineLabel")}</span> : null}
			<ErrorLine text={action.error} />
		</article>
	);
}

function StateBadge({
	group,
	stale,
	staleHours,
}: {
	readonly group: "pending" | "completed" | "failed";
	readonly stale: boolean;
	readonly staleHours: number;
}) {
	const { t } = useMessages(messages);
	if (group === "completed")
		return (
			<span className={`${styles.badge} ${styles.badgeCompleted}`}>
				<span aria-hidden className={styles.badgeIcon}>
					<CheckIcon />
				</span>
				{t("stateCompleted")}
			</span>
		);
	if (group === "failed")
		return (
			<span className={`${styles.badge} ${styles.badgeFailed}`}>
				<span aria-hidden className={styles.badgeIcon}>
					<ErrorIcon />
				</span>
				{t("stateFailed")}
			</span>
		);
	if (stale)
		return (
			<span className={`${styles.badge} ${styles.badgeStale}`} title={t("staleHint", String(staleHours))}>
				<span aria-hidden className={styles.badgeIcon}>
					<WarningIcon />
				</span>
				{t("stateStale")}
			</span>
		);
	return (
		<span className={`${styles.badge} ${styles.badgePending}`}>
			<span aria-hidden className={styles.badgeIcon}>
				<HistoryIcon />
			</span>
			{t("statePending")}
		</span>
	);
}
