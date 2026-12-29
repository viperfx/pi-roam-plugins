import {
	bool,
	editor,
	type IdOf,
	int,
	method,
	nul,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { hydraPlugin } from "./plugin.ts";
export const LinkPath = oneOf("loading", "unavailable", "unpaired", "offline", "connecting", "direct", "relay");
export type LinkPath = Static<typeof LinkPath>;

const PairingOptions = obj({
	mode: str({ max: 12 }),
	rendezvous: bool(),
	relay: str({ max: 267 }),
	executionUser: opt(str({ max: 32 })),
});
export type PairingOptions = Static<typeof PairingOptions>;

export const Hydra = hydraPlugin.thing("machine", {
	implements: Machine,
	version: 2,
	make: { atLeast: editor, for: "people" },
	state: { paired: bool(), setupMode: str(), linkPath: LinkPath, pairingRevision: int() },
	methods: {
		invite: method(undefined, str()),
		revoke: method(int(), nul()),
		inviteWith: method(PairingOptions, str()),
		inviteRecord: method(PairingOptions, str()),
	},
	ticks: {
		pair: {
			label: messages.message("edit"),
			for: "people",
			gives: ["invite", "inviteWith", "inviteRecord", "revoke"],
			atLeast: editor,
		},
	},
});
export type HydraId = IdOf<typeof Hydra>;
