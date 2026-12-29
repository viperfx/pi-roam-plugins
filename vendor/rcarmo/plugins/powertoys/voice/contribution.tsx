import { contribute, type FacetHost, type FacetSelf, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { pageHold, useHeld, useMe } from "@earendil-works/pi-roam/v1/web";
import { type ComposerPart, ComposerParts } from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect } from "react";
import { VoiceDictationPreference } from "../contract.ts";
import { powertoysPlugin } from "../plugin.ts";
import { DictationButton } from "./dictation-button.tsx";

const CURRENT = ["current"] as const;
const NO_PARTS: readonly ComposerPart[] = [];
const DICTATION: readonly ComposerPart[] = [
	{ slot: "controls", part: powertoysPlugin.id("dictate"), component: DictationButton },
];

export function contributeDictation(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	let setParts: ((parts: readonly ComposerPart[]) => void) | undefined;
	contribute(host, powertoysPlugin.id("composer-parts"), (source) => {
		const parts = source.writable(NO_PARTS);
		setParts = (value) => parts.set(value);
		source.contribute(ComposerParts, parts);
	});

	function HoldPreference() {
		const preference = useHeld(MyPreferences, { key: VoiceDictationPreference.name }, CURRENT);
		const enabled =
			preference.kind === "ready" && readPreferenceValue(VoiceDictationPreference, preference.held.data.current);
		useLayoutEffect(() => {
			if (!enabled) return;
			// The host allocates inline and More slots from the registry, not the rendered buttons.
			setParts?.(DICTATION);
			return () => setParts?.(NO_PARTS);
		}, [enabled]);
		return null;
	}

	pageHold(self, function SignedInDictationHold() {
		const me = useMe();
		return me?.kind === "person" ? <HoldPreference key={me.person} /> : null;
	});
}
