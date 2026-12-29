// A real Chromium component page with explicit Chord fixtures for the external services and workers under test.
import { afterEach } from "node:test";
import {
	type Context,
	type Contract,
	createHost,
	defineFacet,
	type FacetHost,
	type Host,
	type HostError,
	type JsonValue,
	memoryLinkPair,
	type PersonId,
	type PiRoamPrincipal,
	type Preference,
	type Reference,
	Server,
	Session,
	type SessionId,
	type ThingId,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	type ComponentPage,
	type ComponentPageOptions,
	closePage,
	componentPage,
	type PageCall,
} from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { readPreference, writePreference } from "./preferences.node.ts";
import { changeScheme } from "./scheme.node.ts";
import { type FixtureRows, type FixtureTree, treeFixture } from "./tree.ts";

export { standIn, standInValue } from "./tree.ts";

export type StandIn = {
	readonly session?: SessionId;
	serve(host: FacetHost<PiRoamPrincipal>, rows: FixtureRows): void;
};

export type FixturePageOptions = Omit<ComponentPageOptions, "as"> & {
	readonly as?: { person: PersonId; name: string; owner: boolean };
	readonly tree?: FixtureTree;
	readonly serve?: readonly StandIn[];
	readonly preferences?: readonly (readonly [Preference, JsonValue])[];
};

type FixtureCall = {
	contract: string;
	params: Record<string, unknown>;
	method: string;
	args: unknown;
};

export type FixturePage = ComponentPage & {
	close(context: Context): Promise<void>;
	readPreference(preference: Preference): ReturnType<typeof readPreference>;
	/** Outgoing requests (not proof of a server commit). */
	readonly log: { readonly calls: readonly FixtureCall[] };
	readonly behavior: {
		setTicks(thing: ThingId, ticks: readonly string[]): void;
		setViewport(viewport: NonNullable<ComponentPageOptions["viewport"]>, scheme: "light" | "dark"): Promise<void>;
		setPreference(preference: Preference, value: JsonValue): Promise<void>;
	};
};

type FixtureHost = Host<PiRoamPrincipal>;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => cleanup?.());

