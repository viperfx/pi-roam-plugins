import { Button } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, type SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { PageConnection, useHeld, useHost, useMe, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { SessionParts, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { SessionPlanV2, type StructuredSessionPlan } from "./contract.ts";
import { PlanPane } from "./contract.web.ts";
import { proposedOrder } from "./markdown.ts";
import { messages } from "./messages.ts";
import styles from "./plan.module.css";
import { type Proposal, proposalBasis } from "./result-subject.ts";

export type Offer = {
	readonly session: SessionId;
	readonly proposal: Proposal;
	readonly plan: StructuredSessionPlan;
	readonly person: string;
};
type Target = { session: string; conversation: ConversationKey; blocked: boolean };

// A card and the single Plan tab share the host's area ref. No URL, session broadcast or cross-window state.
// Opening a side tab can unmount the originating transcript. The area owns the short handoff,
// then the destination keeps its own admission live for the duration of the review.
function createSlot() {
	let snapshot: { target?: Target; offer?: Offer } = {};
	const listeners = new Set<() => void>();
	let timer: number | undefined;
	let connection: { detach(): void } | undefined;
	function close(offer: Offer) {
		if (snapshot.offer !== offer) return;
		window.clearTimeout(timer);
		connection?.detach();
		connection = undefined;
		publish(snapshot.target ? { target: snapshot.target } : {});
	}
	function publish(next: typeof snapshot) {
		snapshot = next;
		for (const listener of listeners) listener();
	}
	return {
		get: () => snapshot,
		subscribe(listener: () => void) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		register(target: Target) {
			publish({ ...snapshot, target });
			return () => {
				if (snapshot.target === target) publish(snapshot.offer ? { offer: snapshot.offer } : {});
			};
		},
		open(candidate: Offer, target: Target | undefined, host: ReturnType<typeof useHost>) {
			if (snapshot.offer || snapshot.target !== target || target?.blocked) return false;
			const offer = { ...candidate };
			// Cover even the gap between the card's unmount and the new tab's first render.
			const cancel = () => queueMicrotask(() => close(offer));
			const link = host.usableRegistry(PageConnection);
			if (link && link.value !== "connected") return false;
			connection = link?.observe(
				{
					advance(call) {
						if (call.kind !== "value" || call.value !== "connected") cancel();
					},
					end: cancel,
				},
				BACKGROUND_CONTEXT,
			);
			timer = window.setTimeout(() => close(offer), 5000);
			publish({ ...snapshot, offer });
			return true;
		},
		claim(offer: Offer) {
			if (timer === undefined || snapshot.offer !== offer || !snapshot.target || snapshot.target.blocked)
				return false;
			window.clearTimeout(timer);
			timer = undefined;
			return true;
		},
		close,
	};
}

const slots = new WeakMap<object, ReturnType<typeof createSlot>>();
function useSlot() {
	const area = useSessionTabs()?.area;
	const slot = useMemo(() => {
		if (!area) return createSlot();
		let entry = slots.get(area);
		if (!entry) {
			entry = createSlot();
			slots.set(area, entry);
		}
		return entry;
	}, [area]);
	return { area, slot, ...useSyncExternalStore(slot.subscribe, slot.get) };
}

function usePlanEnabled() {
	const parts = useRegistry(SessionParts);
	return parts?.some((part) => part.slot === "side" && part.part === PlanPane.part && part.opens === "menu");
}

function usePerson() {
	const me = useMe();
	const connection = useRegistry(PageConnection);
	return me?.kind === "person" && (connection === undefined || connection === "connected") ? me.person : undefined;
}

/** A refused or closed tab may never mount the checklist. Do not leave an offer for a later open. */
export function usePlanDestination(session: SessionId, conversation: ConversationKey, refused: boolean) {
	const { slot, offer } = useSlot();
	useLayoutEffect(() => {
		if (offer && (refused || offer.session !== session || offer.proposal.conversation !== conversation))
			slot.close(offer);
	}, [slot, offer, refused, session, conversation]);
	useLayoutEffect(
		() => () => {
			const pending = slot.get().offer;
			if (pending) slot.close(pending);
		},
		[slot],
	);
}

export function usePlanOffer(plan: StructuredSessionPlan, conversation: ConversationKey, blocked: boolean) {
	const { slot, area, offer } = useSlot();
	const person = usePerson();
	const { session } = plan;
	useLayoutEffect(() => {
		if (area) return slot.register({ session, conversation, blocked });
	}, [slot, area, session, conversation, blocked]);
	const enabled = usePlanEnabled();
	// The source verified the digest. Require that exact snapshot, person and origin here too,
	// without relying on the continued presence of the source card or its holds.
	const matches =
		offer &&
		enabled &&
		person === offer.person &&
		offer.proposal.conversation === conversation &&
		plan.adopted &&
		offer.session === session &&
		offer.plan.session === session &&
		offer.plan.revision === plan.revision &&
		offer.plan.markdown === plan.markdown;
	const origin = useHeld(AgentConversation, matches ? { session: offer.session, conversation } : undefined, []);
	const current = matches && origin.kind === "ready" && !!origin.held.can.read;
	useLayoutEffect(() => {
		if (offer && !current && (!matches || blocked || origin.kind !== "loading")) slot.close(offer);
	}, [slot, offer, current, matches, blocked, origin.kind]);
	return { offer: current ? offer : undefined, slot };
}

export function ProposalCard({ proposal: subject, session }: { proposal: Proposal; session: SessionId }) {
	// Transcript refreshes can reconstruct a settled call. Keep the checked operation independent of its object identity.
	const { basis, conversation, revision } = subject;
	const indices = subject.order.join(",");
	const proposal = useMemo(
		() => ({
			basis,
			conversation,
			revision,
			order: indices.split(",").map(Number),
		}),
		[basis, conversation, revision, indices],
	);
	const { t } = useMessages(messages);
	const { area, slot, target, offer } = useSlot();
	const person = usePerson();
	const side = useSessionSide();
	const tabs = useSessionTabs();
	const host = useHost();
	const enabled = usePlanEnabled();
	const hold = useHeld(SessionPlanV2, { session }, ["plan"] as const);
	const origin = useHeld(AgentConversation, { session, conversation: proposal.conversation }, []);
	const live = hold.kind === "ready" && hold.held.can.read && hold.held.can.send ? hold.held.data.plan : undefined;
	const plan =
		enabled &&
		person &&
		side &&
		area &&
		origin.kind === "ready" &&
		origin.held.can.read &&
		live?.adopted &&
		live.session === session &&
		live.revision === proposal.revision
			? live
			: undefined;
	const [verified, setVerified] = useState<Offer>();
	// Never rely on the revision alone: replacements, stale cards and copied subjects must not retarget a move.
	useLayoutEffect(() => {
		if (!plan || !person || !crypto.subtle || !proposedOrder(plan.markdown, proposal.order)) return;
		let disposed = false;
		const candidate = { proposal, session, plan, person };
		void proposalBasis(plan, conversation, proposal.order).then(
			(actual) => {
				if (!disposed && actual === basis) setVerified(candidate);
			},
			() => {},
		);
		return () => {
			disposed = true;
			setVerified(undefined);
		};
	}, [plan, person, proposal, basis, conversation, session]);

	if (!verified || verified.plan !== plan || verified.person !== person || verified.proposal !== proposal || !side)
		return null;
	const paneId = `side:${PlanPane.part}`;
	const existing = tabs?.views.some(({ pane }) => pane === paneId || pane.startsWith(`${paneId}/`));
	const blocked =
		!!offer ||
		(target ? target.blocked || target.session !== session || target.conversation !== conversation : existing);
	return (
		<div className={styles.proposal} data-plan-proposal="">
			<Button
				density="compact"
				hierarchy="secondary"
				disabled={blocked}
				onClick={() => {
					if (blocked || !slot.open(verified, target, host)) return;
					// Never pass a new route to an existing tab, even for an apparently clean editor.
					side.open(PlanPane, target ? undefined : conversation);
				}}
			>
				{t("reviewInPlan")}
			</Button>
			<span>
				{blocked && !offer
					? t("reviewUnavailable")
					: t("proposalSummary", proposal.revision, proposal.order.join(" → "))}
			</span>
		</div>
	);
}
