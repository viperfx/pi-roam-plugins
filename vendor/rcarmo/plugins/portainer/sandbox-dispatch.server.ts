import type { PortainerAuthConfig } from "./client.ts";
import { refused } from "./machine-policy.ts";

// Portainer cannot lock a route across requests. Reject an inspection that sat
// in the local queue too long, rather than holding the queue during remote I/O.
const FRESH_MS = 2000;

/** Guarded writes supply a beforeStart hook; reads pass through without another inspection. */
export function inspectBeforeMachineWrite(
	auth: PortainerAuthConfig,
	inspect: () => Promise<void>,
	authorize: () => Promise<void>,
	signal: AbortSignal,
	now = () => performance.now(),
): PortainerAuthConfig {
	const dispatch = auth.dispatch;
	return {
		...auth,
		dispatch: async (start, beforeStart) => {
			if (!beforeStart) return dispatch ? dispatch(start) : start();
			signal.throwIfAborted();
			await inspect();
			const checkedAt = now();
			const fresh = () => {
				signal.throwIfAborted();
				if (now() - checkedAt >= FRESH_MS)
					throw refused("the container inspection became stale while waiting to send; review again");
			};
			const approve = async () => {
				fresh();
				await authorize();
				fresh();
				await beforeStart();
			};
			const send = () => {
				fresh();
				return start();
			};
			if (dispatch) return dispatch(send, approve);
			await approve();
			return send();
		},
	};
}
