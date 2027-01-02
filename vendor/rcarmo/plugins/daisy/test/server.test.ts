import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, sessionOf, type ThingId, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { owner, person, testServer, thingsStore, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { DaisyAdmin, DaisyFolderFinder, DaisySession } from "../contract.ts";
import { daisyPlugin } from "../plugin.ts";
import { watchKey } from "../updates.ts";

const options = {
	depth: 2,
	ignoreDefaults: false,
	extraIgnores: [],
	oneFileSystem: false,
	gitignore: false,
	includePiFiles: false,
};
const view = { ...options, zoomPath: [], selectedPath: null };

async function fixtures(t: import("node:test").TestContext) {
	const root = await mkdtemp(join(tmpdir(), "roam-daisy-boundary-"));
	let server: Awaited<ReturnType<typeof testServer>> | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	await stagePlugin(root, "daisy");
	server = await testServer({ plugins: [root] }, context);
	const as = await owner(server, context);
	const { here, there, machine } = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const pi = await things.pi({}, ctx);
		const one = await ctx.get(OneThing, { kind: ThisDevice.name });
		const machine = await until(one.thing, Boolean, within("This device", ctx));
		const make = async (name: string) =>
			sessionOf(
				(
					await makeWorkspace(
						things,
						SessionWorkspace,
						{
							workspace: pi,
							name,
							input: { shared: true, model: null, location: null },
							by: { kind: "person", person: as.person },
						},
						ctx,
					)
				).workspace,
			);
		return { here: await make("Daisy workspace A"), there: await make("Daisy workspace B"), machine };
	}, context);
	const store = await thingsStore(server.host, context);
	for (const workspace of [here, there])
		await store.setSwitch({ workspace, item: { kind: "thing", thing: machine as ThingId }, shown: true }, context);
	const folder = join(server.home, "Daisy fixture");
	await mkdir(folder);
	await writeFile(join(folder, "small.txt"), "fixture data");
	return { server, as, here, there, machine, folder };
}

