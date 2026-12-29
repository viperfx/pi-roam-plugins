import { allow, bool, constant, plugin, type SessionId, type Static } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation, type Send } from "@earendil-works/pi-roam/v1/sessions";
import type { StandIn } from "../../test/component.ts";
import { standInValue } from "../../test/tree.ts";

const SendGrant = plugin("test.share").local("send-grant", { version: 1, params: {}, members: { allowed: bool() } });
export const sendGrant = (allowed: boolean) => standInValue(allowed);

/** No real worker or transcript. A test may refuse a call or hold it pending. */
export function sendStandIn(
	session: SessionId,
	onSend?: (message: Static<typeof Send>, conversation: ConversationKey) => void | Promise<void>,
	canSend: boolean | ReturnType<typeof sendGrant> = true,
): StandIn {
	return {
		session,
		serve: (host) => {
			if (typeof canSend !== "boolean") host.serve(SendGrant, (_params, self) => ({ allowed: canSend.watch(self) }));
			const admission = (on: boolean) => allow({ granted: on ? (["read", "send"] as const) : (["read"] as const) });
			host.serve(
				AgentConversation,
				({ conversation }) => ({
					view: () => constant(null),
					returned: () => constant([]),
					submit: async (args) => {
						await onSend?.(args, conversation);
						return null;
					},
					entries: async () => ({ items: [], more: false }),
					image: async () => new Uint8Array(),
					withdraw: async () => "gone" as const,
					take: async () => false,
					abort: async () => null,
					compact: async () => null,
					cancelCompaction: async () => null,
				}),
				{
					admit: (_params, _principal, self) =>
						typeof canSend === "boolean"
							? constant(admission(canSend))
							: self.derive([self.get(SendGrant, {}).allowed], ([allowed]) => admission(allowed)),
				},
			);
		},
	};
}
