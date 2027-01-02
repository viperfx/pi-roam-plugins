// The words of a guide bar, without React: pure, so a node test can read them.
import type { GuideActor, GuideState } from "./guided.ts";

/** Translated text. The caller supplies every word, including the names of the actors in sentences. */
export interface GuideLabels {
	/** The accessible name of the group. */
	readonly region: string;
	readonly offer: (actor: GuideActor, label: string | undefined) => string;
	/** An offer that was not followed because a field is being edited. */
	readonly offerEditing: (actor: GuideActor, label: string | undefined) => string;
	readonly following: (actor: GuideActor) => string;
	readonly moved: (actor: GuideActor) => string;
	readonly invalid: string;
	readonly returned: string;
	readonly unavailable: string;
	readonly show: string;
	readonly dismiss: string;
	readonly follow: (actor: GuideActor) => string;
	readonly stopFollowing: string;
	readonly back: string;
}

/** What the status line says, if anything. */
export function sentence(state: GuideState<unknown>, labels: GuideLabels): string {
	const { offer, following, back, status } = state;
	if (offer !== undefined) {
		const say = offer.reason === "editing" ? labels.offerEditing : labels.offer;
		return say(offer.guide.by, offer.guide.label);
	}
	if (following !== undefined) {
		return labels.following(following);
	}
	if (status?.kind === "invalid") {
		return labels.invalid;
	}
	if (status?.kind === "unavailable") {
		return labels.unavailable;
	}
	if (status?.kind === "returned") {
		return labels.returned;
	}
	return back === undefined ? "" : labels.moved(back.by);
}
