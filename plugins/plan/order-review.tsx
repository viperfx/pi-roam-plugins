import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { DecisionForm } from "../../shared/decision-form/decision-form.tsx";
import { EMPTY_REPLY } from "../../shared/decision-form/decisions.ts";
import { keepDraft } from "../../shared/draft-keys/draft-keys.ts";
import type { OrderChange } from "./markdown.ts";
import { messages } from "./messages.ts";
import styles from "./plan.module.css";

export function OrderReview({
	order,
	agent,
	revision,
	onClose,
	onApply,
}: {
	readonly order: OrderChange;
	readonly agent: boolean;
	readonly revision: number;
	readonly onClose: () => void;
	readonly onApply: (choice: "draft" | "saved") => void;
}) {
	const { t } = useMessages(messages);
	const [reply, setReply] = useState(EMPTY_REPLY);
	const draft = t(agent ? "agentOrder" : "draftOrder");
	const saved = t("savedOrder");
	const list = (label: string, lines: readonly string[]) => (
		<div>
			<strong>{label}</strong>
			<ol aria-label={label} start={order.first}>
				{lines.map((line) => (
					<li key={line}>{line.slice(2)}</li>
				))}
			</ol>
		</div>
	);

	return (
		<section
			aria-label={t("reviewOrder")}
			className={styles.review}
			onKeyDownCapture={(event) => {
				if (event.key === "Escape" && !keepDraft(event.nativeEvent)) {
					event.preventDefault();
					event.stopPropagation();
					onClose();
				}
			}}
		>
			{!agent ? (
				<div className={styles.orders}>
					{list(t("currentOrder", revision), order.current)}
					{list(t("proposedOrder"), order.proposed)}
				</div>
			) : null}
			<DecisionForm
				autoFocus
				choicesOnly
				{...(agent
					? {
							choiceMarkdown: (_id: string, choice: string) => ({
								title: `**${choice}**`,
								lines: (choice === draft ? order.proposed : order.current).map(
									(line, i) => `${order.first + i}\\. ${line.slice(2)}`,
								),
							}),
							explanation: t("currentOrder", revision),
						}
					: {})}
				mode="compact"
				decision={{
					about: t("reviewOrder"),
					questions: [
						{ id: "order", question: t("orderQuestion"), because: t("orderHint"), choices: [draft, saved] },
					],
				}}
				labels={{
					many: t("questions"),
					pickSeveral: t("pickSeveral"),
					yourWords: t("yourWords"),
					wordsFor: (question) => t("wordsFor", question),
					answerPlaceholder: t("answerPlaceholder"),
					orWordsPlaceholder: t("orWordsPlaceholder"),
					toAll: t("toAll"),
					toAllPlaceholder: t("toAllPlaceholder"),
					suggested: t("suggested"),
					send: () => t("useInDraft"),
					allAsSuggested: t("allAsSuggested"),
					restAsSuggested: t("restAsSuggested"),
					defer: t("closeReview"),
					deferHint: t("closeReviewHint"),
					decline: t("decline"),
					declineHint: t("declineHint"),
					issue: () => t("chooseOrder"),
					readOnly: t("readOnlyNotice"),
					replied: t("replied"),
					settled: () => t("settled"),
					stale: t("stale"),
				}}
				status={{ kind: "open" }}
				reply={reply}
				onReply={setReply}
				onDefer={onClose}
				onSubmit={({ each }) => {
					const choice = each.order?.picks[0];
					if (choice === draft) onApply("draft");
					else if (choice === saved) onApply("saved");
				}}
			/>
		</section>
	);
}
