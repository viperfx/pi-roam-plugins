import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, ThingsList, until } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	owner,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	type TestServer,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { PowertoysSettingsKind } from "../contract.ts";
import { stagePowertoys } from "./stage.ts";

async function globalRows(server: TestServer) {
	const admin = await server.client(await owner(server, context), context);
	try {
		return await admin.root(async (call) => {
			const listed = await call.get(ThingsList, {
				workspace: PI_WORKSPACE,
				kind: PowertoysSettingsKind.name,
				from: "here",
			});
			const held = await listed.list.watch(call);
			try {
				return held.value.rows.map((row) => ({ thing: row.thing, name: row.name, fixed: row.fixed }));
			} finally {
				await held.stop();
				listed.release();
			}
		}, context);
	} finally {
		await admin.close(context);
	}
}

async function seededId(server: TestServer) {
	return server.host.root(async (call) => {
		const one = await call.get(OneThing, { kind: PowertoysSettingsKind.name });
		try {
			return await until(one.thing, (thing) => thing !== "", within("the PowerToys Global item", call));
		} finally {
			one.release();
		}
	}, context);
}

it("seeds one Global settings item and keeps its identity across restarts", async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "powertoys-global-settings-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	await stagePowertoys(isolated);
	let server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const firstId = await seededId(server);
		assert.ok(firstId, "the seed creates the missing item in Pi");
		const first = await globalRows(server);
		assert.equal(first.length, 1, "registration creates only one Global item");
		assert.deepEqual(first[0], { thing: firstId, name: "PowerToys", fixed: true });

		server = await server.restart(context);
		assert.equal(await seededId(server), firstId, "restart does not create a duplicate");
		assert.deepEqual(await globalRows(server), first, "the same fixed item remains listed");
	} finally {
		await server.close(context);
	}
});
