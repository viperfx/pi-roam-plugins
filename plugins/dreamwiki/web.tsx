// Web facet for `viperfx.dreamwiki`: a dedicated "Dream Wiki" section under `Your preferences`
// (`?modal=pi.chrome.me/dream-wiki`) with the two owner-configurable controls the server already declares and syncs:
//
//   1. Journal synthesis — an on/off switch, a model picker (writes the `SynthPreference`'s `model`, a `ModelChoice`,
//      guiding to Claude Haiku 4.5), and the editable consolidation prompt.
//   2. Wiki target session — a choice among the owner's sessions (writes `TargetSessionPreference`, a `SessionId`),
//      so the owner picks the "Memory" session by name rather than by id.
//
// Each control reads/writes its owner preference through `usePreference`. For those edits to reach the server store,
// the pane MUST hold `DreamwikiService` as the machine owner: server.ts subscribes to the owner's
// `SynthPreference`/`TargetSessionPreference` and persists each value into the `SignalStore` *only while a person
// principal holds the service* (the nightly job and "consolidate now" run principal-less and cannot trigger it). With
// no holder the subscriptions never run and the store stays unconfigured (`synthModelId`/`targetSession` null) no
// matter what the owner edits. `DreamWikiPreferenceSection` therefore holds the service for its lifetime, mirroring
// `rcarmo.dream`'s `DreamSettingsPanel`, which holds `DreamService` for the same pref->store sync. `SyncStatus` reads
// the service's `status` to surface what the store now holds, confirming the edits landed.

import { Button, Field, Input, TextArea } from "@earendil-works/elanor-react";
import {
	BACKGROUND_CONTEXT,
	defineFacet,
	PI_WORKSPACE,
	RolePlaces,
	type SessionId,
	Translations,
} from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ErrorLine,
	type Hold,
	NeurologyIcon,
	RowList,
	RowNote,
	SwitchRow,
	useAction,
	useHeld,
	useMessages,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import {
	type ChoiceOption,
	PreferenceChoice,
	preferenceSection,
	usePreference,
} from "@earendil-works/pi-roam/v1/web/preferences";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { useEffect, useMemo, useState } from "react";
import {
	DEFAULT_SYNTH_PROMPT,
	DreamwikiService,
	type RecallBudget,
	type RecallConfig,
	RecallPreference,
	type Status,
	type SynthConfig,
	SynthPreference,
	TargetSessionPreference,
} from "./contract.ts";
import { messages } from "./messages.ts";

/** The service state is empty, so the hold follows no member — holding it is purely to activate the server's sync. */
const NO_READS = [] as const;

/** The owner's sessions anywhere below Pi, as the session-mention page lists them (mirrors `session-mention-web.ts`). */
const SESSION_PLACES = {
	under: PI_WORKSPACE,
	kind: SessionWorkspace.name,
	containers: false,
	makes: "",
	activity: true,
} as const;
const LIST = ["list"] as const;
const WORKSPACE_INFO = ["info"] as const;
/** The sentinel option value for "no target session" (`PreferenceChoice` only hands back non-null values). */
const NO_TARGET = "";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	preferenceSection(self, {
		name: "dream-wiki",
		title: messages.message("sectionTitle"),
		icon: NeurologyIcon,
		component: DreamWikiPreferenceSection,
	});
});

function DreamWikiPreferenceSection() {
	const { t } = useMessages(messages);
	// Hold DreamwikiService (owner-admitted) for the pane's lifetime. This is the fix: it activates server.ts's
	// one-way preference->store sync, which runs only while a person principal holds the service. The controls below
	// still write MyPreferences via usePreference; this hold is what makes the server mirror those writes into the store.
	const hold = useHeld(DreamwikiService, {}, NO_READS);
	return (
		<div
			data-dreamwiki-settings=""
			style={{ display: "grid", gap: "var(--semantic-dimension-space-padding-medium)" }}
		>
			<RowNote>{t("sectionLead")}</RowNote>
			<SynthSection />
			<TargetSection />
			<RecallSection />
			<SyncStatus hold={hold} />
		</div>
	);
}

/**
 * Reads the held service's `status` to show what the store now holds (synthesis model + target session), so the owner
 * can see their edits reached the server. Re-reads whenever a preference changes (the server syncs synchronously while
 * the service is held, so a fresh read reflects the new value). Also surfaces a refusal if the viewer is not the owner.
 */
