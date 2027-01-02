import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	admin,
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
} from "@earendil-works/pi-roam/v1";
import {
	owner,
	person,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { AccessReview, ChangeReview, SyncAgents, SyncOwner } from "../agents-contract.ts";

it(
	"grants agent access through Inbox and applies each reviewed change once, as the owner approved it",
	{
		timeout: 120_000,
	},
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "st-agents-"));
		const previous = { bin: process.env.PI_SYNCTHING_BIN, root: process.env.PI_SYNCTHING_ROOT };
		process.env.PI_SYNCTHING_BIN = join(dir, "missing-syncthing");
		process.env.PI_SYNCTHING_ROOT = join(dir, "root");
		t.after(async () => {
			for (const [key, value] of [
				["PI_SYNCTHING_BIN", previous.bin],
				["PI_SYNCTHING_ROOT", previous.root],
			] as const)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			await rm(dir, { recursive: true, force: true });
		});
		const pluginDir = await stagePlugin(dir, "syncthing");
		const server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
		try {
			const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, ctx);
			try {
				const by = await owner(server, ctx);
				const other = await person(server, { name: "Admin", in: [harness.workspace], role: admin }, ctx);
				const worker = { kind: "worker", session: harness.session } as const;
				const agent = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: worker });
				const ownerCall = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: by });
				const reviewOf = async (type: string) => {
					for (let i = 0; i < 100; i++) {
						const row = await server.host.root(
							async (c) => {
								const inbox = await c.get(RequestInbox, {});
								return (await inbox.actionablePage({ limit: 20 }, c)).rows.find((r) => r.type === type);
							},
							ctx,
							{ principal: by },
						);
						if (row) return row;
						await delay(20);
					}
					assert.fail(`No ${type} review in the owner's Inbox`);
				};
				const answer = (request: string, allow: boolean, principal: typeof by = by) =>
					server.host.root(
						async (c) => (await c.get(Request, { request: request as never })).answer!({ answer: { allow } }, c),
						ctx,
						{ principal },
					);
				const settled = async (operation: string) => {
					const result = await agent(async (c) =>
						(await c.get(SyncAgents, {})).operation({ operation, wait: 10 }, c),
					);
					return result.status;
				};

				// Without a grant, an agent can read nothing and a person cannot use the agent contract.
				await assert.rejects(
					agent(async (c) => (await c.get(SyncAgents, {})).overview({}, c)),
					/no Syncthing access/,
				);
				await assert.rejects(
					server.host.root(async (c) => (await c.get(SyncAgents, {})).access({}, c), ctx, { principal: by }),
				);
				await assert.rejects(
					server.host.root(async (c) => (await c.get(SyncOwner, {})).grants({}, c), ctx, { principal: other }),
				);

				// Inspect access: approved by the owner only.
				const { operation: inspect } = await agent(async (c) =>
					(await c.get(SyncAgents, {})).requestAccess({ scope: "inspect", hours: 1, why: "Check sync health" }, c),
				);
				const accessRow = await reviewOf(AccessReview.name);
				await assert.rejects(answer(accessRow.request, true, other), "not addressed to another admin");
				await answer(accessRow.request, true);
				assert.equal(await settled(inspect), "applied");
				assert.equal(
					(await agent(async (c) => (await c.get(SyncAgents, {})).access({}, c))).grant?.scope,
					"inspect",
				);
				assert.match(
					(await agent(async (c) => (await c.get(SyncAgents, {})).daemon({}, c))).phase,
					/starting|unavailable/,
				);
				await assert.rejects(
					agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "start" }, c)),
					/only inspect/,
				);

				// Operate access, after one declined request.
				const { operation: declined } = await agent(async (c) =>
					(await c.get(SyncAgents, {})).requestAccess(
						{ scope: "operate", hours: 2, why: "Restart the daemon" },
						c,
					),
				);
				await answer((await reviewOf(AccessReview.name)).request, false);
				assert.equal(await settled(declined), "refused");
				assert.equal(
					(await agent(async (c) => (await c.get(SyncAgents, {})).access({}, c))).grant?.scope,
					"inspect",
				);
				const { operation: operate } = await agent(async (c) =>
					(await c.get(SyncAgents, {})).requestAccess(
						{ scope: "operate", hours: 2, why: "Restart the daemon" },
						c,
					),
				);
				await answer((await reviewOf(AccessReview.name)).request, true);
				assert.equal(await settled(operate), "applied");

				// Stopping interrupts sync, so it waits for its own approval, then holds the daemon stopped.
				const stop = await agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "stop" }, c));
				assert.equal(stop.applied, false);
				assert.equal(
					await agent(async (c) =>
						(await c.get(SyncAgents, {})).operation({ operation: stop.operation!, wait: 0 }, c),
					).then((r) => r.status),
					"awaiting approval",
				);
				const stopRow = await reviewOf(ChangeReview.name);
				assert.match(stopRow.description ?? JSON.stringify(stopRow), /Stop the Syncthing daemon/);
				await answer(stopRow.request, true);
				assert.equal(await settled(stop.operation!), "applied");
				for (
					let i = 0;
					i < 100 &&
					(await ownerCall(async (c) => (await c.get(SyncOwner, {})).daemon({}, c))).phase !== "stopped";
					i++
				)
					await delay(20);
				assert.equal((await ownerCall(async (c) => (await c.get(SyncOwner, {})).daemon({}, c))).phase, "stopped");
				// The approval cannot be replayed.
				await assert.rejects(answer(stopRow.request, true));

				// Starting the installed daemon is low risk and applies at once.
				// Starting the installed daemon applies at once and reports how it settled. This test has no
				// binary, so the daemon leaves "stopped" but does not run.
				const started = await agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "start" }, c));
				assert.equal(started.applied, false);
				assert.equal(started.phase, "unavailable");
				for (
					let i = 0;
					i < 100 &&
					(await ownerCall(async (c) => (await c.get(SyncOwner, {})).daemon({}, c))).phase === "stopped";
					i++
				)
					await delay(20);
				assert.notEqual(
					(await ownerCall(async (c) => (await c.get(SyncOwner, {})).daemon({}, c))).phase,
					"stopped",
				);

				// Revoking the grant before approval stops a reviewed change from running.
				const restart = await agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "restart" }, c));
				const restartRow = await reviewOf(ChangeReview.name);
				const listed = (await ownerCall(async (c) => (await c.get(SyncOwner, {})).grants({}, c))).grants;
				assert.equal(listed.length, 1);
				assert.ok(listed[0]?.name, "the owner sees the session's name, located as the owner");
				assert.equal(
					(await ownerCall(async (c) => (await c.get(SyncOwner, {})).revoke({ session: harness.session }, c)))
						.revoked,
					true,
				);
				await answer(restartRow.request, true);
				assert.equal(await settled(restart.operation!), "refused");
				await assert.rejects(
					agent(async (c) => (await c.get(SyncAgents, {})).daemon({}, c)),
					/no Syncthing access/,
				);
				const history = (await ownerCall(async (c) => (await c.get(SyncOwner, {})).operations({}, c))).operations;
				assert.deepEqual(
					history.slice(0, 6).map((op) => [op.summary, op.status]),
					// Newest first, reviewed and direct changes alike.
					[
						["Restart the Syncthing daemon", "refused"],
						// This test has no binary: the start is recorded as failed, as the agent was told.
						["Start the daemon", "failed"],
						["Stop the Syncthing daemon", "applied"],
						["Operate Syncthing for 2 h", "applied"],
						["Operate Syncthing for 2 h", "refused"],
						["Inspect Syncthing for 1 h", "applied"],
					],
				);
			} finally {
				await harness.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);

