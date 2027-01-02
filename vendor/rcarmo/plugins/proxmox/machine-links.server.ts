import { randomUUID } from "node:crypto";
import {
	type Caller,
	type Ctx,
	callerKeyOf,
	int,
	invalid,
	nul,
	obj,
	type PiRoamPrincipal,
	type Reference,
	type Static,
	str,
	union,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Machine, MachineId } from "@earendil-works/pi-roam/v1/environments";
import type { Things } from "@earendil-works/pi-roam/v1/server";
import { SshHost } from "@earendil-works/pi-roam/v1/ssh";
import type { SavedConnectionGuard } from "../../shared/saved-connection/guard.server.ts";
import { type ProxmoxAuthConfig, requestProxmoxApi } from "./client.ts";
import { type ClusterId, ClusterKind, type GuestMachineSelection, GuestMachineSlot, messages } from "./contract.ts";

const UID = /^[a-z2-7]{20}$/;
const MAX_LINKS = 256;
const REVIEW_TTL = 120_000;

export const MachineLinkSchema = obj({
	guest: GuestMachineSlot,
	workspace: WorkspaceId,
	clusterParent: WorkspaceId,
	machineParent: WorkspaceId,
	machine: MachineId,
	origin: str({ min: 1, max: 2048 }),
	connectionRevision: union([str({ min: 1, max: 128 }), nul()]),
	uid: str({ pattern: UID.source }),
	registration: int({ min: 1, max: 999_999_999_999_999 }),
	revision: str({ min: 36, max: 36 }),
});

type MachineLink = Static<typeof MachineLinkSchema>;
type GuestSlot = MachineLink["guest"];
type LinkState = {
	origin: string;
	connectionRevision: string | null;
	machineLinks: MachineLink[];
	machineLinksGeneration: string | null;
};
type Context = Ctx<PiRoamPrincipal>;

function refuse(
	key:
		| "machineLinkUnavailable"
		| "machineLinkGuestChanged"
		| "machineLinkIdentityMissing"
		| "machineLinkReviewChanged"
		| "machineLinkLimit",
) {
	return invalid("args", `Proxmox: ${key}`, { message: messages.message(key) });
}

type RegistrationRefusal = "machineLinkUnavailable" | "machineLinkGuestChanged" | "machineLinkIdentityMissing";

// Guest identity comes from the live VM.Audit listing, never the VMID alone, uptime, name,
// or a caller's asserted identity. The optional lock also covers in-flight restores.
export async function readGuestRegistration(
	auth: ProxmoxAuthConfig,
	guest: GuestMachineSelection,
	signal: AbortSignal,
	refused: (key: RegistrationRefusal, cause?: unknown) => Error = refuse,
) {
	const { body } = await requestProxmoxApi(
		auth,
		{ method: "GET", path: "/cluster/resources", query: { type: "vm" }, timeoutMs: 5_000 },
		{ signal },
	).catch((cause) => {
		signal.throwIfAborted();
		throw refused("machineLinkUnavailable", cause);
	});
	const data = (body as { data?: unknown } | null)?.data;
	if (!Array.isArray(data)) throw refused("machineLinkIdentityMissing");
	const rows = data.filter((row) => row?.vmid === guest.vmid && (row.type === "qemu" || row.type === "lxc"));
	const row = rows[0];
	if (
		rows.length !== 1 ||
		row.type !== guest.type ||
		row.node !== guest.node ||
		(typeof row.name === "string" && row.name.trim() ? row.name.trim() : `${row.type}-${row.vmid}`) !== guest.name
	) {
		throw refused("machineLinkGuestChanged");
	}
	const uid = row.uid;
	const registration = row.rtime;
	if (
		(row.template !== undefined && row.template !== 0 && row.template !== false) ||
		row.lock !== undefined ||
		typeof uid !== "string" ||
		!UID.test(uid) ||
		typeof registration !== "number" ||
		!Number.isSafeInteger(registration) ||
		registration < 1 ||
		registration > 999_999_999_999_999 ||
		data.some((other) => other !== row && other?.uid === uid)
	)
		throw refused("machineLinkIdentityMissing");
	return { uid, registration };
}

type Review = {
	readonly expires: number;
	readonly owner: string;
	readonly thing: ClusterId;
	readonly guest: GuestMachineSelection;
	readonly link: MachineLink;
	readonly previous: string | null;
	readonly generation: LinkState["machineLinksGeneration"];
	readonly machineName: string;
};

