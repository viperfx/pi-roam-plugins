// The row under a side chat's answer: put it in the main chat's message box. Every other transcript keeps its built-in
// row.
import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ReplyIcon, useLinks, useMessages, useNarrowViewport } from "@earendil-works/pi-roam/v1/web";
import type { AnswerFootProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { createContext, type ReactNode, use } from "react";
import { messages } from "../messages.ts";
import type { ChatsHere } from "./chats-here.ts";
import { toChat } from "./mailbox.ts";
import styles from "./side.module.css";

interface Here {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly send: ChatsHere["send"];
}

/** The side chat around a transcript; none in every other one. */
export const SideChatContext = createContext<Here | undefined>(undefined);

/** The row under an answer, with a side chat's way out of it. */
export function AnswerFoot(props: AnswerFootProps): ReactNode {
	const here = use(SideChatContext);
	const { BuiltIn } = props;

	if (here !== undefined) {
		return <BuiltIn {...props} quoteButton={<Ways answer={props.answer} here={here} />} timeNode={null} />;
	}

	return <BuiltIn {...props} />;
}

function Ways({ answer, here }: { readonly answer: AnswerFootProps["answer"]; readonly here: Here }): ReactNode {
	const { t } = useMessages(messages);
	const links = useLinks();
	const narrow = useNarrowViewport();

	return (
		<Button
			className={styles["way"]}
			data-side-use=""
			density="compact"
			hierarchy="tertiary"
			iconStart={<ReplyIcon />}
			onClick={() => {
				toChat.give(here.session, { id: answer.key, markdown: answer.markdown });
				if (narrow) {
					links.open({ kind: "workspace", workspace: here.session });
				}
			}}
		>
			{t("useInChat")}
		</Button>
	);
}
