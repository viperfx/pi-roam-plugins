// The lines that say in a project's conversation where work went to a thread and where a thread's report came in, and
// what puts them there. Pi draws a start as a card, a message to a subagent as words in the run's line, and a report as
// a message under its sender's name. Every session that is no project keeps those: Pi's own part is found first, then
// wrapped.
//
// Threads a script starts or writes to together are one line: Pi draws each call of a script by itself, so the script's
// own card draws the line, from its list of calls, and the calls' rows are folded away. The line comes as the script ends.
//
// `ToolCards` has no way to say that a card replaces another: the first by plugin name wins, and Pi notes the second in
// the browser's console, once a page.

import { Message } from "@earendil-works/elanor-react";
import {
	agentTool,
	contribute,
	type FacetHost,
	type FacetSelf,
	MyMarks,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type SessionId,
	type TableItem,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import {
	ChatBubbleIcon,
	Components,
	componentOf,
	pageHold,
	useAction,
	useHeld,
	useMessages,
	useRegistry,
	useSelection,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import type { ComponentEntry } from "@earendil-works/pi-roam/v1/web/kit";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { SubagentsBar } from "@earendil-works/pi-roam/v1/web/subagents";
import {
	SenderLine,
	type SenderLineProps,
	type ToolCall,
	type ToolCard,
	type ToolCardEntry,
	ToolCards,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ComponentType, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Projects } from "../../contract.ts";
import { messages } from "../../messages.ts";
import { projectsPlugin } from "../../plugin.ts";
import { listedChange } from "../shared/project-hold.ts";
import { isKnownProject, setKnownProjects, takeExpected, useKnownProjects } from "./known-projects.ts";
import { isScripts, type NamedThread, threadNamed, threadStarted, threadsOf } from "./thread-calls.ts";
import styles from "./thread-lines.module.css";
import { ThreadLink, ThreadsLink } from "./thread-link.tsx";
import { WorkingThreads } from "./working-threads.tsx";

const SPAWN = agentTool(SubagentToolsKind.name, "spawn");
const SEND = agentTool(SubagentToolsKind.name, "send");
/** Code mode's tool: Pi exports its name to workers only. */
const SCRIPT = "codemode";

/** Puts the lines into every project's conversation of the page. */
export function threadLines(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	let giveCards = (_cards: readonly ToolCardEntry[]) => {};
	let giveParts = (_parts: readonly ComponentEntry[]) => {};
	contribute(host, projectsPlugin.id("thread-lines"), (object) => {
		const cards = object.writable<readonly ToolCardEntry[]>([]);
		const parts = object.writable<readonly ComponentEntry[]>([]);
		object.contribute(ToolCards, cards);
		object.contribute(Components, parts);
		giveCards = (now) => cards.set(now);
		giveParts = (now) => parts.set(now);
	});
	pageHold(self, function ThreadLinesHold() {
		const pi = useWorkspace(PI_WORKSPACE, INFO);
		useWrappedCards(giveCards);
		useWrappedParts(giveParts);
		return pi.kind === "ready" ? <KnowProjects under={pi.held.data.info.workspace} /> : null;
	});
}

const INFO = ["info"] as const;
const NO_READ = [] as const;

/** Keeps which sessions are projects: every project the person sees, wherever it is. */
function KnowProjects({ under }: { readonly under: WorkspaceId }) {
	const projects = useSelection(Projects, { workspace: under });
	const { overlap } = useAction();
	const ready = projects.kind === "ready" ? projects : undefined;
	const held = useHeld(MyMarks, {}, NO_READ);
	const marks = held.kind === "ready" ? held.held.plain : undefined;
	useEffect(() => {
		if (ready === undefined) return;
		const sessions = ready.rows.map(({ parent }) => parent);
		setKnownProjects(new Set(sessions));
		if (marks !== undefined)
			for (const session of takeExpected(sessions))
				void overlap((ctx) => marks.set(listedChange(session as WorkspaceId, true), ctx));
		if (ready.moreAfter) void overlap((ctx) => ready.more(ctx));
	}, [ready, marks, overlap]);
	return null;
}

/** What this plugin gave: what is found at a place and isn't here is another plugin's. */
const own = new WeakSet<object>();

function given<T extends object>(entries: readonly T[]): readonly T[] {
	for (const entry of entries) own.add(entry);
	return entries;
}

/** What another plugin has at `item`'s place, kept once this plugin's own takes it. */
function useTheirs<T extends object>(item: TableItem<T> | undefined): T | undefined {
	const [kept, setKept] = useState<{ readonly value: T }>();
	const theirs = item === undefined || own.has(item.value) ? kept?.value : item.value;
	if (theirs !== undefined && theirs !== kept?.value) setKept({ value: theirs });
	return theirs;
}

/** Gives Pi's cards of the two calls that hand work to a thread, and of a script making them, drawn as lines in projects. */
function useWrappedCards(give: (cards: readonly ToolCardEntry[]) => void): void {
	const table = useRegistry(ToolCards);
	const spawn = useTheirs(table?.get(SPAWN));
	const send = useTheirs(table?.get(SEND));
	const script = useTheirs(table?.get(SCRIPT));
	const projects = useKnownProjects();
	// biome-ignore lint/correctness/useExhaustiveDependencies: another set of projects asks the transcripts to place each call's line anew, which they do for new cards.
	useEffect(() => {
		// The calls leave their lines to the script's card: only once there is one to draw them.
		if (script === undefined) return;
		give(
			given([
				{ tool: SCRIPT, card: scriptCard(script.card) },
				...(spawn === undefined ? [] : [{ tool: SPAWN, card: startCard(spawn.card) }]),
				...(send === undefined ? [] : [{ tool: SEND, card: messageCard(send.card) }]),
			]),
		);
	}, [spawn, send, script, projects, give]);
}

/** Gives Pi's sender line and its line of subagents above the composer, in projects this plugin's. */
function useWrappedParts(give: (parts: readonly ComponentEntry[]) => void): void {
	const table = useRegistry(Components);
	const sender = useTheirs(table?.get(SenderLine.name));
	const bar = useTheirs(table?.get(SubagentsBar.name));
	useEffect(() => {
		// The registry keeps each part under its token's name, with its token's props.
		const Sender = sender?.component as ComponentType<SenderLineProps> | undefined;
		const Bar = bar?.component as ComponentType<{ readonly session: SessionId }> | undefined;
		give(
			given([
				...(Sender === undefined
					? []
					: [
							componentOf(SenderLine, (props: SenderLineProps) => <Sent {...props} BuiltIn={Sender} />, {
								replaces: true,
							}),
						]),
				...(Bar === undefined
					? []
					: [
							componentOf(
								SubagentsBar,
								(props: { readonly session: SessionId }) => <WorkingThreads {...props} BuiltIn={Bar} />,
								{ replaces: true },
							),
						]),
			]),
		);
	}, [sender, bar, give]);
}

/** A script's card: in a project also a line in its place, of the threads it gave work to. */
function scriptCard(card: ToolCard): ToolCard {
	const Theirs = card.result;
	const threads = (call: ToolCall) => (isKnownProject(call.session) ? threadsOf(call.calls, TOOLS) : []);
	const hasTheirs = (call: ToolCall) => Theirs !== undefined && (card.hasResult?.(call) ?? true);
	return {
		...card,
		hasResult: (call) => threads(call).length > 0 || hasTheirs(call),
		result: function Handed({ call, inline }) {
			const handed = threads(call);
			return (
				<>
					{handed.length === 0 ? null : <CallLine session={call.session} threads={handed} />}
					{Theirs !== undefined && hasTheirs(call) ? <Theirs call={call} inline={inline} /> : null}
				</>
			);
		},
	};
}

const TOOLS = { spawn: SPAWN, send: SEND };

/** A start's card: in a project the line of the thread it started, or nothing where a script did (its card has it). */
function startCard(card: ToolCard): ToolCard {
	const Item = card.item;
	return {
		...card,
		item: function Started({ call }) {
			const name = threadNamed(call, "name");
			if (!useKnownProjects().has(call.session) || name === undefined)
				return Item === undefined ? null : <Item call={call} />;
			// Its row goes with it (the style sheet's).
			if (isScripts(call)) return <span className={styles.folded} hidden />;
			return <CallLine session={call.session} threads={[{ name, conversation: threadStarted(call) }]} />;
		},
	};
}

/** A message's card: in a project also a line in its place, of the thread it went to; a script's is in its card's. */
function messageCard(card: ToolCard): ToolCard {
	return {
		...card,
		hasResult: (call) =>
			call.status === "done" &&
			!isScripts(call) &&
			isKnownProject(call.session) &&
			threadNamed(call, "to") !== undefined,
		result: function Messaged({ call }) {
			const name = threadNamed(call, "to");
			return name === undefined ? null : (
				<CallLine session={call.session} threads={[{ name, conversation: undefined }]} />
			);
		},
	};
}

const THREADS = ["subagents", "archivedSubagents"] as const;

/**
 * The names a line of several threads says after their number: both of two, which then leaves nothing out; of more only
 * the first, enough to know the group again.
 */
const namesSaid = (names: readonly string[]) => (names.length === 2 ? names.join(", ") : `${names[0]}, …`);

/**
 * The line of the threads that calls gave work to: one by its name, more as their number and the first names. Each is the
 * thread its call kept, else the one that has its name, an open one first.
 */
function CallLine({ session, threads }: { readonly session: SessionId; readonly threads: readonly NamedThread[] }) {
	const { t } = useMessages(messages);
	const agent = useSessionAgent(session, THREADS);
	const { subagents, archivedSubagents } =
		agent.kind === "ready" ? agent.held.data : { subagents: undefined, archivedSubagents: undefined };
	const rows = [...(subagents?.rows ?? []), ...(archivedSubagents?.rows ?? [])];
	const known = threads.map(({ name, conversation }) => ({
		name,
		conversation: conversation ?? rows.find((row) => row.name === name)?.conversation,
	}));
	const [first] = known;
	if (first === undefined) return null;
	if (known.length === 1) return <Line {...first} label={t("handedThread", first.name)} session={session} />;
	const names = known.map(({ name }) => name);
	return (
		<span className={styles.line} data-projects-lines={known.length}>
			<ThreadsLink
				className={styles.link}
				label={t("handedThreads", known.length, names.join(", "))}
				session={session}
				threads={known}
			>
				<ChatBubbleIcon />
				<span className={styles.count}>{t("threadCount", known.length)}</span>
				<span className={styles.name}>· {namesSaid(names)}</span>
			</ThreadsLink>
		</span>
	);
}

/**
 * Who sent a message: a thread's report in a project as the thread's line, which stands for the whole message (its text
 * is the end of the thread, one press away); any other as Pi draws it. A sender line isn't told its session, so that is
 * read from the view around it.
 */
function Sent({ sender, BuiltIn }: SenderLineProps & { readonly BuiltIn: ComponentType<SenderLineProps> }) {
	const { t } = useMessages(messages);
	const projects = useKnownProjects();
	const anchor = useRef<HTMLSpanElement>(null);
	const [session, setSession] = useState<SessionId | null>();
	useLayoutEffect(() => {
		// The coding app marks a session's view with its id.
		const view = anchor.current?.closest<HTMLElement>("[data-coding-session]");
		setSession((view?.dataset.codingSession as SessionId | undefined) ?? null);
	}, []);
	if (sender.kind !== "subagent" || sender.outcome === undefined || session === null)
		return <BuiltIn sender={sender} />;
	if (session === undefined) return <span hidden ref={anchor} />;
	if (!projects.has(session)) return <BuiltIn sender={sender} />;
	const { name, conversation, outcome } = sender;
	const came = outcome === "answered" ? "" : t(outcome === "failed" ? "outcomeFailed" : "outcomeStopped");
	return (
		<Message.Sender className={styles.report} data-projects-report={outcome}>
			<Line
				came={came}
				conversation={conversation}
				label={t("threadReported", `${name}${came}`)}
				name={name}
				session={session}
			/>
		</Message.Sender>
	);
}

/** A thread's line in the conversation. */
function Line({
	session,
	conversation,
	name,
	label,
	came = "",
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey | undefined;
	readonly name: string;
	readonly label: string;
	/** How it came to report, where that isn't its answer. */
	readonly came?: string;
}) {
	return (
		<span className={styles.line} data-projects-line={name}>
			<ThreadLink className={styles.link} conversation={conversation} label={label} session={session}>
				<ChatBubbleIcon />
				<span className={styles.name}>{name}</span>
				{came === "" ? null : <span className={styles.came}>{came}</span>}
			</ThreadLink>
		</span>
	);
}
