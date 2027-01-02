import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { MachineHost } from "@earendil-works/pi-roam/v1/server/environments";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { WorkspaceSearchPool } from "../../../shared/workspace-finder/file-search.ts";

it("does not close a retired index while a cancelled query is still running", async () => {
	const pool = new WorkspaceSearchPool();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	let closed = 0;
	const host = {
		env: {
			id: "local",
			canonicalPath: async (path: string) => ({ ok: true, value: path }),
			openFileSearch: async () => ({
				ok: true,
				value: {
					query: async () => {
						started.resolve();
						await finish.promise;
						return { ok: true, value: { matches: [], complete: true, truncated: false } };
					},
					close: async () => {
						closed++;
					},
				},
			}),
		},
	} as unknown as MachineHost;
	const controller = new AbortController();
	const search = pool.searchWorkspace({
		host,
		workspace: ids.workspace("demo"),
		reach: { kind: "use" },
		rootFolder: "/demo",
		query: "file",
		context: withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
	});
	await started.promise;
	pool.closeAll();
	controller.abort();
	await assert.rejects(search, { name: "AbortError" });
	await setImmediate();
	assert.equal(closed, 0);
	finish.resolve();
	await setImmediate();
	assert.equal(closed, 1);
});
