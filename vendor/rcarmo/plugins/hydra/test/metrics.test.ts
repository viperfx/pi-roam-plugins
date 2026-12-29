import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { slotOf } from "../grants.ts";
import { parseReport, readReport, reportFollowers } from "../metrics.server.ts";
import { buckets, windows } from "../metrics.ts";

const sample = "direct 1234 3000 125000 3000 2500 1000 0 65536000";
it("preserves gaps, scales fixed-point readings, and rejects private data or out-of-window shapes", () => {
	for (const scale of ["hour", "day", "week"] as const) {
		const { step, count } = windows[scale];
		const row = `offline\n${step} ${step} ${sample}\n${3 * step} ${3 * step} ${sample}\n`;
		const report = parseReport(row, scale);
		assert.equal(report.samples[0]?.rtt, 1.234);
		assert.equal(report.samples[0]?.rxPackets, 2.5);
		const { points } = buckets(report.samples, scale, 3 * step);
		assert.equal(points.length, count);
		assert.equal(points.at(-2), undefined);
		assert.equal(points.at(-1)?.window, 65536);
		assert.equal(parseReport(row.replace("125000", "-"), scale).samples[0]?.rx, null);
		for (const bad of [
			row.replace("direct", "https://relay.example"),
			row.replace("1234", "-1"),
			row.trimEnd(),
			row.replace("3000", "NaN"),
			row + row,
			row.replace("offline", "token"),
		])
			assert.throws(() => parseReport(bad, scale));
	}
});
it("requests only one window through the local read-only diagnostic prefix, never a pi-env stream", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-query-"));
	const slot = slotOf("machine");
	const controller = new AbortController();
	const queries: string[] = [];
	const server = createServer((s) =>
		s.once("data", (data) => {
			queries.push(data.toString());
			s.end(`relay\n3600 3601 ${sample}\n`);
		}),
	);
	t.after(async () => {
		server.close();
		await rm(dir, { recursive: true, force: true });
	});
	server.listen(join(dir, "connect"));
	await once(server, "listening");
	assert.equal((await readReport(dir, "machine", "week", controller.signal)).path, "unpaired");
	await mkdir(join(dir, slot));
	await writeFile(join(dir, slot, "peer"), "x");
	for (const scale of ["hour", "day", "week"] as const)
		assert.equal((await readReport(dir, "machine", scale, controller.signal)).path, "relay");
	assert.deepEqual(queries, [`H${slot}`, `T${slot}`, `W${slot}`]);
});

it("coalesces a manual refresh with the current poll and stops publishing on release", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-refresh-"));
	const slot = slotOf("machine");
	const queries: string[] = [];
	const paths: string[] = [];
	const outstanding = Promise.withResolvers<void>();
	const server = createServer((socket) =>
		socket.once("data", (frame) => {
			queries.push(frame.toString());
			if (queries.length === 1) socket.end("relay\n");
			else outstanding.resolve();
		}),
	);
	t.after(async () => {
		await new Promise<void>((done) => server.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	});
	await mkdir(join(dir, slot));
	await writeFile(join(dir, slot, "peer"), "fixture");
	server.listen(join(dir, "connect"));
	await once(server, "listening");
	const follow = reportFollowers();
	const follower = follow(dir, "machine", "week", (report) => paths.push(report.path));
	const otherPaths: string[] = [];
	const other = follow(dir, "machine", "week", (report) => otherPaths.push(report.path));
	try {
		await Promise.all([follower.refresh(), other.refresh()]);
		assert.deepEqual(queries, [`W${slot}`]);
		assert.deepEqual(paths, ["relay"]);
		assert.deepEqual(otherPaths, ["relay"]);
		const request = follower.refresh();
		assert.equal(other.refresh(), request);
		assert.equal(queries.length, 1); // cooldown: one trailing refresh, not an immediate read
		follower.stop();
		other.stop();
		await request; // stop cancels the queued refresh, but retains the cooldown across reopens
		assert.equal(queries.length, 1);
		const lifetime = new AbortController();
		const reopened = follow(dir, "machine", "week", () => assert.fail("published after release"), lifetime.signal);
		try {
			const second = reopened.refresh();
			assert.equal(queries.length, 1);
			await outstanding.promise;
			lifetime.abort();
			await second;
		} finally {
			reopened.stop();
		}
		await follower.refresh();
		assert.deepEqual(queries, [`W${slot}`, `W${slot}`]);
		assert.deepEqual(paths, ["relay"]);
	} finally {
		other.stop();
		follower.stop();
	}
});

it("does not share cached or late history across pin replacement", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-history-"));
	const folder = join(dir, slotOf("machine"));
	const received = Promise.withResolvers<Socket>();
	let reads = 0;
	const server = createServer((socket) =>
		socket.once("data", () => {
			reads++;
			if (reads === 1) socket.end(`relay\n3600 3601 ${sample}\n`);
			else if (reads === 2) received.resolve(socket);
			else socket.end("direct\n");
		}),
	);
	t.after(async () => {
		await new Promise<void>((done) => server.close(() => done()));
		await rm(dir, { recursive: true, force: true });
	});
	await mkdir(folder);
	async function pin() {
		await writeFile(join(folder, ".pin"), "same fixture");
		await rename(join(folder, ".pin"), join(folder, "peer"));
	}
	await pin();
	server.listen(join(dir, "connect"));
	await once(server, "listening");
	const follow = reportFollowers();
	const oldHistory: number[] = [];
	const old = follow(dir, "machine", "week", (report) => oldHistory.push(report.samples.length));
	try {
		await old.refresh();
		assert.deepEqual(oldHistory, [1]);
		await pin();
		const paths: string[] = [];
		const reader = follow(dir, "machine", "week", (report) => {
			assert.equal(report.samples.length, 0);
			paths.push(report.path);
		});
		try {
			assert.deepEqual(paths, ["loading"]);
			assert.deepEqual(oldHistory, [1, 0]);
			const refresh = reader.refresh();
			const late = await received.promise;
			await pin();
			late.end(`relay\n3600 3601 ${sample}\n`);
			await refresh;
			assert.deepEqual(paths, ["loading", "loading"]);
			await reader.refresh();
			assert.deepEqual(paths, ["loading", "loading", "direct"]);
			assert.equal(reads, 3);
		} finally {
			reader.stop();
		}
	} finally {
		old.stop();
	}
});
