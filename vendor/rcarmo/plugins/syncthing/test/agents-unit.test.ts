import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { Details, editIsDirect, problemOf } from "../agents.server.ts";
import type { Folder } from "../contract.ts";
import type { Daemon, DaemonState } from "../daemon.ts";
import { AgentStore, StoreUnreadable } from "../grants.ts";
import { GONE_AFTER, OUTAGE_MS, ReminderState, Reminders, subjectOf, watch } from "../inbox.server.ts";
import { Manager, NeedsReview, type PendingItem } from "../manager.ts";
import { listVersions, planRestore, restoredPath, restoreVersion } from "../versions.ts";

const temp = async (t: { after: (fn: () => Promise<void>) => void }, prefix: string) => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
};

it("persists grants and moves each operation through a state once", async (t) => {
	const dir = await temp(t, "st-store-");
	const store = new AgentStore(dir);
	await store.setGrant({ session: "s1", scope: "inspect", granted: 1, until: Date.now() + 60_000 });
	await store.setGrant({ session: "old", scope: "operate", granted: 1, until: Date.now() - 1 });
	assert.equal((await store.grant("s1"))?.scope, "inspect");
	assert.equal(await store.grant("old"), undefined);
	const op = await store.add({
		session: "s1",
		kind: "change",
		payload: { kind: "daemon", action: "stop" },
		fingerprint: "f",
		summary: "Stop",
		expires: Date.now() + 60_000,
	});
	assert.equal(op.status, "awaiting approval");
	// A repeated delivery of the same approval cannot apply twice.
	assert.equal(await store.transition(op.id, "awaiting approval", "applying"), true);
	assert.equal(await store.transition(op.id, "awaiting approval", "applying"), false);
	assert.equal(await store.transition(op.id, "applying", "applied"), true);
	// A new store reads the same file, as after a restart.
	const reloaded = new AgentStore(dir);
	assert.equal((await reloaded.operation(op.id))?.status, "applied");
	assert.equal((await reloaded.grant("s1"))?.scope, "inspect");
	assert.equal(await reloaded.revoke("s1"), true);
	assert.equal(await reloaded.grant("s1"), undefined);
	assert.equal(JSON.parse(await readFile(join(dir, "rcarmo.syncthing-agents.json"), "utf8")).grants.length, 0);
	for (let i = 0; i < 8; i++)
		await reloaded.add({ session: "busy", kind: "change", payload: null, fingerprint: "", summary: "", expires: 0 });
	await assert.rejects(
		reloaded.add({ session: "busy", kind: "change", payload: null, fingerprint: "", summary: "", expires: 0 }),
		/several/,
	);
});

it("binds operations to a grant generation, refuses them on revoke and never replays an interrupted one", async (t) => {
	const dir = await temp(t, "st-generations-");
	const store = new AgentStore(dir);
	const first = await store.setGrant({ session: "s", scope: "operate", granted: 1, until: Date.now() + 60_000 });
	const second = await store.setGrant({ session: "s", scope: "operate", granted: 2, until: Date.now() + 60_000 });
	assert.notEqual(first.generation, second.generation, "a replacement grant is a new generation");
	const pending = await store.add({
		session: "s",
		kind: "change",
		payload: null,
		fingerprint: "",
		summary: "Remove a device",
		expires: Date.now() + 60_000,
		generation: second.generation,
	});
	const applying = await store.add({
		session: "other",
		kind: "change",
		payload: null,
		fingerprint: "",
		summary: "Share a folder",
		expires: Date.now() + 60_000,
	});
	await store.transition(applying.id, "awaiting approval", "applying");
	assert.equal(await store.revoke("s"), true);
	assert.equal((await store.operation(pending.id))?.status, "refused");
	// After a restart, an operation caught mid-apply is reported, not run again.
	const restarted = new AgentStore(dir);
	assert.equal(await restarted.interrupted(), 1);
	const interrupted = await restarted.operation(applying.id);
	assert.equal(interrupted?.status, "failed");
	assert.match(interrupted?.detail ?? "", /Interrupted/);
	// Many settled records never push out an open one.
	const open = await restarted.add({
		session: "keep",
		kind: "change",
		payload: null,
		fingerprint: "",
		summary: "Open",
		expires: Date.now() + 60_000,
	});
	for (let i = 0; i < 300; i++) await restarted.record({ session: "x", kind: "change", summary: `Direct ${i}` });
	assert.equal((await new AgentStore(dir).operation(open.id))?.status, "awaiting approval");
	// An unreadable file refuses to act instead of starting over.
	await writeFile(join(dir, "rcarmo.syncthing-agents.json"), "{ not json");
	await assert.rejects(new AgentStore(dir).grants(), StoreUnreadable);
});

