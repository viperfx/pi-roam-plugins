import assert from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { fileRevision } from "../../../shared/file-revision/server.ts";
import { MindmapLiveCoordinator } from "../live.server.ts";

const path = "/maps/board.mindmap.yaml";
const machine = ids.thing("shared-machine", Machine);
const ok = <T>(value: T) => ({ ok: true as const, value });

function fakeHost(text: string) {
	const bytes = Buffer.from(text);
	let listener: Parameters<MachineHost["env"]["watch"]>[1] | undefined;
	let stops = 0;
	let reads = 0;
	let afterOpen: (() => void) | undefined;
	const env: Pick<MachineHost["env"], "id" | "watch" | "canonicalPath" | "openBinaryReader"> = {
		// Reconnecting to the same host may reuse its logical ID.
		id: "file-hub-host",
		canonicalPath: async (target) => ok(target),
		watch: async (_targets, observe) => {
			listener = observe;
			return ok({
				mode: "native",
				stop: async () => {
					stops += 1;
					listener = undefined;
				},
			});
		},
		openBinaryReader: async (_target, options) => {
			assert.equal(options?.noFollow, true);
			reads += 1;
			afterOpen?.();
			return ok({
				info: async () => ok({ kind: "file", path, name: "board.mindmap.yaml", mtimeMs: 0, size: bytes.length }),
				read: async (offset, length) => ok(bytes.subarray(offset, offset + length)),
				close: async () => {},
				scanLines: async () => {
					throw new Error("Not used by the hub");
				},
			});
		},
	};
	return {
		host: { env } as MachineHost,
		get watching() {
			return Boolean(listener);
		},
		get stopCount() {
			return stops;
		},
		get readCount() {
			return reads;
		},
		get revision() {
			return fileRevision(path, bytes);
		},
		overflow: () => listener?.({ kind: "overflow" }),
		fail: () =>
			listener?.({
				kind: "failed",
				error: Object.assign(new Error("watch connection went away"), { code: "unknown" as const }),
			}),
		onOpen: (action: () => void) => {
			afterOpen = action;
		},
	};
}

async function waitFor(test: () => boolean) {
	for (let i = 0; i < 80; i++) {
		if (test()) return;
		await delay(50);
	}
	assert.ok(test(), "File hub did not reach the expected watch state");
}

it("fails over a broken watch and discards mid-read bytes from a replaced connection", async () => {
	const hub = new MindmapLiveCoordinator();
	try {
		const a = fakeHost("title: First\n"),
			b = fakeHost("title: Backup\n"),
			c = fakeHost("title: Reconnected\n");
		let connection = b.host;
		const seen: (string | null)[] = [];
		const spot = { machine, path, ctx };
		const first = await hub.subscribe({
			...spot,
			workspace: ids.session("first-room"),
			resolveHost: async () => a.host,
			listener: () => {},
		});
		const second = await hub.subscribe({
			...spot,
			workspace: ids.session("second-room"),
			resolveHost: async () => connection,
			listener: ({ snapshot }) => seen.push(snapshot?.revision ?? null),
		});
		assert.equal(first.initial?.revision, a.revision);
		assert.equal(second.initial?.revision, a.revision);
		a.fail();
		await waitFor(() => b.watching && seen.at(-1) === b.revision);
		assert.equal(a.stopCount, 1);
		const originalReads = a.readCount;
		const changesAfterFailover = seen.length;
		b.onOpen(() => {
			connection = c.host;
		});
		b.overflow();
		await waitFor(() => c.watching && seen.at(-1) === c.revision);
		assert.equal(a.readCount, originalReads);
		assert.equal(b.stopCount, 1);
		assert.deepEqual(seen.slice(changesAfterFailover), [null, c.revision]);
		first.unsubscribe();
		second.unsubscribe();
	} finally {
		hub.closeAll();
	}
});