test("isolates retained IDs, latest, diffs and shared view across workspaces on the same machine", async (t) => {
	const { server, as, here, there, machine, folder } = await fixtures(t);
	const client = await server.client(as, context);
	await client.root(async (ctx) => {
		const admin = await ctx.get(DaisyAdmin, {});
		const targetA = (await admin.targets({ workspace: here }, ctx)).find((entry) => entry.machine === machine);
		const targetB = (await admin.targets({ workspace: there }, ctx)).find((entry) => entry.machine === machine);
		assert.equal(targetA?.access, "use");
		assert.equal(targetB?.access, "use");
		const scan = { scanId: "same-id", machine, root: folder, ...options };
		const a = await admin.scan({ ...scan, workspace: here }, ctx);
		assert.equal(a.previousScanId, null);
		const segmentId = join(a.root, "small.txt");
		const data = { workspace: here, machine, scanId: a.scanId };
		const entry = (await admin.segments({ ...data, parentPath: a.root }, ctx))?.segments.find(
			(item) => item.path === segmentId,
		);
		assert.equal(entry?.kind, "file");
		const detail = await admin.segment({ ...data, segmentId }, ctx);
		assert.equal(detail?.segment.sizeBytes, a.nodes.find((n) => n.path === segmentId)?.size);
		assert.equal(detail?.parent?.path, a.root);
		assert.equal(await admin.segment({ ...data, workspace: there, segmentId }, ctx), null);
		assert.ok(!JSON.stringify(detail).includes("fixture data"));
		assert.equal(await admin.lastResult({ machine, workspace: there }, ctx), null);
		assert.equal(await admin.result({ machine, workspace: there, scanId: scan.scanId }, ctx), null);
		assert.equal(
			await admin.segment({ machine, workspace: there, scanId: scan.scanId, segmentId: a.root }, ctx),
			null,
		);
		assert.deepEqual(await admin.cancel({ machine, workspace: there, scanId: scan.scanId }, ctx), {
			cancelled: false,
		});
		const shared = await ctx.get(DaisySession, { session: there });
		assert.equal((await shared.setView({ ...view, machine, root: folder, revision: 0 }, ctx)).applied, true);
		assert.equal(shared.shared.value.snapshot, null);
		await assert.rejects(admin.scan({ ...scan, workspace: here }, ctx), /scan ID is already in use/);
		await writeFile(join(folder, "larger.txt"), Buffer.alloc(128 * 1024));
		const b = await admin.scan({ ...scan, workspace: there }, ctx);
		assert.equal(b.previousScanId, null);
		assert.ok(b.totalBytes > a.totalBytes);
		assert.equal((await admin.lastResult({ machine, workspace: here }, ctx))?.totalBytes, a.totalBytes);
		assert.equal((await admin.lastResult({ machine, workspace: there }, ctx))?.totalBytes, b.totalBytes);
		const published = await until(
			shared.shared,
			(value) => value.snapshot?.totalBytes === b.totalBytes,
			within("scoped snapshot", ctx),
		);
		assert.equal(published.snapshot?.requestKey, watchKey(machine, folder, options));
		const alias = join(dirname(folder), "Daisy alias");
		const otherFolder = join(dirname(folder), "Daisy replacement");
		await mkdir(otherFolder);
		await writeFile(join(otherFolder, "other.txt"), "not the original directory");
		await symlink(folder, alias);
		const before = await admin.scan({ ...scan, root: alias, scanId: "alias-original", workspace: here }, ctx);
		await rm(alias);
		await symlink(otherFolder, alias);
		const after = await admin.scan({ ...scan, root: alias, scanId: "alias-retargeted", workspace: here }, ctx);
		assert.notEqual(after.root, before.root);
		assert.equal(after.previousScanId, null);
		assert.equal(after.changedCount, 0);
	}, context);

	const viewer = await person(server, { name: "Daisy Read only", in: [there], role: "viewer" }, context);
	const reader = await server.client(viewer, context);
	await reader.root(async (ctx) => {
		const admin = await ctx.get(DaisyAdmin, {});
		assert.equal(
			(await admin.targets({ workspace: there }, ctx)).find((entry) => entry.machine === machine)?.access,
			"read",
		);
		await assert.rejects(admin.result({ workspace: there, machine, scanId: "same-id" }, ctx), /noUse/);
		await assert.rejects(admin.lastResult({ workspace: there, machine }, ctx), /noUse/);
		await assert.rejects(
			admin.segments({ workspace: there, machine, scanId: "same-id", parentPath: folder }, ctx),
			/noUse/,
		);
		const shared = await ctx.get(DaisySession, { session: there });
		const value = await until(shared.shared, (shared) => shared.view !== null, within("redacted view", ctx));
		assert.equal(value.view?.root, "");
		assert.deepEqual(value.view?.extraIgnores, []);
		assert.equal(value.snapshot, null);
	}, context);
});

test("a native local watcher publishes within its workspace and stops when the lease leaves", async (t) => {
	const { server, as, here, machine, folder } = await fixtures(t);
	const client = await server.client(as, context);
	await client.root(async (ctx) => {
		const shared = await ctx.get(DaisySession, { session: here });
		await shared.setView({ ...view, machine, root: folder, revision: 0 }, ctx);
		await shared.look(
			{
				...view,
				tab: "fixture",
				machine,
				root: folder,
				hoverPath: null,
				following: false,
				visible: true,
				live: true,
				pollSeconds: 0,
			},
			ctx,
		);
		await until(shared.shared, (value) => value.watching, within("watch started", ctx));
		await writeFile(join(folder, "watch-grown.txt"), Buffer.alloc(16 * 1024));
		const updated = await until(
			shared.shared,
			(value) => value.snapshot?.trigger === "watch",
			within("watch rescanned", ctx),
		);
		assert.equal(updated.snapshot?.requestKey, watchKey(machine, folder, options));
		await shared.leave({ tab: "fixture" }, ctx);
		const stopped = await until(
			shared.shared,
			(value) => !value.watching && value.here.length === 0,
			within("watch stopped", ctx),
		);
		assert.equal(stopped.snapshot?.scanId, updated.snapshot?.scanId);

		const managedParent = dirname(server.dataDir);
		await shared.setView({ ...view, machine, root: managedParent, revision: 1 }, ctx);
		await shared.look(
			{
				...view,
				tab: "managed-parent",
				machine,
				root: managedParent,
				hoverPath: null,
				following: false,
				visible: true,
				live: true,
				pollSeconds: 0,
			},
			ctx,
		);
		const protectedFolder = await until(
			shared.shared,
			(value) => value.lastError?.includes("contains Pi-managed data") === true,
			within("managed ancestor uses polling only", ctx),
		);
		assert.equal(protectedFolder.watching, false);
		assert.equal(protectedFolder.snapshot, null);
		await shared.leave({ tab: "managed-parent" }, ctx);
	}, context);
});