it("applies a review approved after a server restart, once", { timeout: 180_000 }, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "st-agents-restart-"));
	const previous = { bin: process.env.PI_SYNCTHING_BIN, root: process.env.PI_SYNCTHING_ROOT };
	process.env.PI_SYNCTHING_BIN = join(dir, "missing-syncthing");
	process.env.PI_SYNCTHING_ROOT = join(dir, "root");
	t.after(async () => {
		for (const [key, value] of [
			["PI_SYNCTHING_BIN", previous.bin],
			["PI_SYNCTHING_ROOT", previous.root],
		] as const)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		await rm(dir, { recursive: true, force: true });
	});
	const pluginDir = await stagePlugin(dir, "syncthing");
	let server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
	try {
		const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, ctx);
		const session = harness.session;
		const worker = { kind: "worker", session } as const;
		const agent = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
			server.host.root(fn, ctx, { principal: worker });
		const firstOwner = await owner(server, ctx);
		const pending = async (principal: typeof firstOwner, type: string) => {
			for (let i = 0; i < 100; i++) {
				const row = await server.host.root(
					async (c) =>
						(await (await c.get(RequestInbox, {})).actionablePage({ limit: 20 }, c)).rows.find(
							(r) => r.type === type,
						),
					ctx,
					{ principal },
				);
				if (row) return row.request;
				await delay(20);
			}
			assert.fail(`No ${type} review`);
		};
		const allow = (principal: typeof firstOwner, request: string) =>
			server.host.root(
				async (c) => (await c.get(Request, { request: request as never })).answer!({ answer: { allow: true } }, c),
				ctx,
				{ principal },
			);
		const { operation: access } = await agent(async (c) =>
			(await c.get(SyncAgents, {})).requestAccess({ scope: "operate", hours: 1, why: "Maintenance" }, c),
		);
		await allow(firstOwner, await pending(firstOwner, AccessReview.name));
		assert.equal(
			(await agent(async (c) => (await c.get(SyncAgents, {})).operation({ operation: access, wait: 10 }, c))).status,
			"applied",
		);
		const stop = await agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "stop" }, c));
		const request = await pending(firstOwner, ChangeReview.name);
		await harness.close(ctx);

		server = await server.restart(ctx);
		const by = await owner(server, ctx);
		await allow(by, request);
		const status = await agent(async (c) =>
			(await c.get(SyncAgents, {})).operation({ operation: stop.operation!, wait: 20 }, c),
		);
		assert.equal(status.status, "applied", "the follower resumed after the restart");
		for (
			let i = 0;
			i < 100 &&
			(await server.host.root(async (c) => (await c.get(SyncOwner, {})).daemon({}, c), ctx, { principal: by }))
				.phase !== "stopped";
			i++
		)
			await delay(20);
		assert.equal(
			(await server.host.root(async (c) => (await c.get(SyncOwner, {})).daemon({}, c), ctx, { principal: by }))
				.phase,
			"stopped",
		);
		await assert.rejects(allow(by, request), "the same approval cannot run twice");
	} finally {
		await server.close(ctx);
	}
});
