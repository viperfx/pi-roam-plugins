// Web facet for `viperfx.board`: a dedicated "Board" section under `Your preferences` with the owner-configurable
// settings the server declares and syncs (the `BoardPreference`): the enable switch and the board URL / channel /
// profile prefix / optional owner-token path. Like `viperfx.dreamwiki`, the pane HOLDS `BoardService` as the machine
// owner for its lifetime — that activates server.ts's one-way preference -> store sync (it runs only while a person
// principal holds the service). `SyncStatus` reads the service's `status` to confirm the edits landed and surface the
// deliver-back loop's health.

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
	// The Board pane: a session-scoped side entry showing this session's project's live board (read-only, reactively
	// pushed by the server). Added from a session area's "+" menu, like the built-in Terminals / Files / Changes panes.
	self.contribute(SessionParts, [
		sidePart({
			token: BoardPane,
			title: messages.message("paneTitle"),
			icon: TaskAltIcon,
			component: BoardPaneView,
			// Delegation happens beside the transcript; the board sits there too, the transcript keeping most height.
			placement: "beside",
			// Re-mounting re-reads the board and drops the last snapshot; keep it mounted while another view shows.
			keepMounted: true,
		}),
	]);
	// The optional coding-rail Board fold: a quiet row with this project's open-task count, below Pinned / Projects and
	// around the Repositories section (order 25). It renders itself to nothing unless the rail root is a project, the
	// board is on, and the owner left `showRailFold` on — so contributing it unconditionally is safe and cheap.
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
	const [urlDraft, setUrlDraft] = useState<string | null>(null);
	const [channelDraft, setChannelDraft] = useState<string | null>(null);
	const [profileDraft, setProfileDraft] = useState<string | null>(null);
	const [tokenDraft, setTokenDraft] = useState<string | null>(null);
	const [botDirDraft, setBotDirDraft] = useState<string | null>(null);
	const [catalogDraft, setCatalogDraft] = useState<string | null>(null);
	const [fallbackDraft, setFallbackDraft] = useState<string | null>(null);
	const [minCharsDraft, setMinCharsDraft] = useState<string | null>(null);
	const [webUrlDraft, setWebUrlDraft] = useState<string | null>(null);
	const urlValue = urlDraft ?? config.boardUrl;
	const channelValue = channelDraft ?? config.channel;
	const fallbackValue = fallbackDraft ?? config.fallbackChannel;
	const profileValue = profileDraft ?? config.profilePrefix;
	const tokenValue = tokenDraft ?? config.tokenFilePath;
	const botDirValue = botDirDraft ?? config.grokBotDir;
	const catalogValue = catalogDraft ?? config.catalogFile;
	const minCharsValue = minCharsDraft ?? String(config.minResultChars);
	const webUrlValue = webUrlDraft ?? config.boardWebUrl;
	const dirty =
		(urlDraft !== null && urlDraft.trim() !== config.boardUrl) ||
		(channelDraft !== null && channelDraft.trim() !== config.channel) ||
		(profileDraft !== null && profileDraft.trim() !== config.profilePrefix) ||
		(tokenDraft !== null && tokenDraft.trim() !== config.tokenFilePath) ||
		(botDirDraft !== null && botDirDraft.trim() !== config.grokBotDir) ||
		(catalogDraft !== null && catalogDraft.trim() !== config.catalogFile) ||
		(fallbackDraft !== null && fallbackDraft.trim() !== config.fallbackChannel) ||
		(webUrlDraft !== null && webUrlDraft.trim() !== config.boardWebUrl) ||
		(minCharsDraft !== null &&
			Number.isFinite(Number(minCharsDraft)) &&
			Number(minCharsDraft) >= 0 &&
			Number(minCharsDraft) !== config.minResultChars);

	const onSave = () => {
		const patch: Partial<BoardConfig> = {};
		if (urlDraft?.trim()) patch.boardUrl = urlDraft.trim();
		if (channelDraft?.trim()) patch.channel = channelDraft.trim();
		if (profileDraft?.trim()) patch.profilePrefix = profileDraft.trim();
		if (tokenDraft !== null) patch.tokenFilePath = tokenDraft.trim();
		if (botDirDraft !== null) patch.grokBotDir = botDirDraft.trim();
		if (catalogDraft !== null) patch.catalogFile = catalogDraft.trim();
		if (fallbackDraft?.trim()) patch.fallbackChannel = fallbackDraft.trim();
		if (webUrlDraft?.trim()) patch.boardWebUrl = webUrlDraft.trim();
		if (minCharsDraft !== null) {
			const n = Number(minCharsDraft);
			if (Number.isFinite(n) && n >= 0) patch.minResultChars = Math.floor(n);
		}
		if (Object.keys(patch).length > 0) save(patch);
		setUrlDraft(null);
		setChannelDraft(null);
		setProfileDraft(null);
		setTokenDraft(null);
		setBotDirDraft(null);
		setCatalogDraft(null);
		setFallbackDraft(null);
		setMinCharsDraft(null);
		setWebUrlDraft(null);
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
				<SwitchRow
					checked={config.nativeCallback}
					data={{ "data-board-native-callback": "" }}
					description={t("nativeCallbackDescription")}
					disabled={action.pending}
					label={t("nativeCallbackLabel")}
					onChange={(next) => save({ nativeCallback: next })}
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
					<Field.Label>{t("urlLabel")}</Field.Label>
					<Input data-board-url="" onValueChange={setUrlDraft} type="url" value={urlValue} />
					<Field.Description>{t("urlDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("channelLabel")}</Field.Label>
					<Input data-board-channel="" onValueChange={setChannelDraft} value={channelValue} />
					<Field.Description>{t("channelDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("fallbackChannelLabel")}</Field.Label>
					<Input data-board-fallback-channel="" onValueChange={setFallbackDraft} value={fallbackValue} />
					<Field.Description>{t("fallbackChannelDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("profileLabel")}</Field.Label>
					<Input data-board-profile="" onValueChange={setProfileDraft} value={profileValue} />
					<Field.Description>{t("profileDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("tokenPathLabel")}</Field.Label>
					<Input data-board-token-path="" onValueChange={setTokenDraft} value={tokenValue} />
					<Field.Description>{t("tokenPathDescription")}</Field.Description>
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
				<Field.Root disabled={action.pending || !config.resultsAsDocuments}>
					<Field.Label>{t("boardWebUrlLabel")}</Field.Label>
					<Input data-board-web-url="" onValueChange={setWebUrlDraft} type="url" value={webUrlValue} />
					<Field.Description>{t("boardWebUrlDescription")}</Field.Description>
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

/** Reads the held service's `status` to show what the store now holds and the deliver-back loop's health. */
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
			{status.lastError ? ` ${t("syncError", status.lastError)}` : ""}
		</RowNote>
	);
}