test("Include Pi files allows scans but only polling inside managed data, even through an alias", async (t) => {
	const { server, as, here, machine, folder } = await fixtures(t);
	const child = join(server.dataDir, "daisy-child");
	const alias = join(folder, "alias");
	await mkdir(child);
	await writeFile(join(child, "included.txt"), "managed");
	await symlink(child, alias, "dir");
	const client = await server.client(as, context);
	await client.root(async (ctx) => {
		const shared = await ctx.get(DaisySession, { session: here });
		const admin = await ctx.get(DaisyAdmin, {});
		for (const [revision, root] of [child, alias].entries()) {
			const tab = `managed-${revision}`;
			const request = { ...options, machine, root, includePiFiles: true, gitignore: true };
			const scan = await admin.scan({ ...request, workspace: here, scanId: tab }, ctx);
			assert.equal(scan.totalBytes, 7);
			assert.ok((await shared.setView({ ...view, ...request, revision }, ctx)).applied);
			await shared.look(
				{ ...view, ...request, tab, hoverPath: null, following: false, visible: true, live: true, pollSeconds: 15 },
				ctx,
			);
			const live = await until(
				shared.shared,
				(value) => value.view?.root === root && (value.watching || value.lastError !== null),
				within(`${tab} live update method`, ctx),
			);
			assert.equal(live.watching, false);
			assert.match(live.lastError ?? "", /Pi-managed data.*polling only/);
			await shared.leave({ tab }, ctx);
		}
	}, context);
});

test("withdrawn machine Use stops the local watcher even if the viewer never sends leave", async (t) => {
	const { server, as, here, machine, folder } = await fixtures(t);
	const editor = await person(server, { name: "Daisy watcher", in: [here], role: "editor" }, context);
	const ownerClient = await server.client(as, context);
	const editorClient = await server.client(editor, context);
	const store = await thingsStore(server.host, context);
	const plugin = { kind: "plugin", plugin: daisyPlugin.name } as const;
	const role = (role: "editor" | "viewer") =>
		store.setRole(
			{
				workspace: here,
				party: { kind: "person", person: editor.person },
				role,
				source: plugin,
				by: plugin,
			},
			context,
		);
	await role("editor");
	await ownerClient.root(async (ctx) => {
		const shared = await ctx.get(DaisySession, { session: here });
		await shared.setView({ ...view, machine, root: folder, revision: 0 }, ctx);
		await editorClient.root(async (editorCtx) => {
			const admin = await editorCtx.get(DaisyAdmin, {});
			assert.equal(
				(await admin.targets({ workspace: here }, editorCtx)).find((entry) => entry.machine === machine)?.access,
				"use",
			);
			const pane = await editorCtx.get(DaisySession, { session: here });
			await pane.look(
				{
					...view,
					tab: "revoke",
					machine,
					root: folder,
					hoverPath: null,
					following: false,
					visible: true,
					live: true,
					pollSeconds: 0,
				},
				editorCtx,
			);
		}, context);
		await until(shared.shared, (value) => value.watching, within("editor watcher started", ctx));
		await role("viewer");
		await editorClient.root(async (editorCtx) => {
			const admin = await editorCtx.get(DaisyAdmin, {});
			assert.equal(
				(await admin.targets({ workspace: here }, editorCtx)).find((entry) => entry.machine === machine)?.access,
				"read",
			);
		}, context);
		const stopped = await until(
			shared.shared,
			(value) => !value.watching,
			within("watch stopped after Use withdrawal", ctx),
		);
		assert.equal(stopped.here.length, 1, "heartbeat lease is still present");
		await editorClient.root(async (editorCtx) => {
			const pane = await editorCtx.get(DaisySession, { session: here });
			const redacted = await until(
				pane.shared,
				(value) => value.view?.root === "",
				within("revoked data hidden", editorCtx),
			);
			assert.equal(redacted.here[0]?.root, "");
			assert.equal(redacted.snapshot, null);
		}, context);
	}, context);
});

