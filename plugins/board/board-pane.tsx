// The Board pane: a side entry of a session view (`SessionParts`) showing THIS session's project's live board,
// read-only. It holds `BoardService` as the machine owner (the same hold the Preferences pane uses, which also keeps
// the server's preference -> store sync alive) and polls `listProjectTasks({ session })` every ~5 s while the pane is
// shown, pausing while the page is hidden. It never mutates: no claim/cancel from here (that is the worker tools').
// Fail-open: an unreachable board shows a quiet notice and the poll keeps retrying; nothing throws.

import { BACKGROUND_CONTEXT, type SessionId } from "@earendil-works/pi-roam/v1";
import { ErrorLine, RowNote, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useEffect, useState } from "react";
import { BoardPreference, BoardService, type ProjectTaskRow, type ProjectTasksResult } from "./contract.ts";
import { messages } from "./messages.ts";
import { formatDuration, groupProjectTasks } from "./src/view.ts";

/** How often the pane re-reads the project board while it is shown (ms). */
const POLL_MS = 5_000;
/** The service state is empty; the hold follows no member (holding it activates the server's pref -> store sync). */
const NO_READS = [] as const;

/** The pane for `session`, keyed by it so nothing from one session's board leaks into another's. */
export function BoardPaneView({ session }: SidePartProps<undefined>) {
	return <BoardPaneBody key={session} session={session} />;
}

function BoardPaneBody({ session }: { readonly session: SessionId }) {
	const { t } = useMessages(messages);
	const [config] = usePreference(BoardPreference);
	const hold = useHeld(BoardService, {}, NO_READS);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const [data, setData] = useState<ProjectTasksResult | null>(null);
	const [error, setError] = useState<string | undefined>(undefined);
	const enabled = config.enabled;

	useEffect(() => {
		if (!client || !enabled) return;
		let cancelled = false;
		let inFlight = false;
		const tick = async () => {
			if (cancelled || inFlight || document.visibilityState !== "visible") return;
			inFlight = true;
			try {
				const next = await client.listProjectTasks({ session }, BACKGROUND_CONTEXT);
				if (!cancelled) {
					setData(next);
					setError(undefined);
				}
			} catch (err) {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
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
	}, [client, session, enabled]);

	if (!enabled)
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "disabled" }}>{t("paneDisabled")}</RowNote>
			</Shell>
		);
	if (hold.kind === "unavailable")
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "unavailable" }}>{hold.why ?? t("syncOwnerOnly")}</RowNote>
			</Shell>
		);
	if (hold.kind === "failed")
		return (
			<Shell>
				<ErrorLine text={hold.error} />
			</Shell>
		);
	if (data === null) {
		if (error !== undefined)
			return (
				<Shell>
					<ErrorLine text={t("paneError", error)} />
				</Shell>
			);
		return (
			<Shell>
				<RowNote data={{ "data-board-pane": "loading" }}>{t("paneLoading")}</RowNote>
			</Shell>
		);
	}
	return <Board data={data} error={error} />;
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