it("classifies folder edits: relabel or more history applies, anything else needs review", () => {
	const base: Folder = {
		id: "docs",
		label: "Docs",
		path: "Docs",
		peers: ["A"],
		direction: "sendreceive",
		policy: "simple",
		days: 30,
		keep: 5,
	};
	assert.equal(editIsDirect(base, { ...base, label: "Notes" }), true);
	assert.equal(editIsDirect(base, { ...base, days: 60, keep: 10 }), true);
	assert.equal(editIsDirect(base, { ...base, days: 0 }), true, "0 days means no age limit");
	assert.equal(editIsDirect(base, { ...base, days: 7 }), false);
	assert.equal(editIsDirect(base, { ...base, keep: 2 }), false);
	assert.equal(editIsDirect(base, { ...base, policy: "off" }), false);
	assert.equal(editIsDirect(base, { ...base, policy: "trashcan" }), false);
	assert.equal(editIsDirect({ ...base, policy: "off" }, { ...base, policy: "trashcan" }), true);
	assert.equal(editIsDirect(base, { ...base, peers: ["A", "B"] }), false);
	assert.equal(editIsDirect(base, { ...base, peers: [] }), false);
	assert.equal(editIsDirect(base, { ...base, direction: "receiveonly" }), false);
});

it("decides a folder edit against the record being written, not the agent's earlier view", async () => {
	const me = "ME";
	const config = {
		devices: [
			{ deviceID: me, name: "pi", addresses: [], paused: false, autoAcceptFolders: false, introducer: false },
			{ deviceID: "A", name: "a", addresses: [], paused: false, autoAcceptFolders: false, introducer: false },
			{ deviceID: "B", name: "b", addresses: [], paused: false, autoAcceptFolders: false, introducer: false },
		],
		folders: [
			{
				id: "docs",
				label: "Docs",
				path: "/sync/Docs",
				type: "sendreceive",
				paused: false,
				// The owner already removed B; the agent still believes B receives this folder.
				devices: [{ deviceID: me }, { deviceID: "A" }],
				versioning: { type: "", params: {} },
			},
		],
		options: {},
		defaults: {},
	};
	const writes: unknown[] = [];
	const rest = (async (endpoint: string, method?: string, body?: unknown) => {
		if (endpoint === "config" && method === "PUT") return void writes.push(body);
		if (endpoint === "config") return structuredClone(config);
		if (endpoint === "system/status") return { myID: me };
		throw new Error(`Unexpected ${endpoint}`);
	}) as never;
	const manager = new Manager(rest, "/sync", "/data");
	const stale: Folder = {
		id: "docs",
		label: "Notes",
		path: "Docs",
		peers: ["A", "B"],
		direction: "sendreceive",
		policy: "off",
		days: 0,
		keep: 5,
	};
	await assert.rejects(
		manager.applyDirect({ kind: "folder", source: "edit", folder: stale, entries: 0 }, (before) =>
			editIsDirect(before, stale),
		),
		(error) => error instanceof NeedsReview && error.before.peers.join() === "A",
	);
	assert.deepEqual(writes, [], "re-adding B was not written without review");
	await manager.applyDirect(
		{ kind: "folder", source: "edit", folder: { ...stale, peers: ["A"] }, entries: 0 },
		(before) => editIsDirect(before, { ...stale, peers: ["A"] }),
	);
	assert.equal(writes.length, 1, "a pure relabel applies at once");
});

