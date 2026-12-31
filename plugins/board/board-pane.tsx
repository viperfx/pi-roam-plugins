// The Board pane: a side entry of a session view (`SessionParts`) showing THIS session's project's live board,
// read-only. It SUBSCRIBES to `ProjectBoard({ session })`, a reactive remote the server pushes to: the deliver-back
// reconcile loop refreshes the snapshot for every viewed channel each cycle (and on each doorbell event), so the pane
// re-renders live with NO web-side poll timer. It also holds `BoardService` to keep the server's preference -> store
// sync alive (as the Preferences pane does) and as a poll FALLBACK: while the reactive member is not ready (loading /
// unavailable / failed), it polls `listProjectTasks({ session })` every ~5 s so the pane always shows data. It never
// mutates: no claim/cancel from here (that is the worker tools'). Fail-open throughout; nothing throws.

import { BACKGROUND_CONTEXT, type SessionId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, RowNote, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useEffect, useState } from "react";
import {
	BoardPreference,
	BoardService,
	ProjectBoard,
	type ProjectTaskRow,
	type ProjectTasksResult,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { formatDuration, groupProjectTasks } from "./src/view.ts";

/** How often the FALLBACK poll re-reads the project board while the reactive member is not ready (ms). */
const POLL_MS = 5_000;
/** The service state is empty; the hold follows no member (holding it activates the server's pref -> store sync). */
const NO_READS = [] as const;
/** The reactive member the pane follows: the pushed project board. */
const BOARD_READS = ["board"] as const;

/** The pane for `session`, keyed by it so nothing from one session's board leaks into another's. */
export function BoardPaneView({ session }: SidePartProps<undefined>) {
	return <BoardPaneBody key={session} session={session} />;
}

function BoardPaneBody({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const [config] = usePreference(BoardPreference);
	const enabled = config.enabled;
	// Holding BoardService keeps the server's preference -> store sync alive and is the poll fallback's client.
	const svcHold = useHeld(BoardService, {}, NO_READS);
	// The reactive, server-pushed board. Held only while enabled, so enabling re-activates the server-side follow.
	const boardHold = useHeld(ProjectBoard, enabled ? { session } : undefined, BOARD_READS);
	const reactive = boardHold.kind === "ready" ? boardHold.held.data.board : undefined;
	const reactiveReady = reactive !== undefined;

	const client = svcHold.kind === "ready" ? svcHold.held.plain : undefined;
	const [polled, setPolled] = useState<ProjectTasksResult | null>(null);
	const [pollError, setPollError] = useState<string | undefined>(undefined);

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
	if (reactiveReady) return <Board data={reactive} error={undefined} />;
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
	return <Board data={polled} error={pollError} />;
}

/** The pane's padded, scrollable frame. */
function Shell({ children }: { readonly children: ReactNode }) {
	return (
		<div
			data-board-pane=""
			style={{
				display: "grid",
				gap: "var(--semantic-dimension-space-padding-medium, 12px)",
				alignContent: "start",
				padding: "var(--semantic-dimension-space-padding-medium, 12px)",
				overflowY: "auto",
				height: "100%",
			}}
		>
			{children}
		</div>
	);
}

/** A muted, smaller line (the pane's secondary text). */
function Muted({ children, italic }: { readonly children: ReactNode; readonly italic?: boolean }) {
	return (
		<span style={{ fontSize: "0.75rem", opacity: 0.65, ...(italic ? { fontStyle: "italic" } : {}) }}>{children}</span>
	);
}

function Board({ data, error }: { readonly data: ProjectTasksResult; readonly error: string | undefined }) {
	const { t } = useMessages(messages);
	const now = Date.now();
	const { ready, claimed, done } = groupProjectTasks(data.tasks);
	const empty = data.tasks.length === 0;

	return (
		<Shell>
			<div data-board-pane-header="" style={{ display: "grid", gap: "2px" }}>
				<span style={{ fontSize: "0.875rem", fontWeight: 500 }}>
					{data.project ? t("paneHeader", data.project) : t("paneHeaderNoProject")}
				</span>
				<Muted>{data.channel}</Muted>
			</div>
			{/* A quiet, non-throwing notice when the board went unreachable but we still have the last snapshot. */}
			{error !== undefined ? <RowNote data={{ "data-board-pane": "stale" }}>{t("paneStale")}</RowNote> : null}
			{empty ? (
				<RowNote data={{ "data-board-pane": "empty" }}>{t("paneEmpty", data.channel)}</RowNote>
			) : (
				<>
					<Group label={t("groupReady")} now={now} rows={ready} />
					<Group label={t("groupClaimed")} now={now} rows={claimed} />
					<Group label={t("groupDone")} now={now} rows={done} />
				</>
			)}
		</Shell>
	);
}

function Group({
	label,
	rows,
	now,
}: {
	readonly label: string;
	readonly rows: readonly ProjectTaskRow[];
	readonly now: number;
}) {
	if (rows.length === 0) return null;
	return (
		<section data-board-group="" style={{ display: "grid", gap: "4px" }}>
			<Muted>
				{label} · {rows.length}
			</Muted>
			{rows.map((row) => (
				<TaskRow key={row.id} now={now} row={row} />
			))}
		</section>
	);
}

function TaskRow({ row, now }: { readonly row: ProjectTaskRow; readonly now: number }) {
	const { t } = useMessages(messages);
	const age = formatDuration(now - Date.parse(row.createdAt));
	const meta: string[] = [];
	if (row.bot) meta.push(row.bot);
	if (row.state === "claimed" && row.claimUntil) {
		const left = Date.parse(row.claimUntil) - now;
		meta.push(left > 0 ? t("leaseLeft", formatDuration(left)) : t("leaseExpired"));
	}
	meta.push(t("ageAgo", age));

	return (
		<div
			data-board-task=""
			data-board-mine={row.isMine ? "" : undefined}
			style={{
				display: "grid",
				gap: "2px",
				padding: "6px 8px",
				borderRadius: "var(--semantic-dimension-radius-small, 6px)",
				borderInlineStart: row.isMine
					? "2px solid var(--semantic-color-border-emphasis, currentColor)"
					: "2px solid transparent",
				background: "var(--semantic-color-background-sunken, rgba(127,127,127,0.06))",
			}}
			title={row.text}
		>
			<span
				style={{
					fontSize: "0.8125rem",
					display: "-webkit-box",
					WebkitLineClamp: 2,
					WebkitBoxOrient: "vertical",
					overflow: "hidden",
				}}
			>
				{row.text}
			</span>
			<Muted>{meta.join(" · ")}</Muted>
			{row.resultSnippet ? <Muted italic>{row.resultSnippet}</Muted> : null}
		</div>
	);
}
