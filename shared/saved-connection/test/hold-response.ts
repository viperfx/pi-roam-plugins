import type { ServerResponse } from "node:http";
import { untilAborted } from "../../outbound-http/lifetime.server.ts";

/** Hold one loopback fixture response open until its transport closes the connection. */
export function heldResponseFixture() {
	let next: { started: PromiseWithResolvers<void>; closedWithoutReply: PromiseWithResolvers<boolean> } | undefined;
	return {
		holdNext() {
			if (next) throw new Error("A fixture response is already waiting to be held");
			const started = Promise.withResolvers<void>();
			const closedWithoutReply = Promise.withResolvers<boolean>();
			next = { started, closedWithoutReply };
			return {
				started: () => untilAborted(AbortSignal.timeout(10_000), () => started.promise),
				closedWithoutReply: () => untilAborted(AbortSignal.timeout(10_000), () => closedWithoutReply.promise),
			};
		},
		hold(response: ServerResponse) {
			if (!next) return false;
			const held = next;
			next = undefined;
			response.once("close", () => held.closedWithoutReply.resolve(!response.writableEnded));
			held.started.resolve();
			return true;
		},
	};
}
