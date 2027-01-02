import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type JsonValue,
	type PiRoamPrincipal,
	Request,
	type RequestId,
	RequestInbox,
	SessionRequestWrites,
	sessionOf,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, makeWorkspace, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, type EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import type { Matter } from "../../../shared/decision-request/matter.ts";
import { checkNativeInput, type Snapshot } from "../../../shared/decision-request/protocol.ts";
import { decisions } from "../contract.ts";
import { stageModelCapture } from "./model-capture.ts";

const matter: Matter = {
	about: "Launch checklist",
	summary: "Choose the labels and confirm the room.",
	questions: [
		{ question: "Which labels?", choices: ["A", "B", "A, B"], several: true, suggested: ["A", "B"] },
		{ question: "Which labels?", choices: ["A", "B", "A, B"], several: true, suggested: ["A, B"] },
		{ question: "Which room?" },
	],
};
const codeCall = (code: string) => callAnswer(CODEMODE_TOOL_NAME, { code });
const basis = ({ revision, draftRevision }: Snapshot) => ({ revision, draftRevision });
async function eventually<T>(
	probe: () => T | Promise<T>,
	want: (value: T) => boolean,
	why: string,
	ms = 16_000,
): Promise<T> {
	const end = Date.now() + ms;
	do {
		const got = await probe();
		if (want(got)) return got;
		await delay(30);
	} while (Date.now() < end);
	assert.fail(why);
}

