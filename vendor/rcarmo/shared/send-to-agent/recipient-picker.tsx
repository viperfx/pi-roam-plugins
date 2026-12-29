import { PI_WORKSPACE, type RolePlaceRow, sessionOf, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ErrorLine, RowNote, SearchField, useRolePlaces } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation, usePaneConversations } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useState } from "react";
import { LoadingStatus } from "../loading-status/loading-status.tsx";
import { TargetPicker } from "../target-picker/target-picker.tsx";
import type { recipientLabels } from "./messages.ts";
import type { ChooseSendRecipient } from "./send-to-agent.tsx";

type Translate = (key: keyof typeof recipientLabels) => string;
type Props = { t: Translate; review: Parameters<ChooseSendRecipient>[0] };
const labelOf = (row: RolePlaceRow) =>
	row.path
		.slice(1)
		.map((part) => part.name)
		.join(" / ") || row.name;

/** Only mounted in an open, detached share; never derives a destination from the source or browser. */
export function RecipientPicker({ t, review }: Props) {
	const places = useRolePlaces(PI_WORKSPACE, {});
	const [selected, select] = useState<WorkspaceId | null>(null);
	const [search, setSearch] = useState("");
	if (places.kind === "loading") return <LoadingStatus label={t("paneSendLoadingRecipients")} />;
	if (places.kind === "failed") return <ErrorLine text={places.error} />;
	if (places.kind === "unavailable") return <RowNote>{t("paneSendSessionsUnavailable")}</RowNote>;
	const sessions = places.rows
		.filter((row) => row.kind === SessionWorkspace.name)
		.map((row) => ({ value: row.workspace, label: labelOf(row) }))
		.sort((a, b) => a.label.localeCompare(b.label));
	const counts = new Map<string, number>();
	for (const row of sessions) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
	for (const row of sessions) if (counts.get(row.label)! > 1) row.label += ` · ${row.value.slice(-8)}`;
	const session = sessions.find((row) => row.value === selected);
	if (!session && selected !== null) select(null);
	if (!sessions.length) return <RowNote>{t("paneSendNoSessions")}</RowNote>;
	const matching = sessions.filter(
		(row) => row === session || row.label.toLowerCase().includes(search.trim().toLowerCase()),
	);
	const chooseSession = (
		<>
			<strong>{t("paneSendRecipient")}</strong>
			{(sessions.length > 10 || search !== "") && (
				<SearchField
					placeholder={t("paneSendSearchSessions")}
					clearLabel={t("paneSendClearSearch")}
					autoFocus={false}
					value={search}
					onChange={setSearch}
				/>
			)}
			{matching.length ? (
				<TargetPicker
					items={matching}
					label={t("paneSendSession")}
					placeholder={t("paneSendPickSession")}
					value={session?.value ?? null}
					onChange={select}
				/>
			) : (
				<RowNote>{t("paneSendNoSessionMatches")}</RowNote>
			)}
		</>
	);
	return session ? (
		<Conversations
			key={session.value}
			workspace={session.value}
			name={session.label}
			t={t}
			review={review}
			chooseSession={chooseSession}
		/>
	) : (
		chooseSession
	);
}

function Conversations({
	workspace,
	name,
	t,
	review,
	chooseSession,
}: Props & { workspace: WorkspaceId; name: string; chooseSession: ReactNode }) {
	const session = sessionOf(workspace);
	const main = useMainConversation(session);
	const panes = usePaneConversations(session);
	const [selected, select] = useState<ConversationKey | null>(null);
	if (main.kind === "loading" || panes.kind === "loading")
		return (
			<>
				{chooseSession}
				<LoadingStatus label={t("paneSendLoadingRecipients")} />
			</>
		);
	if (main.kind !== "ready")
		return (
			<>
				{chooseSession}
				<RowNote>{t("paneSendConversationsUnavailable")}</RowNote>
			</>
		);
	// Listing subagents can require more access than sending to the main conversation.
	const items = (
		panes.kind === "ready" ? panes.conversations : [{ kind: "main" as const, conversation: main.main }]
	).map((row) => ({
		value: row.conversation,
		label: row.kind === "main" ? t("paneSendMainConversation") : `${t("paneSendSubagent")}: ${row.name}`,
	}));
	const counts = new Map<string, number>();
	for (const row of items) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
	for (const row of items) if (counts.get(row.label)! > 1) row.label += ` · ${row.value}`;
	const conversation = items.find((row) => row.value === selected);
	if (!conversation && selected !== null) select(null);
	return conversation ? (
		review({
			target: { session, conversation: conversation.value },
			label: `${name} · ${conversation.label}`,
			change: () => select(null),
			changeLabel: t("paneSendChangeRecipient"),
			loading: <LoadingStatus label={t("paneSendLoadingRecipients")} />,
			unavailableLabel: t("paneSendRecipientUnavailable"),
		})
	) : (
		<>
			{chooseSession}
			<TargetPicker
				items={items}
				label={t("paneSendConversation")}
				placeholder={t("paneSendPickConversation")}
				value={null}
				onChange={select}
			/>
		</>
	);
}
