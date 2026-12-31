// The project panel of a project's session: what it published and its threads by what they need, one thread's
// conversation with its composer in the same place, the project's context, the machines threads run on, or a custom view. The threads are the session's subagents,
// read from its agent thing on the server: showing the list never wakes the session's worker.

import { Button, IconButton, Text } from "@earendil-works/elanor-react";
import { checkValue, type RequestView, type SessionId } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	ArrowBackIcon,
	ErrorLine,
	NotAvailable,
	type RouteShape,
	SearchField,
	useAction,
	useHeld,
	useMessages,
	useSheet,
} from "@earendil-works/pi-roam/v1/web";
import { useMachines } from "@earendil-works/pi-roam/v1/web/environments";
import { FilePane } from "@earendil-works/pi-roam/v1/web/files";
import { type SessionAgent, useConversationLocation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	AttachDrop,
	type Quote,
	SessionComposer,
	type SessionComposerHandle,
	type SidePartProps,
	Transcript,
	TranscriptDock,
	useSessionSide,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { type View, ViewId } from "../../contract.ts";
import type { ThreadsSpot } from "../../contract.web.ts";
import { messages } from "../../messages.ts";
import { usePullRefresh } from "../pull-requests/pull-refresh.ts";
import { useProject } from "../shared/project-hold.ts";
import styles from "../shared/projects.module.css";
import { GROUPS, type Group, threadGroups } from "../shared/threads.ts";
import { useClock } from "../shared/use-quiet.ts";
import { type Asks, useWaiting, type Waiting } from "../shared/waiting.ts";
import { Artifacts } from "./artifacts.tsx";
import { ContextView } from "./context-view.tsx";
import { CustomView, PickArtifact, RenameView } from "./custom-view.tsx";
import { Heading } from "./heading.tsx";
import { useKeepFocus } from "./keep-focus.ts";
import { pictureUrl, useMachineFiles } from "./machine-files.tsx";
import { MachinesView } from "./machines-view.tsx";
import { NoThreads } from "./no-threads.tsx";
import { NotProject } from "./not-project.tsx";
import { usePressed } from "./opened.ts";
import { type PanelSpot, PanelTabs } from "./panel-tabs.tsx";
import { useIsNew, useSee } from "./seen.ts";
import { SettingsView } from "./settings-view.tsx";
import { ThreadRow } from "./thread-row.tsx";

/** The panel's piece of the address: none, `context`, `machines`, `settings`, `view/<id>` or `thread/<conversation>`, checked. */
export const threadsRoute: RouteShape<ThreadsSpot> = {
	parse: ([first, key, ...inner]) => {
		if (first === undefined) return { value: undefined, inner: [] };
		if ((first === "context" || first === "machines" || first === "settings") && key === undefined)
			return { value: { kind: first }, inner: [] };
		if (first === "view" && key !== undefined && checkValue(ViewId, key) === undefined)
			return { value: { kind: "view", view: key }, inner };
		if (first !== "thread" || key === undefined || checkValue(ConversationKey, key) !== undefined) return undefined;
		return { value: { kind: "thread", conversation: key as ConversationKey }, inner };
	},
	format: (spot) => {
		if (spot === undefined) return [];
		if (spot.kind === "thread") return ["thread", spot.conversation];
		return spot.kind === "view" ? ["view", spot.view] : [spot.kind];
	},
};

const OPEN_READ = ["subagents"] as const;
const AGENT_READ = ["subagents", "archivedSubagents"] as const;
const READ = ["notes", "outputs", "pulls"] as const;
const NOTHING = { notes: {}, outputs: {}, pulls: {} };
const NO_QUESTIONS: ReadonlyMap<string, string> = new Map();
const NO_ASKS: readonly RequestView[] = [];
const NO_READ = [] as const;

export function ThreadsPaneView({ session, route }: SidePartProps<ThreadsSpot>) {
	const spot = route.value;
	return spot?.kind === "thread" ? (
		<WithThreads session={session}>
			{(agent) => (
				<ThreadView
					agent={agent}
					conversation={spot.conversation}
					key={spot.conversation}
					onBack={() => route.go(undefined)}
					session={session}
				/>
			)}
		</WithThreads>
	) : (
		<Panel route={route} session={session} />
	);
}

type Agent = SessionAgent<typeof AGENT_READ>;

/** What shows a session's threads, the resolved ones too, once they are read. */
function WithThreads({
	session,
	children,
}: {
	readonly session: SessionId;
	readonly children: (agent: Agent) => ReactNode;
}) {
	const agent = useSessionAgent(session, AGENT_READ);
	return agent.kind === "ready" ? children(agent.held) : <Unread agent={agent} />;
}

/** Why a session's threads don't show. */
function Unread({
	agent,
}: {
	readonly agent: Exclude<ReturnType<typeof useSessionAgent>, { readonly kind: "ready" }>;
}) {
	switch (agent.kind) {
		case "loading":
			return null;
		case "unavailable":
			return <NotAvailable />;
		case "failed":
			return <ErrorLine text={agent.error} />;
	}
}

function Panel({ session, route }: Omit<SidePartProps<ThreadsSpot>, "conversation">) {
	const agent = useSessionAgent(session, OPEN_READ);
	return agent.kind === "ready" ? (
		<Tabbed agent={agent.held} route={route} session={session} />
	) : (
		<Unread agent={agent} />
	);
}

const VIEWS = ["views"] as const;
const NO_VIEWS: readonly View[] = [];
const PICK_SHEET = "pick-artifact";
const RENAME_SHEET = "rename-view";

/** The panel while no thread is open: its tabs and what the chosen one shows. */
function Tabbed({
	session,
	route,
	agent,
}: Omit<SidePartProps<ThreadsSpot>, "conversation"> & { readonly agent: SessionAgent<typeof OPEN_READ> }) {
	const { waiting, asks, failed } = useWaiting();
	const open = agent.data.subagents.rows;
	const needs = open.filter(({ conversation }) => waiting.get(session)?.has(conversation) === true).length;
	const project = useProject(session, VIEWS);
	const held = project.kind === "ready" ? project.held : undefined;
	const edit = held?.can.edit;
	const views = held?.data.views ?? NO_VIEWS;
	const action = useAction(held);
	const sheet = useSheet();
	const { press } = usePressed(session);
	const asked = route.value;
	const view = asked?.kind === "view" ? views.find(({ id }) => id === asked.view) : undefined;
	// A view that was removed (an old address, another person) shows the threads.
	const spot: PanelSpot =
		asked?.kind === "thread" || (asked?.kind === "view" && held !== undefined && view === undefined)
			? undefined
			: asked;
	const add = async () => {
		if (edit === undefined) return;
		const result = await action.run((ctx) => edit.addView({}, ctx));
		if (result.kind === "done") route.replace({ kind: "view", view: result.value.view });
	};
	const change = edit !== undefined && view !== undefined ? { edit, view } : undefined;
	const pick = change === undefined ? undefined : () => sheet.open(PICK_SHEET);
	return (
		<div className={styles.panel} data-projects-panel="">
			<PanelTabs
				acts={
					change === undefined || pick === undefined
						? undefined
						: {
								rename: () => sheet.open(RENAME_SHEET),
								pick,
								remove: () => {
									route.replace(undefined);
									void action.overlap((ctx) => change.edit.removeView({ view: change.view.id }, ctx));
								},
							}
				}
				needs={needs}
				onAdd={edit === undefined ? undefined : () => void add()}
				onGo={(to) => {
					const shows = to?.kind === "view" ? views.find(({ id }) => id === to.view)?.artifact : undefined;
					if (shows !== undefined) press(shows.thing);
					route.replace(to);
				}}
				session={session}
				spot={spot}
				views={views}
			/>
			<ErrorLine text={action.error} />
			{spot === undefined ? (
				<WithThreads session={session}>
					{(threads) => (
						<ThreadList
							agent={threads}
							asks={asks}
							failed={failed}
							onOpen={(conversation) => route.go({ kind: "thread", conversation })}
							session={session}
							waiting={waiting}
						/>
					)}
				</WithThreads>
			) : spot.kind === "context" ? (
				<ContextView agent={agent} session={session} />
			) : spot.kind === "machines" ? (
				<MachinesView session={session} />
			) : spot.kind === "settings" ? (
				<SettingsView session={session} />
			) : view === undefined ? null : (
				<CustomView key={view.id} onPick={pick} session={session} view={view} />
			)}
			{change !== undefined && sheet.isOpen(PICK_SHEET) ? (
				<PickArtifact
					chosen={change.view.artifact?.thing}
					onClose={sheet.close}
					onPick={(artifact) => {
						press(artifact.thing);
						void action.overlap((ctx) => change.edit.setView({ view: change.view.id, artifact }, ctx));
						sheet.close();
					}}
					session={session}
				/>
			) : null}
			{change !== undefined && sheet.isOpen(RENAME_SHEET) ? (
				<RenameView
					onClose={sheet.close}
					onRename={(name, ctx) => change.edit.setView({ view: change.view.id, name }, ctx)}
					session={session}
					view={change.view}
				/>
			) : null}
		</div>
	);
}

function ThreadList({
	session,
	agent,
	waiting,
	asks,
	failed,
	onOpen,
}: {
	readonly session: SessionId;
	readonly agent: Agent;
	readonly waiting: Waiting;
	readonly asks: Asks;
	readonly failed: boolean;
	readonly onOpen: (conversation: ConversationKey) => void;
}) {
	const { t } = useMessages(messages);
	const project = useProject(session, READ);
	const [query, setQuery] = useState("");
	// The groups folded or unfolded by hand; resolved threads start folded.
	const [folds, setFolds] = useState<ReadonlyMap<Group | "artifacts", boolean>>(new Map([["resolved", true]]));
	const fold = (group: Group | "artifacts") => setFolds((now) => new Map(now).set(group, now.get(group) !== true));
	const isNew = useIsNew(session);
	const { subagents, archivedSubagents } = agent.data;
	const held = project.kind === "ready" ? project.held : undefined;
	const { notes, outputs, pulls } = held?.data ?? NOTHING;
	const questions = waiting.get(session) ?? NO_QUESTIONS;
	const clock = useClock(session, subagents.rows);
	const groups = useMemo(
		() =>
			threadGroups(
				{ open: subagents.rows, archived: archivedSubagents.rows, notes, outputs, pulls, questions, clock },
				query,
			),
		[subagents, archivedSubagents, notes, outputs, pulls, questions, clock, query],
	);
	usePullRefresh(held, outputs);
	const list = useRef<HTMLDivElement>(null);
	useKeepFocus(list);
	const side = useSessionSide();
	const location = useConversationLocation(session, undefined);
	const own = location.kind === "ready" ? location.chosen?.machine : undefined;
	const machines = useMachines(session);
	const nameOf = (machine: string | undefined) =>
		machine === undefined || machine === own || machines.kind !== "ready"
			? undefined
			: machines.rows.find((row) => row.machine === machine)?.name;
	const made = Object.values(outputs).flatMap((output) => output.files);
	const [byMachine, holders] = useMachineFiles(
		session,
		made.map(({ machine }) => machine),
	);
	const searching = query.trim() !== "";
	const none = GROUPS.every((group) => groups.get(group)?.length === 0);
	return (
		<>
			{holders}
			<div className={styles.search}>
				<SearchField autoFocus={false} onChange={setQuery} placeholder={t("searchThreads")} value={query} />
			</div>
			<div className={styles.list} ref={list}>
				{project.kind === "none" ? <NotProject session={session} /> : null}
				{project.kind === "failed" ? <ErrorLine text={project.error} /> : null}
				{failed ? <ErrorLine text={t("needsFailed")} /> : null}
				{searching ? null : (
					<Artifacts folded={folds.get("artifacts") === true} onFold={() => fold("artifacts")} session={session} />
				)}
				{GROUPS.map((group) => {
					const threads = groups.get(group) ?? [];
					if (threads.length === 0) return null;
					const folded = folds.get(group) === true && !searching;
					const heading = t(HEADINGS[group], threads.length);
					return (
						<section aria-label={heading} className={styles.group} data-projects-group={group} key={group}>
							<Heading folded={folded} onFold={() => fold(group)}>
								{heading}
							</Heading>
							{folded
								? null
								: threads.map((thread) => (
										<ThreadRow
											asks={asks.get(session)?.get(thread.conversation) ?? NO_ASKS}
											isNew={isNew(thread)}
											key={thread.conversation}
											onFile={
												side === undefined
													? undefined
													: (output) => side.open(FilePane, output, { pending: true })
											}
											onOpen={onOpen}
											stops={agent.can.stop === undefined ? undefined : session}
											thread={thread}
											machine={nameOf(thread.machine)}
											url={(file, ctx) => pictureUrl(byMachine, file, ctx)}
										/>
									))}
						</section>
					);
				})}
				{!none ? null : searching ? <Text className={styles.empty}>{t("noMatch")}</Text> : <NoThreads />}
			</div>
		</>
	);
}

const HEADINGS = {
	needs: "groupNeeds",
	ready: "groupReady",
	waiting: "groupWaiting",
	failed: "groupFailed",
	working: "groupWorking",
	idle: "groupIdle",
	resolved: "groupResolved",
} as const satisfies Record<Group, string>;

// The transcript over its composer follows Pi Roam's subagent-pane.tsx and session-frame.tsx (MIT, © 2026 Earendil Inc.).
/** One thread: its name, Resolve or Reopen, and its conversation with a composer for those who may write. */
function ThreadView({
	session,
	conversation,
	agent,
	onBack,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly agent: Agent;
	readonly onBack: () => void;
}) {
	const { t } = useMessages(messages);
	const action = useAction(agent);
	const open = agent.data.subagents.rows.find((row) => row.conversation === conversation);
	const archived = agent.data.archivedSubagents.rows.find((row) => row.conversation === conversation);
	useSee(session, conversation, (open ?? archived)?.lastActivityAt);
	const archive = agent.can.archive;
	// Resolving stops a thread, so it is offered only once the thread rests.
	const offers = archive !== undefined && (archived !== undefined || (open !== undefined && open.run.kind !== "busy"));
	const feed = useHeld(AgentConversation, { session, conversation }, NO_READ);
	const writes = feed.kind === "ready" && feed.held.can.send !== undefined;
	const composer = useRef<SessionComposerHandle>(null);
	const quote = useCallback((quoted: Quote) => composer.current?.quote(quoted), []);
	const pickModel = useCallback(() => composer.current?.pickModel(), []);
	return (
		<div className={styles.panel} data-projects-thread-view={conversation}>
			<div className={styles.panelHead}>
				<IconButton aria-label={t("back")} density="compact" hierarchy="tertiary" onClick={onBack}>
					<ArrowBackIcon />
				</IconButton>
				<h2 className={styles.threadTitle}>{(open ?? archived)?.name ?? t("thread")}</h2>
				{offers ? (
					<Button
						data-projects-resolve=""
						density="compact"
						hierarchy="tertiary"
						onClick={() =>
							void action.run((ctx) =>
								archive.archiveAgent({ conversation, archived: archived === undefined }, ctx),
							)
						}
						pending={action.pending}
					>
						{t(archived === undefined ? "resolve" : "reopen")}
					</Button>
				) : null}
			</div>
			<ErrorLine text={action.error} />
			<AttachDrop to={composer}>
				<div className={styles.conversation}>
					<Transcript
						conversation={conversation}
						onPickModel={writes ? pickModel : undefined}
						onQuote={writes ? quote : undefined}
						session={session}
					/>
					{writes ? (
						<TranscriptDock>
							<SessionComposer conversation={conversation} ref={composer} session={session} />
						</TranscriptDock>
					) : null}
				</div>
			</AttachDrop>
		</div>
	);
}
