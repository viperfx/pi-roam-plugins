// Every finished run of a thread reaches the orchestrator once. Pi itself reports a run that took in a message of the
// orchestrator's, and no other: one a person's words started, the answer to the thread's question, news of its pull
// request, another thread. Those are reported here, as Pi does it: an input by the thread, which starts a turn of the
// orchestrator or joins the one under way. What came in is told just before it in a message of the plugin's own: a thread's
// report holds the thread's words alone, so none can say in it who wrote what.
//
// Who reports a run is decided from its own entries, which never change: one by the orchestrator among them makes it
// Pi's. The report is a Durable task's, whose last commit both ends the task and hands the report over: a restart before it
// brings the report later, and none brings it twice. A run that answered makes that task before it ends (`afterRun`).
// One that failed or was stopped asks no such hook, so its end makes it (`onRunEnd`), and what a crash cut off there is
// found as the session's worker starts again (`catchUp`).
//
// A run with words of both: Pi reports the answer alone, so what the others said is written into the orchestrator's
// conversation just before the answer stands (`onYield`), which starts no turn. It is read with Pi's report.
//
// The orchestrator's own stop is silent, as Pi's is: a person's is counted (`StopsDoc`), that one isn't.

import { agentTool, type Context, reportError, until, Workspace } from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, type InputAuthor, inputDraft } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	defineDoc,
	defineTask,
	type EntryId,
	type EntryRecord,
	GenerationTask,
	hook,
	hookTask,
	LiveDoc,
	type RunEnd,
	type SubmissionId,
	type TaskId,
	type TaskRuntime,
	ToolTask,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";
import type {
	HarnessEffects,
	KnownSettings,
	OpenHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { StopsDoc } from "@earendil-works/pi-roam/v1/worker/sessions";
import { HeardEntry } from "../../contract.ts";
import { projectsPlugin } from "../../plugin.ts";
import { answerWords, cameInto, heardIn, questionWords, quote, saidLines } from "./heard.ts";
import { PROJECTS } from "./told.ts";

/** The tool that asks a person something. */
const ASK = agentTool(Workspace.name, "ask");

/** How many of a thread's questions are remembered: the newest, as a report names the one that was answered. */
const QUESTIONS_KEPT = 20;

/** How many entries one read takes. */
const PAGE = 100;

/** What reporting remembers of a thread. */
const ThreadDoc = defineDoc<{
	/** Its newest run without an answer: the task that ended it, and its last entry, after which a next run begins. */
	failed?: { task: number; last: number };
	/** The last entry whose words went to the orchestrator beside a report of Pi's. */
	noted: number;
	/** Its questions by request, as a report names them, the oldest first. */
	questions: { request: string; text: string }[];
}>({
	kind: projectsPlugin.id("thread-reports"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ noted: 0, questions: [] }),
	checkpointWhen: () => true,
});

/** Whether the session's threads were looked at before: what failed until then was before this plugin reported it. */
const CaughtUpDoc = defineDoc<{ done: boolean }>({
	kind: projectsPlugin.id("reports-caught-up"),
	version: 1,
	scope: "session",
	initial: () => ({ done: false }),
	checkpointWhen: () => true,
});

type ReportInput = {
	readonly thread: ConversationId;
	readonly outcome: "answered" | "failed" | "stopped";
	readonly text: string;
	/** What came into the run (`cameInto`); none in a task of an earlier build, whose `text` has it. */
	readonly came?: string;
};
type NoteInput = { readonly thread: ConversationId; readonly upTo: EntryId; readonly said: string[] };
type Phase = { phase: "bring" };
/** A report's phase: what came in is told in a commit of its own, as one commit takes a single message. */
type ReportPhase = { phase: "tell" } | Phase;

/** What reporting reads of the worker. */
export type ReportSources = {
	readonly settings: Parameters<typeof until<SessionSettings | undefined | null>>[0] & {
		readonly value: SessionSettings | undefined | null;
	};
	readonly harness: { readonly value: OpenHarness | undefined };
};

