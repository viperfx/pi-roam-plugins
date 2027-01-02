import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	ThingsList,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { FileEditorRole, KanbanAgentService, KanbanBoardFeed, KanbanService, KanbanToolsKind } from "../contract.ts";

const STARTER = `---

## Backlog

- [ ] Explore [[../shared/backlog|Shared backlog]]
- [ ] Read the docs

## Done

- [x] Ship board
`;

async function stageKanban() {
	const root = await mkdtemp(join(tmpdir(), "kanban-stage-"));
	const close = () => rm(root, { recursive: true, force: true });
	try {
		await stagePlugin(root, "kanban");
		return { root, close };
	} catch (err) {
		await close();
		throw err;
	}
}

async function pausedFileCall<T>(
	target: string,
	at: number,
	run: () => Promise<T>,
	revoke: () => Promise<unknown>,
	expected: RegExp,
	method: "realpath" | "lstat" | "open" = "realpath",
) {
	const real = fs[method];
	const hit = Promise.withResolvers<void>(),
		resume = Promise.withResolvers<void>();
	let count = 0;
	fs[method] = (async (path: Parameters<typeof fs.realpath>[0], ...args: unknown[]) => {
		if (path === target && ++count === at) {
			hit.resolve();
			await resume.promise;
		}
		return Reflect.apply(real, fs, [path, ...args]);
	}) as typeof fs.realpath & typeof fs.lstat & typeof fs.open;
	syncBuiltinESMExports();
	try {
		const pending = run().then(
			(value) => ({ value }),
			(error) => ({ error }),
		);
		await Promise.race([hit.promise, pending]);
		assert.equal(count, at);
		await revoke();
		resume.resolve();
		const answer = await pending;
		assert.ok("error" in answer, JSON.stringify(answer));
		assert.match(String(answer.error), expected);
	} finally {
		resume.resolve();
		fs[method] = real as typeof fs.realpath & typeof fs.lstat & typeof fs.open;
		syncBuiltinESMExports();
	}
}

