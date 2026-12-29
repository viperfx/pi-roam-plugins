import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as ctx,
	type FolderPath,
	idOf,
	PI_WORKSPACE,
	sessionOf,
	ThingsList,
	until,
	type ViewId,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	callAnswer,
	DESKTOP,
	ids,
	openPage,
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	targetPath,
	testModelProvider,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { ViewerPaneUpdates, ViewerService } from "../contract.ts";

it(
	"renders and reloads a real worker’s Viewer slot in the browser, within each reader’s access",
	{ skip: BROWSER_SKIP, timeout: 100_000 },
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "viewer-agent-slot-"));
		test.after(() => rm(root, { force: true, recursive: true }));
		await stagePlugin(root, "viewer", ["three"]);
		const page = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: DESKTOP },
			ctx,
		);
		const { server, browser, as } = page;
		try {
			const admin = await server.client(as, ctx);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const machine = await admin.root(async (call) => {
				const list = (await call.get(ThingsList, { workspace: PI_WORKSPACE, kind: Machine.name, from: "" })).list;
				const rows = await until(
					list,
					(value) => value.rows.some((row) => !!idOf(Machine, row)),
					within("test machine", call),
				);
				return rows.rows.map((row) => idOf(Machine, row)).find(Boolean)!;
			}, ctx);
			const folder = join(server.home, "project") as FolderPath;
			await mkdir(folder);
			const visible = join(folder, "diagram-note.txt");
			const restricted = join(server.home, "restricted-fixture.txt");
			await writeFile(visible, "First generated output.");
			await writeFile(restricted, "Outside the session folder.");
			const goodCad = join(folder, "good.stl");
			const badCad = join(folder, "bad.glb");
			await writeFile(
				goodCad,
				"solid triangle\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid triangle\n",
			);
			const badHeader = Buffer.alloc(20);
			badHeader.write("glTF");
			badHeader.writeUInt32LE(1, 4);
			await writeFile(badCad, badHeader);

			const tool = (name: string, args: object) =>
				callAnswer(CODEMODE_TOOL_NAME, {
					code: `return await tools.rcarmo__viewer__view__${name}(${JSON.stringify(args)});`,
				});
			const provider = await testModelProvider(
				server,
				{
					workspace: pi,
					by: as,
					script: [
						tool("open", { path: visible, watch: false }),
						"First opened.",
						tool("reload", { slot: "different" }),
						"Other slot reloaded.",
						tool("reload", { slot: "preview" }),
						"Preview reloaded.",
						tool("open", { path: visible, watch: false }),
						"Reopened.",
						tool("open", { path: restricted, watch: false }),
						"Outside opened.",
						tool("open", { path: goodCad, watch: false }),
						"Valid CAD opened.",
						tool("open", { path: badCad, watch: false }),
						"Invalid CAD opened.",
					],
				},
				ctx,
			);
			const { workspace } = await server.host.root(
				async (call) =>
					makeWorkspace(
						await call.get(Things, {}),
						SessionWorkspace,
						{
							workspace: pi,
							name: "Viewer preview",
							by: { kind: "person", person: as.person },
							input: {
								model: { provider, model: ids.model("faux-1"), thinking: "off" },
								location: { kind: "folder", location: { machine, folder } },
							},
						},
						call,
					),
				ctx,
			);
			const session = sessionOf(workspace);
			{
				const params = { session, slot: "preview", machine };
				const reader = await person(server, { name: "Reader", in: [session], role: "viewer" }, ctx);
				const readerHost = await server.client(reader, ctx);
				const guest = await server.client(await person(server, { name: "Guest" }, ctx), ctx);
				const ask = async (prompt: string, answer: string) => {
					await admin.root(async (call) => {
						const feed = await call.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
						try {
							assert.ok(feed.submit);
							await feed.submit({ parts: [prompt], whenBusy: "followUp", requestId: prompt }, call);
						} finally {
							feed.release();
						}
					}, ctx);
					await browser.wait(`document.body.innerText.includes(${JSON.stringify(answer)})`);
				};
				await admin.root(async (call) => {
					const service = await call.get(ViewerService, {});
					await service.setSlot({ workspace: session, slot: "preview", machine, path: restricted }, call);
				}, ctx);
				await page.open(
					targetPath(
						[pi, session],
						{ kind: "workspace", workspace: session },
						{ kind: "app", app: "pi.coding.app" as ViewId },
					),
				);
				await ask("Open the note", "First opened.");
				const preview = `document.querySelector('[data-viewer-side-code]')?.textContent`;
				await browser.wait(`${preview} === 'First generated output.'`);
				await admin.root(async (call) => {
					const service = await call.get(ViewerService, {});
					await service.setSlot({ workspace: session, slot: "personal", machine, path: visible }, call);
					const slots = await until(
						service.slots,
						(entries) => entries.some((row) => row.target.slot === "personal"),
						within("local pinboard slot", call),
					);
					assert.equal(slots.find((row) => row.target.slot === "personal")?.target.path, visible);
				}, ctx);

				await readerHost.root(async (call) => {
					const ref = await call.get(ViewerPaneUpdates, params);
					assert.equal(
						(await until(ref.updates, (v) => v.target?.path === visible, within("reader target", call))).target
							?.path,
						visible,
					);
					const service = await call.get(ViewerService, {});
					await assert.rejects(service.bumpReload({ workspace: session }, call), /only the worker/);
					const result = await (await call.get(ViewerPaneUpdates, { ...params, slot: "personal" })).updates.watch(
						within("private slot not published", call),
					);
					try {
						assert.equal(result.value.selection, null);
						assert.equal(result.value.target, null);
					} finally {
						await result.stop();
					}
				}, ctx);
				await assert.rejects(
					guest.root(async (call) => {
						const ref = await call.get(ViewerPaneUpdates, params);
						await ref.updates.watch(within("guest refused", call));
					}, ctx),
					/no access to this session/,
				);
				await writeFile(visible, "Same path, newer output.");
				await ask("Reload the other slot", "Other slot reloaded.");
				assert.equal(await browser.evaluate(preview), "First generated output.");
				await ask("Reload this slot", "Preview reloaded.");
				await browser.wait(`${preview} === 'Same path, newer output.'`);
				await writeFile(visible, "Reopened at the same path.");
				await ask("Open the same note again", "Reopened.");
				await browser.wait(`${preview} === 'Reopened at the same path.'`);
				await readerHost.root(async (call) => {
					const ref = await call.get(ViewerPaneUpdates, params);
					const previous = await until(
						ref.updates,
						(v) => v.target?.path === visible,
						within("previous target", call),
					);
					await ask("Open the other note", "Outside opened.");
					await browser.wait(`${preview} === 'Outside the session folder.'`);
					const projection = await until(
						ref.updates,
						(v) => !!v.selection && v.selection.revision !== previous.selection?.revision,
						within("restricted target", call),
					);
					assert.equal(projection.target, null, "the reader receives no path outside its folders");
					assert.doesNotMatch(JSON.stringify(projection), /restricted-fixture/);
					const { person: readerId } = reader;
					await admin.root(async (adminCall) => {
						const space = await adminCall.get(Workspace, { workspace: session });
						await space.unsetRole!({ party: { kind: "person", person: readerId } }, adminCall);
					}, ctx);
					await until(
						ref.state,
						(value) => value.kind === "failed" || value.kind === "ended",
						within("live session access removed", call),
					);
				}, ctx);
				await ask("Open the valid CAD model", "Valid CAD opened.");
				const cad = `document.querySelector('[data-viewer-side-pane] [data-viewer-cad]')`;
				await browser.wait(`${cad}?.getAttribute('data-triangles') === '1'`);
				await ask("Open the invalid CAD model", "Invalid CAD opened.");
				await browser.wait(
					`!${cad} && document.querySelector('[data-workspace-finder-input]')?.value.endsWith('/bad.glb') && document.querySelector('[data-viewer-side-pane]')?.textContent.includes('Unsupported GLB header')`,
				);
				assert.deepEqual(browser.errors, []);
			}
		} finally {
			await page.close(ctx);
		}
	},
);
