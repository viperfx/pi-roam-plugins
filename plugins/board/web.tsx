// Web facet for `viperfx.board`: a "Board" section under `Your preferences` with the owner-configurable settings the
// server declares and syncs (the `BoardPreference`), the Board side pane, and the optional coding-rail Board fold. Like
// `viperfx.dreamwiki`, the Preferences pane HOLDS `BoardService` as the machine owner for its lifetime — that activates
// server.ts's one-way preference -> store sync (it runs only while a person principal holds the service). `SyncStatus`
// reads the service's `status` to confirm the edits landed.

import { Button, Field, Input } from "@earendil-works/elanor-react";
import { BACKGROUND_CONTEXT, defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	type Hold,
	RowList,
	RowNote,
	SwitchRow,
	TaskAltIcon,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { preferenceSection, usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useState } from "react";
import { BoardPaneView } from "./board-pane.tsx";
import { type BoardConfig, BoardPreference, BoardService, type Status } from "./contract.ts";
import { BoardPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { boardPlugin } from "./plugin.ts";
import { BoardRailSection } from "./rail.tsx";

/** The service state is empty, so the hold follows no member — holding it is purely to activate the server's sync. */
const NO_READS = [] as const;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	preferenceSection(self, {
		name: "board",
		title: messages.message("sectionTitle"),
		icon: TaskAltIcon,
		component: BoardPreferenceSection,
	});
	self.contribute(SessionParts, [
		sidePart({
			token: BoardPane,
			title: messages.message("paneTitle"),
			icon: TaskAltIcon,
			component: BoardPaneView,
			placement: "beside",
			keepMounted: true,
		}),
	]);
	self.contribute(CodingRailSections, [
		{ slot: "body", part: boardPlugin.id("rail"), order: 26, component: BoardRailSection },
	]);
});

function BoardPreferenceSection() {
	const { t } = useMessages(messages);
	// Hold BoardService (owner-admitted) for the pane's lifetime: this activates the server's preference -> store sync.
	const hold = useHeld(BoardService, {}, NO_READS);
	return (
		<div data-board-settings="" style={{ display: "grid", gap: "var(--semantic-dimension-space-padding-medium)" }}>
			<RowNote>{t("sectionLead")}</RowNote>
			<SettingsForm />
			<SyncStatus hold={hold} />
		</div>
	);
}

