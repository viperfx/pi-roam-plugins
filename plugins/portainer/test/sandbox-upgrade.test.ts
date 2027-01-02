import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, type TestContext, test } from "node:test";
import { type Ctx, BACKGROUND_CONTEXT as context, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { ids, type TestServer, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { ContainerMachine, STOCK_BOOTSTRAP } from "../machine-contract.ts";
import { legacySandboxProfile } from "../sandbox-policy.ts";
import { stageMachineStoreProbe } from "./fixtures/machine-store-stage.ts";
import { SandboxStoreProbe } from "./fixtures/sandbox-store-probe.ts";

const skip = process.platform !== "linux" && "Portainer Machines are served only on Linux";
const machineWithHost = ids.thing("sandbox-old-host", ContainerMachine);
const machineWithoutHost = ids.thing("sandbox-old-no-host", ContainerMachine);
const enrolled = ids.thing("sandbox-old-enrolled", ContainerMachine);
const neverWritten = ids.thing("sandbox-old-absent", ContainerMachine);
const expiredMachine = ids.thing("sandbox-old-expired", ContainerMachine);
const revokedMachine = ids.thing("sandbox-old-revoked", ContainerMachine);
const target = {
	workspace: "saved-workspace",
	sourceParent: "saved-workspace",
	pin: {
		selection: { source: "saved-source", environment: 3, container: "a".repeat(64), verifiedHttp1: true },
		revision: "saved-revision",
		instance: "saved-instance",
		engine: "saved-engine",
		backend: "tcp://example.test:2376",
		workload: "d7c3d720-0d3a-42ea-9fd8-452b3fa63ba0",
		image: `sha256:${"c".repeat(64)}`,
		user: "1000:1000",
		started: "2026-12-01T04:30:08Z",
		created: "2026-12-01T04:30:00Z",
	},
};
const baseRecord = {
	machine: machineWithoutHost,
	workspace: "saved-workspace",
	source: "saved-source",
	environment: 3,
	container: "a".repeat(64),
	workload: "d7c3d720-0d3a-42ea-9fd8-452b3fa63ba0",
	ownerHash: "b".repeat(16),
	image: "example.test/alpine:fixture",
	imageId: `sha256:${"c".repeat(64)}`,
	preset: "small",
	network: "none",
	storage: "tmpfs",
	docker: false,
	user: "1000:1000",
	createdBy: "saved-person",
	createdAt: 1_800_000_000_000,
	expiresAt: Date.UTC(2099, 0, 1),
	state: "active",
} as const;
const withHost = {
	...baseRecord,
	machine: machineWithHost,
	container: "d".repeat(64),
	host: { instance: "saved-instance", engine: "saved-engine", backend: "unix:///var/run/docker.sock" },
	state: "gone",
};
const crashEntry = {
	workspace: withHost.workspace,
	source: withHost.source,
	environment: withHost.environment,
	host: withHost.host,
	workload: withHost.workload,
	ownerHash: withHost.ownerHash,
	image: withHost.image,
	requestedAt: withHost.createdAt,
	container: withHost.container,
	phase: "awaiting-commit",
};

test("legacy verification retains the exact old label set and stock console profile", () => {
	const work = { ...withHost, user: "1000:1000", state: "active", bootstrap: STOCK_BOOTSTRAP } as const;
	const profile = legacySandboxProfile(work);
	assert.deepEqual(profile.labels, {
		"dev.pi-roam.workload": work.workload,
		"dev.pi-roam.sandbox": "1",
		"dev.pi-roam.sandbox.owner": work.ownerHash,
		"dev.pi-roam.sandbox.expires": new Date(work.expiresAt).toISOString(),
		"dev.pi-roam.sandbox.preset": work.preset,
		"dev.pi-roam.sandbox.docker": "0",
	});
	assert.ok(profile.bootstrap?.env.includes("PI_ROAM_SANDBOX=1"));
	assert.match(profile.tmpfs["/usr/local/libexec"]!, /size=20971520/);
});

const audit = [
	{
		at: baseRecord.createdAt,
		event: "created",
		machine: baseRecord.machine,
		source: baseRecord.source,
		environment: baseRecord.environment,
		container: baseRecord.container,
		preset: baseRecord.preset,
		docker: baseRecord.docker,
		actor: baseRecord.createdBy,
	},
	{
		at: withHost.createdAt + 1,
		event: "reconciled",
		machine: withHost.machine,
		source: withHost.source,
		environment: withHost.environment,
		container: withHost.container,
		preset: withHost.preset,
		docker: withHost.docker,
		actor: "other-person",
		replacement: "replacement-source",
	},
];

// Use the original addresses and actual registered native documents; only their definitions
// are staged. Old fixtures do not run legacy lifecycle handling or establish a v3 cutover.
async function stage(root: string, version: "released" | "unbumped" | "v2" | "fixed" | "invalid-v1" | "v4") {
	const dir = await stagePlugin(root, "portainer");
	for (const name of ["plugin.json", "package.json"]) {
		const path = join(dir, name);
		const manifest = JSON.parse(await readFile(path, "utf8"));
		if (name === "plugin.json") manifest.default = "on";
		if (["released", "unbumped", "invalid-v1"].includes(version)) manifest.version = "1.1.0";
		if (version === "v2") manifest.version = "1.1.1";
		await writeFile(path, JSON.stringify(manifest));
	}
	if (version !== "fixed") {
		const path = join(dir, "machine-data.server.ts");
		let data = await readFile(path, "utf8");
		const testVersion = version === "v4" ? 4 : version === "v2" ? 2 : 1;
		assert.equal(data.match(/version: 3,/g)?.length, 2);
		data = data.replaceAll("version: 3,", `version: ${testVersion},`);
		const migrate = /\tmigrate: \(old(?:: JsonValue)?, from\) => \{[\s\S]*?^\t\},\n/gm;
		assert.equal(data.match(migrate)?.length, 2);
		data = data.replace(migrate, "");
		if (version !== "v4") {
			assert.ok(data.includes("schema: Metadata,"));
			data = data.replace("schema: Metadata,", "schema: union([LegacySandboxRecord, nul()]),");
			assert.ok(data.includes("schema: History,"));
			data = data.replace("schema: History,", "schema: obj(HistoryFields),");
		}
		if (version === "released" || version === "unbumped" || version === "v2") {
			const record = version === "released" ? "sandbox-record-v1" : "sandbox-record-v2";
			const definition = /^export const LegacySandboxRecord = obj\(\{[\s\S]+?^}\);/m;
			assert.match(data, definition);
			data = `import { SandboxRecord as LegacySandboxRecord } from "./test/fixtures/${record}.ts";\n${data.replace(definition, "")}`;
		} else if (version === "invalid-v1") {
			assert.ok(data.includes("ownerHash: str({ min: 16, max: 16 }),"));
			data = data.replace("ownerHash: str({ min: 16, max: 16 }),", "ownerHash: str(),");
		}
		await writeFile(path, data);
	}
	await stageMachineStoreProbe(dir, version !== "fixed");
}

const getStore = (ctx: Ctx<PiRoamPrincipal>) => ctx.get(SandboxStoreProbe, {});

async function withStore<T>(
	server: TestServer,
	use: (probe: Awaited<ReturnType<typeof getStore>>, ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
): Promise<T> {
	return server.host.root(async (ctx) => use(await getStore(ctx), ctx), context);
}

async function applyServer(server: TestServer) {
	const applied = await server.apply(context);
	const loaded = applied.steps.find((step) => step.name === "server")?.hosts.find((host) => host.kind === "reloaded");
	assert.ok(loaded?.kind === "reloaded", JSON.stringify(applied));
	return loaded.report.failed;
}

async function stagedServer(t: TestContext, version: Parameters<typeof stage>[1]) {
	const root = await mkdtemp(join(tmpdir(), "portainer-upgrade-"));
	let server: TestServer | undefined;
	t.after(async () => {
		try {
			await server?.close(context);
		} finally {
			await rm(root, { force: true, recursive: true });
		}
	});
	await stage(root, version);
	server = await testServer({ plugins: [root] }, context);
	return {
		root,
		get server() {
			return server!;
		},
		async restart() {
			server = await server!.restart(context);
		},
	};
}

for (const version of ["released", "unbumped", "v2"] as const) {
	test(
		`native apply preserves the ${version} Portainer store, provenance, holds and target pins`,
		{ skip, timeout: 180_000 },
		async (t) => {
			const fixture = await stagedServer(t, version);
			const old = version === "released" ? withHost : { ...withHost, bootstrap: STOCK_BOOTSTRAP };
			const expiresSoon = Date.now() + 24 * 3600_000;
			const active = { ...baseRecord, createdAt: expiresSoon - 24 * 3600_000, expiresAt: expiresSoon };
			const expired = { ...active, machine: expiredMachine, expiresAt: 1 };
			const revoked = { ...active, machine: revokedMachine, state: "teardown-failed" };
			const saved = { records: [active, old, expired, revoked], audit };
			await withStore(fixture.server, async (probe, ctx) => {
				await probe.setValue({ machine: enrolled, value: { ...baseRecord, machine: enrolled } }, ctx);
				await probe.setValue({ machine: enrolled, value: null }, ctx);
				await probe.setValue({ machine: machineWithoutHost, value: active }, ctx);
				await probe.setValue({ machine: machineWithHost, value: old }, ctx);
				await probe.setValue({ machine: expiredMachine, value: expired }, ctx);
				// The historical registry may be the only remaining record of a revocation.
				await probe.setValue({ machine: revokedMachine, value: { ...active, machine: revokedMachine } }, ctx);
				for (const machine of [machineWithoutHost, expiredMachine, revokedMachine])
					await probe.setTarget({ machine, value: target }, ctx);
				await probe.setRegistry({ value: saved }, ctx);
			});

			await stage(fixture.root, "fixed");
			assert.deepEqual(await applyServer(fixture.server), []);
			let at: unknown;
			await withStore(fixture.server, async (probe, ctx) => {
				at = await probe.cutover({}, ctx);
				assert.equal(typeof at, "number");
				assert.equal(await probe.getValue({ machine: neverWritten }, ctx), null);
				assert.deepEqual(await probe.getValue({ machine: enrolled }, ctx), { value: null });
				assert.deepEqual(await probe.getValue({ machine: machineWithoutHost }, ctx), { value: { legacy: active } });
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: { legacy: old } });
				assert.deepEqual(await probe.getRegistry({}, ctx), saved);
				assert.deepEqual(await probe.getTarget({ machine: machineWithoutHost }, ctx), { value: target });
				await assert.rejects(probe.checkLoad({ machine: expiredMachine }, ctx), /already held/);
				await assert.rejects(probe.checkLoad({ machine: revokedMachine }, ctx), /already held/);
				assert.deepEqual(await probe.setup({}, ctx), []);
				if (version === "v2") await probe.seedSetup({ machine: neverWritten, value: crashEntry }, ctx);
				// Check a v3 write keeps old facts exact and survives a restart. No history write.
				await probe.setValue({ machine: neverWritten, value: { legacy: old } }, ctx);
			});

			if (version === "v2") {
				mock.timers.enable({ apis: ["Date"], now: expiresSoon + 1000 });
				try {
					await fixture.restart();
					await withStore(fixture.server, async (probe, ctx) => {
						assert.equal(await probe.cutover({}, ctx), at);
						assert.deepEqual(
							await probe.setup({}, ctx),
							[[neverWritten, crashEntry]],
							"no startup action on an unconfirmed Make",
						);
						assert.deepEqual(await probe.getValue({ machine: neverWritten }, ctx), { value: { legacy: old } });
						assert.deepEqual(await probe.getRegistry({}, ctx), saved);
						assert.deepEqual(await probe.getTarget({ machine: machineWithoutHost }, ctx), { value: target });
						await assert.rejects(probe.checkLoad({ machine: expiredMachine }, ctx), /already held/);
						await assert.rejects(probe.checkLoad({ machine: revokedMachine }, ctx), /already held/);
						// The synthetic active Thing has no placement. Its elapsed timestamp is not why access fails.
						await assert.rejects(
							probe.checkLoad({ machine: machineWithoutHost }, ctx),
							/live Machine or source authority is missing/,
						);
					});
				} finally {
					mock.timers.reset();
				}
				await stage(fixture.root, "v2");
				await fixture.restart();
				await withStore(fixture.server, async (probe, ctx) => {
					await assert.rejects(probe.getRegistry({}, ctx), /stored at version 3, newer|read before activation/);
					await assert.rejects(probe.getValue({ machine: neverWritten }, ctx), /stored at version 3, newer/);
				});
				await stage(fixture.root, "fixed");
				await fixture.restart();
				await withStore(fixture.server, async (probe, ctx) => {
					assert.deepEqual(await probe.getValue({ machine: neverWritten }, ctx), { value: { legacy: old } });
					assert.deepEqual(await probe.getRegistry({}, ctx), saved);
				});
			}
		},
	);
}

for (const [version, record, reason] of [
	["invalid-v1", { ...withHost, ownerHash: "invalid" }, /migrate\(\) from version 1 does not match the schema/],
	["v4", { legacy: withHost }, /stored at version 4, newer than the code.s 3/],
] as const) {
	test(
		`native migration refuses ${version} Thing data without discarding it`,
		{ skip, timeout: 120_000 },
		async (t) => {
			const fixture = await stagedServer(t, version);
			await withStore(fixture.server, async (probe, ctx) => {
				await probe.setValue({ machine: machineWithHost, value: record }, ctx);
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: record });
			});
			await stage(fixture.root, "fixed");
			await fixture.restart();
			await withStore(fixture.server, async (probe, ctx) => {
				await assert.rejects(probe.getValue({ machine: machineWithHost }, ctx), reason);
			});
			// Reopen the scratch store with its writer to prove the refused read left the exact value on disk.
			await stage(fixture.root, version);
			await fixture.restart();
			await withStore(fixture.server, async (probe, ctx) => {
				assert.deepEqual(await probe.getValue({ machine: machineWithHost }, ctx), { value: record });
			});
		},
	);
}
