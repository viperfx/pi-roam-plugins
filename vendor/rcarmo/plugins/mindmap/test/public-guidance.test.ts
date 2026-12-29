import assert from "node:assert/strict";
import fs, { symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	ThingsList,
	until,
	Workspace,
	withAbortSignal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	fauxAssistantMessage,
	fauxToolCall,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-roam/v1/worker";
import { MindmapGuidance, MindmapRoom, MindmapToolsKind, type MindmapViewer } from "../contract.ts";
import { stageMindmap } from "./stage.ts";

function holdIO(which: "open" | "realpath", target: string) {
	const reached = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const original = fs[which];
	const set = (value: typeof original) => {
		if (which === "open") fs.open = value as typeof fs.open;
		else fs.realpath = value as typeof fs.realpath;
		syncBuiltinESMExports();
	};
	let held = false;
	set((async (...args: Parameters<typeof original>) => {
		// Hold a real open handle or canonical path, not a fake tool response.
		const result = await (Reflect.apply(original, fs, args) as ReturnType<typeof original>);
		if (!held && args[0] === target) {
			held = true;
			reached.resolve();
			await resume.promise;
		}
		return result;
	}) as typeof original);
	return {
		reached: reached.promise,
		release: () => resume.resolve(),
		restore: () => {
			resume.resolve();
			set(original);
		},
	};
}

it("orders actual public guidance calls before file I/O and binds requests to the authorised canonical room", async (t) => {
	const staging = await stageMindmap();
	t.after(staging.close);
	const server = await testServer({ plugins: [staging.root, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const admin = await server.client(await owner(server, ctx), ctx);
		const machine = await admin.root(async (c) => {
			const devices = await c.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const rows = await until(devices.list, (value) => value.rows.length > 0, c);
			const machine = rows.rows.map((row) => idOf(Machine, row)).find(Boolean);
			assert.ok(machine);
			return machine;
		}, ctx);
		const path = join(server.home, "guide.mindmap.yaml");
		const alias = join(server.home, "alias.mindmap.yaml");
		const unrelated = join(server.home, "unrelated.mindmap.yaml");
		const wrongExtension = join(server.home, "not-a-map.yaml");
		const content = "title: Original\nchildren:\n  - id: leaf\n    title: Leaf\n";
		await Promise.all([path, unrelated, wrongExtension].map((file) => writeFile(file, content)));
		await symlink(path, alias);
		const settings = {
			plugins: [staging.root, TEST_PLACES, builtInPlugin("environments")],
			settings: "agent thing" as const,
			location: { machine, folder: server.home as FolderPath },
		};
		const main = await testHarness(server, settings, ctx);
		try {
			const other = await testHarness(server, settings, ctx);
			try {
				const workspace = main.workspace;
				await admin.root(async (c) => {
					for (const forWorkspace of [main.workspace, other.workspace]) {
						const ref = await c.get(Workspace, { workspace: forWorkspace });
						await ref.makeThing!({ kind: MindmapToolsKind.name, name: "Mindmap", input: { disabled: [] } }, c);
					}
				}, ctx);
				const spot = { workspace, machine, path };
				const worker = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: { kind: "worker", session: main.session } });
				const scoped = (c: Ctx<PiRoamPrincipal>) => withAbortSignal(AbortSignal.timeout(18_000), c);
				function script(code: string) {
					main.respond([
						() => fauxAssistantMessage(fauxToolCall(CODEMODE_TOOL_NAME, { code }), { stopReason: "toolUse" }),
						() => fauxAssistantMessage("Done."),
					]);
					return main.ask("Run this guidance check.", ctx);
				}
				const call = (tool: string, args: object) => `tools.rcarmo__mindmap__map__${tool}(${JSON.stringify(args)})`;
				const concurrently = (older: string, newer: string) =>
					`const attempt=async cb=>{try{return await cb()}catch(e){return {error:String(e)}}}; return await Promise.all([attempt(()=>${older}),attempt(()=>${newer})]);`;
				async function race(
					name: string,
					hold: ReturnType<typeof holdIO>,
					code: string,
					newerVisible: () => Promise<unknown>,
					verify: (out: string) => void,
					beforeRelease?: () => Promise<void>,
				) {
					const settled = script(code);
					const timeout = new AbortController();
					try {
						await Promise.race([
							hold.reached,
							delay(12_000, undefined, { signal: timeout.signal }).then(() =>
								assert.fail("Expected real file I/O was not held"),
							),
						]);
						await newerVisible();
						await beforeRelease?.();
						hold.release();
						assert.equal((await settled).status, "done");
						const result = main.results().at(-1);
						assert.ok(result && !result.isError, result?.text);
						verify(result.text);
					} catch (error) {
						throw new Error(`${name}: ${String(error)}`, { cause: error });
					} finally {
						hold.restore();
						timeout.abort();
						await settled.catch(() => {});
					}
				}
				await admin.root(async (c) => {
					const room = withTicks(await c.get(MindmapRoom, spot), "read");
					const isolated = withTicks(await c.get(MindmapRoom, { ...spot, workspace: other.workspace }), "read");
					assert.ok(room && isolated);
					const base = await until(room.snapshot, (s) => s !== null, scoped(c));
					assert.ok(base);
					assert.ok(await until(isolated.snapshot, (s) => s !== null, scoped(c)));
					const revision = base.revision;
					const noGuide = (rows: MindmapViewer[]) => rows.every((v) => v.by.kind !== "agent");
					const seeing = (point: string) =>
						until(room.here, (rows) => rows.some((v) => v.tab === "guide" && v.point === point), scoped(c)).catch(
							(error) => {
								throw new Error(`Waiting for guide on ${point}`, { cause: error });
							},
						);
					const clear = () => until(room.here, noGuide, scoped(c));
					const guide = (point: string) =>
						worker(async (agent) =>
							withTicks(await agent.get(MindmapRoom, spot), "worker")!.guide({ revision, point }, agent),
						);
					const look = () =>
						room.look(
							{
								tab: "reader-tab",
								revision,
								cursor: null,
								viewport: null,
								selectedNodeId: "leaf",
								point: null,
								highlights: [],
							},
							c,
						);
					const oldRefusal = (out: string) => assert.match(out, /replaced|cleared or expired/i);

					// A token from one session cannot be issued or redeemed by another; a failed redemption does not consume it.
					await worker(async (agent) => {
						const relay = await agent.get(MindmapGuidance, { workspace });
						try {
							const request = await relay.reserve({}, agent);
							await server.host.root(
								async (foreign) => {
									await assert.rejects(async () => {
										const wrong = await foreign.get(MindmapGuidance, { workspace });
										try {
											await wrong.reserve({}, foreign);
										} finally {
											wrong.release();
										}
									}, /own session worker/i);
									const foreignRoom = withTicks(
										await foreign.get(MindmapRoom, { ...spot, workspace: other.workspace }),
										"worker",
									);
									assert.ok(foreignRoom);
									await assert.rejects(
										foreignRoom.stageGuide({ revision, request }, foreign),
										/unavailable or expired/,
									);
								},
								ctx,
								{ principal: { kind: "worker", session: other.session } },
							);
							const live = withTicks(await agent.get(MindmapRoom, spot), "worker")!;
							const tab = await live.stageGuide({ revision, request }, agent);
							await live.leave({ tab }, agent);
							await assert.rejects(live.stageGuide({ revision, request }, agent), /unavailable or expired/);
						} finally {
							relay.release();
						}
					});

					await look();
					await guide("root");
					await seeing("root");
					await race(
						"Point after Clear",
						holdIO("open", path),
						concurrently(call("point", { path: alias, revision, nodeId: "leaf" }), call("clear", { path })),
						clear,
						(out) => {
							oldRefusal(out);
							assert.match(out, /"cleared":\s*true/);
							assert.doesNotMatch(out, /"guided":\s*true/);
						},
					);
					await clear();

					for (const waitForPoint of [
						() =>
							until(
								room.here,
								(rows) => rows.some((v) => v.tab.startsWith("guide-") && v.selectedNodeId === "leaf"),
								scoped(c),
							),
						() => seeing("leaf"),
					]) {
						await look();
						await guide("root");
						await seeing("root");
						await race(
							"Clear after Point",
							holdIO("realpath", alias),
							concurrently(call("clear", { path: alias }), call("point", { path, revision, nodeId: "leaf" })),
							waitForPoint,
							(out) => {
								oldRefusal(out);
								assert.match(out, /"guided":\s*true/);
								assert.doesNotMatch(out, /"cleared":\s*true/);
							},
						);
						await seeing("leaf");
					}

					// Empty highlights take the direct (no cursor targets) publish path. They must still use their early order.
					await look();
					await race(
						"Highlight after Clear",
						holdIO("open", path),
						concurrently(call("highlight", { path: alias, revision, nodeIds: [] }), call("clear", { path })),
						clear,
						(out) => {
							oldRefusal(out);
							assert.match(out, /"cleared":\s*true/);
						},
					);
					await clear();

					// A valid request on another canonical file cannot overtake the held request on this room.
					await look();

					const unrelatedRoom = withTicks(await c.get(MindmapRoom, { ...spot, path: unrelated }), "read");
					assert.ok(unrelatedRoom);
					const otherBase = await until(unrelatedRoom.snapshot, (value) => value !== null, scoped(c));
					assert.ok(otherBase);
					await worker(async (agent) =>
						withTicks(await agent.get(MindmapRoom, { ...spot, path: unrelated }), "worker")!.guide(
							{ revision: otherBase.revision, point: "root" },
							agent,
						),
					);
					await until(unrelatedRoom.here, (rows) => !noGuide(rows), scoped(c));
					await race(
						"Annotation in separate room",
						holdIO("open", path),
						concurrently(
							call("annotate", {
								path: alias,
								revision,
								callouts: [{ nodeId: "leaf", label: "Scope is local" }],
							}),
							call("clear", { path: unrelated }),
						),
						() => until(unrelatedRoom.here, noGuide, scoped(c)),
						(out) => {
							assert.match(out, /"cleared":\s*true/);
							assert.match(out, /"guided":\s*true/);
						},
					);
					assert.ok(
						(
							await until(
								room.here,
								(rows) => rows.some((v) => v.callouts?.[0]?.label === "Scope is local"),
								scoped(c),
							)
						).every((v) => !v.tab.startsWith("guide-")),
					);

					await look();
					const badAlias = call("annotate", {
						path: alias,
						revision,
						callouts: [{ nodeId: "leaf", label: "Must not publish" }],
					});
					await race(
						"Retargeted alias",
						holdIO("open", path),
						`try{return await ${badAlias}}catch(e){return {error:String(e)}}`,
						async () => {
							await guide("root");
							await seeing("root");
						},
						(out) => {
							assert.match(out, /canonical target changed/i);
							assert.doesNotMatch(out, /"guided":\s*true/);
						},
						async () => {
							await unlink(alias);
							await symlink(wrongExtension, alias);
						},
					);
					await seeing("root");
					assert.ok(
						(await until(room.here, (rows) => rows.every((v) => !v.tab.startsWith("guide-")), scoped(c))).every(
							(v) => v.callouts?.[0]?.label !== "Must not publish",
						),
					);

					// Abort a real Code Mode conversation while its old request is held, then leave a newer guide intact.
					const harness = await main.harness(ctx);
					const conversation = await harness.durable.conversation(ROOT_CONVERSATION_ID, ctx);
					assert.ok(conversation);
					await look();
					const held = holdIO("open", path);
					const pending = script(`return await ${call("point", { path, revision, nodeId: "leaf" })}`);
					const cancelWait = new AbortController();
					try {
						await Promise.race([
							held.reached,
							delay(12_000, undefined, { signal: cancelWait.signal }).then(() =>
								assert.fail("Cancelled call did not reach open"),
							),
						]);
						const aborted = conversation.abort(ctx);
						await guide("root");
						held.release();
						await aborted;
						assert.notEqual((await pending).status, "done");
					} finally {
						held.restore();
						cancelWait.abort();
						await pending.catch(() => {});
					}
					await seeing("root");
					assert.ok((await until(room.here, () => true, scoped(c))).every((v) => !v.tab.startsWith("guide-")));
					assert.deepEqual(await until(isolated.here, () => true, scoped(c)), []);
					assert.equal(await fs.readFile(path, "utf8"), content);
				}, ctx);
				assert.deepEqual(server.errors, []);
			} finally {
				await other.close(ctx);
			}
		} finally {
			await main.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
