import { Button } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type SessionId } from "@earendil-works/pi-roam/v1";
import { CodingApp } from "@earendil-works/pi-roam/v1/coding";
import {
	createPortal,
	Popover,
	useAction,
	useLinks,
	useMessages,
	usePopup,
	useRegistry,
	useSelection,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { SubagentPane } from "@earendil-works/pi-roam/v1/web/subagents";
import { SessionParts, WorkingMark } from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRailFooterSlots } from "../../shared/rail-slot/footer-slot.ts";
import { sameModel } from "./active-agent-context.ts";
import styles from "./active-agents.module.css";
import {
	type ActiveAgent,
	ActiveAgentSessions,
	type ActiveSession,
	activeAgents,
	activeSessions,
	sameActiveAgents,
} from "./active-agents.ts";
import { ActiveAgentContextMeter, ActiveAgentLocation } from "./active-agents-details.tsx";
import { ActiveAgentsPreference } from "./contract.ts";
import { messages } from "./messages.ts";

const SELECTION = { workspace: PI_WORKSPACE, screen: ActiveAgentSessions.name } as const;
const NO_ROWS = [] as const;
const CHAT_READ = ["main", "conversations", "subagents"] as const;

type Report = (session: SessionId, agents: readonly ActiveAgent[]) => void;
type ReportedAgent = ActiveAgent & { readonly contextAfter: number };
type LinkableAgent = ReportedAgent & { readonly piece: readonly string[] };

/** One opt-in activity feed per signed-in page, independent of how many footer targets the host has mounted. */
export function ActiveAgentsController() {
	const [enabled] = usePreference(ActiveAgentsPreference);
	return enabled ? <ActiveAgentsFeed /> : null;
}

function ActiveAgentsFeed() {
	const selected = useSelection(ActiveAgentSessions, SELECTION);
	const rows = selected.kind === "ready" ? selected.rows : NO_ROWS;
	const sessions = useMemo(() => activeSessions(rows), [rows]);
	const more =
		selected.kind === "ready" && selected.moreAfter && sessions.length === rows.length ? selected.more : undefined;
	const { run, pending } = useAction();
	const asked = useRef<{ more: NonNullable<typeof more>; length: number }>(undefined);
	useEffect(() => {
		if (!more || pending || (asked.current?.more === more && asked.current.length === rows.length)) return;
		asked.current = { more, length: rows.length };
		void run(more);
	}, [more, pending, rows.length, run]);

	const [reported, setReported] = useState<ReadonlyMap<SessionId, readonly ReportedAgent[]>>(() => new Map());
	const report = useCallback<Report>((session, agents) => {
		setReported((old) => {
			const previous = old.get(session) ?? NO_ROWS;
			if (sameActiveAgents(previous, agents)) return old;
			const next = new Map(old);
			if (agents.length === 0) next.delete(session);
			else
				next.set(
					session,
					agents.map((row) => {
						const last = previous.find(({ conversation }) => conversation === row.conversation);
						// Withhold an earlier model's sample after a switch, even if the agent switches back before its next reply.
						const contextAfter =
							last && !sameModel(last.model, row.model)
								? Math.max(last.contextAfter, last.lastActivityAt)
								: (last?.contextAfter ?? 0);
						return { ...row, contextAfter };
					}),
				);
			return next;
		});
	}, []);
	const subagentPane = useRegistry(SessionParts)?.find(
		(part) => part.slot === "side" && part.part === SubagentPane.part,
	);
	// Stop drawing a session as soon as the live Selection drops it, even before its reader cleans up. For a subagent,
	// use Coding's side route and the installed pane's own formatter. A disabled pane has no usable link.
	const agents = sessions.flatMap(({ session }) =>
		(reported.get(session) ?? NO_ROWS).flatMap((row): readonly LinkableAgent[] => {
			if (row.conversation === row.main) return [{ ...row, piece: NO_ROWS }];
			if (subagentPane?.slot !== "side") return NO_ROWS;
			return [{ ...row, piece: ["~side", subagentPane.part, ...subagentPane.pieceOf(row.conversation)] }];
		}),
	);
	return (
		<>
			{sessions.map((session) => (
				<SessionActivity key={session.session} session={session} report={report} />
			))}
			{agents.length === 0 ? null : <ActiveAgentsFooters agents={agents} />}
		</>
	);
}

