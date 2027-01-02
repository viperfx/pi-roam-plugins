// The v1 credentials document as the pilot stored it: passkeys without an RP ID. Writing through
// this definition creates a real old store for the upgrade test, without depending on Git history.
import {
	arr,
	bool,
	contribute,
	defineFacet,
	int,
	nul,
	obj,
	PersonId,
	SignInId,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { SignInProviders } from "@earendil-works/pi-roam/v1/server/sign-in";
import { messages } from "../../messages.ts";
import { turnstilePlugin } from "../../plugin.ts";
import { UpgradeProbe } from "./probe-contract.ts";

const DataV1 = turnstilePlugin.document("credentials", {
	version: 1,
	schema: obj({
		accounts: arr(
			obj({
				person: PersonId,
				subject: str(),
				label: str(),
				totp: union([obj({ revision: str(), secretToken: str(), step: int() }), nul()]),
				keys: arr(
					obj({
						id: str(),
						name: str(),
						publicKey: str(),
						counter: int(),
						createdAt: int(),
						lastUsedAt: union([int(), nul()]),
					}),
				),
			}),
		),
		issued: arr(obj({ person: PersonId, id: SignInId, factor: str(), at: int() })),
		paused: bool(),
		revision: int(),
	}),
	initial: () => ({ accounts: [], issued: [], paused: false, revision: 0 }),
	persist: true,
	checkpointWhen: () => true,
});

export default defineFacet((host) => {
	// Mirror the real server: the service contribution owns the document; the probe is served at
	// the top level and reads it once the contribution is live.
	type Handle = {
		value: Record<string, unknown>;
		change(edit: (draft: Record<string, unknown>) => void, ctx: unknown): Promise<unknown>;
	};
	let handle: Handle | undefined;
	contribute(host, turnstilePlugin.id("service"), (self) => {
		handle = self.document(DataV1) as unknown as Handle;
		self.contribute(SignInProviders, { name: "turnstile", title: messages.message("title"), routes: {} });
	});
	host.serve(UpgradeProbe, () => {
		if (!handle) throw new Error("Turnstile service is not ready");
		const data = handle;
		return {
			seed: async ({ value }, ctx) => {
				await data.change((draft) => Object.assign(draft, value), ctx);
				return true;
			},
			read: async () => data.value,
			touch: async () => data.value,
		};
	});
});
