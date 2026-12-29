// "Ask Pi" of the panel: a request put in the orchestrator's composer for the person to finish and send. The panel and
// the composer are drawn apart, so the text waits in a page slot that a part of the composer, which may insert, takes.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { slotOf, useHost, usePageSlot } from "@earendil-works/pi-roam/v1/web";
import { useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, useOpenConversation } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent } from "react";
import { projectsWeb } from "../../contract.web.ts";

/** The text on its way to a session's composer, by the session's id; empty: none. */
const Asked = projectsWeb.pageSlot<string>("asked", { initial: "" });

const MAIN = ["main"] as const;

/** Shows the orchestrator's conversation and puts a text in its composer; `undefined` where there is none to show. */
export function useAskPi(session: SessionId): ((text: string) => void) | undefined {
	const agent = useSessionAgent(session, MAIN);
	const main = agent.kind === "ready" ? agent.held.data.main : null;
	const show = useOpenConversation();
	const [, setAsked] = usePageSlot(Asked, session);
	if (main === null || show === undefined) return undefined;
	return (text) => {
		show(main);
		setAsked(text);
	};
}

/** The composer's part: takes what was asked, in the orchestrator's composer only. Draws nothing. */
export function TakeAsked({ where, insert, focus }: ComposerButtonProps) {
	const [asked] = usePageSlot(Asked, where.session ?? "");
	return where.session === undefined || where.conversation === undefined || asked === "" ? null : (
		<Take conversation={where.conversation} focus={focus} insert={insert} session={where.session} />
	);
}

function Take({
	session,
	conversation,
	insert,
	focus,
}: Pick<ComposerButtonProps, "insert" | "focus"> & {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const agent = useSessionAgent(session, MAIN);
	const slot = slotOf(useHost(), Asked, session);
	const mine = agent.kind === "ready" && agent.held.data.main === conversation;
	const take = useEffectEvent(() => {
		// Read now: another composer of the conversation may have taken it.
		const text = slot.read();
		if (text === "") return;
		slot.set("");
		insert(text);
		focus();
	});
	useEffect(() => {
		if (mine) take();
	}, [mine]);
	return null;
}