it("refuses review details it cannot show in full, and classifies folder errors for agents", () => {
	const details = new Details();
	for (let i = 0; i < 64; i++) details.add("Shared with", `Device ${i}`);
	assert.throws(() => details.add("Shared with", "one too many"), /too large to review/);
	assert.throws(() => new Details().add("Directory", "x".repeat(4097)), /too large to review/);
	assert.equal(problemOf(""), "");
	assert.equal(problemOf("open /home/pi/PiSync/secret: permission denied"), "permission");
	assert.equal(problemOf("folder marker missing"), "missing");
	assert.equal(problemOf("insufficient space in /data"), "space");
	assert.equal(problemOf("something odd at /home/pi"), "other");
});

it("keeps one reminder per request across reconnects and restarts, and a new one after it went away", async (t) => {
	const dir = await temp(t, "st-reminders-");
	const raised: { type: string; key: string; input: Record<string, unknown> }[] = [];
	let fail = true;
	const raise = async (type: { name: string }, input: Record<string, unknown>, _why: string, key: string) => {
		if (fail) {
			fail = false;
			throw new Error("Inbox unavailable");
		}
		raised.push({ type: type.name, key, input });
	};
	const state: DaemonState = { phase: "running", since: 0 };
	const device: PendingItem = { kind: "device", device: "DEVICE-1", name: "Laptop", time: "2026-12-29T10:00:00Z" };
	const folder: PendingItem = {
		kind: "folder",
		device: "DEVICE-1",
		folder: "photos",
		label: "Photos",
		encrypted: false,
		time: "2026-12-29T10:01:00Z",
	};
	let items: PendingItem[] = [device, folder];
	const daemon = { state: () => state } as unknown as Daemon;
	const manager = { pendingItems: async () => items } as unknown as Manager;
	let reminders = new Reminders(raise, new ReminderState(dir));
	await assert.rejects(reminders.check(daemon, manager));
	await reminders.check(daemon, manager);
	// Syncthing refreshes a request's time on every reconnect: still the same reminder.
	items = [
		{ ...device, time: "2026-12-29T11:00:00Z" },
		{ ...folder, time: "2026-12-29T11:00:00Z" },
	];
	await reminders.check(daemon, manager);
	// After a restart the same generation is raised again under the same key; the Inbox deduplicates it.
	reminders = new Reminders(raise, new ReminderState(dir));
	await reminders.check(daemon, manager);
	const keys = raised.map((r) => r.key);
	assert.equal(keys.length, 4);
	assert.equal(keys[0]?.startsWith(`offer:${subjectOf(device)}:`), true);
	assert.equal(keys[1]?.startsWith(`offer:${subjectOf(folder)}:`), true);
	// The same keys after the restart: the Inbox answers them with the existing reminders.
	assert.deepEqual(keys.slice(2), keys.slice(0, 2));
	assert.equal(raised[1]?.input.label, "Photos");
	// One missed check is not enough to count a request as gone.
	items = [folder];
	await reminders.check(daemon, manager);
	items = [device, folder];
	await reminders.check(daemon, manager);
	assert.equal(raised.length, 4);
	// Gone for GONE_AFTER checks, then asked again: a new reminder.
	items = [folder];
	for (let i = 0; i < GONE_AFTER; i++) await reminders.check(daemon, manager);
	items = [device, folder];
	await reminders.check(daemon, manager);
	assert.notEqual(raised.at(-1)?.key, keys[0]);
	assert.equal(raised.at(-1)?.key.startsWith(`offer:${subjectOf(device)}:`), true);
});