function SyncStatus({ hold }: { readonly hold: Hold<typeof DreamwikiService, typeof NO_READS> }) {
	const { t } = useMessages(messages);
	const [synth] = usePreference(SynthPreference);
	const [target] = usePreference(TargetSessionPreference);
	const [recall] = usePreference(RecallPreference);
	const [status, setStatus] = useState<Status | null>(null);
	const [error, setError] = useState<string | undefined>(undefined);
	const client = hold.kind === "ready" ? hold.held.plain : undefined;
	// Re-read on each preference edit; the server persists synchronously while the service is held, so this reflects it.
	const prefKey = `${JSON.stringify(synth)}|${target ?? ""}|${JSON.stringify(recall)}`;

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
		return <RowNote data-dreamwiki-sync="unavailable">{hold.why ?? t("syncOwnerOnly")}</RowNote>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	if (error !== undefined) return <ErrorLine text={error} />;
	if (status === null) return <RowNote data-dreamwiki-sync="loading">{t("syncLoading")}</RowNote>;
	return (
		<RowNote data-dreamwiki-sync="ready">
			{t(
				"syncSummary",
				status.synthModelId ?? t("syncNone"),
				status.targetSession ? t("syncConfigured") : t("syncNone"),
				status.recallEnabled ? t("syncRecallOn") : t("syncRecallOff"),
			)}
		</RowNote>
	);
}

function SynthSection() {
	const { t } = useMessages(messages);
	const [synth, setSynth] = usePreference(SynthPreference);
	const action = useAction();

	// The models a new session's agents may use at Pi, for the model picker (same source `rcarmo.dream` reads).
	const piHold = useWorkspace(PI_WORKSPACE, WORKSPACE_INFO);
	const info = piHold.kind === "ready" ? piHold.held.data.info : undefined;
	const pi = info?.present ? info.workspace : undefined;
	const offered = useSessionModels(pi, "new");
	const models = offered.kind === "ready" ? offered.rows : undefined;

	const save = (patch: Partial<SynthConfig>) => void action.run((ctx) => setSynth({ ...synth, ...patch }, ctx));

	return (
		<section data-dreamwiki-synth="">
			<h3>{t("synthHeading")}</h3>
			<RowList data={{ "data-dreamwiki-synth-rows": "" }}>
				<SwitchRow
					checked={synth.enabled}
					data={{ "data-dreamwiki-synth-enabled": "" }}
					description={t("synthEnableDescription")}
					disabled={action.pending}
					label={t("synthEnableLabel")}
					onChange={(next) => save({ enabled: next })}
				/>
				<ModelPicker
					models={models}
					onChange={(choice: ModelChoice) => save({ model: choice })}
					onNone={() => save({ model: null })}
					value={synth.model}
					variant="rows"
				/>
			</RowList>
			<RowNote>{synth.model === null ? t("synthModelUnset") : t("synthModelHint")}</RowNote>
			<PromptEditor
				onReset={() => save({ prompt: DEFAULT_SYNTH_PROMPT })}
				onSave={(prompt) => save({ prompt })}
				pending={action.pending}
				saved={synth.prompt}
			/>
			<ErrorLine text={action.error} />
		</section>
	);
}

function PromptEditor({
	saved,
	pending,
	onSave,
	onReset,
}: {
	readonly saved: string;
	readonly pending: boolean;
	readonly onSave: (prompt: string) => void;
	readonly onReset: () => void;
}) {
	const { t } = useMessages(messages);
	const [draft, setDraft] = useState<string | null>(null);
	// Show the saved value until the person edits; keep their edit local until they save or it lands.
	const value = draft ?? saved;
	const dirty = draft !== null && draft.trim() !== saved;
	const differsFromDefault = value.trim() !== DEFAULT_SYNTH_PROMPT;

	return (
		<form
			onSubmit={(e) => {
				e.preventDefault();
				if (dirty && draft !== null && draft.trim()) {
					onSave(draft.trim());
					setDraft(null);
				}
			}}
			style={{ display: "grid", gap: "var(--semantic-dimension-space-padding-small)" }}
		>
			<Field.Root disabled={pending}>
				<Field.Label>{t("promptLabel")}</Field.Label>
				<TextArea data-dreamwiki-prompt="" maxLength={4000} onValueChange={setDraft} rows={4} value={value} />
			</Field.Root>
			{dirty || differsFromDefault ? (
				<div style={{ display: "flex", gap: "var(--semantic-dimension-space-padding-small)" }}>
					{differsFromDefault ? (
						<Button
							density="compact"
							disabled={pending}
							hierarchy="tertiary"
							onClick={() => {
								setDraft(null);
								onReset();
							}}
							type="button"
						>
							{t("resetPromptButton")}
						</Button>
					) : null}
					{dirty ? (
						<Button density="compact" disabled={pending || !value.trim()} hierarchy="secondary" type="submit">
							{t("savePromptButton")}
						</Button>
					) : null}
				</div>
			) : null}
		</form>
	);
}

