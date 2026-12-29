import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	idOf,
	type PiRoamPrincipal,
	SIGN_IN_STORAGE,
	sessionOf,
	ThingsList,
	withTicks,
} from "@earendil-works/pi-roam/v1";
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
import { planOperationCursorTargets, walkMindmapEdit } from "../agent-cursor.ts";
import {
	MindmapFileEditorRole,
	type MindmapOperation,
	MindmapRoom,
	MindmapService,
	MindmapToolsKind,
	parseMindmapYaml,
} from "../contract.ts";
import { MindmapPane, mindmapPaneRoute } from "../contract.web.ts";
import { stageMindmap } from "./stage.ts";

async function press(browser: Browser, key: "ArrowUp" | "Enter" | "Escape" | "Tab" | "Space", modifiers = 0) {
	const code = { ArrowUp: 38, Enter: 13, Escape: 27, Tab: 9, Space: 32 }[key];
	for (const type of ["keyDown", "keyUp"])
		await browser.call("Input.dispatchKeyEvent", {
			type,
			key: key === "Space" ? " " : key,
			code: key,
			windowsVirtualKeyCode: code,
			modifiers,
		});
}

async function sharedMindmap(t: TestContext, starter: string) {
	const staging = await stageMindmap();
	let closePage: (() => Promise<void>) | undefined;
	let closeSecond: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await closeSecond?.();
		} finally {
			try {
				await closePage?.();
			} finally {
				await staging.close();
			}
		}
	});
	const first = await openPage(
		{ plugins: [staging.root, TEST_MODEL_PROVIDER, TEST_PLACES], as: owner, viewport: DESKTOP },
		ctx,
	);
	closePage = () => first.close(ctx);
	const second = await Browser.start();
	closeSecond = () => second.close();

	const { server, browser } = first;
	const pi = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
	const path = join(server.home, "shared.mindmap.yaml");
	await writeFile(path, starter);
	const by = { kind: "person", person: first.as.person } as const;
	const provider = await testModelProvider(server, { workspace: pi, by: first.as }, ctx);
	const { workspace, machine, thing } = await server.host.root(async (c) => {
		const devices = await c.get(ThingsList, { workspace: pi, kind: Machine.name, from: "" });
		const rows = await devices.list.watch(c);
		const machine = rows.value.rows.map((row) => idOf(Machine, row)).find(Boolean);
		await rows.stop();
		assert.ok(machine);
		const things = await c.get(Things, {});
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: pi,
				name: "Shared map",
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
			MindmapToolsKind,
			{ workspace, name: "Board tools", by, input: { disabled: [] } },
			c,
		);
		return { workspace, machine, thing };
	}, ctx);
	const session = sessionOf(workspace);
	const peer = await person(server, { name: "Second mapper", in: [workspace], role: "editor" }, ctx);
	const store = await thingsStore(server.host, ctx);
	const personRole = (role: "none" | "editor") =>
		store.setRole(
			{
				workspace,
				thing: machine,
				party: { kind: "person", person: peer.person },
				by,
				source: { kind: "manual" },
				role,
			},
			ctx,
		);
	await personRole("editor");
	await store.setRole(
		{
			workspace,
			thing,
			party: { kind: "agent", session },
			by,
			source: { kind: "manual" },
			role: "editor",
			extras: [MindmapFileEditorRole.name],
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
	await second.evaluate(`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)},${JSON.stringify(signed.token)})`);
	const uri = targetPath([pi, workspace], { kind: "workspace", workspace }, undefined, [
		"~side",
		MindmapPane.part,
		...mindmapPaneRoute.format({ machine, path }),
	]);
	await first.open(uri);
	await second.open(first.origin + uri);
	for (const pane of [browser, second])
		await pane.wait(`document.querySelector('[aria-label="Beta"][role="treeitem"]')`);
	const spot = { workspace, machine, path };
	const worker = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
		server.host.root(fn, ctx, { principal: { kind: "worker", session } });
	const read = () => worker(async (c) => (await c.get(MindmapService, {})).readFile(spot, c));
	const readRoom = () => worker(async (c) => withTicks(await c.get(MindmapRoom, spot), "worker")!.inspect({}, c));
	const change = async (operations: MindmapOperation[]) => {
		const snap = await read();
		return worker(async (c) =>
			(await c.get(MindmapService, {})).changeMap({ ...spot, expectedRevision: snap.revision, operations }, c),
		);
	};
	return {
		browser,
		second,
		read,
		readRoom,
		firstPerson: first.as.person,
		secondPerson: peer.person,
		path,
		spot,
		worker,
		personRole,
		change,
	};
}

const starter = "title: Plan\nchildren:\n  - title: Alpha\n  - title: Beta\n";
const browserCase = { skip: BROWSER_SKIP, timeout: 85000 };
it(
	"syncs two independent Mindmap viewers, translates saved shorthand IDs and keeps a private form",
	browserCase,
	async (t) => {
		const { browser, second, read, readRoom, firstPerson, path, spot, worker, personRole } = await sharedMindmap(
			t,
			starter,
		);

		const initial = await read();
		const before = parseMindmapYaml(initial.content);
		assert.ok(before.ok);
		const betaBefore = before.document.root.children[1]!.id;
		await browser.evaluate(`document.querySelector('[aria-label="Beta"][role="treeitem"]').focus()`);
		await press(browser, "ArrowUp", 1);
		let saved = initial;
		for (let tryNo = 0; tryNo < 20 && saved.revision === initial.revision; tryNo++) {
			await delay(150);
			saved = await read();
		}
		assert.notEqual(saved.revision, initial.revision);
		const reopened = parseMindmapYaml(saved.content);
		assert.ok(reopened.ok);
		assert.equal(reopened.document.root.children[0]?.text, "Beta");
		const beta = reopened.document.root.children[0]!.id;
		assert.notEqual(beta, betaBefore);
		let views = (await readRoom()).here;
		for (
			let tryNo = 0;
			tryNo < 20 &&
			!views.some(
				(v) =>
					v.by.kind === "person" &&
					v.by.person === firstPerson &&
					v.selectedNodeId === beta &&
					v.revision === saved.revision,
			);
			tryNo++
		) {
			await delay(150);
			views = (await readRoom()).here;
		}
		assert.ok(
			views.some(
				(v) =>
					v.by.kind === "person" &&
					v.by.person === firstPerson &&
					v.selectedNodeId === beta &&
					v.revision === saved.revision,
			),
		);
		assert.equal(await browser.evaluate(`document.activeElement?.getAttribute('aria-label')`), "Beta");
		await browser.click('[aria-label="Send to Agent"]');
		await browser.wait(`document.body.innerText.includes(${JSON.stringify(`Selected node (${beta}): Beta`)})`);
		await press(browser, "Escape");

		const guide = {
			revision: saved.revision,
			point: beta,
			highlights: [beta],
			callouts: [{ nodeId: beta, label: "Inspect Beta" }],
		};
		await worker(async (c) => withTicks(await c.get(MindmapRoom, spot), "worker")!.guide(guide, c));
		for (const pane of [browser, second])
			await pane.wait(
				`document.querySelector('[aria-label="Beta"][data-live-highlight]') && document.querySelector('[data-mindmap-guide-trigger]')`,
			);
		await browser.click("[data-mindmap-people]");
		await browser.wait(
			`Array.from(document.querySelectorAll('button[data-mindmap-follow]')).some(el=>el.textContent.includes('Second mapper'))`,
		);
		await browser.evaluate(
			`Array.from(document.querySelectorAll('button[data-mindmap-follow]')).find(el=>el.textContent.includes('Second mapper')).click()`,
		);
		await browser.wait(
			`Array.from(document.querySelectorAll('button')).some(el=>el.textContent.trim()==='Stop following')`,
		);
		await press(browser, "Tab");
		await browser.wait(
			`!Array.from(document.querySelectorAll('button')).some(el=>el.textContent.trim()==='Stop following')`,
		);
		// The other browser starts an inline draft. The agent may update the saved file, not the draft.
		await second.evaluate(`document.querySelector('[aria-label="Beta"][role="treeitem"]').focus()`);
		await press(second, "Enter");
		await second.wait(`document.querySelector('[data-node-editor]')`);
		await second.type("[data-node-editor]", " — private browser draft");
		await browser.click('[aria-label="Send to Agent"]');
		await browser.wait(`document.querySelector('[data-pane-send-preview]')`);
		await browser.type('[aria-label="Optional note"]', "Keep this note private");
		await browser.call("Emulation.setEmulatedMedia", {
			features: [{ name: "prefers-reduced-motion", value: "reduce" }],
		});

		const operations = [
			{ op: "updateNode" as const, id: beta, text: "Published Beta" },
			{ op: "reorderNode" as const, id: beta, index: 1 },
		];
		await worker(async (c) => {
			const service = await c.get(MindmapService, {});
			const result = await walkMindmapEdit({
				...spot,
				revision: saved.revision,
				targets: planOperationCursorTargets(reopened.document, operations),
				animate: true,
				ctx: c,
				commit: () => service.changeMap({ ...spot, expectedRevision: saved.revision, operations }, c),
			});
			assert.ok(result.ok);
			assert.ok(result.idRemaps.some(({ from, to }) => from === beta && to === betaBefore));
		});
		await browser.wait(`document.querySelector('[aria-label="Published Beta"][aria-selected="true"]')`);
		await browser.wait(
			`(()=>{const arrow=document.querySelector('[data-presence-cursor][data-shape="arrow"]'),node=document.querySelector('[aria-label="Published Beta"][role="treeitem"]');if(!arrow||!node)return false;const a=arrow.getBoundingClientRect(),n=node.getBoundingClientRect();return a.x>=n.left-8&&a.x<=n.right+8&&a.y>=n.top-8&&a.y<=n.bottom+8;})()`,
		);
		await browser.wait(`document.querySelector('[data-mindmap-live-announcement]').textContent.includes('Agent')`);
		assert.match(
			await browser.evaluate<string>(`document.querySelector('[data-pane-send-preview]').textContent`),
			/Selected node.*Beta/,
		);
		assert.equal(
			await browser.evaluate(`document.querySelector('[aria-label="Optional note"]').value`),
			"Keep this note private",
		);
		await browser.evaluate(
			`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Send').click()`,
		);
		await browser.wait(`document.body.innerText.includes('Mind map changed or is no longer readable')`);
		await press(browser, "Escape");

		await second.wait(`document.querySelector('[data-mindmap-live-change]')`);
		assert.match(
			await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
			/private browser draft/,
		);
		assert.doesNotMatch(await readFile(path, "utf8"), /private browser draft/);
		await browser.click("[data-mindmap-activity]");
		await browser.wait(`document.querySelector('[data-mindmap-activity-item]:not(:disabled)')`);
		await browser.click("[data-mindmap-activity-item]:not(:disabled)");
		await browser.wait(`document.querySelector('[aria-label="Published Beta"][data-live-highlight]')`);
		await personRole("none");
		await second.wait(`document.querySelector('[data-node-editor]')?.readOnly`);
		assert.match(
			await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
			/private browser draft/,
		);
		await browser.colorScheme("dark");
		await second.colorScheme("light");
		await second.size(DESKTOP);
		assert.match(
			await second.evaluate<string>(`document.querySelector('[data-node-editor]')?.value??''`),
			/private browser draft/,
		);
		assert.deepEqual(browser.errors, []);
		assert.deepEqual(second.errors, []);
	},
);

async function whenFile(path: string, check: (yaml: string) => boolean) {
	for (let i = 0; i < 42; i++) {
		const yaml = await readFile(path, "utf8");
		if (check(yaml)) return yaml;
		await delay(120);
	}
	assert.fail(`File did not reach expected state: ${await readFile(path, "utf8")}`);
}

const card = (label: string) => `[role="treeitem"][aria-label=${JSON.stringify(label)}]`;
async function select(browser: Browser, label: string) {
	await browser.click(card(label));
}
async function edit(browser: Browser, label: string, text: string) {
	await browser.evaluate(`document.querySelector(${JSON.stringify(card(label))}).focus()`);
	await press(browser, "Enter");
	await browser.wait(`document.querySelector('[data-node-editor]')`);
	await browser.type("[data-node-editor]", text);
	await press(browser, "Enter");
}

it("does not select or send a different implicit node that reuses a deleted explicit ID", browserCase, async (t) => {
	const raw = starter.replace("  - title: Alpha", "  - id: node-1\n    title: Alpha");
	const { browser, second, change, readRoom, path, firstPerson } = await sharedMindmap(t, raw);
	await select(browser, "Alpha");
	const result = await change([{ op: "deleteNode", id: "node-1" }]);
	assert.ok(result.ok);
	assert.deepEqual(result.removedNodeIds, ["node-1"]);
	assert.deepEqual(result.idRemaps, [{ from: "node-2", to: "node-1" }]);
	await second.wait(`!document.querySelector(${JSON.stringify(card("Alpha"))})`);
	await browser.wait(`document.querySelector('[aria-label="Plan"][aria-selected="true"]')`);
	await browser.click('[aria-label="Send to Agent"]');
	await browser.wait(
		`document.querySelector('[data-pane-send-preview]')?.textContent.includes('Selected node (root): Plan')`,
	);
	assert.doesNotMatch(
		await browser.evaluate<string>(`document.querySelector('[data-pane-send-preview]').textContent`),
		/Beta/,
	);
	await press(browser, "Escape");
	for (let i = 0; i < 30; i++) {
		if (
			(await readRoom()).here.some(
				(v) =>
					v.by.kind === "person" &&
					v.by.person === firstPerson &&
					v.revision === result.revision &&
					v.selectedNodeId === "root",
			)
		)
			break;
		assert.ok(i < 29, "The new revision must publish the fallback selection");
		await delay(120);
	}
	// An external writer can also replace a former explicit node with a fresh positional node.
	await writeFile(path, raw);
	await browser.wait(`document.querySelector(${JSON.stringify(card("Alpha"))})`);
	await select(browser, "Alpha");
	await writeFile(path, starter.replace("Alpha", "Impostor"));
	await browser.wait(
		`document.querySelector('[aria-label="Impostor"]') && document.querySelector('[aria-label="Plan"][aria-selected="true"]')`,
	);
});

it("keeps an ID materialised by a link through removal and older undo/redo snapshots", browserCase, async (t) => {
	const { browser, second, path } = await sharedMindmap(t, starter);
	await select(browser, "Plan");
	await browser.click("[data-mindmap-links-trigger]");
	await browser.wait(`document.querySelector('[data-mindmap-add-link]:not(:disabled)')`);
	await browser.click("[data-mindmap-add-link]");
	const linked = await whenFile(path, (s) => s.includes("links:"));
	assert.match(linked, /id: node-1\n {4}title: Alpha/);
	await browser.wait(`document.querySelector('[data-mindmap-remove-link]')`);
	await browser.click("[data-mindmap-remove-link]");
	const removed = await whenFile(path, (s) => !s.includes("links:"));
	assert.match(removed, /id: node-1\n {4}title: Alpha/);
	await press(browser, "Escape");
	await browser.click("[data-mindmap-undo]");
	await whenFile(path, (s) => s.includes("links:"));
	await browser.click("[data-mindmap-undo]");
	assert.match(await whenFile(path, (s) => !s.includes("links:")), /id: node-1\n {4}title: Alpha/);
	await browser.click("[data-mindmap-redo]");
	assert.match(await whenFile(path, (s) => s.includes("links:")), /id: node-1\n {4}title: Alpha/);
	await second.wait(`document.querySelector(${JSON.stringify(card("Alpha"))})`);
});

it("keeps read-only layouts and branch previews out of saves after granting Use again", browserCase, async (t) => {
	const raw = starter.replace("  - title: Alpha", "  - title: Alpha\n    children:\n      - title: Child");
	const { second, personRole, path } = await sharedMindmap(t, raw);
	await personRole("none");
	await second.wait(`!document.querySelector('[data-mindmap-add-child]')`);
	await second.click('[data-mindmap-layout-option="radial"]');
	await second.wait(`document.querySelector('[data-mindmap-layout="radial"]')`);
	await second.evaluate(`document.querySelector(${JSON.stringify(card("Alpha"))}).focus()`);
	await press(second, "Space");
	await second.wait(`document.querySelector('[aria-label="Alpha"][aria-expanded="false"]')`);
	assert.equal(await readFile(path, "utf8"), raw);
	await personRole("editor");
	await second.wait(
		`document.querySelector('[data-mindmap-add-child]') && document.querySelector('[data-mindmap-layout="horizontal-tree"]') && document.querySelector('[aria-label="Child"]')`,
	);
	await edit(second, "Beta", " updated");
	const saved = await whenFile(path, (yaml) => yaml !== raw);
	assert.doesNotMatch(saved, /layout: radial|collapsed:/);
	assert.match(saved, /title: Child/);
	assert.match(saved, /updated/);
});

it("retains retry and overwrite through access loss before autosave and during a conflict", browserCase, async (t) => {
	const { second, personRole, path, change } = await sharedMindmap(t, starter);
	// Hold the editor's debounce, not any file I/O, so revocation arrives before a request can start.
	await second.evaluate(
		`(()=>{const real=window.setTimeout;window.setTimeout=(fn,ms,...a)=>real(fn,ms===220?60000:ms,...a);window.restoreMindmapTimer=()=>{window.setTimeout=real;};})()`,
	);
	await edit(second, "Beta", " debounce-draft");
	await second.wait(`document.querySelector('[data-mindmap-status="unsaved"]')`);
	await personRole("none");
	await second.wait(`document.querySelector('[data-mindmap-save-refused] [data-mindmap-retry-save]:disabled')`);
	assert.equal(await readFile(path, "utf8"), starter);
	await second.evaluate(`window.restoreMindmapTimer()`);
	await personRole("editor");
	await second.wait(`document.querySelector('[data-mindmap-retry-save]:not(:disabled)')`);
	await second.click("[data-mindmap-retry-save]");
	const saved = await whenFile(path, (s) => s.includes("debounce-draft"));
	// A private inline edit blocks refresh while the agent writes from the same base.
	await second.evaluate(`document.querySelector(${JSON.stringify(card("Alpha"))}).focus()`);
	await press(second, "Enter");
	await second.wait(`document.querySelector('[data-node-editor]')`);
	await second.type("[data-node-editor]", " pending-overwrite");
	const parsed = parseMindmapYaml(saved);
	assert.ok(parsed.ok);
	const beta = parsed.document.root.children[1]!.id;
	assert.ok((await change([{ op: "updateNode", id: beta, text: "External candidate" }])).ok);
	await press(second, "Enter");
	await second.wait(`document.querySelector('[data-mindmap-overwrite-disk]:not(:disabled)')`);
	await personRole("none");
	await second.wait(`document.querySelector('[data-mindmap-overwrite-disk]:disabled')`);
	await second.evaluate(`document.querySelector('[data-mindmap-overwrite-disk]').click()`);
	assert.match(await readFile(path, "utf8"), /External candidate/);
	await personRole("editor");
	await second.wait(`document.querySelector('[data-mindmap-overwrite-disk]:not(:disabled)')`);
	await second.click("[data-mindmap-overwrite-disk]");
	assert.match(await whenFile(path, (s) => s.includes("pending-overwrite")), /debounce-draft/);
});

it("reconciles a read-only exposed child before enabling edit controls, presence and Send", browserCase, async (t) => {
	const raw = starter.replace(
		"  - title: Alpha",
		"  - id: alpha\n    title: Alpha\n    collapsed: true\n    children:\n      - id: child\n        title: Child",
	);
	const { browser, second, secondPerson, personRole, readRoom, path } = await sharedMindmap(t, raw);
	await personRole("none");
	await second.wait(`!document.querySelector('[data-mindmap-add-child]')`);
	await second.evaluate(`document.querySelector(${JSON.stringify(card("Alpha"))}).focus()`);
	await press(second, "Space");
	await second.wait(`document.querySelector(${JSON.stringify(card("Child"))})`);
	await second.evaluate(
		`window.previousChild=document.querySelector(${JSON.stringify(card("Child"))});window.previousChild.focus()`,
	);
	await second.wait(
		`document.activeElement?.getAttribute('data-node-id')==='child' && document.activeElement?.getAttribute('aria-selected')==='true'`,
	);
	await personRole("editor");
	await second.wait(
		`document.querySelector('[data-mindmap-delete-node]:not(:disabled)') && !document.querySelector('[data-node-id="child"]') && document.activeElement?.getAttribute('data-node-id')==='alpha'`,
	);
	assert.deepEqual(
		await second.evaluate(
			`Array.from(document.querySelectorAll('[role="treeitem"][aria-selected="true"], [role="treeitem"][tabindex="0"]')).map(el=>[el.dataset.nodeId,el.getAttribute('aria-selected'),el.tabIndex])`,
		),
		[["alpha", "true", 0]],
	);
	for (let i = 0; i < 30; i++) {
		const peerViews = (await readRoom()).here.filter((v) => v.by.kind === "person" && v.by.person === secondPerson);
		assert.ok(
			peerViews.every((v) => v.selectedNodeId !== "child"),
			"The restored room must not publish the hidden child",
		);
		if (peerViews.some((v) => v.selectedNodeId === "alpha")) break;
		assert.ok(i < 29, "The restored room did not publish the visible ancestor");
		await delay(120);
	}
	await second.click('[aria-label="Send to Agent"]');
	await second.wait(
		`document.querySelector('[data-pane-send-preview]')?.textContent.includes('Selected node (alpha): Alpha')`,
	);
	assert.doesNotMatch(
		await second.evaluate<string>(`document.querySelector('[data-pane-send-preview]').textContent`),
		/Child/,
	);
	await press(second, "Escape");
	await second.evaluate(
		`window.previousChild.dispatchEvent(new KeyboardEvent('keydown',{key:'Delete',bubbles:true}))`,
	);
	assert.equal(await readFile(path, "utf8"), raw);
	// Delete acts on the selected, visible branch, not on its former hidden selection.
	await second.click("[data-mindmap-delete-node]");
	const after = await whenFile(path, (s) => s !== raw);
	assert.doesNotMatch(after, /title: Alpha|title: Child/);
	assert.match(after, /title: Beta/);
	await browser.wait(`!document.querySelector('[data-node-id="alpha"]')`);
});

it(
	"keeps long, duplicate and collapsed-target callouts readable in a keyboard-scrollable list",
	browserCase,
	async (t) => {
		const raw = starter.replace(
			"  - title: Alpha",
			"  - title: Alpha\n    collapsed: true\n    children:\n      - id: hidden\n        title: Hidden target",
		);
		const { browser, second, read, worker, spot } = await sharedMindmap(t, raw);
		const snap = await read();
		const parsed = parseMindmapYaml(snap.content);
		assert.ok(parsed.ok);
		const nodeId = parsed.document.root.children[1]!.id;
		await worker(async (c) =>
			withTicks(await c.get(MindmapRoom, spot), "worker")!.guide(
				{
					revision: snap.revision,
					callouts: [
						{ nodeId, label: "Q".repeat(150), detail: "D".repeat(390), tone: "warning" },
						{ nodeId, label: "Second callout", tone: "danger" },
						{ nodeId: "hidden", label: "Collapsed branch callout", tone: "ok" },
					],
				},
				c,
			),
		);
		await second.size({ width: 374, height: 680, phone: true });
		for (const pane of [browser, second]) {
			await pane.wait(`document.querySelector('[data-mindmap-guide-trigger]')`);
			await pane.click("[data-mindmap-guide-trigger]");
			await pane.wait(`document.querySelectorAll('[data-mindmap-guide-callout]').length===3`);
			const measured = await pane.evaluate<{
				stacked: boolean;
				text: string;
				inside: boolean;
				scrollable: boolean;
				tones: string[];
			}>(`(()=>{
    const panel=document.querySelector('[data-mindmap-guide-panel]'), list=panel.querySelector('ul');
    const items=[...list.children], rect=panel.getBoundingClientRect();
    return {stacked:items.every((item,i)=>i===0||items[i-1].getBoundingClientRect().bottom<=item.getBoundingClientRect().top),
     text:list.textContent, inside:rect.left>=-1&&rect.right<=innerWidth+1&&rect.top>=0&&rect.bottom<=innerHeight+1,
     scrollable:list.tabIndex===0&&(list.scrollHeight>list.clientHeight||innerWidth>500),tones:items.map(x=>x.dataset.tone)};
  })()`);
			assert.ok(measured.stacked && measured.inside && measured.scrollable, JSON.stringify(measured));
			assert.ok(measured.text.includes("D".repeat(390)));
			assert.match(measured.text, /Hidden target.*Success.*Collapsed branch callout/);
			assert.deepEqual(measured.tones, ["warning", "danger", "ok"]);
			await press(pane, "Escape");
			await pane.wait(`!document.querySelector('[data-mindmap-guide-panel]')`);
			assert.equal(await pane.evaluate(`document.activeElement?.hasAttribute('data-mindmap-guide-trigger')`), true);
		}
	},
);
