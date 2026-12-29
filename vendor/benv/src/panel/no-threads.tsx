// The panel before its first thread: what will show here, in small pictures and one sentence.

import { Text } from "@earendil-works/elanor-react";
import {
	CallSplitIcon,
	ChatBubbleIcon,
	CheckIcon,
	ImageIcon,
	InfoIcon,
	PersonIcon,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { messages } from "../../messages.ts";
import styles from "../shared/projects.module.css";

export function NoThreads() {
	const { t } = useMessages(messages);
	return (
		<div className={styles.noThreads} data-projects-no-threads="">
			<div aria-hidden className={styles.tiles}>
				<span className={styles.tile} data-tile="done">
					<ChatBubbleIcon />
					<CheckIcon />
				</span>
				<span className={styles.tile} data-tile="needs">
					<PersonIcon />
					<InfoIcon />
				</span>
				<span className={styles.tile} data-tile="made">
					<CallSplitIcon />
					<ImageIcon />
				</span>
			</div>
			<Text>{t("noThreads")}</Text>
		</div>
	);
}
