import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Change, Folder } from "../contract.ts";
import { Daemon, profile } from "../daemon.ts";
import { Manager } from "../manager.ts";
import { listVersions, planRestore, restoreVersion } from "../versions.ts";

it("refuses traversal, symlinks, hidden paths and parent directories", async () => {
	const dir = await mkdtemp(join(tmpdir(), "st-path-"));
	try {
		const manager = new Manager(
			async () => {
				throw new Error("No daemon needed");
			},
			join(dir, "root"),
			join(dir, "data"),
		);
		await manager.browse("");
		await assert.rejects(access(join(dir, "root")), { code: "ENOENT" });
		await mkdir(join(dir, "root", "photos"), { recursive: true });
		await symlink(dir, join(dir, "root", "outside"));
		const redirected = new Manager(
			async () => {
				throw new Error("No daemon needed");
			},
			join(dir, "root", "outside", "new"),
			join(dir, "data"),
		);
		await assert.rejects(redirected.browse(""), /Choose/);
		assert.deepEqual((await manager.browse("")).directories, ["photos"]);
		for (const path of ["../foo", "./", "/tmp", "a/../b", "outside/docs", ".ssh", "a\\b"])
			await assert.rejects(manager.browse(path), /Choose/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it(
	"Syncthing 2: keep identity, save shares and versions, refuse stale changes and preserve files on removal",
	{ skip: !process.env.PI_SYNCTHING_TEST },
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "st-live-"));
		const data = join(dir, "data");

		const daemon = new Daemon();
		const manager = new Manager(daemon.request, join(dir, "root"), data);
		let stop = new AbortController();
		let running: Promise<void> | undefined;
		async function start() {
			stop = new AbortController();
			running = daemon.run(data, stop.signal);
			for (let i = 0; i < 60; i++) {
				try {
					return await manager.status();
				} catch {
					await delay(100);
				}
			}
			return manager.status();
		}
		try {
			await isolated(data, stop.signal);
			let state = await start();
			const local = state.localID;
			const peer = { id: "YK4VY5U-SGBKXRP-RXEOCAG-SME5MWU-IRLZIZX-PVZGK5I-PG2AJZU-YI2NYAP", name: "Lab" };
			const apply = async (c: Change) => {
				await manager.apply(state.revision, c);
				state = await manager.status();
			};
			await apply({ kind: "settings", settings: { ...state.settings, name: "Test", upload: 100 } });
			assert.equal(state.settings.upload, 100);
			await assert.rejects(
				apply({ kind: "peer", peer: { ...peer, address: "https://example.net:443" }, source: "manual" }),
				/TCP address/,
			);
			await assert.rejects(apply({ kind: "peer", peer, source: "pending" }), /invitation changed/);
			await apply({ kind: "peer", peer, source: "manual" });
			assert.equal(state.folders.length, 0);
			const folder: Folder = {
				id: "docs",
				label: "Docs",
				path: "docs",
				peers: [peer.id],
				direction: "receiveonly",
				policy: "trashcan",
				keep: 5,
				days: 30,
			};
			await assert.rejects(apply({ kind: "folder", source: "new", folder, entries: 1 }), /destination changed/);
			await apply({ kind: "folder", source: "new", folder, entries: 0 });
			assert.deepEqual(state.folders[0]?.folder, folder);
			await assert.rejects(
				apply({ kind: "folder", source: "new", folder: { ...folder, id: "other", path: "docs/sub" }, entries: 0 }),
				/overlap/,
			);
			for (const policy of ["simple", "staggered", "off"] as const) {
				await apply({ kind: "folder", source: "edit", folder: { ...folder, policy }, entries: 0 });
				assert.equal(state.folders[0]?.folder.policy, policy);
			}
			const action = { kind: "control", target: "folder", id: "docs", action: "pause" } as const;
			const writes = await Promise.allSettled([
				manager.apply(state.revision, action),
				manager.apply(state.revision, { ...action, action: "remove" }),
			]);
			assert.deepEqual(
				writes.map((r) => r.status),
				["fulfilled", "rejected"],
			);
			// Unloading ends the loop at once, without waiting out the retry interval.
			const unloading = Date.now();
			stop.abort();
			await running;
			assert.ok(Date.now() - unloading < 5000, "the daemon loop ended promptly on unload");
			state = await start();
			assert.equal(state.localID, local);
			assert.equal(state.folders[0]?.paused, true);
			await apply({ ...action, action: "resume" });
			await apply({ ...action, action: "remove", target: "peer", id: peer.id });
			assert.deepEqual(state.folders[0]?.folder.peers, []);
			const saved = join(dir, "root", "docs", "keep.txt");
			await writeFile(saved, "keep");
			await apply({ ...action, action: "remove" });
			assert.equal(await readFile(saved, "utf8"), "keep");
		} finally {
			stop.abort();
			await running;
			await rm(dir, { recursive: true, force: true });
		}
	},
);
// Exercise production profile generation, then confine test traffic before boot.
async function isolated(data: string, signal: AbortSignal) {
	await mkdir(data, { recursive: true });
	const home = join(data, "rcarmo.syncthing");
	await profile(home, signal);
	const file = join(home, "config.xml");
	const xml = await readFile(file, "utf8");
	assert.match(xml, /<globalAnnounceEnabled>false/);
	assert.match(xml, /<relaysEnabled>false/);
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	await new Promise<void>((resolve) => server.close(() => resolve()));
	const address = `tcp://127.0.0.1:${addr.port}`;
	await writeFile(
		file,
		xml
			.replace("<localAnnounceEnabled>true", "<localAnnounceEnabled>false")
			.replace(/<listenAddress>[^<]+/g, `<listenAddress>${address}`),
	);
	return address;
}
async function eventually(fn: () => Promise<boolean>, message: string) {
	for (let i = 0; i < 150; i++) {
		if (await fn()) return;
		await delay(200);
	}
	assert.fail(message);
}
it(
	"accept a real pairing and folder offer, then receive a file on loopback",
	{ skip: !process.env.PI_SYNCTHING_TEST },
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "st-pair-"));
		const stop = new AbortController();
		const tasks: Promise<void>[] = [];
		async function start(side: string) {
			const data = join(dir, side, "data");
			const address = await isolated(data, stop.signal);
			const daemon = new Daemon();
			tasks.push(daemon.run(data, stop.signal));
			const manager = new Manager(daemon.request, join(dir, side, "root"), data);
			await eventually(async () => {
				try {
					return !!(await manager.status()).localID;
				} catch {
					return false;
				}
			}, "boot");
			const id = (await manager.status()).localID;
			const save = async (change: Change) => manager.apply((await manager.status()).revision, change);
			return { id, manager, daemon, address, save };
		}
		try {
			const a = await start("a"),
				b = await start("b");
			await a.save({ kind: "peer", source: "manual", peer: { id: b.id, name: "B", address: b.address } });
			await eventually(async () => (await b.manager.status()).pending.some((d) => d.id === a.id), "peer request");
			// Reminders key on Syncthing's first-seen time for each request.
			const request = (await b.manager.pendingItems()).find((item) => item.device === a.id);
			assert.equal(request?.kind, "device");
			assert.match(request?.time ?? "", /^\d{4}-\d{2}-\d{2}T/);
			await b.save({ kind: "peer", source: "pending", peer: { id: a.id, name: "A", address: a.address } });
			assert.equal((await b.manager.status()).folders.length, 0);
			const folder: Folder = {
				id: "photos",
				label: "Family",
				path: "Files",
				direction: "sendonly",
				peers: [b.id],
				policy: "trashcan",
				days: 30,
				keep: 5,
			};
			await mkdir(join(a.manager.root, "Files"), { recursive: true });
			await writeFile(join(a.manager.root, "Files", "proof.txt"), "test");
			await a.save({ kind: "folder", source: "new", entries: 1, folder });
			await eventually(
				async () => (await b.manager.status()).offers.some((o) => o.id === folder.id && o.device === a.id),
				"share offer",
			);
			assert.equal((await a.manager.status()).folders[0]?.completion[0]?.state, "notSharing");
			const offered = (await b.manager.pendingItems()).find((item) => item.kind === "folder");
			assert.equal(offered?.kind === "folder" && offered.folder, "photos");
			assert.match(offered?.time ?? "", /^\d{4}-\d{2}-\d{2}T/);
			await b.save({
				kind: "folder",
				source: "offer",
				from: a.id,
				entries: 0,
				folder: { ...folder, direction: "receiveonly", peers: [a.id] },
			});
			await eventually(
				async () =>
					(await readFile(join(b.manager.root, "Files", "proof.txt"), "utf8").catch(() => undefined)) === "test",
				"transfer",
			);
			await eventually(async () => {
				const p = (await a.manager.status()).folders[0]?.completion[0];
				return p?.state === "valid" && p.percent === 100;
			}, "sender sees completion");
			await writeFile(join(a.manager.root, "Files", "proof.txt"), "second version");
			await eventually(
				async () =>
					(await readFile(join(b.manager.root, "Files", ".stversions", "proof.txt"), "utf8").catch(
						() => undefined,
					)) === "test",
				"archive the first version",
			);
			// Recover the archived copy to a new file. The current file stays as synced.
			const received = await b.manager.folderPath("photos");
			const { versions } = await listVersions(b.manager.root, received);
			assert.deepEqual(
				versions.map((v) => v.original),
				["proof.txt"],
			);
			const plan = await planRestore(b.manager.root, received, versions[0]!.version);
			assert.equal(plan.to, "proof.restored-copy.txt");
			await restoreVersion(b.manager.root, received, plan);
			assert.equal(await readFile(join(received, "proof.restored-copy.txt"), "utf8"), "test");
			assert.equal(await readFile(join(received, "proof.txt"), "utf8"), "second version");
			// A reviewed change survives an unrelated change and goes stale when its own target changes.
			const pause: Change = { kind: "control", target: "folder", id: "photos", action: "pause" };
			const reviewed = await b.manager.fingerprint(pause);
			const settings = (await b.manager.status()).settings;
			await b.save({ kind: "settings", settings: { ...settings, name: "Renamed" } });
			await b.manager.applyReviewed(reviewed, pause);
			assert.equal((await b.manager.status()).folders[0]?.paused, true);
			const resume: Change = { ...pause, action: "resume" };
			const stale = await b.manager.fingerprint(resume);
			const current = (await b.manager.status()).folders[0]!.folder;
			await b.save({ kind: "folder", source: "edit", entries: 0, folder: { ...current, label: "Changed" } });
			await assert.rejects(b.manager.applyReviewed(stale, resume), /changed/);
			assert.equal((await b.manager.status()).folders[0]?.paused, true);
		} finally {
			stop.abort();
			await Promise.all(tasks);
			await rm(dir, { recursive: true, force: true });
		}
	},
);

