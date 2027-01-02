import { randomBytes } from "node:crypto";
import {
	allow,
	awaitWithContext,
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type Host,
	isChordError,
	type KeyedHandle,
	obj,
	type PersonId,
	type PiRoamPrincipal,
	Workspace,
	type WorkspaceId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { callerKey, Things } from "@earendil-works/pi-roam/v1/server";
import type { PortainerAuthConfig } from "./client.ts";
import { type EndpointId, EndpointKind } from "./contract.ts";
import { dockerRequest, inspectRemovalTarget } from "./machine-client.server.ts";
import { ContainerMachine, type ContainerMachineId } from "./machine-contract.ts";
import { type ContainerProfile, fullId, refused, sameTarget, type TargetPin } from "./machine-policy.ts";
import {
	MachineRemoval,
	MachineRemovalReports,
	RemovalHistory,
	type RemovalOutcome,
	type ReviewedTarget,
} from "./machine-removal.ts";
import { dockerRoute } from "./machine-wire.server.ts";
import { portainerPlugin } from "./plugin.ts";
import { inspectBeforeMachineWrite } from "./sandbox-dispatch.server.ts";

const MAX_RESULTS = 12;
const REVIEW_MS = 90_000;
const CHECK_MS = 12_000;
const FINISH_MS = 45_000;
const WRITE_MS = 12_000;
const removalReports = portainerPlugin.document("machine-removal-reports", {
	version: 1,
	schema: obj({ history: RemovalHistory }),
	initial: () => ({ history: [] }),
	keyed: true,
	persist: true,
	checkpointWhen: () => true,
});

type Person = Extract<PiRoamPrincipal, { kind: "person" }>;
type Target = { workspace: WorkspaceId; sourceParent: WorkspaceId; pin: TargetPin; profile?: ContainerProfile };
type Receipt = {
	person: PersonId;
	workspace: WorkspaceId;
	machine: ContainerMachineId;
	name: string;
	display: ReviewedTarget;
	target: Target;
	until: number;
};
export type MachineSourceAccess = <T>(
	source: EndpointId,
	ctx: Ctx<PiRoamPrincipal>,
	context: Context,
	run: (auth: PortainerAuthConfig, revision: string, signal: AbortSignal) => Promise<T>,
	publish?: (result: T) => Promise<void>,
) => Promise<T>;

const accessRefused = () =>
	refused("you need Move here, Use on the Machine and Edit on its original source to delete its container");
const drift = () => refused("the reviewed Machine, container or source changed; review again");

export function serveMachineRemoval(
	host: FacetHost<PiRoamPrincipal>,
	deps: {
		owner: () => Pick<Host<PiRoamPrincipal>, "root">;
		load: (machine: ContainerMachineId, context: Context) => Promise<Target>;
		sourceAvailable: (
			workspace: WorkspaceId,
			source: EndpointId,
			ctx: Ctx<PiRoamPrincipal>,
			context: Context,
		) => Promise<WorkspaceId>;
		withSource: MachineSourceAccess;
	},
): void {
	const receipts = new Map<string, Receipt>();
	let reports: KeyedHandle<{ history: RemovalHistory }> | undefined;
	let closed = false;
	contribute(host, portainerPlugin.id("machine-removal-lifetime"), (part) => {
		reports = part.document(removalReports);
		part.open(
			async () => null,
			() => {
				closed = true;
				receipts.clear();
			},
		);
	});
	const onlyPerson = (_params: object, principal: PiRoamPrincipal) =>
		constant(principal.kind === "person" ? allow({}) : deny("Machine removal is people-only"));
	const storage = () => {
		if (closed || !reports) throw refused("the Machine removal service is unavailable");
		return reports;
	};

	async function checkAuthority(
		person: Person,
		workspace: WorkspaceId,
		ctx: Ctx<PiRoamPrincipal>,
		context: Context,
		machine?: ContainerMachineId,
		target?: Target,
		requireUse = target !== undefined,
	) {
		if (closed) throw accessRefused();
		const things = await awaitWithContext(ctx.get(Things, {}), context);
		const caller = callerKey(person);
		const answer = (thing: ContainerMachineId | WorkspaceId | EndpointId) =>
			things.answerOf({ workspace, thing, callerKey: caller }, context);
		if (!(await answer(workspace))?.ticks.includes("move")) throw accessRefused();
		if (machine !== undefined) {
			const visible = await answer(machine);
			if (
				visible?.kind !== ContainerMachine.name ||
				visible.version !== ContainerMachine.contract.version ||
				visible.depth !== 0
			)
				throw refused("the Machine no longer lives here or cannot be accessed");
			if (requireUse && !visible.ticks.includes("use")) throw accessRefused();
		}
		if (target) {
			const source = target.pin.selection.source;
			const visible = await answer(source);
			if (
				visible?.kind !== EndpointKind.name ||
				visible.version !== EndpointKind.contract.version ||
				!visible.ticks.includes("edit")
			)
				throw accessRefused();
			if ((await deps.sourceAvailable(workspace, source, ctx, context)) !== target.sourceParent) throw drift();
		}
		context.abortSignal?.throwIfAborted();
		return things;
	}

	function detach(person: Person, workspace: WorkspaceId, machine: ContainerMachineId, context: Context) {
		// Unlike Things.remove, the native Workspace operation forwards the actual person
		// and checks both Move and that this Thing still lives here at the commit.
		return deps.owner().root(
			async (ctx) => {
				const place = await ctx.get(Workspace, { workspace });
				if (!place.removeThing) throw accessRefused();
				await place.removeThing({ thing: machine }, ctx);
			},
			context,
			{ principal: person },
		);
	}

	async function inspect(target: Target, ctx: Ctx<PiRoamPrincipal>, context: Context) {
		await deps.withSource(target.pin.selection.source, ctx, context, (auth, revision, signal) =>
			inspectRemovalTarget(auth, target.pin, revision, signal, target.profile),
		);
	}

	async function record(key: string, receipt: Receipt, at: number, outcome: RemovalOutcome, context: Context) {
		await storage().change(
			receipt.person,
			(draft) => {
				const previous = draft.history.findIndex((entry) => entry.review === key);
				const entry = { review: key, name: receipt.name, at, target: receipt.display, outcome };
				if (previous === -1) draft.history.unshift(entry);
				else draft.history[previous] = entry;
				draft.history.splice(MAX_RESULTS);
			},
			context,
		);
	}

	host.serve(
		MachineRemoval,
		({ workspace }, principal) => ({
			detach: async ({ machine }, ctx) => {
				if (principal.kind !== "person") throw accessRefused();
				const bounded = withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx);
				await checkAuthority(principal, workspace, ctx, bounded, machine);
				await detach(principal, workspace, machine, bounded);
				return null;
			},
			review: async ({ machine }, ctx) => {
				if (principal.kind !== "person") throw accessRefused();
				const bounded = withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx);
				await checkAuthority(principal, workspace, ctx, bounded, machine, undefined, true);
				const target = await deps.load(machine, bounded);
				if (target.workspace !== workspace) throw drift();
				const things = await checkAuthority(principal, workspace, ctx, bounded, machine, target);
				await inspect(target, ctx, bounded);
				const [name, sourceName] = await Promise.all([
					things.nameOf({ thing: machine }, bounded),
					things.nameOf({ thing: target.pin.selection.source }, bounded),
				]);
				await checkAuthority(principal, workspace, ctx, bounded, machine, target);
				for (const [key, row] of receipts)
					if (row.until <= performance.now() || (row.person === principal.person && row.machine === machine))
						receipts.delete(key);
				if (receipts.size >= 32 || closed)
					throw refused("too many pending Machine removal reviews; try again shortly");
				const review = randomBytes(16).toString("hex");
				const display = {
					sourceName: sourceName?.slice(0, 200) ?? "",
					environment: target.pin.selection.environment,
					container: target.pin.selection.container,
				};
				receipts.set(review, {
					person: principal.person,
					workspace,
					machine,
					name: name?.slice(0, 200) ?? "",
					display,
					target,
					until: performance.now() + REVIEW_MS,
				});
				return { review, target: display };
			},
			cancel: async ({ review }) => {
				const receipt = receipts.get(review);
				if (principal.kind === "person" && receipt?.person === principal.person && receipt.workspace === workspace)
					receipts.delete(review);
				return null;
			},
			deleteReviewed: async ({ review }, ctx) => {
				const receipt = receipts.get(review);
				if (
					principal.kind !== "person" ||
					!receipt ||
					receipt.person !== principal.person ||
					receipt.workspace !== workspace ||
					receipt.until <= performance.now()
				)
					throw refused("this Machine removal review is stale or no longer available; review again");
				receipts.delete(review);
				const { machine, target } = receipt;
				const bounded = withAbortSignal(AbortSignal.timeout(CHECK_MS), ctx);
				await checkAuthority(principal, workspace, ctx, bounded, machine, target);
				const current = await deps.load(machine, bounded);
				if (
					current.workspace !== workspace ||
					current.sourceParent !== target.sourceParent ||
					!sameTarget(current.pin, target.pin) ||
					JSON.stringify(current.profile) !== JSON.stringify(target.profile)
				)
					throw drift();
				await inspect(target, ctx, bounded);
				const at = Date.now();
				await record(review, receipt, at, "removal-unconfirmed", bounded);
				let attemptedDetach = false;
				try {
					await checkAuthority(principal, workspace, ctx, bounded, machine, target);
					attemptedDetach = true;
					await detach(principal, workspace, machine, bounded);
				} catch (error) {
					if (!attemptedDetach || isChordError(error, "forbidden") || isChordError(error, "invalid")) {
						const settle = withAbortSignal(AbortSignal.timeout(CHECK_MS), BACKGROUND_CONTEXT);
						await record(review, receipt, at, "not-detached", settle).catch(() => undefined);
					}
					throw error;
				}

				// An acknowledged detach closes its Settings face. Finish this one confirmed
				// request with a bounded context, never a background retry or deleted hook.
				const finish = withAbortSignal(AbortSignal.timeout(FINISH_MS), BACKGROUND_CONTEXT);
				await record(review, receipt, at, "container-unconfirmed", finish);
				try {
					await deps.owner().root(async (ctx) => {
						const authorize = () =>
							checkAuthority(
								principal,
								workspace,
								ctx,
								withAbortSignal(AbortSignal.timeout(1500), finish),
								undefined,
								target,
							).then(() => undefined);
						await authorize();
						const { source, environment, container } = target.pin.selection;
						await deps.withSource(source, ctx, finish, async (auth, revision, signal) => {
							const check = () => inspectRemovalTarget(auth, target.pin, revision, signal, target.profile);
							const state = await check();
							let deleting = false;
							const guarded = inspectBeforeMachineWrite(
								auth,
								async () => {
									if ((await check()) !== "exited" && deleting) throw drift();
								},
								authorize,
								signal,
							);
							const route = `${dockerRoute(environment)}/containers/${fullId(container)}`;
							const checked = async () => {};
							if (state === "running") {
								const stopped = await dockerRequest(
									guarded,
									signal,
									`${route}/stop?t=5`,
									"POST",
									undefined,
									WRITE_MS,
									checked,
								);
								if (stopped.status !== 204 && stopped.status !== 304)
									throw refused("Docker did not confirm the stop");
							}
							deleting = true;
							// No force or volume deletion. Docker refuses to delete a running container.
							const removed = await dockerRequest(
								guarded,
								signal,
								route,
								"DELETE",
								undefined,
								WRITE_MS,
								checked,
							);
							if (removed.status !== 204) throw refused("Docker did not confirm container deletion");
							await authorize();
						});
					}, finish);
				} catch {
					return { outcome: "container-unconfirmed" as const };
				}
				await record(review, receipt, at, "container-deleted", finish);
				return { outcome: "container-deleted" as const };
			},
		}),
		{ admit: onlyPerson },
	);

	host.serve(
		MachineRemovalReports,
		(_params, principal) => ({
			recent: async (_args, ctx) => {
				if (principal.kind !== "person") return [];
				return (await storage().get(principal.person, ctx))?.history ?? [];
			},
		}),
		{ admit: onlyPerson },
	);
}
