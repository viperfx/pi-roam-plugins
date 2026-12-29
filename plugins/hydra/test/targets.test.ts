import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, type SessionId, until } from "@earendil-works/pi-roam/v1";
import { builtInPlugin, kindServer, pluginFacet, within } from "@earendil-works/pi-roam/v1/testing";
import { Hydra, type HydraId } from "../contract.ts";
import { slotOf } from "../grants.ts";
import { Targets } from "../own.ts";
import { hydraPlugin } from "../plugin.ts";
import server from "../server.ts";

it("charges admitted target bindings and grants to their worker and preserves other workers' access", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "hydra-targets-"));
	const previous = process.env.PI_HYDRA_DIR;
	process.env.PI_HYDRA_DIR = dir;
	t.after(async () => {
		if (previous === undefined) delete process.env.PI_HYDRA_DIR;
		else process.env.PI_HYDRA_DIR = previous;
		await rm(dir, { recursive: true, force: true });
	});
	const k = await kindServer(
		{ root: fileURLToPath(new URL("../", import.meta.url)), name: hydraPlugin.name, server },
		Hydra,
		ctx,
		[await pluginFacet(builtInPlugin("environments"), "server", ctx)],
	);
	try {
		const admin = await k.person("Owner");
		await k.things.setOwner({ person: admin.person, owner: true }, ctx);
		const machine = (await k.things.make(
			{
				kind: Hydra.name,
				name: "Fixture",
				workspace: k.pi,
				input: {},
				by: { kind: "person", person: admin.person },
			},
			ctx,
		)) as HydraId;
		await writeFile(join(dir, slotOf(machine), "peer"), "fixture", { mode: 0o600 });
		const first = "worker-one" as SessionId;
		const second = "worker-two" as SessionId;
		for (const session of [first, second]) await k.role(k.pi, machine, { kind: "agent", session }, "editor");
		const params = (binding: string) => ({ workspace: k.pi, machine, binding });
		await k.host.root(
			async (c) => {
				await assert.rejects(async () => c.get(Targets, params("x".repeat(65))), /params/);
				const hold = (binding: string) => c.get(Targets, params(binding));
				const [one, two, three, four] = await Promise.all([hold("one"), hold("two"), hold("three"), hold("four")]);
				for (const ref of [one, two, three, four]) assert.equal(await ref.check(c), true);
				const grants = await Promise.all(Array.from({ length: 7 }, () => one.open(c)));
				grants.push(await two.open(c));
				await assert.rejects(three.open(c));
				await assert.rejects(c.get(Targets, params("five")));
				await k.host.root(
					async (other) => {
						const target = await other.get(Targets, params("one"));
						assert.equal(await target.check(other), true);
						const socket = await target.open(other);
						assert.equal((await stat(socket)).isSocket(), true);
						await k.role(k.pi, machine, { kind: "agent", session: first }, "none");
						await until(one.state, (state) => state.kind !== "live", within("Work revoked", c));
						const folders = [...new Set(grants.map(dirname))];
						for (let i = 0; i < 100; i++) {
							const present = await Promise.all(
								folders.map((path) =>
									stat(path).then(
										() => true,
										() => false,
									),
								),
							);
							if (!present.some(Boolean)) break;
							await new Promise((resolve) => setTimeout(resolve, 10));
						}
						for (const folder of folders) await assert.rejects(stat(folder), { code: "ENOENT" });
						assert.equal((await stat(socket)).isSocket(), true);
						assert.equal(await target.check(other), true);
					},
					ctx,
					{ principal: { kind: "worker", session: second } },
				);
			},
			ctx,
			{ principal: { kind: "worker", session: first } },
		);
		await k.role(k.pi, machine, { kind: "agent", session: first }, "editor");
		await k.host.root(
			async (c) => {
				const fresh = await c.get(Targets, params("replacement"));
				assert.equal((await stat(await fresh.open(c))).isSocket(), true);
			},
			ctx,
			{ principal: { kind: "worker", session: first } },
		);
	} finally {
		await k.close();
	}
});
