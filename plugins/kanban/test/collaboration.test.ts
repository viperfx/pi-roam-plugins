import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, idOf, SIGN_IN_STORAGE, sessionOf, ThingsList } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	Browser,
	DESKTOP,
	ids,
	openPage,
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	targetPath,
	testModelProvider,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { FileEditorRole, KanbanAgentService, KanbanToolsKind } from "../contract.ts";
import { KanbanPane, kanbanPaneRoute } from "../contract.web.ts";

it(
	"syncs two independent Chromium tabs, keeps private drafts and locates saved changes",
	{ skip: BROWSER_SKIP, timeout: 65000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "kanban-live-page-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		await stagePlugin(root, "kanban");
		const first = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: DESKTOP },
			ctx,
		);
		const second = await Browser.start();
		try {
			const { server, browser } = first;
			const pi = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
			const path = join(server.home, "live.kanban.md");
			await writeFile(path, "## Backlog\n\n- [ ] One\n- [ ] Two\n");
			const by = { kind: "person", person: first.as.person } as const;
			const provider = await testModelProvider(server, { workspace: pi, by: first.as }, ctx);
			const { workspace, machine, thing } = await server.host.root(async (c) => {
				const machineRef = await c.get(ThingsList, { workspace: pi, kind: Machine.name, from: "" });
				const found = await machineRef.list.watch(c);
				const machine = found.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
				await found.stop();
				assert.ok(machine);
				const things = await c.get(Things, {});
				const { workspace } = await makeWorkspace(
					things,
					SessionWorkspace,
					{
						workspace: pi,
						name: "Board collaboration",
						by,
						input: {
							shared: true,
							location: { kind: "folder", location: { machine, folder: server.home } },
							model: { provider, model: ids.model("faux-1"), thinking: "off" },
						},
					},
					c,
				);
				const { thing } = await makeThing(
					things,
					KanbanToolsKind,
					{ workspace, name: "Board tools", by, input: { disabled: [] } },
					c,
				);
				return { workspace, machine, thing };
			}, ctx);
			const peer = await person(server, { name: "Second viewer", in: [workspace], role: "editor" }, ctx);
			const store = await thingsStore(server.host, ctx);
			await store.setRole(
				{
					workspace,
					thing: machine,
					party: { kind: "person", person: peer.person },
					by,
					source: { kind: "manual" },
					role: "editor",
				},
				ctx,
			);
			const session = sessionOf(workspace);
			await store.setRole(
				{
					workspace,
					thing,
					party: { kind: "agent", session },
					by,
					source: { kind: "manual" },
					role: "editor",
					extras: [FileEditorRole.name],
				},
				ctx,
			);
			const signed = await server.host.root(
				async (c) =>
					(await c.get(SignIns, {})).issue(
						{
							person: peer.person,
							name: peer.name,
							provider: "test",
							subject: peer.person,
							label: "Second browser",
							kind: "browser",
						},
						c,
					),
				ctx,
			);
			await second.size({ width: 850, height: 720, phone: false });
			await second.colorScheme("dark");
			await second.open(`${first.origin}/_pi-roam/signed-in`);
			await second.evaluate(
				`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)},${JSON.stringify(signed.token)})`,
			);
			const uri = targetPath([pi, workspace], { kind: "workspace", workspace }, undefined, [
				"~side",
				KanbanPane.part,
				...kanbanPaneRoute.format({ machine, path }),
			]);
			await first.open(uri);
			await second.open(first.origin + uri);
			for (const pane of [browser, second])
				await pane.wait(`document.querySelector('[data-kanban-board] [data-kanban-checkbox]')`);
			await browser.wait(`document.querySelector('[aria-label="Follow Second viewer"]')`);
			await browser.click(`[aria-label='Mark "Two" complete']`);
			await browser.click("[data-kanban-save]");
			await second.wait(
				`document.querySelector('[aria-label="Card Two"]')?.closest('[data-kanban-card-item]')?.getAttribute('data-kanban-checked')==='true'`,
			);
			const read = () =>
				server.host.root(
					async (c) => (await c.get(KanbanAgentService, { session })).readBoard({ machine, path }, c),
					ctx,
					{ principal: { kind: "worker", session } },
				);
			const initial = await read();
			const one = initial.lanes[0]!.cards[0]!.id;
			const baseText = await readFile(path, "utf8");
			const guide = {
				revision: initial.revision,
				point: { kind: "card" as const, targetId: one, rx: 0.5, ry: 0.5 },
				highlights: [one],
				callouts: [{ targetId: one, text: "Review this card" }],
			};
			const sendGuide = (next: typeof guide | { revision: string; clear: true }) =>
				server.host.root(
					async (c) =>
						(await c.get(KanbanAgentService, { session })).guideBoard({ machine, path, guide: next }, c),
					ctx,
					{ principal: { kind: "worker", session } },
				);
			await sendGuide(guide);
			await browser.wait(
				`document.querySelector('[data-kanban-guided]') && document.querySelector('[data-shape="arrow"]')`,
			);
			await browser.click('[aria-label="Follow Agent"]');
			await browser.click('[aria-label="Dismiss guidance"]');
			await browser.wait(`document.activeElement?.getAttribute('data-kanban-mode')==='board'`);
			await browser.wait(
				`!document.querySelector('[data-kanban-guided]') && !document.querySelector('[data-shape="arrow"]') && !document.querySelector('[aria-label="Stop following Agent"]')`,
			);
			await browser.click('[data-kanban-mode="source"]');
			await browser.wait(`document.querySelector('[data-kanban-source-view]')`);
			await browser.click('[data-kanban-mode="board"]');
			await browser.wait(
				`document.querySelector('[data-kanban-viewport]') && document.querySelector('[aria-label="Follow Second viewer"]')`,
			);
			assert.equal(
				await browser.evaluate(
					`document.querySelector('[aria-label="Agent guidance"], [data-kanban-guided], [data-shape="arrow"]')!==null`,
				),
				false,
			);

			await sendGuide({ revision: initial.revision, clear: true });
			await second.wait(`!document.querySelector('[aria-label="Agent guidance"]')`);
			// Reissue identical content. It must not be hidden by the old dismissal.
			await sendGuide(guide);
			await browser.wait(
				`document.querySelector('[data-kanban-guided]') && document.querySelector('[data-shape="arrow"]')`,
			);
			await sendGuide({
				...guide,
				callouts: Array.from({ length: 16 }, (_, i) => ({
					targetId: one,
					text: `Long callout ${i} ${"X".repeat(210)}`,
				})),
			});
			await second.wait(`document.body.innerText.includes('Long callout 15')`);
			const bounds = await second.evaluate<{ width: number; height: number; viewport: number }>(
				`(()=>{const g=document.querySelector('[aria-label="Agent guidance"]'),v=document.querySelector('[data-kanban-viewport]');return {width:g.scrollWidth-g.clientWidth,height:g.clientHeight,viewport:v.clientHeight}})()`,
			);
			assert.ok(bounds.width <= 1 && bounds.height <= 100 && bounds.viewport >= 150, JSON.stringify(bounds));
			await sendGuide(guide);
			await browser.wait(`document.body.innerText.includes('Review this card')`);
			await browser.click('[aria-label="Follow Agent"]');
			await second.wait(
				`document.querySelector('[data-kanban-guided]') && document.body.innerText.includes('Review this card')`,
			);
			await second.click(`[aria-label='Mark "One" complete']`);
			await second.wait(`!document.querySelector('[data-kanban-save]').disabled`);
			await server.host.root(
				async (c) => {
					const result = await (await c.get(KanbanAgentService, { session })).changeBoard(
						{
							machine,
							path,
							expectedRevision: initial.revision,
							operations: [{ op: "edit_card", card: { id: one }, title: "One updated by agent" }],
						},
						c,
					);
					assert.equal(result.ok, true);
				},
				ctx,
				{ principal: { kind: "worker", session } },
			);
			await browser.wait(`document.querySelector('button[aria-label="Stop following Agent"][aria-pressed="true"]')`);
			await browser.wait(
				`document.querySelector('[data-kanban-remote-status]')?.textContent.includes('One updated by agent')`,
			);
			// Tab from the Follow control itself (outside the board viewport).
			await browser.evaluate(`document.querySelector('[aria-label="Stop following Agent"]').focus()`);
			for (const type of ["keyDown", "keyUp"])
				await browser.call("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
			await browser.wait(`document.querySelector('button[aria-label="Follow Agent"][aria-pressed="false"]')`);
			await browser.click('[aria-label="Follow Agent"]');

			await browser.evaluate(
				`document.querySelector('[data-kanban-viewport]').dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:10}))`,
			);
			await browser.wait(`document.querySelector('button[aria-label="Follow Agent"][aria-pressed="false"]')`);
			await second.wait(`document.querySelector('[data-kanban-conflict]')`);
			assert.equal(
				await second.evaluate(
					`document.querySelector('[data-kanban-card-item]').getAttribute('data-kanban-checked')`,
				),
				"true",
			);
			assert.equal(await second.evaluate(`document.querySelector('[data-kanban-save]').disabled`), true);
			assert.equal(await readFile(path, "utf8"), "## Backlog\n\n- [ ] One updated by agent\n- [x] Two\n");
			await browser.click("[data-kanban-activity]");
			await browser.wait(
				`document.querySelector('[aria-label="Recent board activity"]')?.innerText.includes('Edited')`,
			);
			await browser.click('[aria-label="Locate One updated by agent"]');
			await browser.wait(`document.querySelector('[data-kanban-located]')`);
			await browser.colorScheme("dark");
			await second.colorScheme("light");
			await second.size(DESKTOP);
			assert.equal(await second.evaluate(`document.querySelector('[data-kanban-conflict]')!==null`), true);
			await writeFile(path, baseText);
			await second.wait(
				`document.querySelector('[data-kanban-conflict]')===null && !document.querySelector('[data-kanban-save]').disabled`,
			);
			assert.equal(
				await second.evaluate(
					`document.querySelector('[aria-label="Card One"]').closest('[data-kanban-card-item]').getAttribute('data-kanban-checked')`,
				),
				"true",
			);
			const privateText = " — private form draft";
			const openPrivateDraft = async () => {
				await second.evaluate(`document.querySelector('button[aria-label="Card One"]').focus()`);
				for (const type of ["keyDown", "keyUp"])
					await second.call("Input.dispatchKeyEvent", { type, key: "e", code: "KeyE", windowsVirtualKeyCode: 69 });
				await second.wait(`document.querySelector('[data-kanban-card-textarea]')`);
				await second.type("[data-kanban-card-textarea]", privateText);
			};
			const cancelRevert = async () => {
				await second.click("[data-kanban-revert]");
				await second.wait(`document.body.innerText.includes('Discard and revert')`);
				assert.match(
					await second.evaluate<string>(`document.querySelector('[data-kanban-card-textarea]')?.value??''`),
					/private form draft/,
				);
				for (const type of ["keyDown", "keyUp"])
					await second.call("Input.dispatchKeyEvent", {
						type,
						key: "Escape",
						code: "Escape",
						windowsVirtualKeyCode: 27,
					});
				await second.wait(`!document.body.innerText.includes('Discard and revert')`);
				assert.match(
					await second.evaluate<string>(`document.querySelector('[data-kanban-card-textarea]')?.value??''`),
					/private form draft/,
				);
				assert.equal(
					await second.evaluate(
						`document.querySelector('[aria-label="Card One"]').closest('[data-kanban-card-item]').getAttribute('data-kanban-checked')`,
					),
					"true",
				);
				assert.equal(await browser.evaluate(`document.body.innerText.includes('private form draft')`), false);
			};
			await openPrivateDraft();

			await unlink(path);
			await second.wait(
				`document.querySelector('[data-kanban-board]').dataset.kanbanEditable==='false' && document.body.innerText.includes('Board file is unavailable')`,
			);
			await cancelRevert();
			const replacement = join(server.home, "replacement.kanban.md");
			await writeFile(replacement, "## Outside this tab\n- [ ] Never inherit\n");
			await symlink(replacement, path);
			await browser.wait(
				`document.querySelector('[data-kanban-board]').dataset.kanbanEditable==='false' && document.body.innerText.includes('Board file is unavailable')`,
			);
			assert.equal(await second.evaluate(`document.body.innerText.includes('Never inherit')`), false);
			await unlink(path);
			await writeFile(path, baseText);
			await second.wait(
				`document.querySelector('[data-kanban-board]').dataset.kanbanEditable==='true' && document.querySelector('[data-kanban-card-textarea]').value.includes('private form draft')`,
			);

			await second.colorScheme("dark");
			await store.setRole(
				{
					workspace,
					thing: machine,
					party: { kind: "person", person: peer.person },
					by,
					source: { kind: "manual" },
					role: "none",
				},
				ctx,
			);
			await second.wait(`document.body.innerText.includes('Board access was lost')`);
			await cancelRevert();
			assert.equal(
				await second.evaluate(
					`document.querySelector('[data-kanban-card-item]').getAttribute('data-kanban-checked')`,
				),
				"true",
			);
			assert.deepEqual(browser.errors, []);
			assert.deepEqual(second.errors, []);
		} finally {
			await second.close();
			await first.close(ctx);
		}
	},
);
