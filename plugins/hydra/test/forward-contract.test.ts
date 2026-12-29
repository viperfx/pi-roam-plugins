import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	contribute,
	BACKGROUND_CONTEXT as ctx,
	defineFacet,
	type PiRoamPrincipal,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { type ForwardId, type MachineForwards, type PortsId, PortsKind } from "@earendil-works/pi-roam/v1/ports";
import { callerKey, Gives } from "@earendil-works/pi-roam/v1/server";
import { type ForwardCarrier, ForwardCarriers, type ForwardOpen } from "@earendil-works/pi-roam/v1/server/ports";
import { builtInPlugin, ids, kindServer, pluginFacet, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { Hydra, type HydraId } from "../contract.ts";
import { hydraPlugin } from "../plugin.ts";
import server from "../server.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const probe = "test.forward-probe";

async function fixture(t: TestContext, carrier?: ForwardCarrier) {
	const dir = await mkdtemp(join(tmpdir(), "hydra-forward-probe-"));
	const previous = process.env.PI_HYDRA_DIR;
	process.env.PI_HYDRA_DIR = dir;
	let close: (() => Promise<void>) | undefined;
	t.after(async () => {
		try {
			await close?.();
		} finally {
			if (previous === undefined) delete process.env.PI_HYDRA_DIR;
			else process.env.PI_HYDRA_DIR = previous;
			await rm(dir, { recursive: true, force: true });
		}
	});
	const k = await kindServer({ root, name: hydraPlugin.name, server }, Hydra, ctx, [
		await pluginFacet(builtInPlugin("environments"), "server", ctx),
		await pluginFacet(builtInPlugin("ports"), "server", ctx),
		...(carrier === undefined
			? []
			: [
					{
						name: probe,
						facet: defineFacet((host) =>
							contribute(host, `${probe}.carrier`, (self) => self.contribute(ForwardCarriers, [carrier])),
						),
					},
				]),
	]);
	close = k.close;
	const owner = await k.person("Owner");
	await k.things.setOwner({ person: owner.person, owner: true }, ctx);
	const machine = (await k.things.make(
		{ kind: Hydra.name, name: "Fixture", workspace: k.pi, input: {}, by: { kind: "person", person: owner.person } },
		ctx,
	)) as HydraId;
	const ports = await k.host.root(async (c) => {
		const give = await c.get(Gives, { workspace: k.pi, callerKey: callerKey(owner) });
		const id = Object.entries(give.answers.value).find(([, answer]) => answer.kind === PortsKind.name)?.[0];
		assert.ok(id, "ports facet seeded its native forwards thing");
		return id as PortsId;
	}, ctx);
	return { ...k, owner, machine, ports };
}

it("the Hydra machine connector alone does not provide a native forward carrier", async (t) => {
	const { host, pi, machine, ports, owner } = await fixture(t);
	await host.root(
		async (c) => {
			const manage = withTicks(await c.get(PortsKind.contract, { workspace: pi, thing: ports }), "manage");
			assert.ok(manage);
			await assert.rejects(manage.open({ machine, port: 5173 }, c), {
				code: "invalid",
				message: /kind carries no forwards/,
			});
		},
		ctx,
		{ principal: owner },
	);
});

it("native PortsKind admits the caller at the held place before passing a machine and opener to a carrier", async (t) => {
	const calls: { machine: MachineId; request: ForwardOpen }[] = [];
	// A registry probe only: never binds, starts pi-env or returns an address.
	const empty: MachineForwards = { status: { kind: "ready" }, forwards: [] };
	const carrier: ForwardCarrier = {
		kind: Hydra.name,
		follow: async () => ({ value: empty, detach: () => {} }),
		read: async () => empty,
		open: async (machine, request) => {
			calls.push({ machine, request });
			return {
				forward: "fixture" as ForwardId,
				port: request.port,
				name: request.name ?? "",
				public: false,
				opened: request.opened,
				url: null,
				publicUrl: null,
			};
		},
		setPublic: async () => assert.fail("setPublic was not requested"),
		close: async () => assert.fail("close was not requested"),
	};
	const k = await fixture(t, carrier);
	const { host, pi, machine, ports, owner } = k;
	const other = await k.person("Other admin");
	await k.role(pi, pi, { kind: "person", person: other.person }, "admin");
	const openAsPerson = (principal: PiRoamPrincipal) =>
		host.root(
			async (c) => {
				const manage = withTicks(await c.get(PortsKind.contract, { workspace: pi, thing: ports }), "manage");
				assert.ok(manage);
				return manage.open({ machine, port: 5173 }, c);
			},
			ctx,
			{ principal },
		);
	await assert.rejects(openAsPerson(other), { code: "forbidden", message: /only an owner/ });
	assert.equal(calls.length, 0);
	await openAsPerson(owner);
	assert.deepEqual(calls.splice(0), [
		{ machine, request: { port: 5173, opened: { kind: "person", person: owner.person } } },
	]);

	const session = ids.session("forward-probe");
	const place = await k.workspace(session);
	const agent = { kind: "agent", session } as const;
	await k.role(pi, pi, agent, "editor");
	await k.role(pi, machine, agent, "editor");
	await k.role(place, machine, agent, "editor");
	const openAsAgent = (workspace: typeof place) =>
		host.root(
			async (c) => {
				const use = withTicks(await c.get(PortsKind.contract, { workspace, thing: ports }), "use");
				assert.ok(use);
				return use.forwardPort({ machine, conversation: ROOT_CONVERSATION, port: 5173 }, c);
			},
			ctx,
			{ principal: { kind: "worker", session } },
		);
	await assert.doesNotReject(openAsAgent(pi), "root grants Work");
	await assert.doesNotReject(openAsAgent(place), "child grants Work");
	const admitted = {
		machine,
		request: { port: 5173, opened: { kind: "agent", session, conversation: ROOT_CONVERSATION } },
	};
	assert.deepEqual(calls.splice(0), [admitted, admitted]);
	await k.role(place, machine, agent, "none");
	await assert.rejects(openAsAgent(place), { code: "forbidden", message: /notHere|noWork/ });
	assert.equal(calls.length, 0);
	await k.role(place, machine, agent, "editor");
	await openAsAgent(place);
	await k.role(pi, ports, agent, "none");
	await assert.rejects(openAsAgent(pi), { code: "forbidden" });
	assert.deepEqual(calls, [admitted]);
});