it("enforces person-only machine RBAC, pre/post-canonical .kanban.md checks, revision conflict handling and scoped worker tools", async (test) => {
	const { root, close } = await stageKanban();
	test.after(close);

	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const adminPerson = await owner(server, ctx);
		const admin = await server.client(adminPerson, ctx);
		const machine = await admin.root(async (call) => {
			const ref = await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" });
			const list = await ref.list.watch(call);
			try {
				const found = list.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				assert.ok(found);
				return found;
			} finally {
				await list.stop();
			}
		}, ctx);

		const workRoot = join(server.home, "boards");
		const teamDir = join(workRoot, "team");
		const sharedDir = join(workRoot, "shared");
		const outsideDir = join(server.home, "private-outside");
		await mkdir(teamDir, { recursive: true });
		await mkdir(sharedDir, { recursive: true });
		await mkdir(outsideDir, { recursive: true });

		const boardPath = join(teamDir, "current.kanban.md");
		const linkedPath = join(sharedDir, "backlog.kanban.md");
		const plainMdPath = join(teamDir, "README.md");
		const unsupportedPath = join(teamDir, "malformed.kanban.md");
		const outsideBoard = join(outsideDir, "secret.kanban.md");
		const outsideSymlinkBoard = join(outsideDir, "outside-link.kanban.md");
		const missingOutsideBoard = join(outsideDir, "missing-secret.kanban.md");
		const formatSwapLink = join(teamDir, "disguised.kanban.md");
		const escapeLink = join(teamDir, "escaped.kanban.md");
		const danglingEscapeLink = join(teamDir, "dangling-escaped.kanban.md");

		await Promise.all([
			writeFile(boardPath, STARTER, "utf8"),
			writeFile(linkedPath, "## Shared\n\n- [ ] Cross-team item\n", "utf8"),
			writeFile(plainMdPath, "# Plain Markdown\n\nNot a board.\n", "utf8"),
			writeFile(unsupportedPath, "## Backlog\n\nUnindented prose inside lane.\n\n- [ ] Task\n", "utf8"),
			writeFile(outsideBoard, "## Secret\n\n- [ ] Classified\n", "utf8"),
			symlink(outsideBoard, outsideSymlinkBoard),
			symlink(plainMdPath, formatSwapLink),
			symlink(outsideBoard, escapeLink),
			symlink(missingOutsideBoard, danglingEscapeLink),
		]);

		const harness = await testHarness(
			server,
			{
				plugins: [root, TEST_PLACES, builtInPlugin("environments")],
				settings: "agent thing",
				location: { machine, folder: workRoot as FolderPath },
			},
			ctx,
		);

		try {
			const workspace = harness.workspace;
			const viewer = await person(server, { name: "Viewer", in: [workspace], role: "viewer" }, ctx);
			const reader = await server.client(viewer, ctx);
			const outsider = await server.client(await person(server, { name: "Outsider" }, ctx), ctx);

			await admin.root(async (call) => {
				const service = await call.get(KanbanService, {});

				// Requiring explicit machine (never silently guessing a default machine)
				await assert.rejects(service.findFiles({ workspace, query: "" }, call), /Select a workspace machine/);

				const search = await service.findFiles({ workspace, machine, folder: workRoot, query: "" }, call);
				assert.ok(search.items.some((i) => i.path.endsWith("current.kanban.md")));
				assert.equal(
					search.items.some((i) => i.path.endsWith("README.md")),
					false,
				);

				// Path steps are independent of a conversation working folder which has disappeared.
				const gone = join(workRoot, "removed-working-folder");
				await mkdir(gone);
				await rm(gone, { recursive: true });
				for (const query of [join(teamDir, "curr"), "~/boards/team/curr"]) {
					const found = await service.findFiles({ workspace, machine, folder: gone, query }, call);
					assert.ok(found.items.some((item) => item.path === boardPath));
				}
				const dirAlias = join(workRoot, "lookup-alias");
				for (const query of [join(dirAlias, "curr"), "~/boards/lookup-alias/curr"]) {
					await symlink(teamDir, dirAlias, "dir");
					await pausedFileCall(
						boardPath,
						1,
						() => service.findFiles({ workspace, machine, folder: gone, query }, call),
						async () => {
							await unlink(dirAlias);
							await symlink(sharedDir, dirAlias, "dir");
						},
						/search folder changed/i,
					);
					const fresh = await service.findFiles({ workspace, machine, folder: gone, query }, call);
					assert.ok(!fresh.items.some((item) => item.path === boardPath));
					await unlink(dirAlias);
				}

				// Plain Markdown and symlink-to-plain-Markdown are refused
				await assert.rejects(service.openBoard({ workspace, machine, path: plainMdPath }, call), /\.kanban\.md/);
				await assert.rejects(
					service.openBoard({ workspace, machine, path: formatSwapLink }, call),
					/changes file format through a symbolic link/,
				);

				const resolvedPlain = await service.resolveTarget({ workspace, machine, target: plainMdPath }, call);
				assert.equal(resolvedPlain.kind, "invalid");

				// Wiki-link resolution relative to current board
				const resolvedShared = await service.resolveTarget(
					{
						workspace,
						machine,
						baseBoardPath: boardPath,
						target: "../shared/backlog",
					},
					call,
				);
				assert.equal(resolvedShared.kind, "board");
				if (resolvedShared.kind === "board") {
					assert.ok(resolvedShared.resolvedPath.endsWith("/boards/shared/backlog.kanban.md"));
				}

				const resolvedMissing = await service.resolveTarget(
					{
						workspace,
						machine,
						baseBoardPath: boardPath,
						target: "does-not-exist",
					},
					call,
				);
				assert.equal(resolvedMissing.kind, "missing");

				// Open, save, conflict detection and missing-file safety
				const opened = await service.openBoard({ workspace, machine, path: boardPath }, call);
				assert.equal(opened.writable, true);
				assert.equal(opened.formatEditable, true);
				assert.equal(opened.content, STARTER);

				const edited = STARTER.replace("- [ ] Read the docs", "- [x] Read the docs");
				const saved = await service.saveBoard(
					{
						workspace,
						machine,
						path: opened.path,
						content: edited,
						expectedRevision: opened.revision,
					},
					call,
				);
				assert.equal(saved.ok, true);
				assert.equal(await readFile(boardPath, "utf8"), edited);

				// Saving with stale revision returns conflict without overwriting newer disk text
				const conflictRes = await service.saveBoard(
					{
						workspace,
						machine,
						path: opened.path,
						content: STARTER,
						expectedRevision: opened.revision,
					},
					call,
				);
				assert.equal(conflictRes.ok, false);
				if (!conflictRes.ok) {
					assert.equal(conflictRes.reason, "conflict");
					if (conflictRes.reason === "conflict") {
						assert.equal(conflictRes.remoteContent, edited);
					}
				}
				assert.equal(await readFile(boardPath, "utf8"), edited);

				// Malformed/unsupported files open read-only (`formatEditable: false`) and refuse lossy saves
				const badSnap = await service.openBoard({ workspace, machine, path: unsupportedPath }, call);
				assert.equal(badSnap.formatEditable, false);
				assert.ok(badSnap.unsupportedReason);
				await assert.rejects(
					service.saveBoard(
						{
							workspace,
							machine,
							path: badSnap.path,
							content: "## Backlog\n\n- [ ] Overwrite attempt\n",
							expectedRevision: badSnap.revision,
						},
						call,
					),
					/unsupported/i,
				);

				// Missing file on save returns reason: "missing" and does not recreate the file
				const tempBoard = join(teamDir, "ephemeral.kanban.md");
				await writeFile(tempBoard, "## Temp\n\n- [ ] Ephemeral\n", "utf8");
				const tempOpened = await service.openBoard({ workspace, machine, path: tempBoard }, call);
				await unlink(tempBoard);
				const missingSave = await service.saveBoard(
					{
						workspace,
						machine,
						path: tempOpened.path,
						content: "## Temp\n\n- [x] Ephemeral\n",
						expectedRevision: tempOpened.revision,
					},
					call,
				);
				assert.deepEqual(missingSave, {
					ok: false,
					reason: "missing",
					error: "The board file was removed on disk. Your draft was not saved.",
				});

				// In-workspace symlink retargeting guard (both file-level A -> B and parent-dir sub -> other-sub):
				// Rejects saveBoard AND openBoard reload when resolved canonical path != frozen canonical target,
				// without writing B or leaking B's revision/content!
				const retargetA = join(teamDir, "board-a.kanban.md");
				const retargetB = join(teamDir, "victim-b.kanban.md");
				const victimContent = "## Victim B\n\n- [ ] Secret B item\n";
				await writeFile(retargetA, "## Board A\n\n- [ ] Original A\n", "utf8");
				await writeFile(retargetB, victimContent, "utf8");

				const snapA = await service.openBoard({ workspace, machine, path: retargetA }, call);
				const snapB = await service.openBoard({ workspace, machine, path: retargetB }, call);
				assert.notEqual(snapA.path, snapB.path);

				// Replace A with an in-workspace symlink pointing to B
				await unlink(retargetA);
				await symlink(retargetB, retargetA);

				let saveRetargetErr = "";
				try {
					await service.saveBoard(
						{
							workspace,
							machine,
							path: snapA.path,
							content: "## Board A\n\n- [x] Edited A\n",
							expectedRevision: snapA.revision,
						},
						call,
					);
				} catch (err) {
					saveRetargetErr = String(err);
				}
				assert.match(saveRetargetErr, /symbolic link/i);
				assert.doesNotMatch(saveRetargetErr, new RegExp(snapB.revision));
				assert.doesNotMatch(saveRetargetErr, /Secret B item/);
				assert.equal(await readFile(retargetB, "utf8"), victimContent);

				// Reloading with expectedCanonicalPath = snapA.path ALSO refuses retargeting without reading B!
				await assert.rejects(
					service.openBoard(
						{
							workspace,
							machine,
							path: snapA.path,
							expectedCanonicalPath: snapA.path,
						},
						call,
					),
					/symbolic link.*retarget/i,
				);

				// Following relative links from retargeted `baseBoardPath` (`team/board-a -> shared/backlog`) ALSO refuses
				// to rebase relative links onto `shared/`!
				await unlink(retargetA);
				await symlink(linkedPath, retargetA);
				await assert.rejects(
					service.resolveTarget(
						{
							workspace,
							machine,
							baseBoardPath: snapA.path,
							target: "backlog",
						},
						call,
					),
					/Base board canonical target changed through a symbolic link/,
				);

				// Parent-directory symlink retargeting inside allowed workspace (`sub-a -> sub-b`)
				const subA = join(teamDir, "sub-a");
				const subB = join(teamDir, "sub-b");
				await mkdir(subA, { recursive: true });
				await mkdir(subB, { recursive: true });
				const nestedA = join(subA, "plan.kanban.md");
				const nestedB = join(subB, "plan.kanban.md");
				await writeFile(nestedA, "## Sub A\n\n- [ ] A\n", "utf8");
				await writeFile(nestedB, victimContent, "utf8");
				const snapNestedA = await service.openBoard({ workspace, machine, path: nestedA }, call);
				await rm(subA, { recursive: true, force: true });
				await symlink(subB, subA);

				await assert.rejects(
					service.saveBoard(
						{
							workspace,
							machine,
							path: snapNestedA.path,
							content: "## Sub A\n\n- [x] A\n",
							expectedRevision: snapNestedA.revision,
						},
						call,
					),
					/symbolic link/i,
				);
				await assert.rejects(
					service.openBoard(
						{
							workspace,
							machine,
							path: snapNestedA.path,
							expectedCanonicalPath: snapNestedA.path,
						},
						call,
					),
					/symbolic link.*retarget/i,
				);
				assert.equal(await readFile(nestedB, "utf8"), victimContent);
			}, ctx);

			// Viewer (Read-only) receives writable: false, gets typed readonly refusal on save, and cannot follow escaping symlinks
			await reader.root(async (call) => {
				const service = await call.get(KanbanService, {});
				const snap = await service.openBoard({ workspace, machine, path: boardPath }, call);
				assert.equal(snap.writable, false);
				const readonlySave = await service.saveBoard(
					{
						workspace,
						machine,
						path: snap.path,
						content: snap.content,
						expectedRevision: snap.revision,
					},
					call,
				);
				assert.deepEqual(readonlySave, {
					ok: false,
					reason: "readonly",
					error: "Saving a board requires Use access on the machine.",
				});
				await assert.rejects(
					service.openBoard({ workspace, machine, path: outsideBoard }, call),
					/outside this place's folders/,
				);
				// Unauthorized `expectedCanonicalPath` must NOT probe outside paths before `reachablePath` authorization:
				// outside symlink, outside regular file, and outside missing file all yield identical errors!
				for (const unauthorizedCandidate of [outsideSymlinkBoard, outsideBoard, missingOutsideBoard]) {
					await assert.rejects(
						service.openBoard(
							{
								workspace,
								machine,
								path: unauthorizedCandidate,
								expectedCanonicalPath: unauthorizedCandidate,
							},
							call,
						),
						/outside this place's folders/,
					);
				}
				const mismatchErrors: string[] = [];
				for (const unauthorizedExpected of [outsideSymlinkBoard, outsideBoard, missingOutsideBoard]) {
					try {
						await service.openBoard(
							{
								workspace,
								machine,
								path: boardPath,
								expectedCanonicalPath: unauthorizedExpected,
							},
							call,
						);
					} catch (err) {
						mismatchErrors.push(err instanceof Error ? err.message : String(err));
					}
				}
				assert.equal(mismatchErrors.length, 3);
				assert.equal(mismatchErrors[0], mismatchErrors[1]);
				assert.equal(mismatchErrors[1], mismatchErrors[2]);
				// Outside missing paths and dangling symlinks receive the exact same outside-folders refusal (no existence oracle)
				await assert.rejects(
					service.resolveTarget({ workspace, machine, target: outsideBoard }, call),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget({ workspace, machine, target: missingOutsideBoard }, call),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget(
						{
							workspace,
							machine,
							baseBoardPath: boardPath,
							target: "./escaped.kanban.md",
						},
						call,
					),
					/outside this place's folders/,
				);
				await assert.rejects(
					service.resolveTarget(
						{
							workspace,
							machine,
							baseBoardPath: boardPath,
							target: "./dangling-escaped.kanban.md",
						},
						call,
					),
					/outside this place's folders/,
				);
			}, ctx);

			// Outsider has no access
			await outsider.root(async (call) => {
				const service = await call.get(KanbanService, {});
				await assert.rejects(service.openBoard({ workspace, machine, path: boardPath }, call), /machine|access/i);
			}, ctx);

			// Create a deep >200-char board path to exercise the ShownPart 200-char picker fallback
			const deepDir = join(teamDir, "a".repeat(80), "b".repeat(80), "c".repeat(40));
			await mkdir(deepDir, { recursive: true });
			const deepBoard = join(deepDir, "roadmap.kanban.md");
			await writeFile(deepBoard, "## Deep\n\n- [ ] Long path board\n", "utf8");
			const otherMachine = ids.thing("remote-peer", Machine);

			// Worker tools ( ShownPart 200-char fallback, machine-scoped close)
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `
								const ns = await api("rcarmo__kanban");
								const snapshot = await tools.rcarmo__kanban__board__read({path:"team/current.kanban.md"});
if(snapshot.lanes[0].title!=="Backlog") throw Error("Missing lanes");
let blocked=false;
try { await tools.rcarmo__kanban__board__change({path:snapshot.path,expectedRevision:snapshot.revision,operations:[{op:"add_lane",title:"NO"}]}); } catch (e) { blocked=String(e).includes("File editor"); }
if(!blocked) throw Error("Viewer + Work must not change files");
const opened = await tools.rcarmo__kanban__board__open({ path: "team/current.kanban.md" });
								const longOpened = await tools.rcarmo__kanban__board__open({ path: ${JSON.stringify(deepBoard)} });
								const closed = await tools.rcarmo__kanban__board__close({ path: "team/current.kanban.md" });
								const remoteClosed = await tools.rcarmo__kanban__board__close({
									machine: ${JSON.stringify(otherMachine)},
									path: "/nonexistent/on/local/remote-board.kanban.md"
								});
								let remoteRelRejected = false;
								try {
									await tools.rcarmo__kanban__board__close({
										machine: ${JSON.stringify(otherMachine)},
										path: "relative-board.kanban.md"
									});
								} catch (err) {
									remoteRelRejected = String(err).includes("target machine");
								}
								let plainRejected = false;
								try {
									await tools.rcarmo__kanban__board__open({ path: "team/README.md" });
								} catch (err) {
									plainRejected = String(err).includes(".kanban.md");
								}
								let disguisedRejected = false;
								try {
									await tools.rcarmo__kanban__board__open({ path: "team/disguised.kanban.md" });
								} catch (err) {
									disguisedRejected = String(err).includes("symbolic link");
								}
								return { ns, opened, longOpened, closed, remoteClosed, remoteRelRejected, plainRejected, disguisedRejected };
							`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Checked Kanban pane tools."),
			]);
			assert.equal((await harness.ask("Check Kanban tools", ctx)).status, "done");
			const result = harness.results().at(-1);
			assert.ok(result && !result.isError, result?.text);
			assert.match(result.text, /"opened":true/);
			assert.match(result.text, /"pickerFallback":true/);
			assert.match(result.text, /"requested":true/);
			assert.match(result.text, /"remoteRelRejected":true/);
			assert.match(result.text, /"plainRejected":true/);
			assert.match(result.text, /"disguisedRejected":true/);
			assert.doesNotMatch(result.text, /rcarmo__kanban__board__write|rcarmo__kanban__write/);
			const { session } = harness;
			const spot = { machine, path: boardPath };
			const by = { kind: "person", person: adminPerson.person } as const;
			const { thing } = await server.host.root(
				async (call) =>
					makeThing(
						await call.get(Things, {}),
						KanbanToolsKind,
						{ workspace, name: "Board tools", input: { disabled: [] }, by },
						call,
					),
				ctx,
			);
			const store = await thingsStore(server.host, ctx);
			const grant = (enabled: boolean) =>
				store.setRole(
					{
						workspace,
						thing,
						party: { kind: "agent", session },
						by,
						source: { kind: "manual" },
						role: "editor",
						extras: enabled ? [FileEditorRole.name] : [],
					},
					ctx,
				);
			await grant(false);
			await admin.root(async (call) => {
				await assert.rejects(call.get(KanbanAgentService, { session }));
			}, ctx);
			const scope = { workspace, ...spot };
			const readFeed = async (tab: string, revision: string, asReader = true) =>
				(asReader ? reader : admin).root(
					async (call) =>
						(await call.get(KanbanBoardFeed, scope)).sync(
							{ tab, revision, cursor: null, focusTargetId: null },
							call,
						),
					ctx,
				);
			const beforeFile = await readFile(boardPath, "utf8");
			const initial = await readFeed("personTab", "0".repeat(64));
			await readFeed("personTab", initial.revision);
			const editSwitch = async (tool: "change" | "guide" | "read" | "open", on: boolean) =>
				admin.root(async (call) => {
					const ref = withTicks(await call.get(KanbanToolsKind.contract, { workspace, thing }), "edit");
					assert.ok(ref);
					await ref.switchTool({ tool, on }, call);
				}, ctx);
			// The Code Mode fixture used the same worker. Start the SDK probes in
			// a new rate window regardless of machine speed or wall-clock alignment.
			await delay(1050);
			await harness.host.root(async (call) => {
				const service = await call.get(KanbanAgentService, { session });
				const board = await service.readBoard(spot, call);
				assert.ok(board.views.some((v) => v.tab === "personTab"));
				const guide = { revision: board.revision, focusTargetId: board.lanes[0]!.id };
				await assert.rejects(
					service.guideBoard({ ...spot, guide: { ...guide, focusTargetId: "foreign" } }, call),
					/Unknown board item/,
				);
				await assert.rejects(
					service.guideBoard({ ...spot, guide: { ...guide, revision: "0".repeat(64) } }, call),
					/Stale guide/,
				);
				await editSwitch("guide", false);
				await assert.rejects(service.guideBoard({ ...spot, guide }, call), /switched off/);
				await editSwitch("guide", true);
				await service.guideBoard({ ...spot, guide }, call);
				const personView = await readFeed("adminTab", board.revision, false);
				assert.ok(personView.here.some((v) => v.tab === "personTab" && v.by.kind === "person"));
				assert.ok(personView.here.some((v) => v.tab === "guide" && v.by.kind === "agent"));
				await editSwitch("read", false);
				await assert.rejects(service.readBoard(spot, call), /switched off/);
				await editSwitch("read", true);
				for (const path of [outsideBoard, escapeLink, missingOutsideBoard])
					await assert.rejects(service.readBoard({ ...spot, path }, call), /outside this place's folders/);
				const request = {
					...spot,
					expectedRevision: board.revision,
					operations: [{ op: "add_lane" as const, title: "QA" }],
				};
				const starter = { ...spot, path: join(dirname(boardPath), "starter.kanban.md"), lanes: ["Ready", "Done"] };
				await assert.rejects(service.createBoard(starter, call), /File editor/);
				await assert.rejects(service.changeBoard(request, call), /File editor/);
				await grant(true);
				await editSwitch("change", false);
				await assert.rejects(service.changeBoard(request, call), /switched off/);
				await editSwitch("change", true);
				await assert.rejects(
					service.createBoard({ ...starter, path: outsideBoard }, call),
					/outside this place's folders/,
				);
				const outsideChild = join(outsideDir, "child");
				const createAlias = join(teamDir, "create-alias");
				await mkdir(outsideChild);
				await symlink(outsideChild, createAlias, "dir");
				// Use the original spelling, not join(), which would remove the parent step.
				const name = "refused.kanban.md";
				await assert.rejects(
					service.createBoard({ ...starter, path: `${createAlias}${sep}..${sep}${name}` }, call),
					/normalized board path/,
				);
				await assert.rejects(readFile(join(outsideDir, name)), { code: "ENOENT" });
				await assert.rejects(readFile(join(teamDir, name)), { code: "ENOENT" });
				await assert.rejects(
					service.createBoard({ ...starter, path: join(teamDir, "nul\0.kanban.md") }, call),
					/normalized board path/,
				);
				await assert.rejects(
					service.createBoard({ ...starter, path: join(boardPath, name) }, call),
					/existing parent folder/,
				);
				const created = await service.createBoard(starter, call);
				const seeded = await service.readBoard({ machine: starter.machine, path: starter.path }, call);
				assert.equal(seeded.revision, created.revision);
				assert.deepEqual(
					seeded.lanes.map(({ title }) => title),
					["Ready", "Done"],
				);
				await assert.rejects(service.createBoard(starter, call), /already exists/);
				const stale = await service.changeBoard(
					{ ...request, expectedRevision: board.revision.slice(0, 8) + "0".repeat(56) },
					call,
				);
				assert.equal(stale.ok, false);
				if (!stale.ok) assert.equal(stale.reason, "conflict");
				const result = await service.changeBoard(request, call);
				assert.equal(result.ok, true);
				assert.match(await readFile(boardPath, "utf8"), /## QA/);
				const next = await readFeed("personTab", board.revision);
				assert.equal(next.activity[0]?.source, "agent");
				assert.ok(next.here.every((v) => v.tab === "commit" && v.revision === next.revision));
				await writeFile(boardPath, beforeFile);
				let external = next;
				for (let tries = 0; tries < 15 && external.revision !== board.revision; tries++) {
					await delay(100);
					external = await readFeed("personTab", board.revision);
				}
				assert.equal(external.revision, board.revision);
				assert.equal(external.activity[0]?.source, "external");
				assert.equal(external.activity[0]?.actorKey, undefined);
				await grant(false);
				await assert.rejects(service.changeBoard(request, call), /File editor/);
				await grant(true);
				const work = (on: boolean) =>
					store.setRole(
						{
							workspace,
							thing: machine,
							party: { kind: "agent", session },
							by,
							source: { kind: "manual" },
							role: on ? "editor" : "none",
						},
						ctx,
					);
				await delay(1050);
				for (const [flip, expected] of [
					[(on: boolean) => editSwitch("change", on), /switched off/],
					[work, /requires Work|switched off/],
					[grant, /File editor/],
				] as const) {
					await pausedFileCall(
						boardPath,
						2,
						() => service.changeBoard(request, call),
						() => flip(false),
						expected,
					);
					assert.equal(await readFile(boardPath, "utf8"), beforeFile);
					await flip(true);
				}
			}, ctx);
			const revokeViewer = () =>
				store.setRole(
					{
						workspace,
						thing: machine,
						party: { kind: "person", person: viewer.person },
						by,
						source: { kind: "manual" },
						role: "none",
					},
					ctx,
				);
			await pausedFileCall(
				boardPath,
				1,
				() => readFeed("revoked", "0".repeat(64)),
				revokeViewer,
				/access was revoked/,
			);
			const editViewer = () =>
				store.setRole(
					{
						workspace,
						thing: machine,
						party: { kind: "person", person: viewer.person },
						by,
						source: { kind: "manual" },
						role: "editor",
					},
					ctx,
				);
			await editViewer();
			await reader.root(async (c) => {
				const service = await c.get(KanbanService, {}),
					base = await service.openBoard(scope, c);
				await pausedFileCall(
					boardPath,
					2,
					() =>
						service.saveBoard(
							{
								...scope,
								content: beforeFile.replace("## Done", "## Never written"),
								expectedRevision: base.revision,
							},
							c,
						),
					revokeViewer,
					/access was revoked/,
				);
				assert.equal(await readFile(boardPath, "utf8"), beforeFile);
			}, ctx);
			await editViewer();
			await reader.root(async (c) => {
				const service = await c.get(KanbanService, {});
				await pausedFileCall(
					teamDir,
					1,
					() => service.findFiles({ workspace, machine, folder: teamDir, query: "current" }, c),
					revokeViewer,
					/access|machine/i,
				);
			}, ctx);
			await editViewer();
			await reader.root(async (c) => {
				const service = await c.get(KanbanService, {});
				await pausedFileCall(
					boardPath,
					1,
					() => service.resolveTarget({ workspace, machine, target: boardPath }, c),
					revokeViewer,
					/access|machine/i,
				);
			}, ctx);
			await editViewer();
			// Separate aborting I/O and net-diff probes from the earlier permission burst.
			await delay(1050);
			await harness.host.root(async (c) => {
				const service = await c.get(KanbanAgentService, { session });
				await pausedFileCall(
					boardPath,
					1,
					() => service.openTarget(spot, c),
					() => editSwitch("open", false),
					/switched off/i,
					"lstat",
				);
				await editSwitch("open", true);
				const alias = join(teamDir, "opening-alias.kanban.md");
				await symlink(boardPath, alias);
				await pausedFileCall(
					boardPath,
					1,
					() => service.openTarget({ ...spot, path: alias }, c),
					async () => {
						await unlink(alias);
						await symlink(linkedPath, alias);
					},
					/target changed/i,
					"lstat",
				);

				await unlink(alias);
				await symlink(boardPath, alias);
				const before = await service.readBoard({ ...spot, path: alias }, c);
				assert.equal(before.path, boardPath);
				await pausedFileCall(
					boardPath,
					1,
					() => service.readBoard({ ...spot, path: alias }, c),
					async () => {
						await unlink(alias);
						await symlink(linkedPath, alias);
					},
					/target changed/i,
					"open",
				);
				const after = await service.readBoard({ ...spot, path: alias }, c);
				assert.equal(after.path, linkedPath);

				const reorderedPath = join(teamDir, "reordered.kanban.md");
				const duplicatesPath = join(teamDir, "duplicates.kanban.md");
				await writeFile(reorderedPath, "## Lane\n\n- [ ] One\n- [ ] Two\n");
				await writeFile(duplicatesPath, "## Lane\n\n- [ ] One\n- [ ] One\n");
				const ordered = await service.readBoard({ ...spot, path: reorderedPath }, c);
				const card = { id: ordered.lanes[0]!.cards[0]!.id };
				const reordered = await service.changeBoard(
					{
						...spot,
						path: reorderedPath,
						expectedRevision: ordered.revision,
						operations: [
							{ op: "archive_card", card },
							{ op: "restore_card", card, atIndex: 1 },
						],
					},
					c,
				);
				assert.ok(reordered.ok);
				assert.match(await readFile(reorderedPath, "utf8"), /Two\n- \[ \] One/);
				assert.ok(reordered.items.some((item) => item.kind === "card_moved" && item.titleExcerpt === "One"));
				const same = await service.readBoard({ ...spot, path: duplicatesPath }, c);
				const noop = await service.changeBoard(
					{
						...spot,
						path: duplicatesPath,
						expectedRevision: same.revision,
						operations: [
							{ op: "move_card", card: { id: same.lanes[0]!.cards[0]!.id }, toLane: { index: 0 }, toIndex: 1 },
						],
					},
					c,
				);
				assert.ok(noop.ok);
				assert.equal(noop.revision, same.revision);
				assert.equal(noop.totalChanges, 0);
				assert.deepEqual(noop.items, []);
			}, ctx);

			const competing = await reader.root(async (c) => {
				const service = await c.get(KanbanService, {}),
					base = await service.openBoard(scope, c);
				return Promise.all([
					service.saveBoard(
						{
							...scope,
							content: beforeFile.replace("## Done", "## Human update"),
							expectedRevision: base.revision,
						},
						c,
					),
					harness.host.root(
						async (worker) =>
							(await worker.get(KanbanAgentService, { session })).changeBoard(
								{
									...spot,
									expectedRevision: base.revision,
									operations: [{ op: "add_lane", title: "Agent update" }],
								},
								worker,
							),
						ctx,
					),
				]);
			}, ctx);
			assert.equal(competing.filter((r) => r.ok).length, 1);
			assert.deepEqual(server.errors, []);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await server.close(ctx);
	}
});