it("alerts once per continuous outage, including an API that keeps failing, and never for a stop", async () => {
	const raised: string[] = [];
	const reminders = new Reminders(async (_type, _input, _why, key) => {
		raised.push(key);
	});
	let state: DaemonState = { phase: "stopped", since: 0 };
	let failing = false;
	const daemon = { state: () => state } as unknown as Daemon;
	const manager = {
		pendingItems: async () => {
			if (failing) throw new Error("API down");
			return [];
		},
	} as unknown as Manager;
	await reminders.check(daemon, manager, OUTAGE_MS * 3);
	// Retries move `since`; the outage start stays.
	state = { phase: "unavailable", since: 5_000, outage: 1_000 };
	await reminders.check(daemon, manager, 1_000 + OUTAGE_MS - 1);
	state = { phase: "starting", since: 9_000, outage: 1_000 };
	await reminders.check(daemon, manager, 1_000 + OUTAGE_MS);
	state = { phase: "unavailable", since: 20_000, outage: 1_000 };
	await reminders.check(daemon, manager, 1_000 + OUTAGE_MS * 4);
	assert.deepEqual(raised, ["outage:1000"]);
	// A running process whose API keeps failing is an outage too.
	state = { phase: "running", since: 50_000 };
	failing = true;
	await assert.rejects(reminders.check(daemon, manager, 100_000));
	await assert.rejects(reminders.check(daemon, manager, 100_000 + OUTAGE_MS));
	assert.deepEqual(raised, ["outage:1000", "outage:100000"]);
});

it("waits between checks without leaking abort listeners", async () => {
	const stop = new AbortController();
	let checks = 0;
	const reminders = {
		check: async () => {
			if (++checks === 6) stop.abort();
		},
	} as unknown as Reminders;
	const added = { count: 0 };
	const original = stop.signal.addEventListener.bind(stop.signal);
	const removed = { count: 0 };
	const originalRemove = stop.signal.removeEventListener.bind(stop.signal);
	stop.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
		added.count++;
		return original(...args);
	}) as AbortSignal["addEventListener"];
	stop.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
		removed.count++;
		return originalRemove(...args);
	}) as AbortSignal["removeEventListener"];
	await watch({} as Daemon, () => ({}) as Manager, reminders, stop.signal, 1);
	assert.equal(checks, 6);
	assert.equal(added.count - removed.count <= 1, true, `${added.count - removed.count} listeners left`);
});

it("lists retained versions and restores one to a new path without replacing anything", async (t) => {
	const root = await realpath(await temp(t, "st-versions-"));
	const folder = join(root, "Folder");
	const store = join(folder, ".stversions");
	await mkdir(join(store, "notes"), { recursive: true });
	await writeFile(join(store, "notes", "plan~20261229-101500.md"), "old plan");
	await writeFile(join(store, "untagged.txt"), "trash");
	await mkdir(join(folder, "notes"));
	await writeFile(join(folder, "notes", "plan.md"), "current plan");
	const { versions } = await listVersions(root, folder);
	assert.deepEqual(
		versions.map((v) => [v.version, v.original, v.archived]),
		// Within each directory, files come before subdirectories.
		[
			["untagged.txt", "untagged.txt", ""],
			["notes/plan~20261229-101500.md", "notes/plan.md", "2026-12-29T10:15:00"],
		],
	);
	assert.deepEqual(
		(await listVersions(root, folder, "notes")).versions.map((v) => v.original),
		["notes/plan.md"],
	);
	assert.equal(restoredPath("notes/plan~20261229-101500.md"), "notes/plan.restored-20261229-101500.md");
	const plan = await planRestore(root, folder, "notes/plan~20261229-101500.md");
	await restoreVersion(root, folder, plan);
	assert.equal(await readFile(join(folder, "notes", "plan.restored-20261229-101500.md"), "utf8"), "old plan");
	assert.equal(await readFile(join(folder, "notes", "plan.md"), "utf8"), "current plan");
	// A second restore to the same path never replaces the first.
	await assert.rejects(restoreVersion(root, folder, plan), /already exists/);
	await assert.rejects(planRestore(root, folder, "notes/plan~20261229-101500.md", "notes/plan.md"), /already exists/);
	for (const bad of ["../x", "/etc/passwd", ".stversions/untagged.txt"])
		await assert.rejects(planRestore(root, folder, "untagged.txt", bad), /Choose/);
	await assert.rejects(planRestore(root, folder, "../outside"), /Choose/);
	// A source that changes after review refuses the restore.
	const later = await planRestore(root, folder, "untagged.txt", "restored.txt");
	await writeFile(join(store, "untagged.txt"), "changed");
	await utimes(join(store, "untagged.txt"), new Date(), new Date(Date.now() + 5000));
	await assert.rejects(restoreVersion(root, folder, later), /changed/);
	await assert.rejects(listVersions(join(root, "Other"), folder), /Choose/);
	// A folder outside the sync root, or reached through a link, is refused.
	await assert.rejects(planRestore(join(root, "Other"), folder, "untagged.txt", "x.txt"), /Choose/);
	await symlink(folder, join(root, "Linked"));
	await assert.rejects(planRestore(root, join(root, "Linked"), "untagged.txt", "y.txt"), /Choose/);
	// No temporary copy is left behind.
	assert.deepEqual(
		(await readdir(join(folder, "notes"))).filter((name) => name.endsWith(".tmp")),
		[],
	);
	// Links inside the archive are not followed.
	await symlink("/etc/hostname", join(store, "link.txt"));
	assert.equal(
		(await listVersions(root, folder)).versions.some((v) => v.version === "link.txt"),
		false,
	);
	await assert.rejects(planRestore(root, folder, "link.txt"), /Choose/);
});

