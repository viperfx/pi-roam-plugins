// A project's session on a real server with real workers and scripted models, without a page: what tests of the threads'
// runs need of it.
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type KindName,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
	type RequestView,
	sessionOf,
	type ThingId,
	ThingsList,
	until,
	uuidv7,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machines } from "@earendil-works/pi-roam/v1/environments";
import { type ConversationKey, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import type { Message } from "@earendil-works/pi-roam/v1/worker";
import { HeardEntry, type ProjectId, ProjectKind } from "../contract.ts";
import { MODELS, modelsByTask, REQUESTS } from "./models-by-task.ts";
import { pluginCopy } from "./plugin-copy.ts";

/** What a conversation took in: whose words, and what they are. */
export type Came = {
	readonly from: string;
	readonly name: string;
	readonly outcome?: string;
	readonly text: string;
	/** What the plugin told before a report: what came into that run. */
	readonly came?: string;
};

export type World = Awaited<ReturnType<typeof openWorld>>;

type ProjectRef = Awaited<ReturnType<typeof projectAt>>;
const projectAt = (ctx: Ctx<PiRoamPrincipal>, workspace: WorkspaceId, thing: ProjectId) =>
	ctx.get(ProjectKind.contract, { workspace, thing });

/** A server with this plugin and the scripted models; `open` starts it otherwise, as a page's. */
export async function openWorld(
	open: (plugins: readonly string[]) => Promise<TestServer> = (plugins) => testServer({ plugins }, context),
) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pi-projects-world-")));
	const copy = await pluginCopy();
	let t: TestServer = await open([copy.dir, await modelsByTask(join(base, "models"))]);
	const person: PagePerson = await machineOwner(t, context);
	const as = async <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
		(await t.client(person, context)).root(fn, context);
	const asServer = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> => t.host.root(fn, context);

	let pi: WorkspaceId;
	let workspace: WorkspaceId;
	const session = () => sessionOf(workspace);
	const agentOf = async (ctx: Ctx<PiRoamPrincipal>) => {
		const things = await ctx.get(ThingsList, { workspace, kind: AgentKind.name, from: "" });
		const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the agent", ctx));
		return ctx.get(AgentKind.contract, { workspace, thing: idOf(AgentKind, rows[0]!)! });
	};
	const mainOf = async (ctx: Ctx<PiRoamPrincipal>) =>
		(await until((await agentOf(ctx)).main!, (key) => key !== null, within("the main conversation", ctx)))!;

	const world = {
		base,
		dir: copy.dir,
		/** Where the page shows the session. */
		get path() {
			return `/w/${pi}/${workspace}?app=pi.coding.app`;
		},
		/** The person's name, as reports say it. */
		person: person.name,
		get errors() {
			return t.errors;
		},
		as,
		asServer,
		/** Code of a conversation's script: `until(sign)` holds it until `go(sign)`. */
		code: (body: string) =>
			callAnswer("codemode", {
				code: `const until = (sign) => tools.bash({ command: "while [ ! -e ${base}/" + sign + " ]; do sleep 0.05; done" });
const spawn = (name, task) => tools.pi__subagents__tools__spawn({ name, task });
const send = (to, message) => tools.pi__subagents__tools__send({ to, message });
const ask = (question, choices) => tools.pi__things__workspace__ask({ question, ...(choices ? { choices } : {}) });
const sign = (name) => tools.bash({ command: "touch ${base}/" + name });
${body}`,
			}),
		go: (sign: string) => writeFile(join(base, sign), ""),
		/** Waits until a script gave its sign (`sign`). */
		signed: async (sign: string) => {
			while (!existsSync(join(base, sign))) await new Promise((done) => setTimeout(done, 50));
		},
		/** A session whose models answer by `scripts`; `project`: its thing, unless left out. */
		start: async (
			scripts: Readonly<Record<string, readonly string[]>>,
			options: { readonly plain?: boolean } = {},
		) => {
			workspace = await as(async (ctx) => {
				const top = await ctx.get(Workspace, { workspace: PI_WORKSPACE });
				pi = top.info.value.workspace;
				const provider = await top.makeThing!(
					{ kind: `${MODELS}.faux` as KindName, name: "Faux", input: { script: [JSON.stringify(scripts)] } },
					ctx,
				);
				const model = { provider: provider.thing, model: ids.model("faux-1"), thinking: "off" } as const;
				const made = await top.makeWorkspace!(
					{ kind: SessionWorkspace.name, name: "Films", input: { model } } as never,
					ctx,
				);
				return (made as { workspace: WorkspaceId }).workspace;
			});
			if (options.plain !== true) await world.makeProject();
		},
		makeProject: () =>
			as(async (ctx) => {
				const here = await ctx.get(Workspace, { workspace });
				return (await here.makeThing!({ kind: ProjectKind.name, name: "Films", input: {} }, ctx)).thing;
			}),
		/** The session's project. */
		project: async (ctx: Ctx<PiRoamPrincipal>) => {
			const list = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
			const { rows } = await until(list.list, (now) => now.rows.length > 0, within("the project", ctx));
			return ctx.get(ProjectKind.contract, { workspace, thing: idOf(ProjectKind, rows[0]!)! });
		},
		/** The project, as the person has it. */
		withProject: <T>(work: (project: ProjectRef, ctx: Ctx<PiRoamPrincipal>) => Promise<T>): Promise<T> =>
			as(async (ctx) => {
				const things = await ctx.get(ThingsList, { workspace, kind: ProjectKind.name, from: "" });
				const { rows } = await until(things.list, (list) => list.rows.length > 0, within("the project", ctx));
				return work(await projectAt(ctx, workspace, idOf(ProjectKind, rows[0]!)!), ctx);
			}),
		/** The machine this runs on. */
		here: () =>
			as(async (ctx) => {
				const { machines } = await ctx.get(Machines, { workspace: pi });
				return (await until(machines, (all) => all.rows.length > 0, within("the machine", ctx))).rows[0]!.machine;
			}),
		/** Ticks the machine this runs on for the project's threads. */
		tickHere: () =>
			world.withProject(async (project, ctx) => {
				const { machines } = await ctx.get(Machines, { workspace: pi });
				const { rows } = await until(machines, (all) => all.rows.length > 0, within("the machine", ctx));
				const { machine, name } = rows[0]!;
				await project.setPlace!({ machine, place: { machine, name, folder: base as never, vms: false } }, ctx);
			}),
		/** Every request a conversation sent so far, by its script's key, as the model got it. */
		requests: async (key: string): Promise<readonly (readonly Message[])[]> =>
			(await readFile(join(base, "models", REQUESTS), "utf8"))
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line) as { readonly key: string; readonly messages: readonly Message[] })
				.flatMap((request) => (request.key === key ? [request.messages] : [])),
		removeThing: (thing: ThingId) =>
			as(async (ctx) => {
				await (await ctx.get(Workspace, { workspace })).removeThing!({ thing }, ctx);
			}),
		/** The person writes to a thread, or to the orchestrator. */
		write: async (text: string, thread?: string, whenBusy: "steer" | "followUp" = "steer") => {
			const conversation = thread === undefined ? undefined : await world.thread(thread);
			await as(async (ctx) => {
				const feed = await ctx.get(AgentConversation, {
					session: session(),
					conversation: conversation ?? (await mainOf(ctx)),
				});
				await withTicks(feed, "send")!.submit({ parts: [text], whenBusy, requestId: uuidv7() }, ctx);
			});
		},
		/** Pull request news, as the server's watch brings it. */
		news: async (thread: string, text: string, id: string) => {
			const conversation = await world.thread(thread);
			await asServer(async (ctx) => {
				await (await ctx.get(SessionControl, { session: session() })).send(
					{
						conversation,
						text,
						author: { kind: "plugin", plugin: "benv.projects" as never, name: "Projects" },
						requestId: id,
						whenBusy: "followUp",
					},
					ctx,
				);
			});
		},
		/** Registers a thread its worker never tells of. */
		unheard: (name: string) =>
			asServer(async (ctx) => {
				const add = withTicks(await agentOf(ctx), "spawn")!;
				await add.addAgent({ conversation: "99999" as ConversationKey, name } as never, ctx);
			}),
		/** The person's Stop of a thread. */
		stop: async (thread: string) => {
			const conversation = await world.thread(thread);
			await as(async (ctx) => {
				const feed = await ctx.get(AgentConversation, { session: session(), conversation });
				await withTicks(feed, "stop")!.abort(ctx);
			});
		},
		archive: async (thread: string, archived: boolean) => {
			const conversation = await world.thread(thread);
			await as(async (ctx) => {
				await withTicks(await agentOf(ctx), "archive")!.archiveAgent({ conversation, archived }, ctx);
			});
		},
		/** A thread's conversation, once it is there. */
		thread: (name: string): Promise<ConversationKey> =>
			as(async (ctx) => {
				const agent = await agentOf(ctx);
				const has = (list: { readonly rows: readonly { readonly name: string }[] } | undefined) =>
					list?.rows.some((row) => row.name === name) === true;
				const archived = await until(agent.archivedSubagents!, (list) => list !== undefined, ctx);
				const { rows } = has(archived)
					? archived
					: await until(agent.subagents!, has, within(`thread ${name}`, ctx));
				return rows.find((row) => row.name === name)!.conversation;
			}),
		/** Waits until a thread rests, after `answers` answers. */
		rests: async (thread: string, answers: number) => {
			const conversation = await world.thread(thread);
			await world.view(conversation, (view) => !isBusy(view) && finals(view).length >= answers, `${thread} to rest`);
		},
		/** Waits until the conversation (none: the orchestrator's) shows what `done` wants. */
		view: (conversation: ConversationKey | undefined, done: (view: ConversationView) => boolean, what: string) =>
			as(async (ctx) => {
				const feed = await ctx.get(AgentConversation, {
					session: session(),
					conversation: conversation ?? (await mainOf(ctx)),
				});
				const view = await until(
					withTicks(feed, "read")!.view,
					(now) => now !== null && done(now as ConversationView),
					within(what, ctx),
				);
				return view as ConversationView;
			}),
		/** What the orchestrator took in from threads, once there are `count` reports and it rests; and stays at that. */
		reports: async (count: number): Promise<readonly Came[]> => {
			const from = (view: ConversationView) => cameIn(view).filter(({ from }) => from === "subagent");
			const settled = (view: ConversationView) => from(view).length >= count && !isBusy(view);
			await world.view(undefined, settled, `${count} reports`);
			await new Promise((done) => setTimeout(done, 700));
			return from(await world.view(undefined, settled, `${count} reports`));
		},
		/** Writes to the orchestrator until it gave `count` answers: a report may join the run before it or make its own. */
		upTo: async (count: number) => {
			for (;;) {
				const view = await world.view(undefined, (now) => !isBusy(now), "the orchestrator to rest");
				const said = finals(view).length;
				if (said >= count) return;
				await world.write("And?");
				await world.view(undefined, (now) => !isBusy(now) && finals(now).length > said, "its answer");
			}
		},
		/** Everything the orchestrator took in, in order: words with their sender, and `heard` beside a report. */
		all: async () => cameIn(await world.view(undefined, () => true, "the conversation")),
		/** The open questions the person may answer. */
		asked: (count: number): Promise<readonly RequestView[]> =>
			as(async (ctx) => {
				const inbox = await ctx.get(RequestInbox, {});
				const watching = await inbox.revision.watch(ctx);
				try {
					for (;;) {
						const revision = inbox.revision.value;
						const { rows } = await inbox.actionablePage({ limit: 10 }, ctx);
						if (rows.length >= count) return rows;
						await until(inbox.revision, (now) => now !== revision, within(`${count} questions`, ctx));
					}
				} finally {
					await watching.stop();
				}
			}),
		answer: ({ request }: RequestView, text: string) =>
			as(async (ctx) => {
				await (await ctx.get(Request, { request })).answer!({ answer: { text } }, ctx);
			}),
		decline: ({ request }: RequestView) =>
			as(async (ctx) => {
				await (await ctx.get(Request, { request })).decline!({}, ctx);
			}),
		restart: async () => {
			t = await t.restart(context);
		},
		close: async () => {
			try {
				await t.close(context);
			} finally {
				await copy.remove();
				await rm(base, { recursive: true, force: true });
			}
		},
	};
	return world;
}

