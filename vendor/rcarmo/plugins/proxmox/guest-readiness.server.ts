import { type Context, invalid, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import type { SavedConnectionDispatch } from "../../shared/saved-connection/guard.server.ts";
import type { ProxmoxAuthConfig } from "./client.ts";
import { type GuestMachineSelection, messages } from "./contract.ts";
import { readGuestRegistration } from "./machine-links.server.ts";

const AUTHORITY_TIMEOUT_MS = 5_000;
const REGISTRATION_REFUSALS = {
	machineLinkUnavailable: "guestReadinessUnavailable",
	machineLinkGuestChanged: "guestReadinessChanged",
	machineLinkIdentityMissing: "guestReadinessMissing",
} as const;

function refused(key: "guestReadinessUnavailable" | "guestReadinessChanged" | "guestReadinessMissing") {
	return invalid("args", `Proxmox: ${key}`, { message: messages.message(key) });
}

export async function checkGuestReadinessAuthority<T>(context: Context, check: (context: Context) => Promise<T>) {
	const deadline = AbortSignal.timeout(AUTHORITY_TIMEOUT_MS);
	const bounded = withAbortSignal(deadline, context);
	try {
		const answer = await untilAborted(bounded.abortSignal, () => check(bounded));
		bounded.abortSignal?.throwIfAborted();
		return answer;
	} catch (error) {
		context.abortSignal?.throwIfAborted();
		if (deadline.aborted) throw refused("guestReadinessUnavailable");
		throw error;
	}
}

class ApprovalRefusal extends Error {}

export async function readGuestReadinessRegistration(
	auth: ProxmoxAuthConfig,
	dispatch: SavedConnectionDispatch,
	guest: GuestMachineSelection,
	signal: AbortSignal,
	approve: () => Promise<string>,
) {
	let clusterName = "";
	const registration = await readGuestRegistration(
		{
			...auth,
			dispatch: (start) =>
				dispatch(start, async () => {
					try {
						clusterName = await approve();
					} catch (cause) {
						throw new ApprovalRefusal(undefined, { cause });
					}
				}),
		},
		guest,
		signal,
		(key, cause) => {
			// The inventory reader hides transport errors. Keep the localized live approval refusal instead.
			if (cause instanceof ApprovalRefusal) throw cause.cause;
			return refused(REGISTRATION_REFUSALS[key]);
		},
	);
	return { clusterName, ...registration };
}