test("lists only matching folders through the person’s live machine access, without scanning", async (t) => {
	const { server, as, here, machine, folder } = await fixtures(t);
	const nested = join(folder, "Project files");
	await mkdir(nested);
	await writeFile(join(folder, "Project notes.txt"), "not a folder");
	await symlink(nested, join(folder, "Project alias"), "dir");
	const client = await server.client(as, context);
	await client.root(async (ctx) => {
		const finder = await ctx.get(DaisyFolderFinder, {});
		const request = { workspace: here, machine: machine as MachineId, query: `${folder}/Proj`, limit: 6 };
		const matches = await finder.findFiles(request, ctx);
		assert.equal(matches.machine, machine);
		assert.deepEqual(
			matches.items.map(({ path, kind }) => [path, kind]),
			[[nested, "directory"]],
		);
		assert.deepEqual((await finder.findFiles({ ...request, query: `${nested}/` }, ctx)).items, []);
		const admin = await ctx.get(DaisyAdmin, {});
		assert.equal(await admin.lastResult({ workspace: here, machine }, ctx), null);
		await assert.rejects(() => finder.findFiles({ workspace: here, query: request.query }, ctx), /choose a machine/i);
	}, context);
	const viewer = await person(server, { name: "Daisy folder reader", in: [here], role: "viewer" }, context);
	const readOnly = await server.client(viewer, context);
	await readOnly.root(async (ctx) => {
		const finder = await ctx.get(DaisyFolderFinder, {});
		await assert.rejects(() =>
			finder.findFiles({ workspace: here, machine: machine as MachineId, query: `${folder}/Proj` }, ctx),
		);
	}, context);
});

test(
	"folder completion rejects ambiguous POSIX queries and aliases before suggesting a literal sibling's children",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const { server, as, here, machine, folder } = await fixtures(t);
		const invalid = Buffer.concat([Buffer.from(`${folder}/Project-`), Buffer.from([255])]);
		const literal = join(folder, "Project-\uFFFD");
		const alias = join(folder, "alias");
		const safe = join(folder, "Project-safe");
		await mkdir(invalid);
		try {
			await mkdir(join(literal, "wrong-target"), { recursive: true });
			await mkdir(safe);
			await symlink(invalid, alias);
			const client = await server.client(as, context);
			await client.root(async (ctx) => {
				const finder = await ctx.get(DaisyFolderFinder, {});
				const find = (query: string) =>
					finder.findFiles({ workspace: here, machine: machine as MachineId, query }, ctx);
				// An unmatched prefix must also fail: filtering children after opening
				// the wrong directory would otherwise appear to work.
				for (const query of [
					literal,
					`${literal}/`,
					`${alias}/`,
					`${alias}/wrong`,
					`${alias}/absent`,
					`${folder}/missing-\uFFFD/x`,
				]) {
					await assert.rejects(find(query), /U\+FFFD/);
				}
				assert.deepEqual(
					(await find(`${folder}/Project`)).items.map((item) => item.path),
					[safe],
				);
				assert.deepEqual((await find(`${safe}/`)).items, []);
			}, context);
		} finally {
			await rmdir(invalid);
		}
	},
);
