// The current credentials document (state.ts) behind the same probe, so the upgrade test can read
// what the new code makes of an old store and commit through the real save path.
import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { SignInProviders } from "@earendil-works/pi-roam/v1/server/sign-in";
import { messages } from "../../messages.ts";
import { turnstilePlugin } from "../../plugin.ts";
import { applySavedState, Data, type State } from "../../state.ts";
import { UpgradeProbe } from "./probe-contract.ts";

export default defineFacet((host) => {
	// Mirror the real server: the service contribution owns the document; the probe is served at
	// the top level and reads it once the contribution is live.
	type Handle = {
		value: State;
		change(edit: (draft: State) => void, ctx: unknown): Promise<unknown>;
	};
	let handle: Handle | undefined;
	contribute(host, turnstilePlugin.id("service"), (self) => {
		handle = self.document(Data) as unknown as Handle;
		self.contribute(SignInProviders, { name: "turnstile", title: messages.message("title"), routes: {} });
	});
	host.serve(UpgradeProbe, () => {
		if (!handle) throw new Error("Turnstile service is not ready");
		const data = handle;
		return {
			seed: async () => false,
			read: async () => data.value,
			touch: async (_args, ctx) => {
				const state = data.value;
				await data.change((draft) => applySavedState(draft, { ...state, paused: !state.paused }), ctx);
				return data.value;
			},
		};
	});
});