it(
	"raises and retries without exposing origins, checks private CAS, and delivers exact selections to the model",
	{ timeout: 180_000 },
	async () => {
		const root = await mkdtemp(join(tmpdir(), "decision-requests-server-"));
		try {
			const catalogue = join(root, "catalogue");
			await stagePlugin(catalogue, "decisions");
			const capture = await stageModelCapture(root);
			assert.match(
				await readFile(join(catalogue, "shared/kurowire-MIT.txt"), "utf8"),
				/MIT License[\s\S]*Aleksandr Pasevin/,
			);
			let server = await testServer({ plugins: [catalogue, capture.pluginDir, TEST_MODEL_PROVIDER] }, ctx);
			try {
				const alice = await owner(server, ctx);
				const store = await thingsStore(server.host, ctx);
				const provider = await testModelProvider(
					server,
					{
						by: alice,
						workspace: store.pi,
						script: [
							codeCall(`
					const m = ${JSON.stringify(matter)};
					let refused = 0;
					for (const args of [
					  {...m, session: "elsewhere"},
					  {...m, questions: []},
					  {...m, questions: [{question:"Pick", choices:["A","B"]}]},
					  {...m, questions: [{question:"Pick", choices:["A","A"], suggested:[]}]},
					]) { try { await tools.rcarmo__decisions__ask_person(args) } catch { refused++; } }
					if (refused !== 4) throw Error("unexpected validation " + refused);
					return tools.rcarmo__decisions__ask_person(m);`),
							"Waiting for the person.",
							"Saw the part.",
							"Saw the second part.",
							"Saw the skip.",
						],
					},
					ctx,
				);
				const { workspace } = await server.host.root(
					async (c) =>
						makeWorkspace(
							await c.get(Things, {}),
							SessionWorkspace,
							{
								workspace: store.pi,
								by: { kind: "person", person: alice.person },
								name: "Decision fixture",
								input: { model: { provider, model: ids.model("faux-1"), thinking: "off" }, location: null },
							},
							c,
						),
					ctx,
				);
				const session = sessionOf(workspace);
				const bob = await person(server, { name: "Bob", in: [workspace], role: "participant" }, ctx);
				const viewer = await person(server, { name: "Read only", in: [workspace], role: "viewer" }, ctx);
				let aliceClient = await server.client(alice, ctx);
				const otherTab = await server.client(alice, ctx);
				let bobClient = await server.client(bob, ctx);
				const viewerClient = await server.client(viewer, ctx);
				const as = <T>(principal: PiRoamPrincipal, fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal });
				const worker = { kind: "worker", session } as const;
				const feed = <T>(
					fn: (
						ref: import("@earendil-works/pi-roam/v1").Reference<typeof AgentConversation>,
						c: Ctx<PiRoamPrincipal>,
					) => Promise<T>,
				) =>
					aliceClient.root(
						async (c) => fn(await c.get(AgentConversation, { session, conversation: ROOT_CONVERSATION }), c),
						ctx,
					);
				const entries = async () =>
					(await feed((ref, c) => ref.entries!({ limit: 100 }, c))).items as unknown as EntryRecord[];
				const see = (text: string) =>
					eventually(
						async () => JSON.stringify(await entries()),
						(words) => words.includes(text),
						text,
					);
				await feed((ref, c) =>
					ref.submit!({ parts: ["Ask one decision"], whenBusy: "followUp", requestId: "ask one" }, c),
				);
				const opening = await see("Waiting for the person.");
				assert.match(opening, /status.*open/);
				assert.equal(
					(await entries()).some(({ model }) =>
						model?.some((message) => message.role === "toolResult" && message.isError),
					),
					false,
				);
				const inbox = (client = aliceClient) =>
					client.root(async (c) => (await c.get(RequestInbox, {})).actionablePage({ limit: 20 }, c), ctx);
				const { rows } = await inbox();
				assert.equal(rows.length, 1);
				const view = rows[0]!;
				assert.equal(view.type, decisions.type.name);
				assert.equal(view.conversation?.key, ROOT_CONVERSATION);
				const request = view.request;
				const path = { session, request, conversation: ROOT_CONVERSATION };
				const nativeRead = (id: RequestId = request, client = aliceClient) =>
					client.root(async (c) => (await c.get(Request, { request: id })).read!({}, c), ctx);
				const read = (client = aliceClient, scope = path) =>
					client.root(
						async (c) => (await c.get(decisions.desk, scope, { readyTimeout: 1_500 })).read!({}, c),
						ctx,
					);
				async function assertOriginHidden(id: RequestId, input: JsonValue) {
					const row = (await inbox(bobClient)).rows.find((item) => item.request === id);
					assert.ok(row, "Bob must still have a native actionable Inbox row");
					for (const result of [await nativeRead(id, bobClient), row]) {
						assert.equal(result.canAnswer, true);
						assert.equal(result.conversation, undefined);
						assert.deepEqual(result.input, input);
					}
					await assert.rejects(read(bobClient, { ...path, request: id }));
				}
				const first = await read();
				assert.equal(first.left, 7);
				assert.deepEqual(first, await read(otherTab));
				await assert.rejects(read(viewerClient));
				await assert.rejects(read(aliceClient, { ...path, conversation: ids.conversation("2") }));
				await assert.rejects(read(aliceClient, { ...path, session: ids.session("wrong-session") }));
				await assert.rejects(
					as(worker, async (c) => (await c.get(decisions.desk, path, { readyTimeout: 1_000 })).read!({}, c)),
				);
				await assert.rejects(
					aliceClient.root(
						async (c) => (await c.get(Request, { request })).answer!({ answer: { receipt: "b".repeat(36) } }, c),
						ctx,
					),
				);
				await assert.rejects(
					as(alice, async (c) =>
						(await c.get(decisions.delivery, { session: session }, { readyTimeout: 1_000 })).deliver(
							{
								request,
								conversation: ROOT_CONVERSATION,
								sequence: 1,
								person: alice.person,
								name: alice.name,
								text: "forged",
							},
							c,
						),
					),
				);

				const save = (client = aliceClient) =>
					client.root(
						async (c) =>
							(await c.get(decisions.desk, path)).save!(
								{
									...basis(first),
									full: true,
									draft: { each: { q3: { words: "private room", picks: [] } }, all: "private note" },
								},
								c,
							),
						ctx,
					);
				const saves = await Promise.all([save(), save(otherTab)]);
				assert.deepEqual(saves.map(({ kind }) => kind).sort(), ["conflict", "saved"]);
				assert.deepEqual((await read(bobClient)).draft, { each: {}, all: "" });
				assert.doesNotMatch(JSON.stringify(await nativeRead()), /private room|private note/);
				const replies = async () =>
					(await entries()).filter(({ model }) =>
						JSON.stringify(model ?? []).includes(`Decision request ${request} · reply`),
					);
				const send = (
					args: Parameters<
						NonNullable<import("@earendil-works/pi-roam/v1").Reference<typeof decisions.desk>["send"]>
					>[0],
					client = aliceClient,
				) => client.root(async (c) => (await c.get(decisions.desk, path)).send!(args, c), ctx);
				const saved = await read();
				const words = 'Works for me: "yes",\nwith one note.';
				const part = await send({
					kind: "send",
					full: false,
					...basis(saved),
					reply: { each: { q1: { picks: ["A", "B"], words } }, all: "not visible" },
				});
				assert.equal(part.kind, "sent");
				assert.equal(part.snapshot.left, 6);
				assert.equal((await inbox()).rows[0]?.request, request);
				await see("Saw the part.");
				const stale = await send({ kind: "skip", ...basis(saved) });
				assert.equal(stale.kind, "conflict");
				const oneChoice = await send({
					kind: "send",
					full: false,
					...basis(part.snapshot),
					reply: { each: { q2: { picks: ["A, B"], words } } },
				});
				assert.equal(oneChoice.kind, "sent");
				assert.equal(oneChoice.snapshot.left, 4);
				await see("Saw the second part.");

				// Losing Send on the agent thing does not change native request eligibility in the workspace.
				const agent = await as(alice, async (c) =>
					until((await c.get(SessionAccess, { session, callerKey: callerKey(alice) })).answer, Boolean, c),
				);
				assert.ok(agent);
				const bobRole = (role: "viewer" | "none") =>
					store.setRole(
						{
							workspace,
							thing: agent.agentThing,
							party: { kind: "person", person: bob.person },
							role,
							source: { kind: "manual" },
							by: { kind: "person", person: alice.person },
						},
						ctx,
					);
				await bobRole("viewer");
				const beforeRevocation = await nativeRead(request, bobClient);
				assert.equal(beforeRevocation.canAnswer, true);
				assert.equal(beforeRevocation.conversation?.key, ROOT_CONVERSATION);
				await assert.rejects(
					send({ kind: "skip", ...basis(await read()) }, bobClient),
					/decision|forbidden|given|available|no access/i,
				);
				await bobRole("none");
				const { correlation } = checkNativeInput(view.input);
				await assertOriginHidden(request, { ...matter, correlation });
				server = await server.restart(ctx);
				aliceClient = await server.client(alice, ctx);
				bobClient = await server.client(bob, ctx);
				await feed((ref, c) =>
					ref.submit!({ parts: ["Hold before generation."], whenBusy: "followUp", requestId: "hold for stop" }, c),
				);
				await eventually(
					capture.captured,
					(lines) => lines.some((line) => line.hold === true),
					"test model did not park",
				);
				const finalDraft = await read();
				assert.match(JSON.stringify(finalDraft.draft), /private room/);
				assert.ok(["settled", "confirming"].includes((await send({ kind: "skip", ...basis(finalDraft) })).kind));
				await eventually(
					() => nativeRead(),
					(row) => row.outcome?.kind === "declined",
					"native Skip did not close the request",
				);
				await assert.rejects(save());
				// Stop the busy conversation after the outbox reached its queued input, before the next model call.
				const queued = async () =>
					feed((ref, c) =>
						until(
							ref.view!,
							(view) => {
								const value = view as { docs?: Record<string, unknown> } | null;
								return JSON.stringify(value?.docs?.["pi.inbox"] ?? "").includes("Skipped decision");
							},
							withAbortSignal(AbortSignal.timeout(7_000), c),
						),
					);
				await queued();
				await feed((ref, c) => ref.abort!(c));
				await queued();
				assert.equal((await replies()).length, 2);
				await feed((ref, c) =>
					ref.submit!(
						{ parts: ["Continue after Stop."], whenBusy: "followUp", requestId: "resume after stop" },
						c,
					),
				);
				await see("Saw the skip.");
				const deliveries = await replies();
				const lastMessage = JSON.stringify(deliveries[2]?.model);
				assert.match(lastMessage, /Skipped decision.*Which room.*not consent/);
				assert.doesNotMatch(lastMessage, /private room|private note|not visible/);
				assert.equal(deliveries.length, 3);
				assert.deepEqual(
					deliveries.map((entry) => inputAuthor(entry)),
					Array(3).fill({ kind: "person", person: alice.person, name: alice.name }),
				);
				assert.deepEqual((await inbox()).rows, []);
				const retry = await server.host.root(
					async (c) =>
						(await c.get(decisions.delivery, { session })).deliver(
							{
								request,
								conversation: ROOT_CONVERSATION,
								sequence: 3,
								person: alice.person,
								name: alice.name,
								text: "duplicate must not place",
							},
							c,
						),
					ctx,
				);
				assert.equal(retry, "placed");
				assert.equal((await replies()).length, 3);
				const prompts = await capture.captured();
				const modelInputs = prompts
					.filter(({ conversation }) => conversation === ROOT_CONVERSATION)
					.flatMap(({ messages }) => messages?.flatMap((parts) => parts.map(({ text }) => text ?? "")) ?? []);
				assert.ok(modelInputs.some((text) => text.includes("Skipped decision")));
				assert.ok(modelInputs.every((text) => !/private room|private note|not visible/.test(text)));
				function modelReply(sequence: number) {
					const prefix = `Decision request ${request} · reply ${sequence}\n`;
					const inputs = new Set(modelInputs.filter((text) => text.startsWith(prefix)));
					assert.equal(inputs.size, 1, `expected one distinct model input for reply ${sequence}`);
					return JSON.parse([...inputs][0]!.slice(prefix.length));
				}
				assert.deepEqual(modelReply(1), {
					about: matter.about,
					answers: [{ row: 1, question: "Which labels?", selected: ["A", "B"], words }],
					stillOpen: [
						{ row: 2, question: "Which labels?" },
						{ row: 3, question: "Which room?" },
					],
				});
				assert.deepEqual(modelReply(2), {
					about: matter.about,
					answers: [{ row: 2, question: "Which labels?", selected: ["A, B"], words }],
					stillOpen: [{ row: 3, question: "Which room?" }],
				});

				// Native raise and exact retry, without an authorized desk ever materializing the binding.
				const input = { ...matter, about: "Native retry fixture", correlation: randomUUID() };
				const toolCall = "native-only-call";
				const raise = (input: JsonValue) =>
					as(worker, async (c) =>
						(await c.get(SessionRequestWrites, { session })).raise(
							{
								type: decisions.type.name,
								input,
								why: "",
								origin: { conversation: ROOT_CONVERSATION, toolCall },
								invocation: "444",
							},
							c,
						),
					);
				const lost = await raise(input);
				assert.deepEqual(await raise({ ...input, about: "Retry proposal", correlation: randomUUID() }), lost);
				await assertOriginHidden(lost.request, input);
				assert.equal((await nativeRead(lost.request)).conversation?.toolCall, toolCall);
				const recovered = { ...path, request: lost.request };
				assert.equal((await read(aliceClient, recovered)).left, 7);
				// A raw native decline closes the form but never impersonates the person with a plugin reply.
				await aliceClient.root(async (c) => {
					const held = await c.get(Request, { request: lost.request });
					assert.equal((await held.decline!({ why: "ordinary decline" }, c))?.kind, "declined");
					await until(
						(await c.get(RequestInbox, {})).revision,
						() => true,
						withAbortSignal(AbortSignal.timeout(1_000), c),
					);
				}, ctx);
				await assert.rejects(read(aliceClient, recovered));
				assert.deepEqual(server.errors, []);
			} finally {
				await server.close(ctx);
			}
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	},
);