it("ends a stopped or retrying daemon loop promptly when the plugin unloads", async (t) => {
	const { Daemon } = await import("../daemon.ts");
	// A data path that is a file fails before any process starts, so the loop waits to retry.
	const blocked = join(await temp(t, "st-unload-"), "not-a-directory");
	await writeFile(blocked, "");
	for (const held of [true, false]) {
		const daemon = new Daemon(60_000);
		const stop = new AbortController();
		if (held) daemon.stop();
		const running = daemon.run(blocked, stop.signal);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(daemon.state().phase, held ? "stopped" : "unavailable");
		stop.abort();
		const started = Date.now();
		await running;
		assert.ok(Date.now() - started < 2000, `${held ? "stopped" : "retrying"} loop ended promptly`);
	}
});

it("lists the first rows of a large archive instead of nothing", async (t) => {
	const root = await realpath(await temp(t, "st-large-"));
	const folder = join(root, "Big");
	await mkdir(join(folder, ".stversions"), { recursive: true });
	await Promise.all(
		Array.from({ length: 5001 }, (_, i) =>
			writeFile(join(folder, ".stversions", `f${String(i).padStart(5, "0")}~20261229-101500.txt`), ""),
		),
	);
	const { versions, truncated } = await listVersions(root, folder);
	assert.equal(truncated, true);
	assert.equal(versions.length, 500);
	// A subdirectory sorted first must not use up the budget before the files are read.
	await mkdir(join(folder, ".stversions", "a-first"));
	await writeFile(join(folder, ".stversions", "a-first", "inner~20261229-101500.txt"), "");
	const mixed = await listVersions(root, folder);
	assert.equal(mixed.truncated, true);
	assert.equal(mixed.versions.length, 500);
});