/** Whether a run is under way. */
export const isBusy = (view: ConversationView) =>
	(view.docs["pi.live"] as { readonly run?: unknown } | undefined)?.run !== undefined;

/** Whether a script of the conversation waits for its sign (`until`). */
export const isHeld = (view: ConversationView) =>
	(
		view.docs["pi.live"] as { readonly nestedTools?: readonly { readonly name: string; readonly status: string }[] }
	)?.nestedTools?.some(({ name, status }) => name === "bash" && status === "running") === true;

/** The final answers of a conversation. */
export const finals = (view: ConversationView) =>
	view.entries.flatMap((entry) => {
		const message = entry.model?.[0];
		return message?.role === "assistant" && !message.content.some(({ type }) => type === "toolCall")
			? [message.content.map((part) => (part.type === "text" ? part.text : "")).join("")]
			: [];
	});

function cameIn(view: ConversationView): readonly Came[] {
	const told = new Map<string, string>();
	return view.entries.flatMap((entry: EntryRecord): Came[] => {
		const content = entry.model?.[0]?.content;
		const author = inputAuthor(entry);
		if (author === undefined && entry.kind !== HeardEntry.kind) return [];
		if (content === undefined || typeof content === "string") return [];
		const text = (author === undefined ? content.slice(1) : saidParts<(typeof content)[number]>(content, entry))
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("");
		if (author === undefined) {
			told.set((entry.data as { readonly thread: string }).thread, text);
			return [{ from: "heard", name: "", text }];
		}
		if (author.kind !== "subagent") return [{ from: author.kind, name: author.name, text }];
		const came = told.get(author.conversation);
		told.delete(author.conversation);
		const { kind: from, name, outcome } = author;
		return [{ from, name, outcome, text, ...(came === undefined ? {} : { came }) }];
	});
}
