// What each agent of a project was told of it, and how it hears what changed since.
//
// A provider keeps a conversation in its prompt cache only up to the first byte that differs from the request before.
// For most models Pi puts the whole system prompt first (pi-ai's `collapseSystemMessages`), so a section that changes
// makes the provider read everything after it again, in every conversation of the project. So the project's section stays,
// byte for byte, as an agent first got it, and what changed is told at the end of its conversation, with only what is new.
// That is also cheaper where Pi can send a changed section in place (Anthropic's newest models): it would
// send all of it again.
//
// The section is written anew where the conversation starts anew: at its first request, and after a compaction or a
// handoff, when the provider has to read it all again anyway. It then has everything, and the news that a compaction kept
// is taken out, as it is older than what now stands above it.
//
// An agent is told right before its next request, never woken for it: many changes while it rests are told at once. The
// news begins with a mark that only the agent's own prompt names, as a tool's result may hold any text. It
// stands ahead of the newest entry, which no request had yet: a person's words, or a tool's result. A small model
// answers what it reads last, so news after a question took the question's place.

import { createHash, randomBytes } from "node:crypto";
import { type Context, reportError } from "@earendil-works/pi-roam/v1";
import { type InputAuthor, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import {
	type ContextView,
	type ConversationId,
	defineDoc,
	type Message,
	SystemEntry,
} from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, shownText } from "@earendil-works/pi-roam/v1/worker/harness";
import { ChangesEntry } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { changesText } from "./changes.ts";
import { newsMark, type ProjectContext, type Role } from "./prompt.ts";

/** The section's key in the system prompt. */
export const PROJECT_SECTION = "project";

/** Who tells of what changed. */
export const PROJECTS: InputAuthor = { kind: "plugin", plugin: projectsPlugin.name, name: "Projects" };

/** What an agent was told; none before its first request. */
type Told = {
	/** The section it has, and what in it never changes with the project: another version of this plugin may say other. */
	section: string;
	fixed: string;
	/** What its news begins with (`newsMark`), as the section says. */
	mark: string;
	/** How the project stood when it was last told. */
	project: ToldProject;
	/** The last news since the section, which a branch from an earlier place doesn't have. */
	last?: number;
};

type ToldProject = {
	instructions: string;
	memory: string;
	places: { name: string; at: string; threads: number }[];
	own?: string;
	vm: boolean;
	pins: { id: string; words: string }[];
	files: { id: string; words: string }[];
};