it("never raises a reminder key that failed to reach disk", async (t) => {
	const dir = await temp(t, "st-reminder-disk-");
	const raised: string[] = [];
	const state = new ReminderState(dir);
	let fail = true;
	const commit = state.commit.bind(state);
	state.commit = async (next) => {
		if (fail) {
			fail = false;
			throw new Error("disk full");
		}
		return commit(next);
	};
	const reminders = new Reminders(async (_type, _input, _why, key) => {
		raised.push(key);
	}, state);
	const daemon = { state: () => ({ phase: "running", since: 0 }) } as unknown as Daemon;
	const item: PendingItem = { kind: "device", device: "DEVICE-1", name: "", time: "" };
	const manager = { pendingItems: async () => [item] } as unknown as Manager;
	await assert.rejects(reminders.check(daemon, manager), /disk full/);
	assert.equal(raised.length, 0);
	await reminders.check(daemon, manager);
	// After a restart, the same key: exactly one Inbox item for the unresolved request.
	await new Reminders(async (_type, _input, _why, key) => {
		raised.push(key);
	}, new ReminderState(dir)).check(daemon, manager);
	assert.equal(raised.length, 2);
	assert.equal(raised[0], raised[1]);
	// An unreadable state file is set aside, not reused.
	await writeFile(join(dir, "rcarmo.syncthing-reminders.json"), "{ broken");
	await new Reminders(async () => {}, new ReminderState(dir)).check(daemon, manager);
	assert.equal(
		(await readdir(dir)).some((name) => name.includes(".unreadable-")),
		true,
	);
});

it("raises a new reminder after a forgotten subject returns", async () => {
	const raised: string[] = [];
	const reminders = new Reminders(async (_type, _input, _why, key) => {
		raised.push(key);
	});
	const state: DaemonState = { phase: "running", since: 0 };
	const subjects = Array.from(
		{ length: 1001 },
		(_, i): PendingItem => ({
			kind: "device",
			device: `DEVICE-${i}`,
			name: "",
			time: "",
		}),
	);
	let items: PendingItem[] = subjects;
	const daemon = { state: () => state } as unknown as Daemon;
	const manager = { pendingItems: async () => items } as unknown as Manager;
	await reminders.check(daemon, manager);
	const first = raised[0];
	// Everything goes away long enough to be forgotten, then the first device asks again.
	items = [];
	for (let i = 0; i < GONE_AFTER; i++) await reminders.check(daemon, manager);
	items = [subjects[0]!];
	await reminders.check(daemon, manager);
	assert.notEqual(raised.at(-1), first);
	assert.equal(raised.at(-1)?.startsWith(`offer:${subjectOf(subjects[0]!)}:`), true);
});

it("checks authorisation inside the writer, just before a reviewed write", async () => {
	const writes: unknown[] = [];
	const config = {
		devices: [
			{ deviceID: "ME", name: "pi", addresses: [], paused: false, autoAcceptFolders: false, introducer: false },
		],
		folders: [],
		options: {},
		defaults: {},
	};
	const deletes: string[] = [];
	const rest = (async (endpoint: string, method?: string, body?: unknown) => {
		if (endpoint === "config" && method === "PUT") return void writes.push(body);
		if (method === "DELETE") return void deletes.push(endpoint);
		if (endpoint === "config") return structuredClone(config);
		if (endpoint === "system/status") return { myID: "ME" };
		throw new Error(`Unexpected ${endpoint}`);
	}) as never;
	const manager = new Manager(rest, "/sync", "/data");
	const change = {
		kind: "settings" as const,
		settings: { name: "pi 2", local: true, global: false, relays: false, nat: false, upload: 0, download: 0 },
	};
	const reviewed = await manager.fingerprint(change);
	await assert.rejects(
		manager.applyReviewed(reviewed, change, async () => {
			throw new Error("revoked");
		}),
		/revoked/,
	);
	assert.deepEqual(writes, []);
	await manager.applyReviewed(reviewed, change, async () => {});
	assert.equal(writes.length, 1);
	// Direct changes and pending-request dismissals stop at the same boundary.
	const refuse = async () => {
		throw new Error("revoked");
	};
	await assert.rejects(manager.applyDirect(change, undefined, refuse), /revoked/);
	assert.equal(writes.length, 1, "no direct PUT after the check failed");
	await assert.rejects(manager.applyDirect({ kind: "dismiss", device: "PEER" }, undefined, refuse), /revoked/);
	assert.deepEqual(deletes, [], "no DELETE after the check failed");
	await manager.applyDirect({ kind: "dismiss", device: "PEER" }, undefined, async () => {});
	assert.deepEqual(deletes, ["cluster/pending/devices?device=PEER"]);
});
