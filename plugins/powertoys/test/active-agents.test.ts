import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	idOf,
	memoryLinkPair,
	NO_TIME,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	SelectionList,
	sessionOf,
	ThingsList,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { makeWorkspace, setRowFacts, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, ROOT_MAIN, type RunState, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, Place, person, TEST_PLACES, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import {
	AgentDoc,
	type CommitChange,
	type DocumentId,
	fauxAssistantMessage,
	type Seq,
	type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import {
	ActiveAgentContext,
	type ContextSample,
	matchingContext,
	ReportAgentContext,
} from "../active-agent-context.ts";
import { AgentContextRequests } from "../active-agent-context.worker.ts";
import { ActiveAgentSessions, activeAgents, activeSessions, sameActiveAgents } from "../active-agents.ts";
import { ActiveAgentsPreference } from "../contract.ts";
import { gpt, openai } from "./model-fixtures.ts";
import { stagePowertoys } from "./stage.ts";

const sample: ContextSample = {
	tokens: 12_000,
	capacity: 80_000,
	at: 50_000,
	model: { provider: openai, model: gpt.model, thinking: "off" },
};

it("pairs provider-reported usage with the same request's real model and capacity", () => {
	const requests = new AgentContextRequests();
	const conversation = conversationId(ROOT_MAIN);
	const task = 31 as TaskId;
	const response = {
		...fauxAssistantMessage("not sent to the browser", { timestamp: sample.at }),
		model: gpt.model,
	};
	response.usage.totalTokens = sample.tokens;
	const model = { provider: openai, id: gpt.model, contextWindow: sample.capacity };
	assert.equal(requests.response(conversation, task, response), undefined, "no matching request");
	requests.request(conversation, task, model);
	assert.equal(requests.response(conversation, 32 as TaskId, response), undefined);
	const measured = requests.response(conversation, task, response);
	assert.deepEqual(measured, sample);
	assert.ok(measured);
	assert.equal(requests.response(conversation, task, response), undefined, "terminal response used once");
	requests.awaitCommit(conversation, measured);
	const reply = { conversationId: conversation, kind: "pi.assistant", id: ids.entry(20), model: [response] };
	assert.equal(requests.committed([{ type: "entry", value: { ...reply, kind: "pi.tool" } }]), undefined);
	assert.deepEqual(requests.committed([{ type: "entry", value: reply }])?.get(conversation), sample);
	assert.equal(requests.committed([{ type: "entry", value: { ...reply, kind: "pi.tool" } }]), undefined);
	assert.equal(
		requests
			.committed([{ type: "entry", value: { ...reply, kind: "pi.compaction", head: ids.entry(20) } }])
			?.get(conversation),
		null,
	);
	const changedModel = (modelId: string): CommitChange => ({
		type: "document",
		kind: "change",
		conversationId: conversation,
		version: 1,
		ops: [],
		value: { model: { provider: openai, modelId } },
		record: {
			id: 1 as DocumentId,
			kind: AgentDoc.definition.kind,
			createdAt: 1 as Seq,
			scope: { kind: "conversation", conversationId: conversation },
			history: "rewindable",
			fork: "asOf",
		},
	});
	assert.equal(requests.committed([changedModel(gpt.model)])?.get(conversation), null);
	assert.equal(
		requests.committed([changedModel(gpt.model)]),
		undefined,
		"an unchanged model does not clear a reading",
	);
	assert.equal(requests.committed([changedModel("other")])?.get(conversation), null);
	assert.equal(requests.committed([changedModel(gpt.model)])?.get(conversation), null);
	requests.request(conversation, task, model);
	assert.equal(requests.response(conversation, task, { ...response, stopReason: "aborted" }), undefined);
	requests.request(conversation, task, model);
	assert.equal(
		requests.response(conversation, task, { ...response, usage: { ...response.usage, totalTokens: 0 } }),
		undefined,
	);
	requests.request(conversation, task, { ...model, contextWindow: 0 });
	assert.equal(requests.response(conversation, task, response), undefined);
	assert.equal(matchingContext(sample, sample.model, sample.at, 0), sample);
	assert.equal(matchingContext(sample, { ...sample.model, model: ids.model("other") }, sample.at, 0), undefined);
	assert.equal(
		matchingContext(sample, sample.model, sample.at + 1, 0),
		sample,
		"later tool and input entries are fine",
	);
	assert.equal(matchingContext(sample, sample.model, sample.at - 1, 0), undefined, "wait for Pi's report to catch up");
	assert.equal(
		matchingContext(sample, sample.model, sample.at, sample.at),
		undefined,
		"switching back does not revive the old sample",
	);
});

it("counts only working, linkable conversations after an admitted agent read", () => {
	const session = { session: ids.session("arrival"), name: "Arrival", main: ROOT_MAIN };
	const row = (conversation: string, name: string, kind: "busy" | "idle") => ({
		conversation: conversation as ConversationKey,
		name,
		location: null,
		model: null,
		lastActivityAt: NO_TIME,
		run: { kind } as RunState,
	});
	const main = row("1", "main", "busy");
	const draft = row("2", "Draft", "busy");
	const idle = row("3", "Pause", "idle");
	const archived = row("4", "Hidden", "busy");
	const data = { main: ROOT_MAIN, conversations: [main, draft, idle, archived], subagents: [draft, idle] };
	const agents = activeAgents(session, data);
	assert.deepEqual(
		agents.map(({ agentName, conversation }) => [agentName, conversation]),
		[
			["Arrival", "1"],
			["Draft", "2"],
		],
	);
	assert.deepEqual(activeAgents(session, undefined), []);
	assert.deepEqual(
		activeAgents(session, { ...data, main: "5" as ConversationKey }).map((row) => row.agentName),
		["Draft"],
	);
	assert.ok(sameActiveAgents(agents, activeAgents(session, data)));
	assert.ok(!sameActiveAgents(agents, activeAgents({ ...session, name: "New title" }, data)));
});

it("follows Pi's session facts as the person, including failed mains with active subagents, without waking workers", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "powertoys-active-agents-"));
	try {
		await stagePowertoys(isolated);
		const server = await testServer({ plugins: [isolated, TEST_PLACES] }, context);
		const workerErrors: unknown[] = [];
		const worker = createHost<PiRoamPrincipal>({ onError: (error) => workerErrors.push(error) });
		try {
			const by = await owner(server, context);
			const maker = { kind: "person", person: by.person } as const;
			const { pi, visible, hidden, settled } = await server.host.root(async (call) => {
				const things = await call.get(Things, {});
				const pi = await things.pi({}, call);
				const { workspace } = await makeWorkspace(
					things,
					Place,
					{ workspace: pi, name: "Project", input: {}, by: maker },
					call,
				);
				const make = async (name: string, shared: boolean) =>
					(
						await makeWorkspace(
							things,
							SessionWorkspace,
							{
								workspace,
								name,
								input: { shared, model: null, location: null },
								by: maker,
							},
							call,
						)
					).workspace;
				return {
					pi,
					visible: await make("Working here", true),
					hidden: await make("Private", false),
					settled: await make("Failed and idle", true),
				};
			}, context);
			const viewer = await person(server, { name: "Reader", in: [pi], role: "viewer" }, context);
			const reader = await server.client(viewer, context);
			const session = sessionOf(visible);
			// Use a stand-in for the authenticated link from the owning worker. Start no worker process.
			const [serverLink, workerLink] = memoryLinkPair();
			server.host.accept(serverLink, { principal: { kind: "worker", session } }, context);
			worker.connect(workerLink, { principal: { kind: "server" } }, context);
			await worker.load([], context);
			const send = async (revision: number, value: ContextSample | null) =>
				worker.root(async (call) => {
					const ref = await call.get(ReportAgentContext, { session });
					try {
						await ref.publish({ conversation: ROOT_MAIN, revision, sample: value }, call);
					} finally {
						ref.release();
					}
				}, context);
			await assert.rejects(
				worker.root((call) => call.get(ReportAgentContext, { session: sessionOf(hidden) }), context),
			);
			await assert.rejects(reader.root((call) => call.get(ReportAgentContext, { session }), context));
			await assert.rejects(
				reader.root(
					(call) => call.get(ActiveAgentContext, { session: sessionOf(hidden), conversation: ROOT_MAIN }),
					context,
				),
			);
			const guest = await server.client(
				await person(server, { name: "Session guest", in: [visible], role: "viewer" }, context),
				context,
			);
			const listParams = { selection: ActiveAgentSessions.name, workspace: PI_WORKSPACE, screen: "test" };
			await assert.rejects(guest.root((call) => call.get(SelectionList, listParams), context));
			await guest.close(context);
			const publish = (row: WorkspaceId, run: RunState["kind"], busy: number) =>
				server.host.root(async (call) => {
					const things = await call.get(Things, {});
					return setRowFacts(
						things,
						SessionWorkspace,
						{
							row,
							attention: run === "failed" ? "failed" : busy > 0 ? "working" : "none",
							summary: { run, busy, answeredAt: NO_TIME, main: ROOT_MAIN },
						},
						call,
					);
				}, context);
			assert.deepEqual(await server.workers(context), {});
			await reader.root(async (call) => {
				const pref = await call.get(MyPreferences, { key: ActiveAgentsPreference.name });
				const preference = await pref.current.watch(call);
				assert.deepEqual(preference.value, { version: 1, value: false });
				await preference.stop();
				pref.release();

				const selection = await call.get(SelectionList, listParams);
				const metrics = await call.get(ActiveAgentContext, { session, conversation: ROOT_MAIN });
				const metric = await metrics.sample.watch(call);
				metric.start(async () => {});
				const watch = await selection.list.watch(call);
				watch.start(async () => {});
				try {
					const initial = metric.value;
					assert.equal(initial, null);
					await send(1, sample);
					assert.deepEqual(await until(metrics.sample, (value) => value !== null, call), sample);
					await send(3, { ...sample, at: sample.at + 1, tokens: 15_000 });
					await until(metrics.sample, (value) => value?.tokens === 15_000, call);
					await send(2, sample);
					assert.equal(metric.value?.tokens, 15_000, "late samples cannot replace newer ones");
					await send(4, null);
					await until(metrics.sample, (value) => value === null, call);
					await send(3, sample);
					assert.equal(metric.value?.at ?? null, null, "a late reply cannot revive a cleared sample");
					await send(5, sample);
					assert.equal(watch.value.rows.length, 0);
					await publish(hidden, "busy", 1);
					await publish(settled, "failed", 0);
					await publish(visible, "failed", 1);
					const busy = await until(
						selection.list,
						({ rows }) => rows[0]?.row === visible && rows.some((row) => row.row === settled),
						call,
					);
					assert.deepEqual(
						busy.rows.map((row) => row.name),
						["Working here", "Failed and idle"],
					);
					// Selection's key generic is inferred by useSelection. Server-side SelectionList has no kind generic.
					assert.deepEqual(
						activeSessions(busy.rows.map((row) => ({ ...row, row: row.row as WorkspaceId }))).map(
							(row) => row.session,
						),
						[visible],
					);

					// Use the same admitted server-side list and object as the browser's useSessionAgent, no AgentConversation.
					const listed = await call.get(ThingsList, { workspace: visible, kind: AgentKind.name, from: "here" });
					const things = await listed.list.watch(call);
					const agent = things.value.rows[0];
					assert.ok(agent?.ticks.includes("read"));
					const thing = idOf(AgentKind, agent);
					assert.ok(thing);
					const held = await call.get(AgentKind.contract, { workspace: visible, thing });
					const conversations = await held.conversations.watch(call);
					await conversations.stop();
					held.release();
					await things.stop();
					listed.release();
					assert.deepEqual(await server.workers(context), {});

					await publish(visible, "idle", 0);
					await until(selection.list, ({ rows }) => rows.length === 1 && rows[0]?.row === settled, call);
					await publish(visible, "busy", 1);
					await until(selection.list, ({ rows }) => rows[0]?.row === visible, call);

					const store = await thingsStore(server.host, context);
					await store.setRole(
						{
							workspace: visible,
							party: { kind: "person", person: viewer.person },
							role: "none",
							source: { kind: "manual" },
							by: maker,
						},
						context,
					);
					await until(metrics.state, (state) => state.kind === "failed" && state.cause.kind === "denied", call);
					const remaining = await until(
						selection.list,
						({ rows }) => rows.length === 1 && rows[0]?.row === settled,
						call,
					);
					assert.deepEqual(
						remaining.rows.map((row) => row.name),
						["Failed and idle"],
					);
				} finally {
					await metric.stop();
					metrics.release();
					await watch.stop();
					selection.release();
				}
			}, context);
			assert.deepEqual(server.errors, []);
			assert.deepEqual(workerErrors, []);
		} finally {
			await worker.close(context);
			await server.close(context);
		}
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});
