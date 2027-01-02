import {
	BACKGROUND_CONTEXT,
	type Ctx,
	type PersonId,
	type PiRoamPrincipal,
	type RequestId,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { People, RequestOutcomeOf, type ServerRuntime, Things } from "@earendil-works/pi-roam/v1/server";
import { ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import type { Protocol } from "./protocol.ts";
import { CHECK_MS, type DecisionStore, RESERVATION_MS } from "./store.server.ts";

/** One bounded, durable queue per Pi. Wake after commits; a short indexed sweep also sees host-only closes. */
export function runDeliveries(
	runtime: ServerRuntime,
	store: DecisionStore,
	protocol: Protocol,
	running: (receipt: string) => boolean,
) {
	const lifetime = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let busy = false;
	const draftCursor = new Map<RequestId, PersonId>();
	function wake() {
		clearTimeout(timer);
		timer = undefined;
		if (busy || lifetime.signal.aborted) return;
		try {
			const due = store.soonest();
			if (due !== undefined) timer = setTimeout(tick, Math.max(0, due - Date.now()));
		} catch {
			timer = setTimeout(tick, CHECK_MS);
		}
	}
	async function reconcile(request: RequestId, ctx: Ctx<PiRoamPrincipal>) {
		const ask = store.get(request);
		if (!ask) {
			draftCursor.delete(request);
			return;
		}
		const things = await ctx.get(Things, {});
		if (await until(things.restoring, () => true, ctx)) return;
		const native = await ctx.get(RequestOutcomeOf, { request });
		const read = () => until(native.outcome, () => true, ctx);
		const outcome = await read();
		ctx.abortSignal?.throwIfAborted();
		if (outcome.kind !== "open" || !ask.left) draftCursor.delete(request);
		if (outcome.kind === "gone" || outcome.kind === "closed") {
			store.remove(request);
			return;
		}
		if (outcome.kind !== "open") store.settle(request, outcome);
		else {
			const intent = store.intent(request);
			// Ambiguous return (including a restart): check Things, never repeat a person's native write.
			if (intent && !running(intent.receipt) && intent.at + RESERVATION_MS < Date.now())
				store.unreserve(request, intent.receipt);
			if (Date.now() >= ask.expires) store.eraseDrafts(request); // the native deadline job determines the outcome
		}
		if (outcome.kind === "open" && ask.left) {
			const ids = store.draftPeople(request, draftCursor.get(request));
			if (ids.length > 0) {
				// PersonsRemoved runs live. Sweep bounded pages too, for removals made while the plugin was off.
				const people = await ctx.get(People, {});
				const present = await people.persons.ofIds.page({ persons: ids }, ids.length, ctx);
				ctx.abortSignal?.throwIfAborted();
				if (things.restoring.value) return;
				const known = new Set(present.items.map(({ person }) => person));
				for (const id of ids) if (!known.has(id)) store.removePerson(id);
			}
			if (ids.length === 16) draftCursor.set(request, ids[15]!);
			else draftCursor.delete(request);
		}
		const next = store.next(ask);
		if (!next) {
			if (outcome.kind !== "open") store.remove(request);
			return;
		}
		const [place] = await things.archivedOf({ workspaces: [ask.session] }, ctx);
		ctx.abortSignal?.throwIfAborted();
		if (things.restoring.value) return;
		if (!place) {
			// archivedOf omits workspaces that no longer stand, but returns archived workspaces.
			store.remove(request);
			return;
		}
		if (place.archived) return;
		const route = await ctx.get(ConversationChoice, {
			session: ask.session,
			conversation: ask.conversation as ConversationKey,
		});
		// Archive is reversible. Keep progress, private drafts and unadmitted replies for the next sweep.
		if (await until(route.archived, () => true, ctx)) return;
		const person = await (await ctx.get(People, {})).named({ person: next.person }, ctx);
		const worker = person && (await ctx.get(protocol.delivery, { session: ask.session }, { readyTimeout: 4_000 }));
		const current = await read();
		ctx.abortSignal?.throwIfAborted();
		if (things.restoring.value) return;
		if (current.kind === "gone" || current.kind === "closed") {
			store.remove(request);
			return;
		}
		if (current.kind !== "open") store.settle(request, current);
		if (route.state.value.kind !== "live" || route.archived.value) return;
		// The row could have been retired by a close or person cleanup while we waited for the worker.
		if (store.next(ask)?.sequence !== next.sequence) return;
		if (worker) {
			const halted = new AbortController();
			const deliveryContext = withAbortSignal(
				AbortSignal.any([halted.signal, ...(ctx.abortSignal ? [ctx.abortSignal] : [])]),
				ctx,
			);
			const halt = () => halted.abort();
			void until(route.archived, Boolean, deliveryContext).then(halt, halt);
			void until(native.outcome, (state) => state.kind === "gone" || state.kind === "closed", deliveryContext).then(
				halt,
				halt,
			);
			const delivered = await worker.deliver(next, deliveryContext).finally(halt);
			ctx.abortSignal?.throwIfAborted();
			if (delivered === "paused") return;
			if (delivered === "gone") {
				if (route.state.value.kind === "live" && !route.archived.value && !things.restoring.value)
					store.loseOrigin(request);
				return;
			}
			// Both admissions and already placed entries are durable deduplication points. They are not the same status.
		}
		store.ack(next);
		store.sooner(request, Date.now());
	}
	async function tick() {
		timer = undefined;
		if (lifetime.signal.aborted || busy) return;
		busy = true;
		try {
			const at = Date.now();
			await Promise.all(
				store.due(at).map(async (request) => {
					try {
						store.defer(request, at + CHECK_MS);
						const context = withAbortSignal(
							AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
							BACKGROUND_CONTEXT,
						);
						await runtime.host.root((ctx) => reconcile(request, ctx), context);
					} catch {
						/* The row remains queued. Never log the native reply or remote payload. */
					}
				}),
			);
		} catch {
			// A failed local read leaves unprocessed rows on disk. Wait before trying the queue again.
			if (!lifetime.signal.aborted) timer = setTimeout(tick, CHECK_MS);
		} finally {
			busy = false;
			if (timer === undefined) wake();
		}
	}
	wake();
	return {
		wake,
		stop: () => {
			lifetime.abort();
			clearTimeout(timer);
		},
	};
}