/** The reports' tasks, hooks and catch-up for a part, made once for the plugin's life. */
export function threadReports({ settings, harness }: ReportSources) {
	const known = async (context: Context) =>
		(await until(settings, (now) => now?.known === true, context)) as KnownSettings;
	/** A thread's name, a resolved one's too; none for the orchestrator and for a branch of its conversation. */
	const nameOf = (now: KnownSettings, conversation: ConversationId) => {
		const key = conversationKey(conversation);
		return key === now.main ? undefined : now.conversations.get(key)?.name;
	};

	type Reporting = Runtime<ReportInput, ReportPhase>;
	/** Tells what came into the run, in the commit that moves the task on: a restart tells it no second time. */
	const tell = async ({ thread, came }: ReportInput, runtime: Reporting, context: Context) => {
		const now = await known(context);
		const main = await runtime.conversation(conversationId(now.main), context);
		await runtime.commit(async (tx) => {
			if (came !== undefined) await main?.admit(tx, told(thread, came, runtime.now()));
			return { status: "running", checkpoint: { phase: "bring" } };
		}, context);
	};
	/** Hands over the report, in the commit that ends the task. */
	const bring = async ({ thread, outcome, text }: ReportInput, runtime: Reporting, context: Context) => {
		const now = await known(context);
		const main = await runtime.conversation(conversationId(now.main), context);
		const author: InputAuthor = {
			kind: "subagent",
			conversation: conversationKey(thread),
			name: nameOf(now, thread) ?? "Thread",
			outcome,
		};
		await runtime.commit(async (tx) => {
			await main?.admit(tx, { ...inputDraft(author, text, []), whenBusy: "steer" });
			return DONE;
		}, context);
	};
	const Report = defineTask<ReportInput, ReportPhase, null>({
		name: projectsPlugin.id("thread-report"),
		version: 1,
		initial: () => ({ phase: "tell" }),
		phases: {
			tell: (task, runtime, context) => tell(task.input, runtime, context),
			bring: (task, runtime, context) => bring(task.input, runtime, context),
		},
		// A Stop just after the answer: the run finished all the same.
		abort: async (task, runtime, context) => {
			if (task.state.checkpoint.phase === "tell") await tell(task.input, runtime, context);
			await bring(task.input, runtime, context);
		},
	});

	/** Writes what others said in a run Pi reports into the orchestrator's conversation, each word once. */
	const note = async ({ thread, upTo, said }: NoteInput, runtime: Runtime<NoteInput>, context: Context) => {
		const now = await known(context);
		const main = await runtime.conversation(conversationId(now.main), context);
		const name = nameOf(now, thread) ?? "Thread";
		await runtime.commit(async (tx) => {
			const doc = await tx.doc(ThreadDoc, thread);
			if (doc.noted >= upTo || main === undefined) return DONE;
			const text = `Said in thread ${quote(name)} while it worked on what you gave it, in quotes (its report follows as its own message):\n${said.join("\n")}`;
			await main.admit(tx, told(thread, text, runtime.now()));
			doc.noted = upTo;
			return DONE;
		}, context);
	};
	const Note = defineTask<NoteInput, Phase, null>({
		name: projectsPlugin.id("thread-note"),
		version: 1,
		initial: () => ({ phase: "bring" }),
		phases: { bring: (task, runtime, context) => note(task.input, runtime, context) },
		abort: (task, runtime, context) => note(task.input, runtime, context),
	});

	/** Tells of a thread's run without an answer, once, in `tx`. */
	const unanswered = async (tx: Tx, thread: ConversationId, main: ConversationId, end: Unanswered) => {
		const doc = await tx.doc(ThreadDoc, thread);
		if (doc.failed?.task === end.task) return;
		const from = Math.max(end.first ?? end.last + 1, (doc.failed?.last ?? 0) + 1);
		const entries = await readEntries((cursor) =>
			tx.scanEntries({ conversationId: thread, ...range(from, end.last) }, PAGE, cursor),
		);
		const { orchestrator, said } = heardIn(entries, asked(doc));
		const byPerson = end.reason === "aborted" && (await stoppedByPerson(tx, thread, end));
		doc.failed = { task: end.task, last: end.last };
		const owned = { ownership: { kind: "conversation" }, conversationId: main, background: true } as const;
		if (orchestrator) {
			if (said.length > 0) await tx.createTask(Note, { thread, upTo: end.last, said: [saidLines(said)] }, owned);
			return;
		}
		// A continue that found nothing to go on with is nobody's news, nor is the orchestrator's own stop.
		if (end.reason === "nothing_to_answer" || (end.reason === "aborted" && !byPerson)) return;
		const stopped = end.reason === "aborted" || end.reason === "reset";
		const text = stopped
			? "Stopped before it answered."
			: `Failed: ${end.reason}.${end.detail === undefined ? "" : ` ${end.detail}`}`;
		const report: ReportInput = {
			thread,
			outcome: stopped ? "stopped" : "failed",
			text,
			came: cameInto(end.name, said, stopped),
		};
		await tx.createTask(Report, report, owned);
	};

	const runs = hook(GenerationTask, {
		onYield: async (_answer, api, context) => {
			const now = settings.value;
			const thread = api.conversationId;
			if (now?.known !== true || nameOf(now, thread) === undefined) return undefined;
			const first = (await api.snapshot(LiveDoc, thread, context))?.run?.first;
			if (first === undefined) return undefined;
			const doc = await api.snapshot(ThreadDoc, thread, context);
			const entries = await readEntries((cursor) =>
				api.entries(range(Math.max(first, (doc?.failed?.last ?? 0) + 1)), PAGE, cursor, context),
			);
			const upTo = entries.at(-1)?.id;
			if (upTo === undefined || !heardIn(entries, {}).orchestrator) return undefined;
			const fresh = entries.filter(({ id }) => id > (doc?.noted ?? 0));
			const { said } = heardIn(fresh, asked(doc));
			return said.length === 0
				? undefined
				: { kind: "tasks", tasks: [hookTask(Note, { thread, upTo, said: [saidLines(said)] })] };
		},
		afterRun: async (run, api, context) => {
			const thread = api.conversationId;
			const name = nameOf(await known(context), thread);
			if (name === undefined) return undefined;
			const doc = await api.snapshot(ThreadDoc, thread, context);
			const from = Math.max(run.first, (doc?.failed?.last ?? 0) + 1);
			const entries = await readEntries((cursor) => api.entries(range(from, run.last), PAGE, cursor, context));
			const { orchestrator, said } = heardIn(entries, asked(doc));
			if (orchestrator) return undefined;
			const text = answerWords(await api.entry(run.answer, context));
			const report: ReportInput = { thread, outcome: "answered", text, came: cameInto(name, said) };
			return { tasks: [hookTask(Report, report)] };
		},
		onRunEnd: async (end: RunEnd, api, context) => {
			if (end.kind !== "unanswered" || end.last === undefined) return;
			const { taskId: task, first, last, reason, detail } = end;
			const now = await known(context);
			const thread = api.conversationId;
			const name = nameOf(now, thread);
			if (name === undefined) return;
			await harness.value?.durable.commit(
				(tx) => unanswered(tx, thread, conversationId(now.main), { name, task, first, last, reason, detail }),
				context,
			);
		},
	});

	/** Keeps the words of a thread's questions: the answer comes with the request's id alone. */
	const questions = hook(ToolTask, {
		afterTool: async (call, result, api, context) => {
			const now = settings.value;
			const thread = api.conversationId;
			if (call.name !== ASK || now?.known !== true || nameOf(now, thread) === undefined) return undefined;
			// Casts: the tool checked its own arguments and answer; an error has none.
			const { question, why } = call.arguments as { readonly question?: string; readonly why?: string };
			const { request } = (result.structuredOutput ?? {}) as { readonly request?: string };
			if (question === undefined || request === undefined) return undefined;
			try {
				await harness.value?.durable.commit(async (tx) => {
					const doc = await tx.doc(ThreadDoc, thread);
					const kept = doc.questions.filter((one) => one.request !== request).slice(1 - QUESTIONS_KEPT);
					doc.questions = [...kept, { request, text: questionWords(question, why) }];
				}, context);
			} catch (error) {
				context.abortSignal?.throwIfAborted();
				// The report then only leaves out which question it was.
				reportError("projects: keeping a thread's question", error, context);
			}
			return undefined;
		},
	});

	/** Finds what a crash cut off between a run's end without an answer and its report, as the worker starts. */
	const catchUp = async (h: HarnessEffects, context: Context) => {
		const now = await known(context);
		const failures: { readonly thread: ConversationId; readonly end: Omit<Unanswered, "last"> }[] = [];
		for (const [key, { name }] of now.conversations) {
			if (name === undefined || key === now.main) continue;
			const thread = conversationId(key);
			const failure = (await h.snapshot(LiveDoc, thread, context))?.runFailure;
			if (failure === undefined) continue;
			const { taskId: task, first, reason, detail } = failure;
			if ((await h.snapshot(ThreadDoc, thread, context))?.failed?.task === task) continue;
			failures.push({ thread, end: { name, task, first, reason, detail } });
		}
		const before = (await h.snapshot(CaughtUpDoc, context))?.done === true;
		if (before && failures.length === 0) return;
		for (const { thread, end } of failures)
			await h.commit(async (tx) => {
				// Another run since: the failure is history, and its end told of it.
				if ((await tx.doc(LiveDoc, thread)).runFailure?.taskId !== end.task) return;
				const last = await tx.latestEntryId(thread);
				if (last === undefined) return;
				if (before) await unanswered(tx, thread, conversationId(now.main), { ...end, last });
				else (await tx.doc(ThreadDoc, thread)).failed = { task: end.task, last };
			}, context);
		await h.commit(async (tx) => {
			(await tx.doc(CaughtUpDoc)).done = true;
		}, context);
	};

	const effect = async (h: HarnessEffects, context: Context) => {
		try {
			await catchUp(h, context);
		} catch (error) {
			// The worker stops meanwhile: the next one looks.
			if (context.abortSignal?.aborted !== true) throw error;
		}
	};

	return { tasks: [Report, Note], hooks: [runs, questions], catchUp: effect };
}