/** The recall (read-half) controls: enable + server URL / bank / budget / cadence. The API key is never shown here. */
function RecallSection() {
	const { t } = useMessages(messages);
	const [recall, setRecall] = usePreference(RecallPreference);
	const action = useAction();
	const save = (patch: Partial<RecallConfig>) => void action.run((ctx) => setRecall({ ...recall, ...patch }, ctx));

	// Text/number fields keep a local draft and save together; the switch and budget write immediately.
	const [urlDraft, setUrlDraft] = useState<string | null>(null);
	const [bankDraft, setBankDraft] = useState<string | null>(null);
	const [cadenceDraft, setCadenceDraft] = useState<string | null>(null);
	const urlValue = urlDraft ?? recall.serverUrl;
	const bankValue = bankDraft ?? recall.bank;
	const cadenceValue = cadenceDraft ?? String(recall.everyTurns);
	const parsedCadence = Math.max(0, Math.min(1000, Math.trunc(Number(cadenceValue) || 0)));
	const dirty =
		(urlDraft !== null && urlDraft.trim() !== recall.serverUrl) ||
		(bankDraft !== null && bankDraft.trim() !== recall.bank) ||
		(cadenceDraft !== null && parsedCadence !== recall.everyTurns);

	const budgetOptions: readonly ChoiceOption<string>[] = [
		{ value: "low", label: "low" },
		{ value: "mid", label: "mid" },
		{ value: "high", label: "high" },
	];

	const onSave = () => {
		const patch: Partial<RecallConfig> = {};
		if (urlDraft?.trim()) patch.serverUrl = urlDraft.trim();
		if (bankDraft?.trim()) patch.bank = bankDraft.trim();
		if (cadenceDraft !== null) patch.everyTurns = parsedCadence;
		if (Object.keys(patch).length > 0) save(patch);
		setUrlDraft(null);
		setBankDraft(null);
		setCadenceDraft(null);
	};

	return (
		<section data-dreamwiki-recall="">
			<h3>{t("recallHeading")}</h3>
			<RowNote>{t("recallLead")}</RowNote>
			<RowList data={{ "data-dreamwiki-recall-rows": "" }}>
				<SwitchRow
					checked={recall.enabled}
					data={{ "data-dreamwiki-recall-enabled": "" }}
					description={t("recallEnableDescription")}
					disabled={action.pending}
					label={t("recallEnableLabel")}
					onChange={(next) => save({ enabled: next })}
				/>
				<PreferenceChoice
					data={{ "data-dreamwiki-recall-budget": "" }}
					description={t("recallBudgetDescription")}
					label={t("recallBudgetLabel")}
					onPick={(value, ctx) => setRecall({ ...recall, budget: value as RecallBudget }, ctx)}
					options={budgetOptions}
					value={recall.budget}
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
					<Field.Label>{t("recallUrlLabel")}</Field.Label>
					<Input data-dreamwiki-recall-url="" onValueChange={setUrlDraft} type="url" value={urlValue} />
					<Field.Description>{t("recallUrlDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("recallBankLabel")}</Field.Label>
					<Input data-dreamwiki-recall-bank="" onValueChange={setBankDraft} value={bankValue} />
					<Field.Description>{t("recallBankDescription")}</Field.Description>
				</Field.Root>
				<Field.Root disabled={action.pending}>
					<Field.Label>{t("recallCadenceLabel")}</Field.Label>
					<Input data-dreamwiki-recall-cadence="" onValueChange={setCadenceDraft} value={cadenceValue} />
					<Field.Description>{t("recallCadenceDescription")}</Field.Description>
				</Field.Root>
				{dirty ? (
					<div>
						<Button density="compact" disabled={action.pending} hierarchy="secondary" type="submit">
							{t("recallSaveButton")}
						</Button>
					</div>
				) : null}
			</form>
			<RowNote>{recall.enabled ? t("recallSavedNote") : t("recallOffNote")}</RowNote>
			<ErrorLine text={action.error} />
		</section>
	);
}

function TargetSection() {
	const { t } = useMessages(messages);
	const [target, setTarget] = usePreference(TargetSessionPreference);
	const action = useAction();

	const places = useHeld(RolePlaces, SESSION_PLACES, LIST);
	const rows = places.kind === "ready" ? places.held.data.list.rows : undefined;

	const options = useMemo((): readonly ChoiceOption<string>[] => {
		const named = (rows ?? [])
			.filter((row) => row.name !== "")
			.map((row) => ({ value: row.workspace as string, label: row.name }))
			.sort((a, b) => a.label.localeCompare(b.label));
		// Keep a chosen session visible even if it is no longer listed (archived, or not yet loaded).
		if (target !== null && !named.some((o) => o.value === target)) named.unshift({ value: target, label: target });
		return [{ value: NO_TARGET, label: t("targetNone") }, ...named];
	}, [rows, target, t]);

	return (
		<section data-dreamwiki-target="">
			<h3>{t("targetHeading")}</h3>
			<RowNote>{t("targetLead")}</RowNote>
			<RowList data={{ "data-dreamwiki-target-rows": "" }}>
				<PreferenceChoice
					data={{ "data-dreamwiki-target-choice": "" }}
					description={t("targetDescription")}
					label={t("targetLabel")}
					onPick={(value, ctx) => setTarget(value === NO_TARGET ? null : (value as SessionId), ctx)}
					options={options}
					placeholder={places.kind === "loading" ? t("targetLoading") : t("targetPlaceholder")}
					value={target ?? NO_TARGET}
				/>
			</RowList>
			{places.kind === "ready" && (rows ?? []).filter((row) => row.name !== "").length === 0 ? (
				<RowNote>{t("targetEmpty")}</RowNote>
			) : null}
			<ErrorLine text={action.error} />
		</section>
	);
}
