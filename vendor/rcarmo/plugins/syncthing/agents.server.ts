// Agent access to the managed Syncthing daemon (#401–#404). Every session must first get an
// owner-approved grant. Structural, destructive and interrupting changes each need their own
// Inbox approval. The server raises the review, follows the answer, and checks the answering
// person, the session, the grant generation and the reviewed target again before it acts.
// It applies a change at most once.
//
// A review shows complete, labelled details built from the same state its fingerprint binds.
// A proposal whose details cannot be shown in full is refused rather than shortened.

import { setTimeout as sleep } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type FacetSelf,
	forbidden,
	invalid,
	Locate,
	NOT_ASKED,
	type PersonId,
	type PiRoamPrincipal,
	type SessionId,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import {
	admitOwner,
	callerKey,
	OwnerAccess,
	RequestOutcomeOf,
	raiseAsServer,
	ServerRuntime,
	serveRequestTypes,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import {
	AccessReview,
	ChangeReview,
	DaemonAlert,
	type DeviceChange,
	type FolderChange,
	MAX_REVIEW_DETAILS,
	OfferNotice,
	REVIEW_MS,
	type ReviewDetail,
	SyncAgents,
	SyncOwner,
} from "./agents-contract.ts";
import type { AgentSnapshot, Change, Folder, Snapshot } from "./contract.ts";
import type { Daemon, DaemonPhase } from "./daemon.ts";
import type { AgentStore, Grant, Scope, StoredOperation } from "./grants.ts";
import { type Manager, NeedsReview } from "./manager.ts";
import { syncthingPlugin } from "./plugin.ts";
import { listVersions, planRestore, type RestorePlan, restoreVersion } from "./versions.ts";

type Services = {
	readonly daemon: Daemon;
	readonly manager: () => Manager;
	readonly store: () => AgentStore;
	readonly runtime: () => ServerRuntime;
	readonly lifetime: () => AbortSignal | undefined;
};
type Payload =
	| { readonly kind: "access"; readonly scope: Scope; readonly hours: number }
	| { readonly kind: "change"; readonly change: Change }
	| { readonly kind: "daemon"; readonly action: "stop" | "restart" }
	| {
			readonly kind: "restore";
			readonly folder: string;
			readonly path: string;
			readonly plan: RestorePlan;
			readonly folderScope: string;
	  };

const ACCESS_REFUSED =
	"This session has no Syncthing access. Ask for it with rcarmo__syncthing__access__request and wait for the owner.";
const OPERATE_REFUSED = "This session can only inspect Syncthing. Ask for operate access to change it.";
const START_WAIT_MS = 20_000;
const RESTART_WAIT_MS = 30_000;

/** The grant a change was proposed under is no longer current. */
class AccessEnded extends Error {
	constructor() {
		super("The session’s Syncthing access changed or ended before the change ran.");
	}
}

function refusedWorker() {
	return forbidden("Syncthing agent tools are available to session agents only.");
}

/** Errors whose text is ours and safe to show. Anything else becomes a generic failure. */
function safeMessage(error: unknown, fallback: string): string {
	if (!(error instanceof Error) || "code" in error) return fallback;
	const text = error.message;
	return text.length > 400 ? fallback : text;
}

function staleError(error: unknown): boolean {
	return error instanceof Error && /changed|no longer|Review .* again/i.test(error.message);
}

function ageOf(days: number): number {
	return days === 0 ? Number.POSITIVE_INFINITY : days;
}

/** Whether an edit only relabels a folder or keeps at least as much history. */
export function editIsDirect(before: Folder, after: Folder): boolean {
	if (before.path !== after.path || before.direction !== after.direction) return false;
	const peers = (f: Folder) => [...f.peers].sort().join(",");
	if (peers(before) !== peers(after)) return false;
	if (before.policy === after.policy) {
		if (after.policy === "off") return true;
		if (ageOf(after.days) < ageOf(before.days)) return false;
		return !(after.policy === "simple" && after.keep < before.keep);
	}
	// Turning versioning on keeps more history; other policy switches need review.
	return before.policy === "off";
}

/** Folder errors reach agents as a class, never Syncthing's raw text, which can hold paths. */
export function problemOf(error: string): AgentSnapshot["folders"][number]["error"] {
	if (!error) return "";
	if (/permission|denied|not permitted/i.test(error)) return "permission";
	if (/no such file|not found|missing|marker|does not exist/i.test(error)) return "missing";
	if (/space|disk full|quota/i.test(error)) return "space";
	return "other";
}

function agentView(snapshot: Snapshot): AgentSnapshot {
	return { ...snapshot, folders: snapshot.folders.map((f) => ({ ...f, error: problemOf(f.error) })) };
}

/** Complete, labelled review details. Refuses rather than truncates. */
export class Details {
	readonly rows: ReviewDetail[] = [];
	add(label: string, value: string): this {
		if (this.rows.length >= MAX_REVIEW_DETAILS || label.length > 80 || value.length > 4096)
			throw new Error("This proposal is too large to review in full. Split it into smaller changes.");
		this.rows.push({ label, value });
		return this;
	}
}

function device(snapshot: Snapshot, id: string): string {
	const name = snapshot.peers.find((p) => p.peer.id === id)?.peer.name;
	return `${name || "Unnamed device"} (${id})`;
}

function retention(f: Folder): string {
	if (f.policy === "off") return "Off. Incoming replacements and deletions are not archived.";
	const age = f.days === 0 ? "no age limit" : `${f.days} days`;
	const keep = f.policy === "simple" ? `, ${f.keep} copies per file` : "";
	return `${f.policy === "trashcan" ? "Trash can" : f.policy === "simple" ? "Simple" : "Staggered"}, ${age}${keep}`;
}

const DIRECTIONS: Record<Folder["direction"], string> = {
	sendreceive: "Send and receive",
	sendonly: "Send only",
	receiveonly: "Receive only",
};

export function serveAgents(host: FacetHost<PiRoamPrincipal>, self: FacetSelf, services: Services): void {
	serveRequestTypes(self, [AccessReview, ChangeReview, OfferNotice, DaemonAlert]);
	const following = new Set<string>();
	// The reviews' own lifetime, so resuming after a restart never depends on which part goes live first.
	let reviewLifetime: AbortSignal | undefined;

	async function sessionLive(session: SessionId, ctx: Ctx<PiRoamPrincipal>) {
		const things = await ctx.get(Things, {});
		const [place] = await things.archivedOf({ workspaces: [session] }, ctx);
		return place?.workspace === session && !place.archived;
	}

	async function requireGrant(session: SessionId, scope: Scope, ctx: Ctx<PiRoamPrincipal>): Promise<Grant> {
		const grant = await services.store().grant(session);
		if (!grant) throw forbidden(ACCESS_REFUSED);
		if (scope === "operate" && grant.scope !== "operate") throw forbidden(OPERATE_REFUSED);
		if (!(await sessionLive(session, ctx))) throw forbidden(ACCESS_REFUSED);
		return grant;
	}

	async function ownerAnswered(owner: PersonId, ctx: Ctx<PiRoamPrincipal>): Promise<boolean> {
		const access = await ctx.get(OwnerAccess, {
			callerKey: callerKey({ kind: "person", person: owner, name: "" }),
		});
		const things = await ctx.get(Things, {});
		return (
			access.state.value.kind === "live" && access.owner.value === true && (await things.owner({}, ctx)) === owner
		);
	}

	/** Wait for a process started after `before` to become ready and still run. */
	async function restarted(before: number, ms: number): Promise<boolean> {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			if (services.daemon.readiness() > before && services.daemon.state().phase === "running") return true;
			await sleep(100);
		}
		return false;
	}

	/** Wait for the supervisor to leave the given phases, up to a deadline. */
	async function settle(leave: readonly DaemonPhase[], ms: number): Promise<DaemonPhase> {
		const deadline = Date.now() + ms;
		while (leave.includes(services.daemon.state().phase) && Date.now() < deadline) await sleep(100);
		return services.daemon.state().phase;
	}

	/** Apply an approved operation once, after checking everything it relied on. */
	async function execute(op: StoredOperation, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
		if (!(await services.store().transition(op.id, "awaiting approval", "applying"))) return;
		const payload = op.payload as Payload;
		const session = op.session as SessionId;
		const finish = (status: "applied" | "refused" | "stale" | "failed", detail?: string) =>
			services.store().transition(op.id, "applying", status, detail ? { detail } : {});
		try {
			if (!(await sessionLive(session, ctx))) {
				await finish("refused", "The session is no longer available.");
				return;
			}
			if (payload.kind === "access") {
				const now = Date.now();
				await services.store().setGrant({
					session,
					scope: payload.scope,
					granted: now,
					until: now + payload.hours * 60 * 60_000,
				});
				await finish("applied");
				return;
			}
			// The same grant the change was proposed under, still operate and unexpired. Checked
			// here and again at the commit boundary, so a revocation meanwhile stops the write.
			const authorise = async () => {
				const grant = await services.store().grant(session);
				if (
					grant?.scope !== "operate" ||
					grant.generation !== op.generation ||
					grant.until <= Date.now() ||
					!(await sessionLive(session, ctx))
				)
					throw new AccessEnded();
			};
			await authorise();
			if (payload.kind === "daemon") {
				if (payload.action === "stop") {
					services.daemon.stop();
					const phase = await settle(["running", "starting", "unavailable"], RESTART_WAIT_MS);
					await (phase === "stopped" ? finish("applied") : finish("failed", "The daemon did not stop in time."));
				} else {
					// Done only when a new process became ready, not while the old one still answers.
					const before = services.daemon.readiness();
					services.daemon.restart();
					const ready = await restarted(before, RESTART_WAIT_MS);
					await (ready
						? finish("applied")
						: finish("failed", "The daemon restarted but is not running. Check its binary and data directory."));
				}
				return;
			}
			const manager = services.manager();
			if (payload.kind === "change") {
				await manager.applyReviewed(op.fingerprint, payload.change, authorise);
			} else {
				// A restore runs inside the writer, so no configuration change interleaves with it.
				const stale = await manager.exclusive(async () => {
					const folder = await manager.folderPath(payload.folder);
					if (folder !== payload.path || (await manager.folderScope(payload.folder)) !== payload.folderScope)
						return true;
					await restoreVersion(manager.root, folder, payload.plan, authorise);
					return false;
				});
				if (stale) {
					await finish("stale", "The folder’s configuration changed. Review the restore again.");
					return;
				}
			}
			await finish("applied");
		} catch (error) {
			if (error instanceof AccessEnded) {
				await finish("refused", error.message);
				return;
			}
			await finish(
				staleError(error) ? "stale" : "failed",
				safeMessage(error, "Syncthing refused the change. Check the daemon and retry."),
			);
		}
	}

	/** Follow one review to its answer in the background; retry transient failures until it expires. */
	function follow(id: string, request: string, owner: PersonId) {
		if (following.has(id)) return;
		const lifetime = reviewLifetime ?? services.lifetime();
		if (!lifetime) return;
		following.add(id);
		const attempt = async (): Promise<void> => {
			const op = await services.store().operation(id);
			if (!op || op.status !== "awaiting approval") return;
			const signal = AbortSignal.any([lifetime, AbortSignal.timeout(Math.max(0, op.expires - Date.now()) + 60_000)]);
			try {
				await services.runtime().host.root(
					async (run) => {
						const ref = await run.get(RequestOutcomeOf, { request: request as never });
						const outcome = await until(
							ref.outcome,
							(state) => state.kind !== "open",
							withAbortSignal(signal, run),
						);
						const current = await services.store().operation(id);
						if (!current || current.status !== "awaiting approval") return;
						const answer = outcome.kind === "resolved" ? outcome.answers[0] : undefined;
						const allowed =
							outcome.kind === "resolved" &&
							outcome.answers.length === 1 &&
							answer?.person === owner &&
							typeof answer.answer === "object" &&
							answer.answer !== null &&
							!Array.isArray(answer.answer) &&
							answer.answer.allow === true &&
							Date.now() < current.expires &&
							(await ownerAnswered(owner, run));
						if (!allowed) {
							await services.store().transition(id, "awaiting approval", "refused", {
								detail:
									outcome.kind === "resolved"
										? "The owner did not approve."
										: `The review was ${outcome.kind}.`,
							});
							return;
						}
						await execute(current, run);
					},
					withAbortSignal(signal, BACKGROUND_CONTEXT),
				);
			} catch {
				if (lifetime.aborted) return;
				const latest = await services.store().operation(id);
				if (latest?.status !== "awaiting approval") return;
				if (Date.now() >= latest.expires) {
					await services.store().transition(id, "awaiting approval", "refused", { detail: "The review expired." });
					return;
				}
				await sleep(5_000, undefined, { signal: lifetime }).catch(() => undefined);
				if (!lifetime.aborted) await attempt();
			}
		};
		void attempt()
			.catch(() => undefined)
			.finally(() => following.delete(id));
	}

	/** Record an operation, raise its Inbox review addressed to the owner, and follow it. */
	async function propose(
		session: SessionId,
		review:
			| { type: "access"; input: { scope: Scope; hours: number; why: string } }
			| { type: "change"; action: string; details: Details },
		why: string,
		payload: Payload,
		fingerprint: string,
		summary: string,
		generation: string | undefined,
		ctx: Ctx<PiRoamPrincipal>,
	): Promise<string> {
		const things = await ctx.get(Things, {});
		const owner = await things.owner({}, ctx);
		const op = await services.store().add({
			session,
			kind: payload.kind,
			payload,
			fingerprint,
			summary,
			expires: Date.now() + REVIEW_MS,
			...(generation ? { generation } : {}),
		});
		try {
			const raised =
				review.type === "access"
					? await raiseAsServer(
							things,
							AccessReview,
							{
								workspace: session,
								input: review.input,
								why,
								by: { kind: "agent", session },
								to: [owner],
								key: op.id,
							},
							ctx,
						)
					: await raiseAsServer(
							things,
							ChangeReview,
							{
								workspace: session,
								input: { action: review.action, details: review.details.rows },
								why,
								by: { kind: "agent", session },
								to: [owner],
								key: op.id,
							},
							ctx,
						);
			await services.store().setRequest(op.id, raised.request);
			follow(op.id, raised.request, owner);
		} catch (error) {
			await services.store().transition(op.id, "awaiting approval", "failed", {
				detail: "The review could not be raised.",
			});
			throw invalid("args", safeMessage(error, "The review could not be raised."));
		}
		return op.id;
	}

	/** Raise a change review whose details and fingerprint come from the same state. */
	async function review(
		session: SessionId,
		grant: Grant,
		action: string,
		change: Change,
		describe: (snapshot: Snapshot) => Promise<Details> | Details,
		ctx: Ctx<PiRoamPrincipal>,
	) {
		const { fingerprint, described } = await services.manager().stableReview(change, describe);
		return {
			applied: false,
			operation: await propose(
				session,
				{ type: "change", action, details: described },
				"Approve exactly this Syncthing change. Approval expires after 15 minutes.",
				{ kind: "change", change },
				fingerprint,
				action,
				grant.generation,
				ctx,
			),
		};
	}

	async function direct(
		session: SessionId,
		grant: Grant,
		ctx: Ctx<PiRoamPrincipal>,
		summary: string,
		change: Change,
		guard?: (before: Folder) => boolean,
	) {
		// Rechecked inside the writer immediately before the write: the same grant, still current.
		const authorise = async () => {
			const current = await services.store().grant(session);
			if (
				current?.scope !== "operate" ||
				current.generation !== grant.generation ||
				current.until <= Date.now() ||
				!(await sessionLive(session, ctx))
			)
				throw new AccessEnded();
		};
		await services.manager().applyDirect(change, guard, authorise);
		await services.store().record({ session, kind: "change", summary });
		return { applied: true };
	}

	async function deviceChange(session: SessionId, grant: Grant, change: DeviceChange, ctx: Ctx<PiRoamPrincipal>) {
		const peer = (id: string, name: string, address?: string) => ({ id, name, ...(address ? { address } : {}) });
		switch (change.action) {
			case "pair":
			case "accept": {
				const next: Change = {
					kind: "peer",
					source: change.action === "pair" ? "manual" : "pending",
					peer: peer(change.id, change.name, change.address),
				};
				return review(
					session,
					grant,
					change.action === "pair" ? "Pair a device" : "Accept a pairing request",
					next,
					() =>
						new Details()
							.add("Device ID", `${change.id}. Compare it with the other device before allowing.`)
							.add("Name", change.name || "No name")
							.add("Address", change.address || "Found by discovery")
							.add("Shares", "Pairing shares no folders."),
					ctx,
				);
			}
			case "edit":
				return direct(session, grant, ctx, "Edit a device", {
					kind: "peer",
					source: "edit",
					peer: peer(change.id, change.name, change.address),
				});
			case "dismiss":
				return direct(session, grant, ctx, "Dismiss a pairing request", { kind: "dismiss", device: change.id });
			case "pause":
			case "resume":
				return direct(session, grant, ctx, change.action === "pause" ? "Pause a device" : "Resume a device", {
					kind: "control",
					target: "peer",
					id: change.id,
					action: change.action,
				});
			case "remove": {
				const next: Change = { kind: "control", target: "peer", id: change.id, action: "remove" };
				return review(
					session,
					grant,
					"Remove a device",
					next,
					(snapshot) => {
						const details = new Details().add("Device", device(snapshot, change.id));
						const shares = snapshot.folders.filter((f) => f.folder.peers.includes(change.id));
						if (!shares.length) details.add("Stops sharing", "No folders are shared with this device.");
						for (const f of shares)
							details.add("Stops sharing", `${f.folder.label || f.folder.id} (${f.folder.id})`);
						return details.add("Files", "Stay on disk here and on the other device.");
					},
					ctx,
				);
			}
		}
	}

	function folderDetails(snapshot: Snapshot, f: Folder, destination?: { absolute: string; entries: number }) {
		const details = new Details().add("Folder ID", f.id).add("Label", f.label || "No label");
		if (destination) {
			details.add("Directory on this Pi", destination.absolute);
			details.add(
				"Existing entries",
				destination.entries
					? `${destination.entries}. Existing files can merge with the remote files, and changes and deletions can propagate.`
					: "None. The directory is empty or will be created.",
			);
		} else details.add("Directory on this Pi", `${snapshot.root}/${f.path}`);
		details.add("Direction", DIRECTIONS[f.direction]);
		if (!f.peers.length) details.add("Shared with", "No devices.");
		for (const id of f.peers) details.add("Shared with", device(snapshot, id));
		return details.add("Versioning", retention(f));
	}

	/** An existing folder before and after: everything that grants or removes access or history. */
	function compare(
		snapshot: Snapshot,
		before: Folder,
		after: Folder,
		destination?: { absolute: string; entries: number },
	) {
		const details = folderDetails(snapshot, after, destination);
		for (const id of after.peers.filter((p) => !before.peers.includes(p)))
			details.add("Starts sharing with", device(snapshot, id));
		for (const id of before.peers.filter((p) => !after.peers.includes(p)))
			details.add("Stops sharing with", device(snapshot, id));
		if (before.direction !== after.direction) details.add("Direction before", DIRECTIONS[before.direction]);
		if (retention(before) !== retention(after)) details.add("Versioning before", retention(before));
		if (before.label !== after.label) details.add("Label before", before.label || "No label");
		return details;
	}

	async function folderChange(session: SessionId, grant: Grant, change: FolderChange, ctx: Ctx<PiRoamPrincipal>) {
		const manager = services.manager();
		switch (change.action) {
			case "share":
			case "accept": {
				const source = change.action === "share" ? "new" : "offer";
				const destination = await manager.inspect(change.folder.path);
				if (!destination.complete)
					throw new Error(
						"The destination holds too many entries to review completely. Choose a smaller or empty directory.",
					);
				const next: Change = {
					kind: "folder",
					source,
					folder: change.folder,
					entries: destination.entries,
					...(change.action === "accept" ? { from: change.from } : {}),
				};
				return review(
					session,
					grant,
					change.action === "share" ? "Share a folder" : "Accept a folder offer",
					next,
					async (snapshot) => {
						const current = await manager.inspect(change.folder.path);
						if (!current.complete || current.identity !== destination.identity)
							throw new Error("The destination changed while the review was prepared. Propose it again.");
						const existing = snapshot.folders.find((f) => f.folder.id === change.folder.id)?.folder;
						// Accepting an offer for a folder this Pi already syncs changes that folder.
						const details = existing
							? compare(snapshot, existing, change.folder, current)
							: folderDetails(snapshot, change.folder, current);
						if (change.action === "accept") details.add("Offered by", device(snapshot, change.from));
						return details;
					},
					ctx,
				);
			}
			case "edit": {
				const next: Change = { kind: "folder", source: "edit", folder: change.folder, entries: 0 };
				try {
					// Decided against the record about to be written, inside the single writer.
					return await direct(session, grant, ctx, "Edit a folder", next, (before) => {
						if (change.folder.path !== before.path) return false;
						return editIsDirect(before, change.folder);
					});
				} catch (error) {
					if (!(error instanceof NeedsReview)) throw error;
				}
				return review(
					session,
					grant,
					"Change a folder",
					next,
					(snapshot) => {
						const before = snapshot.folders.find((f) => f.folder.id === change.folder.id)?.folder;
						if (!before) throw new Error("The folder no longer exists.");
						if (before.path !== change.folder.path) throw new Error("A folder's directory cannot be changed.");
						return compare(snapshot, before, change.folder);
					},
					ctx,
				);
			}
			case "dismiss":
				return direct(session, grant, ctx, "Dismiss a folder offer", {
					kind: "dismiss",
					device: change.from,
					folder: change.id,
				});
			case "pause":
			case "resume":
				return direct(session, grant, ctx, change.action === "pause" ? "Pause a folder" : "Resume a folder", {
					kind: "control",
					target: "folder",
					id: change.id,
					action: change.action,
				});
			case "remove": {
				const next: Change = { kind: "control", target: "folder", id: change.id, action: "remove" };
				return review(
					session,
					grant,
					"Stop syncing a folder",
					next,
					(snapshot) => {
						const found = snapshot.folders.find((f) => f.folder.id === change.id)?.folder;
						if (!found) throw new Error("The folder no longer exists.");
						return folderDetails(snapshot, found).add("Files", "Stay on disk here and on other devices.");
					},
					ctx,
				);
			}
		}
	}

	contribute(host, syncthingPlugin.id("agent-reviews"), (part) => {
		const runtime = part.registry(ServerRuntime);
		// Resume following reviews raised before a restart. A review raised by the same key
		// keeps its request, so a settlement made while the server was down still applies.
		part.onLive(async (live) => {
			const signal = live.abortSignal;
			if (!signal) return;
			reviewLifetime = signal;
			const store = services.store();
			await store.interrupted().catch(() => 0);
			const pending = await store.pending().catch(() => []);
			if (pending.length)
				await runtime.value.host.root(async (ctx) => {
					const owner = await (await ctx.get(Things, {})).owner({}, ctx);
					for (const op of pending) {
						if (!op.request || Date.now() >= op.expires) {
							await store.transition(op.id, "awaiting approval", "refused", {
								detail: "The review was interrupted.",
							});
							continue;
						}
						follow(op.id, op.request, owner);
					}
				}, BACKGROUND_CONTEXT);
			// Stay live until unload: followers stop with this signal.
			await new Promise<void>((resolve) => {
				if (signal.aborted) resolve();
				else signal.addEventListener("abort", () => resolve(), { once: true });
			});
		});
	});

	host.serve(
		SyncAgents,
		(_params, principal) => {
			const worker = () => {
				if (principal.kind !== "worker") throw refusedWorker();
				return principal.session;
			};
			return {
				requestAccess: async ({ scope, hours, why }, ctx) => {
					const session = worker();
					if (!(await sessionLive(session, ctx))) throw refusedWorker();
					const reason = why.trim();
					const operation = await propose(
						session,
						{ type: "access", input: { scope, hours, why: reason } },
						// A fixed reason: Inbox lists `why`, and the agent's own words belong only in the form.
						"An agent in this session asks for time-limited Syncthing access.",
						{ kind: "access", scope, hours },
						"",
						`${scope === "operate" ? "Operate" : "Inspect"} Syncthing for ${hours} h`,
						undefined,
						ctx,
					);
					return { operation };
				},
				access: async () => {
					const grant = await services.store().grant(worker());
					if (!grant) return {};
					const { session, scope, granted, until } = grant;
					return { grant: { session, scope, granted, until } };
				},
				operation: async ({ operation, wait }, ctx) => {
					const session = worker();
					const deadline = Date.now() + (wait ?? 0) * 1000;
					for (;;) {
						const op = await services.store().operation(operation);
						if (!op || op.session !== session) throw invalid("args", "Unknown operation for this session.");
						if ((op.status !== "awaiting approval" && op.status !== "applying") || Date.now() >= deadline)
							return { status: op.status, summary: op.summary, ...(op.detail ? { detail: op.detail } : {}) };
						await sleep(500, undefined, ctx.abortSignal ? { signal: ctx.abortSignal } : {});
					}
				},
				overview: async (_args, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return wrap(async () => agentView(await services.manager().status()));
				},
				daemon: async (_args, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					const { phase, since } = services.daemon.state();
					return { phase, since };
				},
				directories: async ({ path }, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return wrap(() => services.manager().browse(path));
				},
				versions: async ({ folder, under }, ctx) => {
					await requireGrant(worker(), "inspect", ctx);
					return wrap(async () => {
						const manager = services.manager();
						return listVersions(manager.root, await manager.folderPath(folder), under);
					});
				},
				control: async ({ action }, ctx) => {
					const session = worker();
					const grant = await requireGrant(session, "operate", ctx);
					if (action === "start") {
						services.daemon.start();
						await sleep(200);
						const phase = await settle(["stopped", "starting"], START_WAIT_MS);
						const applied = phase === "running";
						await services.store().record({
							session,
							kind: "daemon",
							summary: "Start the daemon",
							status: applied ? "applied" : "failed",
							detail: applied ? "Started under the session’s operate access." : `The daemon is ${phase}.`,
						});
						return { applied, phase };
					}
					const operation = await propose(
						session,
						{
							type: "change",
							action: action === "stop" ? "Stop the Syncthing daemon" : "Restart the Syncthing daemon",
							details: new Details()
								.add(
									"Effect",
									action === "stop"
										? "Synchronisation pauses until the owner or an agent starts it again."
										: "Synchronisation pauses briefly while the daemon restarts.",
								)
								.add("Unchanged", "Device identity, configuration and files."),
						},
						"Approve exactly this Syncthing change. Approval expires after 15 minutes.",
						{ kind: "daemon", action },
						"",
						action === "stop" ? "Stop the Syncthing daemon" : "Restart the Syncthing daemon",
						grant.generation,
						ctx,
					);
					return { applied: false, operation };
				},
				device: async ({ change }, ctx) => {
					const session = worker();
					const grant = await requireGrant(session, "operate", ctx);
					return wrap(() => deviceChange(session, grant, change, ctx));
				},
				folder: async ({ change }, ctx) => {
					const session = worker();
					const grant = await requireGrant(session, "operate", ctx);
					return wrap(() => folderChange(session, grant, change, ctx));
				},
				restore: async ({ folder, version, to }, ctx) => {
					const session = worker();
					const grant = await requireGrant(session, "operate", ctx);
					return wrap(async () => {
						const manager = services.manager();
						for (let attempt = 0; attempt < 5; attempt++) {
							const folderScope = await manager.folderScope(folder);
							const path = await manager.folderPath(folder);
							const plan = await planRestore(manager.root, path, version, to);
							const snapshot = await manager.status();
							const found = snapshot.folders.find((f) => f.folder.id === folder)?.folder;
							if (!found) throw new Error("Folder not found.");
							if ((await manager.folderScope(folder)) !== folderScope) continue;
							const details = new Details()
								.add("Folder ID", found.id)
								.add("Label", found.label || "No label")
								.add("Retained copy", `${path}/.stversions/${plan.version} (${plan.size} bytes)`)
								.add("New file", `${path}/${plan.to}`)
								.add("Replaces", "Nothing. The restore fails if this path exists.")
								.add("Direction", DIRECTIONS[found.direction])
								.add(
									"Sync",
									found.direction === "receiveonly"
										? "Receive only: the new file stays on this Pi as a local addition."
										: "The new file syncs to the folder’s devices like any added file.",
								);
							for (const id of found.peers) details.add("Shared with", device(snapshot, id));
							return {
								applied: false,
								operation: await propose(
									session,
									{ type: "change", action: "Restore a retained version", details },
									"Approve exactly this Syncthing change. Approval expires after 15 minutes.",
									{ kind: "restore", folder, path, plan, folderScope },
									plan.fingerprint,
									"Restore a retained version",
									grant.generation,
									ctx,
								),
							};
						}
						throw new Error("Syncthing keeps changing. Retry the proposal shortly.");
					});
				},
			};
		},
		{
			admit: (_params, principal) =>
				constant(principal.kind === "worker" ? allow({}) : deny("Session agent required")),
		},
	);

	host.serve(
		SyncOwner,
		() => ({
			daemon: async () => {
				const { phase, since } = services.daemon.state();
				return { phase, since };
			},
			control: async ({ action }) => {
				if (action === "start") services.daemon.start();
				else if (action === "stop") services.daemon.stop();
				else services.daemon.restart();
				const { phase, since } = services.daemon.state();
				return { phase, since };
			},
			grants: async (_args, ctx) => {
				const named = names(ctx);
				return {
					grants: await Promise.all(
						(await services.store().grants()).map(async ({ session, scope, granted, until }) => {
							const name = await named(session);
							return { session, scope, granted, until, ...(name ? { name } : {}) };
						}),
					),
				};
			},
			revoke: async ({ session }) => ({ revoked: await services.store().revoke(session) }),
			operations: async (_args, ctx) => {
				const named = names(ctx);
				return {
					operations: await Promise.all(
						(await services.store().recent()).map(
							async ({ id, session, kind, summary, status, created, detail }) => {
								const name = await named(session);
								return {
									id,
									session,
									kind,
									summary,
									status,
									created,
									...(name ? { name } : {}),
									...(detail ? { detail } : {}),
								};
							},
						),
					),
				};
			},
		}),
		{
			admit: (params, principal, admitSelf) =>
				principal?.kind === "person"
					? admitOwner(params, principal, admitSelf)
					: constant(deny("Pi owner required")),
		},
	);
}

/** Session names as the calling owner may see them; missing or hidden sessions stay unnamed. */
function names(ctx: Ctx<PiRoamPrincipal>) {
	const seen = new Map<string, Promise<string | undefined>>();
	return (session: string) => {
		let name = seen.get(session);
		if (!name) {
			name = ctx
				.get(Locate, { ...NOT_ASKED, workspace: session as SessionId })
				.then((located) => {
					const value = located.located.value;
					return value.kind === "ready" ? value.path.at(-1)?.name : undefined;
				})
				.catch(() => undefined);
			seen.set(session, name);
		}
		return name;
	};
}

async function wrap<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (error) {
		if (error instanceof NeedsReview) throw error;
		if (error instanceof Error && "code" in error) throw error;
		throw invalid("args", safeMessage(error, "Check the daemon and sync directory permissions, then retry."));
	}
}
