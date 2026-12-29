import type { ReactNode } from "react";
import type { recipientLabels, sendLabels } from "../send-to-agent/messages.ts";
import { RecipientPicker } from "../send-to-agent/recipient-picker.tsx";
import { type SendTarget, SendToChosenAgent, usePaneSend } from "../send-to-agent/send-to-agent.tsx";

export type ResourceReference = (item: string) => ReactNode;

/** Keep the anonymous summary separate. Only a card action includes an inventory identity. */
export function useDashboardSend({
	target,
	t,
	source,
	scope,
	summary,
	available,
}: {
	target: SendTarget | undefined;
	t: ((key: keyof (typeof sendLabels & typeof recipientLabels)) => string) &
		((key: "sendReferenceLabel", item: string) => string);
	source: string;
	scope: string;
	summary: string | null;
	available: boolean;
}) {
	const direct = usePaneSend(target);
	const send: typeof direct = (props) =>
		target ? (
			direct(props)
		) : (
			<SendToChosenAgent {...props} chooseRecipient={(review) => <RecipientPicker t={t} review={review} />} />
		);
	const common = { compact: true, source, t };
	const reference: ResourceReference = (item) =>
		send({
			...common,
			triggerLabel: t("sendReferenceLabel", item),
			context: `${scope}\n${item}`,
			disabled: !available,
		});
	return {
		summaryButton: send({ ...common, context: summary ?? "", disabled: !summary }),
		reference,
	};
}