function SettingsForm() {
	const { t } = useMessages(messages);
	const [config, setConfig] = usePreference(BoardPreference);
	const action = useAction();
	const save = (patch: Partial<BoardConfig>) => void action.run((ctx) => setConfig({ ...config, ...patch }, ctx));

	// Text fields keep a local draft and save together; the switches write immediately.
	const [fallbackDraft, setFallbackDraft] = useState<string | null>(null);
	const [callbackDraft, setCallbackDraft] = useState<string | null>(null);
	const [botDirDraft, setBotDirDraft] = useState<string | null>(null);
	const [catalogDraft, setCatalogDraft] = useState<string | null>(null);
	const [minCharsDraft, setMinCharsDraft] = useState<string | null>(null);
	const [staleHoursDraft, setStaleHoursDraft] = useState<string | null>(null);
	const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null);
	const fallbackValue = fallbackDraft ?? config.fallbackChannel;
	const callbackValue = callbackDraft ?? config.callbackBaseUrl;
	const botDirValue = botDirDraft ?? config.grokBotDir;
	const catalogValue = catalogDraft ?? config.catalogFile;
	const minCharsValue = minCharsDraft ?? String(config.minResultChars);
	const staleHoursValue = staleHoursDraft ?? String(config.staleHours);
	const timeoutValue = timeoutDraft ?? String(config.taskTimeoutMinutes);
	const dirty =
		(fallbackDraft !== null && fallbackDraft.trim() !== config.fallbackChannel) ||
		(callbackDraft !== null && callbackDraft.trim() !== config.callbackBaseUrl) ||
		(botDirDraft !== null && botDirDraft.trim() !== config.grokBotDir) ||
		(catalogDraft !== null && catalogDraft.trim() !== config.catalogFile) ||
		(minCharsDraft !== null &&
			Number.isFinite(Number(minCharsDraft)) &&
			Number(minCharsDraft) >= 0 &&
			Number(minCharsDraft) !== config.minResultChars) ||
		(staleHoursDraft !== null &&
			Number.isFinite(Number(staleHoursDraft)) &&
			Number(staleHoursDraft) >= 0 &&
			Number(staleHoursDraft) !== config.staleHours) ||
		(timeoutDraft !== null &&
			Number.isFinite(Number(timeoutDraft)) &&
			Number(timeoutDraft) >= 0 &&
			Number(timeoutDraft) !== config.taskTimeoutMinutes);

	const onSave = () => {
		const patch: Partial<BoardConfig> = {};
		if (fallbackDraft?.trim()) patch.fallbackChannel = fallbackDraft.trim();
		if (callbackDraft?.trim()) patch.callbackBaseUrl = callbackDraft.trim();
		if (botDirDraft !== null) patch.grokBotDir = botDirDraft.trim();
		if (catalogDraft !== null) patch.catalogFile = catalogDraft.trim();
		if (minCharsDraft !== null) {
			const n = Number(minCharsDraft);
			if (Number.isFinite(n) && n >= 0) patch.minResultChars = Math.floor(n);
		}
		if (staleHoursDraft !== null) {
			const n = Number(staleHoursDraft);
			if (Number.isFinite(n) && n >= 0) patch.staleHours = Math.floor(n);
		}
		if (timeoutDraft !== null) {
			const n = Number(timeoutDraft);
			if (Number.isFinite(n) && n >= 0) patch.taskTimeoutMinutes = Math.floor(n);
		}
		if (Object.keys(patch).length > 0) save(patch);
		setFallbackDraft(null);
		setCallbackDraft(null);
		setBotDirDraft(null);
		setCatalogDraft(null);
		setMinCharsDraft(null);
		setStaleHoursDraft(null);
		setTimeoutDraft(null);
	};

	return (
		<section data-board-form="">
			<RowList data={{ "data-board-rows": "" }}>
				<SwitchRow
					checked={config.enabled}
					data={{ "data-board-enabled": "" }}
					description={t("enableDescription")}
					disabled={action.pending}
					label={t("enableLabel")}
					onChange={(next) => save({ enabled: next })}
				/>
				<SwitchRow
					checked={config.wakeBots}
					data={{ "data-board-wake": "" }}
					description={t("wakeDescription")}
					disabled={action.pending}
					label={t("wakeLabel")}
					onChange={(next) => save({ wakeBots: next })}
				/>
				<SwitchRow
					checked={config.channelMode !== "flat"}
					data={{ "data-board-per-project": "" }}
					description={t("perProjectDescription")}
					disabled={action.pending}
					label={t("perProjectLabel")}
					onChange={(next) => save({ channelMode: next ? "project" : "flat" })}
				/>
				<SwitchRow
					checked={config.showRailFold}
					data={{ "data-board-rail-fold": "" }}
					description={t("railFoldDescription")}
					disabled={action.pending}
					label={t("railFoldLabel")}
					onChange={(next) => save({ showRailFold: next })}
				/>
				<SwitchRow
					checked={config.resultsAsDocuments}
					data={{ "data-board-results-docs": "" }}
					description={t("resultsAsDocumentsDescription")}
					disabled={action.pending}
					label={t("resultsAsDocumentsLabel")}
					onChange={(next) => save({ resultsAsDocuments: next })}
				/>
			</RowList>
			<form
				onSubmit={(e) => {
					e.preventDefault();
					if (dirty) onSave();
				}}
				style={{ display: "grid", gap: "var(--semantic-dimension-space-padding-small)" }}
			>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("fallbackChannelLabel")}</Field.Label>
					<Input data-board-fallback-channel="" onValueChange={setFallbackDraft} value={fallbackValue} />
					<Field.Description>{t("fallbackChannelDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("callbackBaseUrlLabel")}</Field.Label>
					<Input data-board-callback-url="" onValueChange={setCallbackDraft} type="url" value={callbackValue} />
					<Field.Description>{t("callbackBaseUrlDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("grokBotDirLabel")}</Field.Label>
					<Input data-board-bot-dir="" onValueChange={setBotDirDraft} value={botDirValue} />
					<Field.Description>{t("grokBotDirDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("catalogFileLabel")}</Field.Label>
					<Input data-board-catalog-file="" onValueChange={setCatalogDraft} value={catalogValue} />
					<Field.Description>{t("catalogFileDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending || !config.resultsAsDocuments}>
					<Field.Label>{t("minResultCharsLabel")}</Field.Label>
					<Input
						data-board-min-result-chars=""
						inputMode="numeric"
						onValueChange={setMinCharsDraft}
						value={minCharsValue}
					/>
					<Field.Description>{t("minResultCharsDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("staleHoursLabel")}</Field.Label>
					<Input
						data-board-stale-hours=""
						inputMode="numeric"
						onValueChange={setStaleHoursDraft}
						value={staleHoursValue}
					/>
					<Field.Description>{t("staleHoursDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("taskTimeoutLabel")}</Field.Label>
					<Input
						data-board-task-timeout=""
						inputMode="numeric"
						onValueChange={setTimeoutDraft}
						value={timeoutValue}
					/>
					<Field.Description>{t("taskTimeoutDescription")}</Field.Description>
				</Field.Root>
				{dirty ? (
					<div>
						<Button density="compact" disabled={action.pending} hierarchy="secondary" type="submit">
							{t("saveButton")}
						</Button>
					</div>
				) : null}
			</form>
			<ErrorLine text={action.error} />
		</section>
	);
}

/** Reads the held service's `status` to show what the store now holds. */
function SyncStatus({ hold }: { readonly hold: Hold<typeof BoardService, typeof NO_READS> }) {
	const { t } = useMessages(messages);
	const [config] = usePreference(BoardPreference);
	const [status, setStatus] = useState<Status | null>(null);
	const [error, setError] = useState<string | undefined>(undefined);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	const prefKey = JSON.stringify(config);

	useEffect(() => {
		if (!client) return;
		void prefKey;
		let cancelled = false;
		setError(undefined);
		void client
			.status({}, BACKGROUND_CONTEXT)
			.then((next) => {
				if (!cancelled) setStatus(next);
			})
			.catch((err: unknown) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			});
		return () => {
			cancelled = true;
		};
	}, [client, prefKey]);

	if (hold.kind === "unavailable")
		return <RowNote data-board-sync="unavailable">{hold.why ?? t("syncOwnerOnly")}</RowNote>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (error !== undefined) return <ErrorLine text={error} />;
	if (status === null) return <RowNote data-board-sync="loading">{t("syncLoading")}</RowNote>;
	return (
		<RowNote data-board-sync="ready">
			{t(
				"syncSummary",
				status.enabled ? t("syncEnabledOn") : t("syncEnabledOff"),
				String(status.tracked),
				String(status.delivered),
				String(status.documents),
			)}
		</RowNote>
	);
}