function SessionActivity({ session, report }: { readonly session: ActiveSession; readonly report: Report }) {
	// A's rows are served from Pi's store; this never holds a worker's transcript or wakes a session.
	const hold = useSessionAgent(session.session, CHAT_READ);
	const data = hold.kind === "ready" && hold.held.can.read ? hold.held.data : undefined;
	const id = session.session;
	useLayoutEffect(() => {
		report(
			id,
			activeAgents(
				session,
				data && { main: data.main, conversations: data.conversations.rows, subagents: data.subagents.rows },
			),
		);
	}, [data, id, report, session]);
	useLayoutEffect(() => () => report(id, NO_ROWS), [id, report]);
	return null;
}

function ActiveAgentsFooters({ agents }: { readonly agents: readonly LinkableAgent[] }) {
	const mounts = useRailFooterSlots("powertoys-active-agents");
	return mounts.map(({ id, slot, collapsed, drawer }) =>
		createPortal(<ActiveAgentsPopover agents={agents} collapsed={collapsed} drawer={drawer} />, slot, String(id)),
	);
}

function ActiveAgentsPopover({
	agents,
	collapsed,
	drawer,
}: {
	readonly agents: readonly LinkableAgent[];
	readonly collapsed: boolean;
	readonly drawer: HTMLElement | null;
}) {
	const { t } = useMessages(messages);
	const popup = usePopup();
	return (
		<Popover.Root popup={popup}>
			<Popover.Trigger
				aria-label={t("activeAgentsCount", agents.length)}
				render={
					<Button
						className={styles.trigger}
						density="compact"
						hierarchy="tertiary"
						data-powertoys-active-agents=""
					/>
				}
			>
				<WorkingMark working />
				<span aria-hidden="true">{agents.length}</span>
			</Popover.Trigger>
			{/* Keep the phone's interactive popup inside the Drawer focus boundary. */}
			<Popover.Portal container={drawer ?? undefined}>
				<Popover.Positioner
					align={collapsed ? "end" : "start"}
					side={collapsed ? "inline-end" : "top"}
					sideOffset={6}
				>
					<Popover.Popup className={styles.popup} data-powertoys-active-agents-popover="">
						<Popover.Title className={styles.title}>{t("activeAgentsTitle")}</Popover.Title>
						{popup.open ? <ActiveAgentGroups agents={agents} drawer={drawer} /> : null}
					</Popover.Popup>
				</Popover.Positioner>
			</Popover.Portal>
		</Popover.Root>
	);
}

function ActiveAgentGroups({
	agents,
	drawer,
}: {
	readonly agents: readonly LinkableAgent[];
	readonly drawer: HTMLElement | null;
}) {
	const groups = Map.groupBy(agents, (row) => row.session);
	return (
		<ul className={styles.list}>
			{[...groups].map(([session, rows]) => (
				<ActiveAgentGroup key={session} session={session} rows={rows} drawer={drawer} />
			))}
		</ul>
	);
}

function ActiveAgentGroup({
	session,
	rows,
	drawer,
}: {
	readonly session: SessionId;
	readonly rows: readonly LinkableAgent[];
	readonly drawer: HTMLElement | null;
}) {
	const { t } = useMessages(messages);
	const { href } = useLinks();
	const hold = useMachines(session);
	const machines = hold.kind === "ready" ? hold.rows : NO_ROWS;
	const main = rows.find((row) => row.conversation === row.main);
	const subagents = rows.filter((row) => row.conversation !== row.main);
	function agent(row: LinkableAgent) {
		return (
			<div className={styles.agentRow} data-powertoys-agent-row="">
				<ActiveAgentLocation row={row} machines={machines} drawer={drawer} />
				<a
					aria-label={row === main ? undefined : t("activeAgentInSession", row.agentName, row.name)}
					className={styles.link}
					title={row.agentName}
					href={href(
						{ kind: "workspace", workspace: row.session },
						{ kind: "app", app: CodingApp, piece: row.piece },
					)}
				>
					{row.agentName}
				</a>
				<ActiveAgentContextMeter row={row} />
			</div>
		);
	}
	return (
		<li className={styles.group}>
			{main ? (
				agent(main)
			) : (
				<div className={styles.sessionName} data-powertoys-agent-parent="">
					{rows[0]?.name}
				</div>
			)}
			{/* Conversation rows can identify registered subagents, but carry no readable parent-agent chain. */}
			{subagents.length > 0 ? (
				<ul className={styles.subagents} data-powertoys-subagents="">
					{subagents.map((row) => (
						<li key={row.conversation}>{agent(row)}</li>
					))}
				</ul>
			) : null}
		</li>
	);
}
