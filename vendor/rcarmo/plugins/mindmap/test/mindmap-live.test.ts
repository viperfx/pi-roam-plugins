import assert from "node:assert/strict";
import fs, { mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, sep } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	sessionOf,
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
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { walkMindmapGuide } from "../agent-cursor.ts";
import {
	MindmapFileEditorRole,
	type MindmapGuide,
	MindmapRoom,
	MindmapService,
	MindmapStarter,
	MindmapToolsKind,
	parseMindmapYaml,
} from "../contract.ts";
import { stageMindmap } from "./stage.ts";

it("uses live session grants for Mindmap multiplayer and attributes watcher changes without leaking presence", async (test) => {
	const { root, close } = await stageMindmap();
	test.after(close);
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const admin = await server.client(await owner(server, ctx), ctx);
		const machine = await admin.root(async (call) => {
			const list = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const state = await until(list.list, (value) => value.rows.length > 0, call);
			const id = state.rows.map((row) => idOf(Machine, row)).find(Boolean);
			assert.ok(id);
			return id;
		}, ctx);
		const folder = join(server.home, "maps");
		await mkdir(folder, { recursive: true });
		const path = join(folder, "collaboration.mindmap.yaml");
		const initial = "title: Original\nchildren:\n  - id: leaf\n    title: Leaf\n";
		await writeFile(path, initial);
		const settings = {
			plugins: [root, TEST_PLACES, builtInPlugin("environments")],
			settings: "agent thing" as const,
			location: { machine, folder: folder as FolderPath },
		};
		const harness = await testHarness(server, settings, ctx);
		try {
			const other = await testHarness(server, settings, ctx);
			try {
				const workspace = harness.workspace;
				const spot = { workspace, machine, path };
				const session = sessionOf(workspace);
				assert.ok(session);
				const reader = await server.client(
					await person(server, { name: "Reader", in: [workspace], role: "viewer" }, ctx),
					ctx,
				);
				const local = await admin.root(async (call) => {
					const { makeThing } = await call.get(Workspace, { workspace });
					return (
						await makeThing!(
							{
								kind: MindmapToolsKind.name,
								name: "Local Mindmap",
								input: { disabled: ["read", "guide", "change"] },
							},
							call,
						)
					).thing;
				}, ctx);
				const flip = (tool: "read" | "guide" | "change", on: boolean) =>
					admin.root(
						async (call) =>
							withTicks(
								await call.get(MindmapToolsKind.contract, { workspace, thing: local }),
								"edit",
							)!.switchTool({ tool, on }, call),
						ctx,
					);
				const extra = (on: boolean) =>
					admin.root(
						async (call) =>
							withTicks(await call.get(Workspace, { workspace }), "share")!.setRoleExtra(
								{ thing: local, party: { kind: "agent", session }, extra: MindmapFileEditorRole.name, on },
								call,
							),
						ctx,
					);
				const worker = <T>(fn: (call: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: { kind: "worker", session } });
				const scoped = (c: Ctx<PiRoamPrincipal>) => withAbortSignal(AbortSignal.timeout(8_000), c);
				await admin.root(async (call) => {
					const shared = withTicks(await call.get(MindmapRoom, spot), "read");
					const separate = withTicks(await call.get(MindmapRoom, { ...spot, workspace: other.workspace }), "read");
					assert.ok(shared && separate);
					const base = await until(shared.snapshot, (value) => value !== null, scoped(call));
					assert.ok(base);
					assert.equal(
						(await until(separate.snapshot, (value) => value !== null, scoped(call)))?.revision,
						base.revision,
					);
					const guide = { revision: base.revision, point: "leaf" };
					const change = {
						...spot,
						expectedRevision: base.revision,
						operations: [{ op: "updateNode" as const, id: "leaf", text: "Edited by agent" }],
					};
					await worker(async (agent) => {
						const ref = await agent.get(MindmapRoom, spot);
						const rpc = withTicks(ref, "worker");
						assert.ok(rpc);
						assert.equal(withTicks(ref, "read"), undefined);
						await assert.rejects(rpc.inspect({}, agent), /switched off/);
						await assert.rejects(rpc.guide(guide, agent), /switched off/);
						const svc = await agent.get(MindmapService, {});
						await assert.rejects(svc.readFile(spot, agent), /switched off/);
						await assert.rejects(svc.changeMap(change, agent), /File editor/);
						await assert.rejects(svc.changeMap({ ...change, workspace: other.workspace }, agent), /own session/);
					});
					await flip("read", true);
					await flip("guide", true);
					await reader.root(async (readCtx) => {
						const ref = await readCtx.get(MindmapRoom, spot);
						const view = withTicks(ref, "read");
						assert.ok(view);
						assert.equal(withTicks(ref, "edit"), undefined);
						assert.equal(
							(await until(view.snapshot, (value) => value !== null, scoped(readCtx)))?.revision,
							base.revision,
						);
						const look = {
							tab: "reader-tab",
							revision: base.revision,
							cursor: null,
							viewport: null,
							selectedNodeId: "leaf",
							point: null,
							highlights: [],
						};
						await view.look(look, readCtx);
						await assert.rejects(view.look({ ...look, revision: "0".repeat(64) }, readCtx), /revision changed/);
					}, ctx);
					await until(shared.here, (rows) => rows.some((row) => row.tab === "reader-tab"), scoped(call));
					await worker(async (agent) => {
						const rpc = withTicks(await agent.get(MindmapRoom, spot), "worker");
						assert.ok(rpc);
						assert.ok((await rpc.inspect({}, agent)).here.some((row) => row.tab === "reader-tab"));
						await assert.rejects(rpc.guide({ ...guide, point: "missing" }, agent), /unknown|no longer exists/i);
						await assert.rejects(
							rpc.point(
								{ tab: "agent-test", revision: "0".repeat(64), at: { x: 1, y: 2, nodeId: "leaf" } },
								agent,
							),
							/revision changed/,
						);
						await rpc.point(
							{ tab: "agent-test", revision: base.revision, at: { x: 1, y: 2, nodeId: "leaf" } },
							agent,
						);
						await rpc.point({ tab: "agent-test", revision: base.revision, at: null }, agent);
						await rpc.guide(guide, agent);
					});
					await until(
						shared.here,
						(rows) => rows.some((row) => row.tab === "guide" && row.point === "leaf"),
						scoped(call),
					);
					const parsed = parseMindmapYaml(initial);
					assert.ok(parsed.ok);
					const startWalk = (g: MindmapGuide = { ...guide, highlights: ["root", "leaf"] }) =>
						worker((agent) =>
							walkMindmapGuide({
								...spot,
								doc: parsed.document,
								guide: g,
								ctx: agent,
							}),
						).then(
							() => ({ error: null }),
							(error) => ({ error }),
						);
					const staged = () =>
						until(shared.here, (rows) => rows.some((row) => row.tab.startsWith("guide-")), scoped(call));
					const cleared = startWalk();
					await staged();
					await worker((agent) =>
						walkMindmapGuide({
							...spot,
							doc: null,
							guide: { revision: "0".repeat(64), clear: true },
							ctx: agent,
						}),
					);
					assert.match(String((await cleared).error), /replaced|cleared|expired/);
					assert.ok(
						(await until(shared.here, () => true, scoped(call))).every(
							(row) => row.tab !== "guide" && !row.tab.startsWith("guide-"),
						),
					);
					await worker(async (agent) =>
						withTicks(await agent.get(MindmapRoom, spot), "worker")!.guide(guide, agent),
					);
					const revoked = startWalk();
					await staged();
					await flip("guide", false);
					await worker(async (agent) => {
						const rpc = withTicks(await agent.get(MindmapRoom, spot), "worker")!;
						await assert.rejects(rpc.guide({ revision: base.revision, clear: true }, agent), /switched off/);
						await assert.rejects(rpc.leave({ tab: "guide" }, agent), /reserved/);
					});
					assert.match(String((await revoked).error), /switched off/);
					const preserved = await until(shared.here, () => true, scoped(call));
					assert.ok(preserved.some((row) => row.tab === "guide" && row.point === "leaf"));
					assert.ok(preserved.every((row) => !row.tab.startsWith("guide-")));
					await flip("guide", true);

					const clearSeparately = () =>
						worker(async (agent) =>
							withTicks(await agent.get(MindmapRoom, spot), "worker")!.guide(
								{ revision: "0".repeat(64), clear: true },
								agent,
							),
						);
					const noGuidance = (rows: Awaited<ReturnType<typeof staged>>) =>
						rows.every((row) => row.tab !== "guide" && !row.tab.startsWith("guide-"));
					for (const [gate, request] of [
						[1, guide],
						[2, guide],
						[2, { revision: base.revision, point: null, highlights: [] }],
					] as const) {
						// Hold either staging's first authorization or the initial room inspection after
						// staging. Clear via a separate RPC so no process-local cancellation can mask a relay bug.
						const entered = Promise.withResolvers<void>();
						const release = Promise.withResolvers<void>();
						const original = fs.realpath;
						let calls = 0;
						const timeout = new AbortController();
						try {
							fs.realpath = (async (...args: Parameters<typeof original>) => {
								const result = await original(...args);
								if (args[0] === path && ++calls === gate) {
									entered.resolve();
									await release.promise;
								}
								return result;
							}) as typeof original;
							syncBuiltinESMExports();
							const pending = startWalk({
								...request,
								highlights: [...("highlights" in request ? request.highlights : ["root"])],
							});
							await Promise.race([
								entered.promise,
								delay(4000, undefined, { signal: timeout.signal }).then(() =>
									assert.fail(`Canonical path gate ${gate} was not reached`),
								),
							]);
							await clearSeparately();
							release.resolve();
							assert.match(String((await pending).error), /replaced|cleared|expired/);
							await until(shared.here, noGuidance, scoped(call));
						} finally {
							release.resolve();
							timeout.abort();
							fs.realpath = original;
							syncBuiltinESMExports();
						}
					}
					const events = new Map<string, ("move" | "clear")[]>();
					const motion = await shared.motion.on(({ value }) => {
						const list = events.get(value.tab) ?? [];
						list.push(value.at ? "move" : "clear");
						events.set(value.tab, list);
					}, call);
					try {
						await worker(async (agent) => {
							const rpc = withTicks(await agent.get(MindmapRoom, spot), "worker")!;
							const look = async (tab: string) => {
								await rpc.look(
									{
										tab,
										revision: base.revision,
										cursor: null,
										viewport: null,
										selectedNodeId: "leaf",
										point: null,
										highlights: [],
									},
									agent,
								);
								await rpc.point({ tab, revision: base.revision, at: { x: 1, y: 2, nodeId: "leaf" } }, agent);
								await until(shared.here, (rows) => rows.some((row) => row.tab === tab), scoped(call));
							};
							const first = await rpc.stageGuide({ revision: base.revision }, agent);
							await look(first);
							const second = await rpc.stageGuide({ revision: base.revision }, agent);
							await until(shared.here, (rows) => rows.every((row) => row.tab !== first), scoped(call));
							await assert.rejects(rpc.guide({ ...guide, stage: first }, agent), /replaced|cleared|expired/);
							await look(second);
							await rpc.guide({ ...guide, stage: second }, agent);
							assert.ok(
								(
									await until(shared.here, (rows) => rows.some((row) => row.tab === "guide"), scoped(call))
								).every((row) => !row.tab.startsWith("guide-")),
							);
							assert.deepEqual(events.get(first), ["move", "clear"]);
							assert.deepEqual(events.get(second), ["move", "clear"]);
						});
						await clearSeparately();
						await until(shared.here, noGuidance, scoped(call));
					} finally {
						await motion.stop();
					}

					// Read remains bound to the requested alias and the current tool switch after bytes were opened.
					const alias = join(folder, "alias.mindmap.yaml"),
						destination = join(folder, "other.mindmap.yaml");
					const outside = join(server.home, "outside.mindmap.yaml");
					await writeFile(destination, "title: Other file\n");
					await writeFile(outside, "title: Outside\n");
					await symlink(path, alias);
					await worker(async (agent) => {
						const svc = await agent.get(MindmapService, {});
						await assert.rejects(svc.readFile({ ...spot, path: outside }, agent), /outside this place's folders/);
						const open = fs.open;
						let held = false;
						try {
							fs.open = (async (...args: Parameters<typeof open>) => {
								const fd = await open(...args);
								if (!held && args[0] === path) {
									held = true;
									await unlink(alias);
									await symlink(destination, alias);
								}
								return fd;
							}) as typeof open;
							syncBuiltinESMExports();
							await assert.rejects(svc.readFile({ ...spot, path: alias }, agent), /canonical target changed/);
							assert.ok(held);
							held = false;
							fs.open = (async (...args: Parameters<typeof open>) => {
								const fd = await open(...args);
								if (!held && args[0] === path) {
									held = true;
									await flip("read", false);
								}
								return fd;
							}) as typeof open;
							syncBuiltinESMExports();
							await assert.rejects(svc.readFile(spot, agent), /switched off/);
							assert.ok(held);
						} finally {
							fs.open = open;
							syncBuiltinESMExports();
							await flip("read", true);
						}
					});

					assert.deepEqual(await until(separate.here, () => true, scoped(call)), []);
					await extra(true);
					const starter = { ...spot, path: join(dirname(path), "starter.myaml"), title: "Roadmap: next" };
					const create = (path = starter.path) =>
						worker(async (agent) => (await agent.get(MindmapStarter, {})).create({ ...starter, path }, agent));
					const directChange = () =>
						worker(async (agent) => (await agent.get(MindmapService, {})).changeMap(change, agent));
					await assert.rejects(directChange(), /switched off/);
					await assert.rejects(create(), /switched off/);
					await flip("change", true);
					const outsideDir = join(server.home, "other-maps");
					const outsideChild = join(outsideDir, "child");
					const createAlias = join(folder, "create-alias");
					await mkdir(outsideChild, { recursive: true });
					await symlink(outsideChild, createAlias, "dir");
					// Use the original spelling, not join(), which would remove the parent step.
					const name = "refused.myaml";
					await assert.rejects(create(`${createAlias}${sep}..${sep}${name}`), /normalized Mindmap path/);
					await assert.rejects(readFile(join(outsideDir, name)), { code: "ENOENT" });
					await assert.rejects(readFile(join(folder, name)), { code: "ENOENT" });
					await assert.rejects(create(join(folder, "nul\0.myaml")), /normalized Mindmap path/);
					await assert.rejects(create(join(path, name)), /existing parent folder/);
					const created = await create();
					const seeded = await worker(async (agent) =>
						(await agent.get(MindmapService, {})).readFile({ ...spot, path: created.path }, agent),
					);
					assert.equal(seeded.revision, created.revision);
					assert.match(seeded.content, /title: "Roadmap: next"/);
					await assert.rejects(create(), /already exists/);
					await worker(async (agent) => {
						const svc = await agent.get(MindmapService, {});
						await assert.rejects(
							svc.changeMap(
								{
									...change,
									operations: [...change.operations, { op: "reorderNode", id: "leaf", index: 0, delta: 1 }],
								},
								agent,
							),
							/exactly one/,
						);
						await assert.rejects(
							svc.changeMap(
								{
									...change,
									operations: [...change.operations, { op: "addNode", parentId: "root", text: "\ud800" }],
								},
								agent,
							),
							/valid UTF-8/,
						);
						assert.equal(await readFile(path, "utf8"), initial);
						assert.deepEqual(
							(await withTicks(await agent.get(MindmapRoom, spot), "worker")!.inspect({}, agent)).activity,
							[],
						);
					});

					const realpath = fs.realpath;
					let pathChecks = 0;
					try {
						// Hold the guard's final canonicalization on the fixture file alone, restoring the SDK binding always.
						fs.realpath = (async (...args: Parameters<typeof realpath>) => {
							const result = await realpath(...args);
							if (args[0] === path && ++pathChecks === 2) await extra(false);
							return result;
						}) as typeof realpath;
						syncBuiltinESMExports();
						await assert.rejects(directChange(), /File editor/);
						assert.ok(pathChecks >= 2);
					} finally {
						fs.realpath = realpath;
						syncBuiltinESMExports();
					}
					assert.equal(await readFile(path, "utf8"), initial);
					assert.deepEqual(await until(shared.activity, () => true, scoped(call)), []);
					await extra(true);
					harness.respond([
						() =>
							fauxAssistantMessage(
								fauxToolCall(CODEMODE_TOOL_NAME, {
									code: `return await tools.rcarmo__mindmap__map__change(${JSON.stringify({ path, expectedRevision: base.revision, operations: change.operations, animate: false })});`,
								}),
								{ stopReason: "toolUse" },
							),
						() => fauxAssistantMessage("Done."),
					]);
					assert.equal((await harness.ask(test.name, ctx)).status, "done");
					const outcome = harness.results().at(-1);
					assert.ok(outcome && !outcome.isError, outcome?.text);
					assert.match(outcome.text, /"ok":\s*true/);
					const committed = await readFile(path, "utf8");
					assert.equal(committed, initial.replace("title: Leaf", "title: Edited by agent"));
					const [own] = await until(shared.activity, (list) => list.length === 1, scoped(call));
					assert.deepEqual([own?.actor.kind, own?.updatedNodeIds], ["agent", ["leaf"]]);
					const [external] = await until(separate.activity, (list) => list.length === 1, scoped(call));
					assert.equal(external?.actor.kind, "external");
					assert.equal(external?.actor.name, "External file update");
					await worker(async (agent) => {
						const svc = await agent.get(MindmapService, {});
						const stale = await svc.changeMap(change, agent);
						assert.ok(!stale.ok && stale.reason === "stale");
						assert.equal(stale.currentRevision, own?.revision);
						const result = await svc.changeMap({ ...change, expectedRevision: own!.revision }, agent);
						assert.ok(result.ok);
						assert.equal(result.revision, own?.revision);
						assert.deepEqual(result.touchedNodeIds, []);
						assert.deepEqual(result.touchedLinks, []);
					});
					assert.equal((await until(shared.activity, () => true, scoped(call))).length, 1);

					const trivia = `${committed.replace("title: Edited by agent", "title:    External label")}\n`;
					await writeFile(path, trivia);
					const [, fileChange] = await until(shared.activity, (list) => list.length === 2, scoped(call));
					assert.equal(fileChange?.actor.kind, "external");
					await worker(async (agent) => {
						const svc = await agent.get(MindmapService, {});
						const request = { ...change, expectedRevision: fileChange!.revision };
						const unchanged = await svc.changeMap(
							{ ...request, operations: [{ op: "updateNode", id: "leaf", text: "External label" }] },
							agent,
						);
						assert.ok(unchanged.ok && unchanged.revision === fileChange!.revision);
						assert.equal(await readFile(path, "utf8"), trivia);
						const result = await svc.changeMap(request, agent);
						assert.ok(result.ok);
					});
					assert.equal(await readFile(path, "utf8"), committed);
					const restored = await until(shared.activity, (list) => list.length === 3, scoped(call));
					assert.deepEqual(
						restored.map(({ actor }) => actor.kind),
						["agent", "external", "agent"],
					);
					assert.equal(restored.at(-1)?.revision, own?.revision);
					await worker(async (agent) => {
						const svc = await agent.get(MindmapService, {});
						const result = await svc.changeMap(
							{
								...spot,
								expectedRevision: own!.revision,
								operations: [
									{ op: "updateNode", id: "leaf", text: "Temporary" },
									{ op: "updateNode", id: "leaf", text: "Edited by agent" },
									{ op: "updateNode", id: "root", text: "Updated root" },
								],
							},
							agent,
						);
						assert.ok(result.ok);
						assert.deepEqual(result.touchedNodeIds, ["root"]);
						assert.deepEqual(
							(await until(shared.activity, (rows) => rows.length === 4, scoped(call))).at(-1)?.updatedNodeIds,
							["root"],
						);
					});
				}, ctx);
				assert.deepEqual(server.errors, []);
			} finally {
				await other.close(ctx);
			}
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
