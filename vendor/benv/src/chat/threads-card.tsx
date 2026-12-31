// The threads one line of the conversation stands for, as its card lists them: each by its name now, its state and its
// line, in the order they were given work, so that none moves under the pointer.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useFailureWords } from "@earendil-works/pi-roam/v1/web/sessions";
import { messages } from "../../messages.ts";
import { type Thread, threadIn } from "../shared/threads.ts";
import { useStand } from "../shared/use-quiet.ts";
import type { NamedThread } from "./thread-calls.ts";
import { GroupMark, useThreadSource } from "./thread-card.tsx";
import styles from "./thread-lines.module.css";

type OnOpen = ((conversation: ConversationKey) => void) | undefined;

export function ThreadsCard({
	session,
	threads,
	onOpen,
}: {
	readonly session: SessionId;
	readonly threads: readonly NamedThread[];
	/** Left out where a thread can't be opened. */
	readonly onOpen: OnOpen;
}) {
	const read = useThreadSource(session);
	if ("instead" in read) return read.instead;
	return (
		<ul className={styles.list}>
			{threads.map(({ name, conversation }) => {
				const thread = conversation === undefined ? undefined : threadIn(read.source, conversation);
				return (
					<li key={name}>
						{thread === undefined ? <Gone name={name} /> : <Row onOpen={onOpen} thread={thread} />}
					</li>
				);
			})}
		</ul>
	);
}

function Row({ thread, onOpen }: { readonly thread: Thread; readonly onOpen: OnOpen }) {
	const { stand } = useStand();
	const { conversation, name, group, plan, line, reason } = thread;
	const failure = useFailureWords(reason === undefined ? undefined : { reason });
	const says = (group === "failed" ? failure : undefined) ?? line ?? plan?.steps[plan.done];
	return (
		<button
			className={styles.item}
			data-projects-stand={group}
			data-projects-threads-item={conversation}
			disabled={onOpen === undefined}
			onClick={() => onOpen?.(conversation)}
			type="button"
		>
			<GroupMark group={group} />
			<span className={styles.itemName}>{name}</span>
			<span className={styles.itemStand}>{stand(thread)}</span>
			{says === undefined ? null : <span className={styles.itemSays}>{says}</span>}
		</button>
	);
}

/** A thread the session doesn't have, or not by the only thing known of it, its name then. */
function Gone({ name }: { readonly name: string }) {
	const { t } = useMessages(messages);
	return (
		<span className={styles.item} data-projects-stand="gone">
			<span />
			<span className={styles.itemName}>{name}</span>
			<span className={styles.itemStand}>{t("threadGone")}</span>
		</span>
	);
}