it(
	"Syncthing 2: stop holds the daemon stopped; start and restart keep its identity",
	{ skip: !process.env.PI_SYNCTHING_TEST },
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "st-control-"));
		const data = join(dir, "data");
		const stop = new AbortController();
		// A short retry interval proves that recovery does not restart a stopped daemon.
		const daemon = new Daemon(100);
		const manager = new Manager(daemon.request, join(dir, "root"), data);
		let running: Promise<void> | undefined;
		const up = () =>
			eventually(async () => {
				try {
					return daemon.state().phase === "running" && !!(await manager.status()).localID;
				} catch {
					return false;
				}
			}, "running");
		try {
			await isolated(data, stop.signal);
			running = daemon.run(data, stop.signal);
			await up();
			const id = (await manager.status()).localID;
			daemon.stop();
			await eventually(async () => daemon.state().phase === "stopped", "stopped");
			await assert.rejects(manager.status(), /stopped/);
			await delay(800);
			assert.equal(daemon.state().phase, "stopped");
			daemon.start();
			await up();
			assert.equal((await manager.status()).localID, id);
			const before = daemon.state().since;
			daemon.restart();
			await eventually(async () => daemon.state().since !== before, "restarting");
			await up();
			assert.equal((await manager.status()).localID, id);
		} finally {
			stop.abort();
			await running;
			await rm(dir, { recursive: true, force: true });
		}
	},
);