// Reviews are one-shot and short-lived. Keeping them private avoids publishing source or Machine bindings as state.
export function createMachineLinkReviews() {
	const reviews = new Map<string, Review>();
	return {
		add(review: Omit<Review, "expires">) {
			const first = reviews.keys().next().value;
			if (reviews.size >= MAX_LINKS && first !== undefined) reviews.delete(first);
			const key = randomUUID();
			reviews.set(key, { ...review, expires: Date.now() + REVIEW_TTL });
			return key;
		},
		take(key: string, owner: string, thing: ClusterId, workspace: WorkspaceId) {
			const review = reviews.get(key);
			if (!review || review.owner !== owner || review.thing !== thing || review.link.workspace !== workspace) {
				throw refuse("machineLinkReviewChanged");
			}
			reviews.delete(key);
			if (review.expires <= Date.now()) throw refuse("machineLinkReviewChanged");
			return review;
		},
		clear: () => reviews.clear(),
	};
}

export function machineLinkMethods<State extends LinkState>({
	caller,
	workspace,
	thing,
	things,
	reviews,
	readCurrent,
	update,
	withClusterAuth,
	serialize,
}: {
	caller: Caller;
	workspace: WorkspaceId;
	thing: ClusterId;
	things: Pick<Reference<typeof Things>, "answerOf">;
	reviews: ReturnType<typeof createMachineLinkReviews>;
	readCurrent: (ctx: Context) => Promise<State | undefined>;
	update: (fn: (value: State) => State, ctx: Context) => Promise<null>;
	serialize: (ctx: Context, run: () => Promise<null>) => Promise<null>;
	withClusterAuth<T>(
		ctx: Context,
		run: (auth: ProxmoxAuthConfig, stored: State, signal: AbortSignal) => Promise<T>,
		publish: (result: T, stored: State, guard: SavedConnectionGuard<State>) => Promise<void>,
	): Promise<T>;
}) {
	const callerKey = callerKeyOf(caller);
	const answerOf = (id: ClusterId | MachineId, ctx: Context) =>
		things.answerOf({ workspace, thing: id, callerKey }, ctx);
	const source = async (ctx: Context) => {
		if (caller.kind !== "person") throw refuse("machineLinkUnavailable");
		const answer = await answerOf(thing, ctx);
		if (answer?.kind !== ClusterKind.name || !answer.ticks.includes("edit")) throw refuse("machineLinkUnavailable");
		return answer;
	};
	const binding = async (id: MachineId, ctx: Context) => {
		const [cluster, machine, place] = await Promise.all([
			source(ctx),
			answerOf(id, ctx),
			// Use the full path only to name the two native parents (depth indexes the full path, not the caller's visible subset).
			things.answerOf({ workspace, thing: workspace, callerKey: callerKeyOf({ kind: "server" }) }, ctx),
		]);
		ctx.abortSignal?.throwIfAborted();
		if (machine?.kind !== SshHost.name || machine.implements !== Machine.name || !machine.ticks.includes("use")) {
			throw refuse("machineLinkUnavailable");
		}
		const path = [workspace, ...(place?.above ?? [])];
		const clusterParent = path[cluster.depth];
		const machineParent = path[machine.depth];
		if (clusterParent === undefined || machineParent === undefined) throw refuse("machineLinkUnavailable");
		return { clusterParent, machineParent, name: machine.name };
	};
	const matchesSlot = (link: MachineLink, guest: GuestSlot) =>
		link.workspace === workspace && link.guest.type === guest.type && link.guest.vmid === guest.vmid;
	const lookup = (state: LinkState | undefined, guest: GuestSlot) =>
		state?.machineLinks.find((link) => matchesSlot(link, guest));
	const checkRevision = (state: LinkState | undefined, guest: GuestSlot, expected: string | null) => {
		const link = lookup(state, guest);
		if ((link?.revision ?? null) !== expected) throw refuse("machineLinkReviewChanged");
		return link;
	};
	const checkGeneration = (stored: LinkState | undefined, expected: LinkState["machineLinksGeneration"]) => {
		if (stored?.machineLinksGeneration !== expected) throw refuse("machineLinkReviewChanged");
	};
	const checkSource = (stored: LinkState, link: MachineLink) => {
		if (stored.connectionRevision !== link.connectionRevision || stored.origin !== link.origin)
			throw refuse("machineLinkReviewChanged");
	};
	const checkBinding = async (link: MachineLink, ctx: Context, name?: string) => {
		const b = await binding(link.machine, ctx);
		if (
			link.clusterParent !== b.clusterParent ||
			link.machineParent !== b.machineParent ||
			(name !== undefined && b.name !== name)
		)
			throw refuse("machineLinkReviewChanged");
	};
	const checkIdentity = async (
		auth: ProxmoxAuthConfig,
		stored: State,
		signal: AbortSignal,
		guest: GuestMachineSelection,
		link: MachineLink,
	) => {
		checkSource(stored, link);
		const live = await readGuestRegistration(auth, guest, signal);
		if (link.uid !== live.uid || link.registration !== live.registration) throw refuse("machineLinkGuestChanged");
	};
	return {
		machineLinkRevision: async (guest: GuestSlot, ctx: Context) => {
			await source(ctx);
			const link = lookup(await readCurrent(ctx), guest);
			await source(ctx);
			return link?.revision ?? null;
		},
		reviewMachineLink: async (
			{ guest, machine, revision }: { guest: GuestMachineSelection; machine: MachineId; revision: string | null },
			ctx: Context,
		) => {
			const { clusterParent, machineParent, name } = await binding(machine, ctx);
			let review: string | undefined;
			const { link } = await withClusterAuth(
				ctx,
				async (auth, stored, signal) => {
					checkRevision(stored, guest, revision);
					if (!stored.origin) throw refuse("machineLinkReviewChanged");
					const generation = stored.machineLinksGeneration;
					const identity = await readGuestRegistration(auth, guest, signal);
					const link: MachineLink = {
						...identity,
						guest: { type: guest.type, vmid: guest.vmid },
						workspace,
						clusterParent,
						machineParent,
						machine,
						origin: stored.origin,
						connectionRevision: stored.connectionRevision,
						revision: randomUUID(),
					};
					return { link, generation };
				},
				async ({ link, generation }) => {
					const current = await readCurrent(ctx);
					checkGeneration(current, generation);
					checkRevision(current, guest, revision);
					await checkBinding(link, ctx, name);
					review = reviews.add({
						owner: callerKey,
						thing,
						guest,
						link,
						previous: revision,
						generation,
						machineName: name,
					});
				},
			);
			if (!review) throw refuse("machineLinkReviewChanged");
			return { review, registration: link.registration, uidSuffix: link.uid.slice(-6), name };
		},
		saveMachineLink: async ({ review }: { review: string }, ctx: Context) => {
			await source(ctx);
			const { guest, link, previous, generation, machineName } = reviews.take(review, callerKey, thing, workspace);
			await checkBinding(link, ctx, machineName);
			await withClusterAuth(
				ctx,
				async (auth, stored, signal) => {
					checkGeneration(stored, generation);
					checkRevision(stored, guest, previous);
					await checkIdentity(auth, stored, signal, guest, link);
				},
				async (_result, _stored, guard) => {
					await checkBinding(link, ctx, machineName);
					const nextGeneration = randomUUID();
					await update((cur) => {
						ctx.abortSignal?.throwIfAborted();
						guard.assertRecordCurrent(cur);
						checkGeneration(cur, generation);
						checkRevision(cur, guest, previous);
						const remaining = cur.machineLinks.filter((entry) => !matchesSlot(entry, guest));
						if (remaining.length >= MAX_LINKS) throw refuse("machineLinkLimit");
						return { ...cur, machineLinks: [...remaining, link], machineLinksGeneration: nextGeneration };
					}, ctx);
					// Native authority is outside the ThingValue transaction. If it changed during the write,
					// leave the reference inert and refuse the reply; opening always verifies authority anew.
					await checkBinding(link, ctx);
				},
			);
			return link.revision;
		},
		openMachineLink: async (
			{ guest, revision }: { guest: GuestMachineSelection; revision: string },
			ctx: Context,
		) => {
			await source(ctx);
			const initial = checkRevision(await readCurrent(ctx), guest, revision);
			if (!initial) throw refuse("machineLinkUnavailable");
			await checkBinding(initial, ctx);
			await withClusterAuth(
				ctx,
				async (auth, stored, signal) => {
					checkRevision(stored, guest, revision);
					await checkIdentity(auth, stored, signal, guest, initial);
				},
				async () => {
					checkRevision(await readCurrent(ctx), guest, revision);
					await checkBinding(initial, ctx);
				},
			);
			return initial.machine;
		},
		// A source editor can remove a stale or inaccessible target without learning its identity.
		forgetMachineLink: ({ guest, revision }: { guest: GuestSlot; revision: string }, ctx: Context) =>
			serialize(ctx, async () => {
				await source(ctx);
				const nextGeneration = randomUUID();
				await update((cur) => {
					ctx.abortSignal?.throwIfAborted();
					checkRevision(cur, guest, revision);
					return {
						...cur,
						machineLinks: cur.machineLinks.filter((entry) => !matchesSlot(entry, guest)),
						machineLinksGeneration: nextGeneration,
					};
				}, ctx);
				await source(ctx);
				return null;
			}),
	};
}