export async function fixturePage(
	{ tree, serve = [], as, preferences, ...options }: FixturePageOptions,
	context: Context,
): Promise<FixturePage> {
	const page = await componentPage({ ...options, as: as?.owner ? "owner" : "editor" });
	const who = { person: page.person, name: page.name };
	const setPreference = ({ name, version }: Preference, value: JsonValue) =>
		writePreference(who, name, { version, value });
	const hosts: FixtureHost[] = [];
	const outgoing: PageCall[] = [];
	let captured = 0;
	function recordRemote() {
		for (; captured < page.calls.log.length; captured++) outgoing.push(page.calls.log[captured]!);
	}
	const pending = new Set<Promise<unknown>>();
	const references = new Set<Reference<Contract>>();
	let closed = false;
	function record(contract: Contract, params: object, ref: Reference<Contract>) {
		references.add(ref);
		const cache = new Map<string, { value: unknown; wrapped: unknown }>();
		return new Proxy(ref, {
			get(target, key) {
				const value = Reflect.get(target, key, target);
				if (typeof key !== "string" || typeof value !== "function") return value;
				const prev = cache.get(key);
				if (prev?.value === value) return prev.wrapped;
				const wrapped = (...args: unknown[]) => {
					if (key === "release") references.delete(target);
					if (key === "release" || key === "retry") return Reflect.apply(value, target, args);
					recordRemote();
					outgoing.push({ contract: contract.name, params, method: key, args: args.slice(0, -1) });
					const result = Reflect.apply(value, target, args);
					if (result instanceof Promise) {
						pending.add(result);
						const done = () => pending.delete(result);
						result.then(done, done);
					}
					return result;
				};
				cache.set(key, { value, wrapped });
				return wrapped;
			},
		});
	}
	const failures: HostError[] = [];
	const onError = (err: HostError) => {
		failures.push(err);
	};
	const principal: PiRoamPrincipal = {
		kind: "person",
		person: as?.person ?? page.person,
		name: as?.name ?? page.name,
	};
	async function close(ctx: Context) {
		if (closed) return;
		closed = true;
		cleanup = undefined;
		try {
			await closePage();
		} finally {
			for (const host of hosts.reverse()) await host.close(ctx);
		}
		if (failures.length) throw new Error(`Fixture host: ${JSON.stringify(failures)}`);
	}
	try {
		cleanup = () => close(context);
		for (const [preference, value] of preferences ?? []) await setPreference(preference, value);
		const data = treeFixture(page.pi, tree);
		const clients = new Map<string, FixtureHost>();
		const fixtures = [...serve, ...data.serve];
		for (const session of new Set(fixtures.map((one) => one.session))) {
			const address = session === undefined ? Server() : Session({ session });
			const provider = createHost<PiRoamPrincipal>({
				address,
				principal: session === undefined ? { kind: "server" } : { kind: "worker", session },
				onError,
			});
			const client = createHost<PiRoamPrincipal>({ onError });
			hosts.push(provider, client);
			const facet = defineFacet((host) => {
				// Register only the contracts this fixture serves, not the entire host kind.
				const recorder = new Proxy(host.serve, {
					apply(target, _receiver, args) {
						clients.set(`${session ?? ""}:${args[0].name}`, client);
						return Reflect.apply(target, host, args);
					},
				});
				for (const one of fixtures) if (one.session === session) one.serve({ ...host, serve: recorder }, data.rows);
			});
			const { failed } = await provider.load([{ name: "test.services", facet }], context);
			if (failed[0]) throw failed[0].error;
			await client.load([], context);
			const [left, right] = memoryLinkPair();
			provider.accept(left, { principal }, context);
			client.connect(right, { principal: { kind: "server" } }, context);
		}
		const place = new Map<WorkspaceId, WorkspaceId>();
		if (tree) place.set(tree.workspace, page.pi);
		for (const entry of tree?.children ?? []) {
			const actual = await page.things.makeWorkspace({
				workspace: page.team,
				kind: entry.kind,
				name: entry.name,
				input: {},
				by: { kind: "plugin", plugin: ids.plugin("test.services") },
			});
			place.set(entry.workspace, actual);
		}
		const refused = new Set<string>();
		const refuseHolds = page.calls.refuseHolds;
		for (const method of ["hold", "get"] as const) {
			const original = page.host[method];
			const route = (
				contract: Contract,
				params: { session?: SessionId; workspace?: WorkspaceId },
				...args: unknown[]
			) => {
				const client = clients.get(`${params.session ?? ""}:${contract.name}`) ?? clients.get(`:${contract.name}`);
				if (client && !(method === "hold" && refused.has(contract.name))) {
					const ref = Reflect.apply(client[method], client, [contract, params, ...args]);
					return ref instanceof Promise
						? ref.then((value) => record(contract, params, value))
						: record(contract, params, ref);
				}
				const actual = contract.name === Workspace.name && params.workspace && place.get(params.workspace);
				return Reflect.apply(original, page.host, [
					contract,
					actual ? { ...params, workspace: actual } : params,
					...args,
				]);
			};
			Object.assign(page.host, { [method]: route });
		}
		return {
			...page,
			close,
			readPreference: (preference) => readPreference(who, preference.name),
			calls: {
				...page.calls,
				refuseHolds(contract, words) {
					if (words === null) refused.delete(contract.name);
					else refused.add(contract.name);
					refuseHolds(contract, words);
				},
			},
			loaded: async () => {
				const busy = () => pending.size > 0 || [...references].some((ref) => ref.state.value.kind === "loading");
				do {
					await waitFor(() => {
						if (busy()) throw new Error("Fixture still loading");
					});
					await page.loaded();
				} while (busy());
			},
			log: {
				get calls() {
					recordRemote();
					return outgoing.map(({ params, args, ...call }) => ({
						...call,
						params: params as Record<string, unknown>,
						args: args[0] ?? null,
					}));
				},
			},
			behavior: {
				setTicks: data.setTicks,
				setViewport: async (viewport, scheme) => {
					await page.setViewport(viewport);
					await changeScheme(scheme);
					await waitFor(() => {
						if (!matchMedia(`(prefers-color-scheme: ${scheme})`).matches)
							throw new Error(`expected ${scheme} colour scheme`);
					});
				},
				setPreference,
			},
		};
	} catch (error) {
		await close(context);
		throw error;
	}
}