/** `text` as a message of the plugin's that starts no turn: words with their sender, as the model reads every message. */
function told(thread: ConversationId, text: string, now: number) {
	const { content } = inputDraft(PROJECTS, text, []);
	return {
		type: "write",
		entry: {
			kind: HeardEntry.kind,
			data: { thread: conversationKey(thread) },
			model: [{ role: "user", content, timestamp: now }],
		},
	} as const;
}

type Runtime<I, S extends ReportPhase = Phase> = TaskRuntime<I, S, null, object>;

const DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** How a run ended without an answer. */
type Unanswered = {
	/** The thread's name. */
	readonly name: string;
	readonly task: TaskId;
	readonly first: EntryId | undefined;
	readonly last: EntryId;
	readonly reason: string;
	readonly detail: string | undefined;
};

/** Whether the Stop that ended the run was a person's, which Pi counts with the run it stopped. */
async function stoppedByPerson(tx: Tx, thread: ConversationId, { task, first, last }: Unanswered): Promise<boolean> {
	const { run } = await tx.doc(StopsDoc, thread);
	if (run === undefined) return false;
	if (run.kind === "task") return run.id === task;
	const failure = (await tx.doc(LiveDoc, thread)).runFailure;
	if (failure?.taskId === task) return failure.inputs[0] === (run.id as SubmissionId);
	// The next run began meanwhile: by where the stopped run's first message stands.
	const entry = (await tx.submission(run.id))?.entry;
	return entry !== undefined && entry >= (first ?? last) && entry <= last;
}

/** A thread's questions as the reader of entries takes them. */
function asked(
	doc: { readonly questions: readonly { readonly request: string; readonly text: string }[] } | undefined,
) {
	return Object.fromEntries((doc?.questions ?? []).map(({ request, text }) => [request, text]));
}

/** Entries `from` to `to`, the oldest first. */
function range(from: number, to?: number) {
	// Casts: an entry's id is its number.
	return {
		minEntryId: from as EntryId,
		...(to === undefined ? {} : { maxEntryId: to as EntryId }),
		order: "ascending",
	} as const;
}

type Page = Awaited<ReturnType<Tx["scanEntries"]>>;

/** All entries that `read` pages through. */
async function readEntries(read: (cursor: Page["next"]) => Promise<Page>): Promise<EntryRecord[]> {
	const entries: EntryRecord[] = [];
	for (let cursor: Page["next"]; ; ) {
		const page = await read(cursor);
		entries.push(...page.items);
		if (page.next === undefined) return entries;
		cursor = page.next;
	}
}