const ToldDoc = defineDoc<{ told?: Told }>({
	kind: projectsPlugin.id("told"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "current",
	initial: () => ({}),
	checkpointWhen: () => true,
});

/** An agent's request: whose it is, and the sections it has. */
export type Asking = { readonly conversationId: ConversationId; readonly shown: Readonly<Record<string, string>> };

/** The project's section for a request; `write` writes it for a project as it stands and the mark of its news. */
export async function toldSection(
	harness: OpenHarness | undefined,
	{ conversationId, shown }: Asking,
	role: Role,
	project: ProjectContext,
	write: (project: ProjectContext, mark: string) => string,
	context: Context,
): Promise<string> {
	const has = shownText(shown, PROJECT_SECTION);
	try {
		const conversation = await harness?.durable.conversation(conversationId, context);
		if (harness === undefined || conversation === undefined) return has ?? write(project, newMark());
		const view = await conversation.context(context);
		const { told } = (await harness.durable.snapshot(ToldDoc, conversationId, context)) ?? {};
		const fixed = (mark: string) => hash(write(NOTHING, mark));
		if (has !== undefined && told !== undefined && told.fixed === fixed(told.mark) && holds(told, has, view)) {
			const text = changesText(role, contextOf(told.project), project);
			// The run answers this one: a user's message or a tool's result.
			const at = view.contributions.findLastIndex((messages) => messages.some(({ role }) => role !== "system"));
			const newest = view.entries[at];
			if (text !== undefined && newest !== undefined) {
				const messages = withNews(view.contributions[at]!, told.mark, text);
				await harness.durable.commit(async (tx) => {
					const { id } = await tx.appendEntry(ChangesEntry, conversationId, {
						data: { before: newest.id },
						model: NO_WORDS,
						edits: [{ target: newest.id, action: "replace", messages }],
					});
					(await tx.doc(ToldDoc, conversationId)).told = { ...told, project: kept(project), last: id };
				}, context);
			}
			return has;
		}
		const mark = newMark();
		const section = write(project, mark);
		const old = told === undefined ? [] : newsIn(view, told.mark);
		await harness.durable.commit(async (tx) => {
			if (old.length > 0)
				await tx.appendEntry(ChangesEntry, conversationId, {
					data: {},
					model: NO_WORDS,
					edits: old.map(({ before, messages }) => ({
						target: before,
						action: "replace",
						messages: withoutNews(messages, told!.mark),
					})),
				});
			(await tx.doc(ToldDoc, conversationId)).told = {
				section: hash(section),
				fixed: fixed(mark),
				mark,
				project: kept(project),
			};
		}, context);
		return section;
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		// It is told at its next request.
		reportError("projects: telling an agent what changed", error, context);
		return has ?? write(project, newMark());
	}
}

/** An entry that only edits others has no words. Left out, Pi 1.12 can't send the entry on to a page that follows along. */
const NO_WORDS: Message[] = [];

const newMark = () => randomBytes(6).toString("hex");

/** Whether the agent still has all it was told: the section `has`, and all news since. */
function holds(told: Told, has: string, view: ContextView): boolean {
	const { head, entries } = view;
	// Pi writes the whole prompt again at the first request after a compaction or a handoff.
	if (head !== undefined && !entries.some((entry) => entry.id > head.id && SystemEntry.is(entry))) return false;
	return told.section === hash(has) && newsIn(view, told.mark).at(-1)?.id === told.last;
}

/** The news the model still reads, each with the entry it stands ahead of and that one's messages as they are now. */
function newsIn({ entries, contributions }: ContextView, mark: string) {
	const at = new Map(entries.map(({ id }, index) => [id as number, index]));
	return entries.flatMap((entry) => {
		if (!ChangesEntry.is(entry)) return [];
		const index = at.get(entry.data?.before ?? -1);
		const messages = index === undefined ? [] : contributions[index]!;
		return messages.some((message) => isNews(message, mark))
			? [{ id: entry.id, before: entries[index!]!.id, messages }]
			: [];
	});
}

/**
 * `messages` with news ahead: as a message of its own, but inside a tool's result, which must follow its call. Behind news
 * that stands there already, as when a request failed and the project changed before the next try: the last read holds.
 */
function withNews(messages: readonly Message[], mark: string, text: string): Message[] {
	const said = `${newsMark(mark)} ${text}`;
	const [first, ...rest] = messages;
	if (first?.role === "toolResult") {
		const { news, result } = partsOf(first.content, mark);
		const parts = [...news, { type: "text", text: said } as const, { type: "text", text: RESULT } as const];
		return [{ ...first, content: [...parts, ...result] }, ...rest];
	}
	const { content } = inputDraft(PROJECTS, said, []);
	const own = messages.findIndex((message) => !isNews(message, mark));
	const old = own === -1 ? messages.length : own;
	return [...messages.slice(0, old), { role: "user", content, timestamp: Date.now() }, ...messages.slice(old)];
}

/** What parts the news from the result after it. */
const RESULT = "That was from Projects. The tool's own result:";

/** The news ahead of a tool's result, and the result itself. */
function partsOf<P extends { readonly type: string; readonly text?: string }>(content: readonly P[], mark: string) {
	const own = content.findIndex((part) => !isNewsPart(part, mark));
	const count = own === -1 ? content.length : own;
	const rest = content.slice(count);
	return { news: content.slice(0, count), result: count > 0 && rest[0]?.text === RESULT ? rest.slice(1) : rest };
}

const isNewsPart = (part: { readonly type: string; readonly text?: string }, mark: string) =>
	part.text?.startsWith(newsMark(mark)) === true;

function isNews(message: Message, mark: string): boolean {
	return (
		(message.role === "user" || message.role === "toolResult") &&
		typeof message.content !== "string" &&
		message.content.slice(0, 2).some((part) => isNewsPart(part, mark))
	);
}

function withoutNews(messages: readonly Message[], mark: string): Message[] {
	return messages.flatMap((message) => {
		if (!isNews(message, mark)) return [message];
		if (message.role !== "toolResult") return [];
		return [{ ...message, content: partsOf(message.content, mark).result }];
	});
}

const NOTHING: ProjectContext = {
	instructions: "",
	memory: "",
	places: [],
	own: undefined,
	vm: false,
	pins: [],
	files: [],
};

/** `project` as it is stored. */
function kept({ instructions, memory, places, own, vm, pins, files }: ProjectContext): ToldProject {
	return {
		instructions,
		memory,
		places: places.map((place) => ({ ...place })),
		...(own === undefined ? {} : { own }),
		vm,
		pins: pins.map((pin) => ({ ...pin })),
		files: files.map((file) => ({ ...file })),
	};
}

const contextOf = ({ own, ...project }: ToldProject): ProjectContext => ({ ...project, own });

function hash(text: string): string {
	return createHash("sha256").update(text).digest("base64url");
}
