import { Button, Field, Input, SegmentedControl, Stack, Text } from "@earendil-works/elanor-react";
import { type Context, type Static, type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { MyPreferences, readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import {
	AddThing,
	CheckRow,
	ErrorLine,
	type MakeProps,
	type MakeState,
	RowNote,
	useAction,
	useHeld,
	useLinks,
	useMakeState,
	useMessages,
	useThing,
	useThings,
	useWatch,
	useWorkspace,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type EndpointId, EndpointKind } from "./contract.ts";
import {
	ContainerMachine,
	MachineDiscovery,
	MachineDraft,
	type MachineMakeInput,
	type MachineReview,
	SandboxBootstrap,
	SandboxDraft,
	type SandboxReview,
	type StockSetupPhase,
} from "./machine-contract.ts";
import { messages } from "./messages.ts";
import { PI_ENV_ARCHIVE, PI_ENV_INTEGRITY, PI_ENV_RELEASE } from "./sandbox-release.ts";
import { PortainerSandboxTemplatesPreference, stockTemplate } from "./sandbox-templates.ts";

type InputValue = Static<typeof MachineMakeInput>;
const EMPTY_READ = [] as const;
const CURRENT = ["current"] as const;
const SUMMARY = ["summary", "connectionStamp"] as const;
const TEMPLATE_PARAMS = { key: PortainerSandboxTemplatesPreference.name };
type Mode = "enrol" | "sandbox";
type ImageSource = "local" | "template";
type Preset = "small" | "medium" | "large";
type Network = "none" | "egress";
type Storage = "tmpfs" | "layer";

export type MachineStart = { workspace: WorkspaceId; source: EndpointId; environment: number; container?: string };
const MachineStartContext = createContext<MachineStart | undefined>(undefined);
const ADD_MACHINE = { kind: ContainerMachine.name } as const;

// AddThing starts on the kind, not on caller-supplied Make input. This suggestion only
// exists inside this sheet, even when its native frame uses a portal. Review is still required.
export function PortainerMachineAdd({ start, onClose }: { start: MachineStart; onClose: () => void }) {
	return (
		<MachineStartContext.Provider value={start}>
			<AddThing
				kind={ContainerMachine}
				start={ADD_MACHINE}
				workspace={start.workspace}
				onClose={onClose}
				onAdded={onClose}
			/>
		</MachineStartContext.Provider>
	);
}

function useInventory<T>(read: ((ctx: Context) => Promise<T>) | null) {
	const { overlap } = useAction();
	const [attempt, setAttempt] = useState(0);
	const [reply, setReply] = useState<{ read: typeof read; attempt: number; value?: T; error?: string }>();
	useEffect(() => {
		if (!read) return;
		const request = new AbortController();
		void overlap((ctx) => read(withAbortSignal(request.signal, ctx))).then((result) => {
			if (!request.signal.aborted)
				setReply({
					read,
					attempt,
					...(result.kind === "done" ? { value: result.value } : { error: result.error }),
				});
		});
		return () => request.abort();
	}, [read, attempt, overlap]);
	const current = reply?.read === read && reply.attempt === attempt ? reply : undefined;
	return {
		value: current?.value,
		error: current?.error,
		loading: read !== null && !current,
		retry: useCallback(() => setAttempt((n) => n + 1), []),
	};
}

export function ContainerMachineMake(props: MakeProps<InputValue>) {
	const suggestion = useContext(MachineStartContext);
	return (
		<ReviewForm
			key={props.workspace}
			{...props}
			start={suggestion?.workspace === props.workspace ? suggestion : undefined}
		/>
	);
}

function ReviewForm({ workspace, onState, blocked, start }: MakeProps<InputValue> & { start?: MachineStart }) {
	const { t } = useMessages(messages);
	const hold = useHeld(MachineDraft, { workspace }, EMPTY_READ);
	const sandboxHold = useHeld(SandboxDraft, { workspace }, EMPTY_READ);
	const discoveryHold = useHeld(MachineDiscovery, { workspace }, EMPTY_READ);
	const discovery = discoveryHold.kind === "ready" ? discoveryHold.held.plain : undefined;
	const action = useAction();
	const candidates = useThings(workspace, { kind: EndpointKind });
	const choices =
		candidates.kind === "ready"
			? candidates.rows
					.filter((row) => row.available && !row.hidden && row.ticks.includes("edit"))
					.map((row) => ({ value: row.thing as EndpointId, label: row.name }))
			: [];
	const [mode, setMode] = useState<Mode>(start?.container ? "enrol" : "sandbox");
	const [manual, setManual] = useState(false);
	const [editingTarget, setEditingTarget] = useState(false);
	const targetEditor = useRef<HTMLFieldSetElement>(null);
	const focusTargetEditor = useRef(false);
	useLayoutEffect(() => {
		if (!editingTarget || !focusTargetEditor.current) return;
		focusTargetEditor.current = false;
		targetEditor.current?.focus();
	}, [editingTarget]);
	const [imageSource, setImageSource] = useState<ImageSource>("local");
	const templateMode = !manual && mode === "sandbox" && imageSource === "template";
	const templateHold = useHeld(MyPreferences, mode === "sandbox" && !manual ? TEMPLATE_PARAMS : undefined, CURRENT);
	const currentTemplates = templateHold.kind === "ready" ? templateHold.held.data.current : undefined;
	const templates =
		currentTemplates?.version === PortainerSandboxTemplatesPreference.version
			? readPreferenceValue(PortainerSandboxTemplatesPreference, currentTemplates)
			: [];
	const templateOptions = new Map(
		templates.map((template) => [JSON.stringify([template.name, template.image]), template]),
	);
	const [templateChoice, setTemplateChoice] = useState<string>();
	const [form] = useState(() =>
		Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join(""),
	);
	const stockSequence = useRef(0);
	const stagedTemplate = templateChoice === undefined ? undefined : templateOptions.get(templateChoice);
	const [source, setSource] = useState<EndpointId | null>(start?.source ?? null);
	const [environment, setEnvironment] = useState(start ? String(start.environment) : "");
	const [selectedHostChoice, setHostChoice] = useState<string>();
	const [engines, setEngines] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [autoHost, setAutoHost] = useState(!start);
	const [container, setContainer] = useState(start?.container ?? "");
	const [image, setImage] = useState("");
	const [preset, setPreset] = useState<Preset>("medium");
	const [network, setNetwork] = useState<Network>("none");
	const [storage, setStorage] = useState<Storage>("tmpfs");
	const [user, setUser] = useState("1000:1000");
	const [docker, setDocker] = useState(false);
	const [dockerConfirm, setDockerConfirm] = useState(false);
	const [verifiedHttp1, confirmHttp1] = useState(false);
	const [review, setReview] = useState<Static<typeof MachineReview>>();
	const [sandboxReview, setSandboxReview] = useState<Static<typeof SandboxReview>>();
	const latest = useRef(0);
	const id = container.trim();
	const sourceChoice = choices.find((row) => row.value === source);
	const from = sourceChoice?.value;
	const sourceWorkspace =
		candidates.kind === "ready" ? (candidates.rows.find((row) => row.thing === from)?.from ?? workspace) : workspace;
	const links = useLinks();
	const destination = useWorkspace(workspace, EMPTY_READ);
	const can = destination.kind === "ready" ? destination.held.can : undefined;
	const makes = useWatch(can?.present?.makes);
	const canMake = Boolean(can?.make && makes?.includes(ContainerMachine.name));
	const endpoint = useThing(EndpointKind, workspace, canMake ? from : undefined, SUMMARY);
	const saved = endpoint.kind === "ready" && endpoint.held.can.edit ? endpoint.held.data : undefined;
	const summary = saved?.summary;
	// Connection safety changes invalidate any in-flight discovery and review for this source.
	const sourceSafety =
		summary &&
		`${saved?.connectionStamp ?? ""}:${summary.keyConfigured}:${summary.allowInsecureTls}:${summary.readOnly}:${summary.allowDestructive}`;
	const eligibilityRead = useMemo(
		() =>
			discovery && from !== undefined && canMake
				? (ctx: Context) => discovery.eligibility({ source: from }, ctx)
				: null,
		[discovery, from, canMake],
	);
	const eligibility = useInventory(eligibilityRead);
	const sourceEligible = canMake && eligibility.value?.problems.length === 0;
	const retryEligibility = eligibility.retry;
	const lastSummary = useRef<{ source: EndpointId; safety: string } | undefined>(undefined);
	useLayoutEffect(() => {
		// The summary is only a change signal. Server eligibility owns the decision and
		// checks Make, Edit, and the saved credential revision even without a summary.
		if (from === undefined || sourceSafety === undefined) return;
		const last = lastSummary.current;
		lastSummary.current = { source: from, safety: sourceSafety };
		if (last?.source === from && last.safety !== sourceSafety) retryEligibility();
	}, [from, retryEligibility, sourceSafety]);
	const sourceProblem =
		from !== undefined && canMake && (Boolean(eligibility.value?.problems.length) || Boolean(eligibility.error));
	const host = Number(environment);
	const soleSource = choices.length === 1 ? choices[0]?.value : undefined;
	const hostRead = useMemo(
		() =>
			discovery && from !== undefined && sourceEligible && !manual
				? (ctx: Context) => discovery.hosts({ source: from }, ctx)
				: null,
		[discovery, from, manual, sourceEligible],
	);
	const hosts = useInventory(hostRead);
	const eligibleHosts = hosts.value?.items.filter((entry) => entry.choice !== undefined && !entry.issue) ?? [];
	const soleHost = eligibleHosts.length === 1 && !hosts.value?.limited ? eligibleHosts[0] : undefined;
	const candidateHost = eligibleHosts.find((entry) => String(entry.id) === environment);
	const hostChoice =
		selectedHostChoice === undefined || candidateHost?.choice === selectedHostChoice
			? candidateHost?.choice
			: undefined;
	const canonicalEnvironment = /^[1-9][0-9]{0,9}$/.test(environment) && Number.isInteger(host) && host <= 2147483647;
	const hostValid = sourceEligible && (manual ? canonicalEnvironment : hostChoice !== undefined);
	const enginePin = hostChoice === undefined ? undefined : engines.get(hostChoice);
	// Keep the first Engine for each host choice in this listing, even across modes or a
	// move to another host and back. Refreshing hosts deliberately starts a new listing.
	const engineRead = useMemo(
		() =>
			discovery && from !== undefined && !manual && hostChoice !== undefined && enginePin === undefined
				? (ctx: Context) => discovery.bind({ source: from, environment: host, choice: hostChoice }, ctx)
				: null,
		[discovery, from, hostChoice, host, manual, enginePin],
	);
	const engine = useInventory(engineRead);
	useLayoutEffect(() => {
		const result = engine.value;
		if (hostChoice !== undefined && result && enginePin === undefined)
			setEngines((previous) =>
				previous.has(hostChoice) ? previous : new Map(previous).set(hostChoice, result.pin),
			);
	}, [hostChoice, engine.value, enginePin]);
	const targetRead = useMemo(
		() =>
			discovery && from !== undefined && !manual && hostChoice !== undefined && enginePin !== undefined
				? (ctx: Context) =>
						discovery.targets({ source: from, environment: host, mode, choice: hostChoice, enginePin }, ctx)
				: null,
		[discovery, from, hostChoice, host, manual, mode, enginePin],
	);
	const targets = useInventory(targetRead);
	const chosen = targets.value?.items.find((entry) => entry.id === (mode === "sandbox" ? image : container));
	const discoveryPin = manual ? undefined : targets.value?.pin;
	const targetValid = manual || (chosen !== undefined && discoveryPin !== undefined);
	const optionsValid = /^[1-9][0-9]{0,9}:[1-9][0-9]{0,9}$/.test(user.trim());
	const stockRef =
		templateMode && stagedTemplate && stockTemplate(stagedTemplate.image) ? stagedTemplate.image : undefined;
	const bootstrapHold = useHeld(SandboxBootstrap, stockRef ? { workspace } : undefined, EMPTY_READ);
	const bootstrap = bootstrapHold.kind === "ready" ? bootstrapHold.held.plain : undefined;
	const draft = useMemo(() => {
		if (!bootstrap || !from || !verifiedHttp1 || !hostValid || !enginePin || !stockRef || !optionsValid || docker)
			return null;
		return (ctx: Context) =>
			bootstrap.plan(
				{
					form,
					sequence: ++stockSequence.current,
					request: {
						source: from,
						environment: host,
						image: stockRef,
						preset,
						network,
						storage,
						user: user.trim(),
						docker: false,
						verifiedHttp1: true,
						discovery: enginePin,
					},
				},
				ctx,
			);
	}, [
		bootstrap,
		from,
		verifiedHttp1,
		hostValid,
		enginePin,
		stockRef,
		optionsValid,
		form,
		docker,
		host,
		preset,
		network,
		storage,
		user,
	]);
	const stockPlan = useInventory(draft);
	const token = stockPlan.value?.review;
	const previousBlocked = useRef(false);
	useLayoutEffect(() => {
		if (previousBlocked.current && !blocked && token) stockPlan.retry();
		previousBlocked.current = blocked;
	}, [blocked, token, stockPlan.retry]);
	useEffect(() => {
		if (!token || blocked) return;
		const expires = setTimeout(stockPlan.retry, 115_000);
		return () => clearTimeout(expires);
	}, [blocked, token, stockPlan.retry]);
	const [phase, setPhase] = useState<Static<typeof StockSetupPhase>>("waiting");
	const { overlap: poll } = useAction();
	useEffect(() => {
		if (!blocked || !token || !bootstrap) return;
		const request = new AbortController();
		let next: ReturnType<typeof setTimeout>;
		const read = async () => {
			const reply = await poll((ctx) => bootstrap.progress({ review: token }, withAbortSignal(request.signal, ctx)));
			if (request.signal.aborted) return;
			if (reply.kind === "done") setPhase(reply.value.phase);
			next = setTimeout(() => void read(), 850);
		};
		setPhase("waiting");
		void read();
		return () => {
			request.abort();
			clearTimeout(next);
		};
	}, [blocked, token, bootstrap, poll]);
	const enrolValid = verifiedHttp1 && from !== undefined && hostValid && targetValid && /^[a-f0-9]{64}$/.test(id);
	const sandboxValid =
		verifiedHttp1 &&
		from !== undefined &&
		hostValid &&
		targetValid &&
		!templateMode &&
		/^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/.test(image.trim()) &&
		optionsValid &&
		(!docker || dockerConfirm);
	const valid = mode === "enrol" ? enrolValid : sandboxValid;
	const busy = blocked || action.pending;
	const compactTarget =
		start &&
		!editingTarget &&
		!manual &&
		sourceEligible &&
		sourceChoice &&
		candidateHost &&
		enginePin &&
		(!start.container || (chosen?.id === start.container && discoveryPin !== undefined))
			? { source: sourceChoice.label, host: candidateHost, container: start.container ? chosen : undefined }
			: undefined;
	const showTargetPicker = !templateMode && !(compactTarget && mode === "enrol");
	const activeHold = mode === "enrol" ? hold : sandboxHold;
	const name =
		mode === "enrol"
			? enrolValid
				? t("machineName", id.slice(0, 12))
				: ""
			: sandboxValid || stockRef
				? t(
						"sandboxName",
						preset,
						stagedTemplate?.name || chosen?.name || (manual ? image.trim() : image.slice(0, 19)),
					)
				: "";
	const invalidateReview = useCallback((targetChanged = false) => {
		latest.current++;
		setReview(undefined);
		setSandboxReview(undefined);
		if (targetChanged) {
			confirmHttp1(false);
			setDockerConfirm(false);
		}
	}, []);
	const changed =
		<T,>(next: (value: T) => void, targetChanged = false) =>
		(value: T) => {
			invalidateReview(targetChanged);
			next(value);
		};
	const clearTarget = () => {
		setContainer("");
		setImage("");
		setTemplateChoice(undefined);
	};
	const changeHost = (next: string) => {
		const choice = manual ? undefined : eligibleHosts.find((entry) => String(entry.id) === next)?.choice;
		if (next === environment && choice === selectedHostChoice) return;
		setEditingTarget(true);
		changed(setEnvironment, true)(next);
		setHostChoice(choice);
		clearTarget();
	};
	const changeSource = (next: EndpointId) => {
		if (next === source) return;
		setEditingTarget(true);
		changed(setSource, true)(next);
		setAutoHost(true);
		setHostChoice(undefined);
		setEngines(new Map());
		setEnvironment("");
		clearTarget();
	};
	const changeManual = (next: boolean) => {
		setEditingTarget(true);
		setImageSource("local");
		changed(setManual, true)(next);
		setTemplateChoice(undefined);
		if (!next && environment && !canonicalEnvironment) {
			setEnvironment("");
			setHostChoice(undefined);
			setEngines(new Map());
			setAutoHost(false);
			clearTarget();
		}
	};
	const changeImage = (value: string) => {
		if (value !== image) setDockerConfirm(false);
		setTemplateChoice(undefined);
		changed(setImage)(value);
	};
	const chooseTemplate = (key: string) => {
		if (!templateOptions.has(key)) return;
		// A template is a reference for later preparation, never a prepared image selection.
		changeImage("");
		setDockerConfirm(false);
		setTemplateChoice(key);
	};
	const refreshHosts = () => {
		setEditingTarget(true);
		invalidateReview(true);
		setEnvironment("");
		setHostChoice(undefined);
		setEngines(new Map());
		setAutoHost(false);
		clearTarget();
		hosts.retry();
	};
	useLayoutEffect(() => {
		if (source === null && soleSource !== undefined) setSource(soleSource);
	}, [source, soleSource]);
	const autoHostId = soleHost?.id;
	const autoHostChoice = soleHost?.choice;
	useLayoutEffect(() => {
		if (manual || !autoHost || environment || autoHostId === undefined || autoHostChoice === undefined) return;
		invalidateReview(true);
		setEnvironment(String(autoHostId));
		setHostChoice(autoHostChoice);
	}, [manual, autoHost, environment, autoHostId, autoHostChoice, invalidateReview]);
	useLayoutEffect(() => {
		// Bind a prefilled or manual canonical ID only on its first guided listing.
		if (!manual && hostChoice !== undefined && selectedHostChoice === undefined) setHostChoice(hostChoice);
	}, [manual, hostChoice, selectedHostChoice]);
	useLayoutEffect(() => {
		// A refused or replaced inventory cannot leave a reviewed guided selection ready.
		if (manual || (hostChoice !== undefined && chosen)) return;
		invalidateReview();
		setDockerConfirm(false);
	}, [manual, hostChoice, chosen, invalidateReview]);
	// A refused or retiring hold invalidates review and consent, but does not approve
	// a different Engine at the same address. Only deliberate target changes reset the pins.
	useLayoutEffect(() => {
		if (source === null || (sourceEligible && activeHold.kind === "ready")) return;
		invalidateReview(true);
	}, [source, sourceEligible, activeHold.kind, invalidateReview]);
	useEffect(() => {
		if (!review && !sandboxReview) return;
		const expires = setTimeout(() => {
			setReview(undefined);
			setSandboxReview(undefined);
		}, 120000);
		return () => clearTimeout(expires);
	}, [review, sandboxReview]);

	useMakeState(onState, (): MakeState<InputValue> => {
		if (activeHold.kind === "loading" || candidates.kind === "loading" || action.pending)
			return { kind: "waiting", name };
		if (!choices.length) return { kind: "missing", name, line: t("machineSourceMissing") };
		if (!sourceEligible) return { kind: "missing", name, line: t("machineChooseEligibleSource") };
		if (stockRef) {
			if (stockPlan.loading || blocked) return { kind: "waiting", name };
			if (!token || !draft) return { kind: "missing", name, line: stockPlan.error ?? t("sandboxStockNeedsHost") };
			return { kind: "ready", name, input: { review: token } };
		}
		if (templateMode) return { kind: "missing", name, line: t("sandboxChooseStockTemplate") };
		if (mode === "enrol") {
			if (!review || !valid || hold.kind !== "ready")
				return { kind: "missing", name, line: t("machineReviewFirst") };
			return { kind: "ready", name, input: { review: review.review } };
		}
		if (!sandboxReview?.review || !valid || sandboxHold.kind !== "ready")
			return { kind: "missing", name, line: t("sandboxReviewFirst") };
		return { kind: "ready", name, input: { review: sandboxReview.review } };
	}, [
		activeHold.kind,
		hold.kind,
		sandboxHold.kind,
		candidates.kind,
		choices.length,
		sourceEligible,
		action.pending,
		name,
		review,
		sandboxReview,
		valid,
		mode,
		templateMode,
		stockRef,
		stockPlan.loading,
		stockPlan.error,
		blocked,
		token,
		draft,
		t,
	]);

	const requestReview = () => {
		if (busy || !valid || !from || activeHold.kind !== "ready") return;
		const request = ++latest.current;
		setReview(undefined);
		setSandboxReview(undefined);
		void action.run(async (ctx) => {
			if (mode === "enrol" && hold.kind === "ready") {
				const checked = await hold.held.plain.review(
					{
						source: from,
						environment: host,
						container: id,
						verifiedHttp1: true,
						...(discoveryPin ? { discovery: discoveryPin } : {}),
					},
					ctx,
				);
				if (request === latest.current) setReview(checked);
			} else if (mode === "sandbox" && sandboxHold.kind === "ready") {
				const checked = await sandboxHold.held.plain.review(
					{
						source: from,
						environment: host,
						image: image.trim(),
						preset,
						network,
						storage,
						docker,
						...(docker ? { dockerConfirm: "enable-privileged-docker" } : {}),
						user: user.trim(),
						verifiedHttp1: true,
						...(discoveryPin ? { discovery: discoveryPin } : {}),
					},
					ctx,
				);
				if (request === latest.current) setSandboxReview(checked);
			}
		});
	};

	return (
		<Stack gap="medium">
			<SegmentedControl.Root<Mode>
				value={[mode]}
				onValueChange={([next]) => {
					if (!busy && next && next !== mode) {
						setEditingTarget(true);
						setImageSource("local");
						changed(setMode, true)(next);
						if (!manual) clearTarget();
					}
				}}
				aria-label={t("machineTitle")}
			>
				<SegmentedControl.Item value="sandbox">{t("sandboxModeCreate")}</SegmentedControl.Item>
				<SegmentedControl.Item value="enrol">{t("sandboxModeEnrol")}</SegmentedControl.Item>
			</SegmentedControl.Root>
			<RowNote>{mode === "sandbox" ? t("sandboxLead") : t("machineMakeLead")}</RowNote>
			<RowNote>{t("machineTransportLead")}</RowNote>
			{compactTarget ? (
				<Stack gap="small" style={{ overflowWrap: "anywhere" }}>
					<Text>
						{t(
							"machineTargetName",
							compactTarget.source,
							t("machineHostName", compactTarget.host.name, compactTarget.host.id),
						)}
						{compactTarget.container && (
							<>
								{" "}
								·{" "}
								{t(
									"machineTargetName",
									compactTarget.container.name || t("machineUnnamedContainer"),
									compactTarget.container.id.slice(0, 12),
								)}
							</>
						)}
					</Text>
					<div>
						<Button
							type="button"
							density="compact"
							hierarchy="tertiary"
							disabled={busy}
							onClick={() => {
								focusTargetEditor.current = true;
								setEditingTarget(true);
							}}
						>
							{t("machineChangeTarget")}
						</Button>
					</div>
					{(hosts.value?.limited || (mode === "enrol" && targets.value?.limited)) && (
						<RowNote>{t("machineInventoryLimited")}</RowNote>
					)}
				</Stack>
			) : (
				choices.length > 0 && (
					<fieldset
						ref={targetEditor}
						tabIndex={-1}
						aria-label={t("machineSource")}
						disabled={busy}
						style={{ border: 0, margin: 0, minInlineSize: 0, padding: 0 }}
					>
						<TargetPicker
							items={choices}
							label={t("machineSource")}
							placeholder={t("machineSource")}
							onChange={changeSource}
							value={from ?? null}
						/>
					</fieldset>
				)
			)}
			{start && !editingTarget && candidates.kind !== "loading" && !from && (
				<RowNote>{t("machinePrefillSourceMissing")}</RowNote>
			)}
			{!compactTarget && (
				<CheckRow
					checked={manual}
					disabled={busy || !sourceEligible}
					label={t("machineManual")}
					onChange={changeManual}
				/>
			)}
			{from !== undefined && eligibility.loading && <LoadingStatus label={t("machineSourceChecking")} />}
			{sourceProblem && from !== undefined && (
				<Stack gap="small">
					<TargetPicker
						items={[]}
						label={t("machineHostPicker")}
						placeholder={t("machineHostPicker")}
						value={null}
						onChange={() => {}}
						disabled
					/>
					{eligibility.value?.problems.map((problem) => (
						<RowNote key={problem}>
							{t(problem === "machineSourceTls" ? "machineSourceConnectionPolicy" : problem)}
						</RowNote>
					))}
					{!eligibility.value && <ErrorLine text={t("machineSourceCheckFailed")} />}
					<ValueRow
						label={t("machineSource")}
						value={t("machineSourceSettings")}
						href={links.href({ kind: "thing", workspace: sourceWorkspace, thing: from }, { kind: "settings" })}
					/>
					<Button
						type="button"
						hierarchy="tertiary"
						disabled={busy}
						onClick={() => {
							invalidateReview(true);
							eligibility.retry();
						}}
					>
						{t("machineRetrySource")}
					</Button>
				</Stack>
			)}
			{manual && from !== undefined && canMake ? (
				<>
					<Field.Root disabled={busy || !sourceEligible}>
						<Field.Label>{t("machineEnvironment")}</Field.Label>
						<Input inputMode="numeric" value={environment} onValueChange={changeHost} />
					</Field.Root>
					{mode === "enrol" ? (
						<Field.Root disabled={busy || !sourceEligible}>
							<Field.Label>{t("machineContainer")}</Field.Label>
							<Input autoComplete="off" value={container} onValueChange={changed(setContainer)} />
						</Field.Root>
					) : (
						<Field.Root disabled={busy || !sourceEligible}>
							<Field.Label>{t("sandboxImage")}</Field.Label>
							<Input autoComplete="off" value={image} onValueChange={changeImage} />
						</Field.Root>
					)}
				</>
			) : !compactTarget &&
				from !== undefined &&
				!sourceProblem &&
				(sourceEligible || discoveryHold.kind !== "ready") ? (
				<Stack gap="small">
					{discoveryHold.kind === "loading" || hosts.loading ? (
						<LoadingStatus label={t("machineHostsLoading")} />
					) : null}
					{!discovery && discoveryHold.kind !== "loading" ? (
						<RowNote>{t("machineDiscoveryUnavailable")}</RowNote>
					) : null}
					{hosts.error && (
						<>
							<ErrorLine text={hosts.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={refreshHosts}>
								{t("machineRetryHosts")}
							</Button>
						</>
					)}
					{hosts.value && (
						<>
							<TargetPicker
								items={eligibleHosts.map((entry) => ({
									value: String(entry.id),
									label: t("machineHostName", entry.name, entry.id),
								}))}
								label={t("machineHostPicker")}
								placeholder={t("machineHostPicker")}
								value={hostChoice === undefined ? null : environment}
								onChange={changeHost}
								disabled={busy || !eligibleHosts.length}
							/>
							{!eligibleHosts.length && <RowNote>{t("machineHostsEmpty")}</RowNote>}
							{environment && hostChoice === undefined && (
								<RowNote>{t("machineHostMissing", environment)}</RowNote>
							)}
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={refreshHosts}>
								{t("machineRefreshHosts")}
							</Button>
							{hosts.value.limited && <RowNote>{t("machineInventoryLimited")}</RowNote>}
							{hosts.value.items.some((entry) => entry.issue) && (
								<details>
									<summary>{t("machineHostsUnavailable")}</summary>
									{hosts.value.items.map(
										(entry) =>
											entry.issue && (
												<RowNote key={entry.id}>
													{t("machineHostIssue", entry.name, entry.id, entry.issue)}
												</RowNote>
											),
									)}
								</details>
							)}
						</>
					)}
					{engine.loading && <LoadingStatus label={t("machineCheckingHost")} />}
					{engine.error && (
						<>
							<ErrorLine text={engine.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={engine.retry}>
								{t("machineRetryHostCheck")}
							</Button>
						</>
					)}
				</Stack>
			) : null}
			{mode === "sandbox" && !manual && (templateOptions.size > 0 || templateMode) && (
				<SegmentedControl.Root<ImageSource>
					aria-label={t("sandboxImageSource")}
					value={[imageSource]}
					onValueChange={([next]) => {
						if (!next || next === imageSource || busy) return;
						changeImage("");
						setDockerConfirm(false);
						setImageSource(next);
					}}
				>
					<SegmentedControl.Item value="local">{t("sandboxImageSourceLocal")}</SegmentedControl.Item>
					<SegmentedControl.Item value="template">{t("sandboxImageSourceTemplate")}</SegmentedControl.Item>
				</SegmentedControl.Root>
			)}
			{showTargetPicker && !manual && (targets.loading || targets.error || targets.value) && (
				<Stack gap="small">
					{targets.loading && (
						<LoadingStatus label={t(mode === "sandbox" ? "machineImagesLoading" : "machineContainersLoading")} />
					)}
					{targets.error && (
						<>
							<ErrorLine text={targets.error} />
							<Button type="button" hierarchy="tertiary" disabled={busy} onClick={targets.retry}>
								{t("machineRetryTargets")}
							</Button>
						</>
					)}
					{targets.value && (
						<>
							<TargetPicker
								items={targets.value.items.map((entry) => ({
									value: entry.id,
									label: t(
										"machineTargetName",
										entry.name || t(mode === "sandbox" ? "machineUntaggedImage" : "machineUnnamedContainer"),
										entry.id.replace(/^sha256:/, "").slice(0, 12),
									),
								}))}
								label={t(mode === "sandbox" ? "machineImagePicker" : "machineContainerPicker")}
								placeholder={t(mode === "sandbox" ? "machineImagePicker" : "machineContainerPicker")}
								value={chosen?.id ?? null}
								onChange={mode === "sandbox" ? changeImage : changed(setContainer)}
								disabled={busy || !targets.value.items.length}
							/>
							{!targets.value.items.length && (
								<RowNote>{t(mode === "sandbox" ? "machineImagesEmpty" : "machineContainersEmpty")}</RowNote>
							)}
							{(mode === "sandbox" ? image : container) && !chosen && (
								<RowNote>{t("machineTargetMissing")}</RowNote>
							)}
							{targets.value.limited && <RowNote>{t("machineInventoryLimited")}</RowNote>}
						</>
					)}
				</Stack>
			)}
			{templateMode && (
				<Stack gap="small">
					<TargetPicker
						items={Array.from(templateOptions, ([value, { name, image }]) => ({
							value,
							label: t("sandboxTemplateOption", name, image),
						}))}
						label={t("sandboxTemplatePicker")}
						placeholder={t("sandboxTemplatePicker")}
						value={stagedTemplate ? (templateChoice ?? null) : null}
						onChange={chooseTemplate}
						disabled={busy || templateOptions.size === 0}
					/>
					{templateOptions.size === 0 && <RowNote>{t("sandboxTemplatesUnavailable")}</RowNote>}
					{stagedTemplate && (
						<>
							<Text style={{ overflowWrap: "anywhere" }}>
								<code>{stagedTemplate.image}</code>
							</Text>
							{stockRef ? (
								<>
									<RowNote>{t("sandboxStockConsent", PI_ENV_RELEASE)}</RowNote>
									<Text style={{ overflowWrap: "anywhere" }}>
										<code>{PI_ENV_ARCHIVE}</code>
									</Text>
									<Text style={{ overflowWrap: "anywhere" }}>
										<code>{PI_ENV_INTEGRITY}</code>
									</Text>
									<RowNote>{t("sandboxStockCaution")}</RowNote>
									{docker && <RowNote>{t("sandboxStockNoDocker")}</RowNote>}
									<ErrorLine
										text={
											stockPlan.error ?? (bootstrapHold.kind === "failed" ? bootstrapHold.error : undefined)
										}
									/>
								</>
							) : (
								<RowNote>{t("sandboxStockUnsupported")}</RowNote>
							)}
						</>
					)}
				</Stack>
			)}
			{mode === "sandbox" && (
				<>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxPreset")}</Field.Label>
						<SegmentedControl.Root<Preset>
							value={[preset]}
							onValueChange={([next]) => {
								if (next) changed(setPreset)(next);
							}}
							aria-label={t("sandboxPreset")}
						>
							<SegmentedControl.Item value="small">{t("sandboxPresetSmall")}</SegmentedControl.Item>
							<SegmentedControl.Item value="medium">{t("sandboxPresetMedium")}</SegmentedControl.Item>
							<SegmentedControl.Item value="large">{t("sandboxPresetLarge")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>

					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxNetwork")}</Field.Label>
						<SegmentedControl.Root<Network>
							value={[network]}
							onValueChange={([next]) => {
								if (next) changed(setNetwork)(next);
							}}
							aria-label={t("sandboxNetwork")}
						>
							<SegmentedControl.Item value="none">{t("sandboxNetworkNone")}</SegmentedControl.Item>
							<SegmentedControl.Item value="egress">{t("sandboxNetworkEgress")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxStorage")}</Field.Label>
						<SegmentedControl.Root<Storage>
							value={[storage]}
							onValueChange={([next]) => {
								if (next) changed(setStorage)(next);
							}}
							aria-label={t("sandboxStorage")}
						>
							<SegmentedControl.Item value="tmpfs">{t("sandboxStorageTmpfs")}</SegmentedControl.Item>
							<SegmentedControl.Item value="layer">{t("sandboxStorageLayer")}</SegmentedControl.Item>
						</SegmentedControl.Root>
					</Field.Root>
					<Field.Root disabled={busy}>
						<Field.Label>{t("sandboxUser")}</Field.Label>
						<Input autoComplete="off" value={user} onValueChange={changed(setUser)} />
					</Field.Root>
					<CheckRow
						checked={docker}
						disabled={busy}
						label={t("sandboxDocker")}
						onChange={changed((value: boolean) => {
							setDocker(value);
							if (!value) setDockerConfirm(false);
						})}
					/>
					{docker && (
						<>
							<RowNote>{t("sandboxDockerWarning")}</RowNote>
							<CheckRow
								checked={dockerConfirm}
								disabled={busy}
								label={t("sandboxDockerConfirm")}
								onChange={changed(setDockerConfirm)}
							/>
						</>
					)}
				</>
			)}
			<CheckRow
				checked={verifiedHttp1}
				disabled={busy}
				label={t("machineConfirmHttp1")}
				onChange={changed(confirmHttp1)}
			/>
			{stockRef && (
				<Stack gap="small">
					{network === "none" && <RowNote>{t("sandboxStockOffline")}</RowNote>}
					{stockPlan.value?.warnings.map((warning) => (
						<RowNote key={warning}>{warning}</RowNote>
					))}
					<RowNote>{t("sandboxStockTmpfsInstall")}</RowNote>
					<RowNote>{t("sandboxStockAccess")}</RowNote>
				</Stack>
			)}
			{stockRef && blocked && token && <LoadingStatus label={t("sandboxStockProgress", phase)} />}
			{!templateMode && (
				<Button
					type="button"
					disabled={busy || !valid || activeHold.kind !== "ready"}
					pending={action.pending}
					onClick={requestReview}
				>
					{mode === "sandbox" ? t("sandboxReview") : t("machineReview")}
				</Button>
			)}

			<ErrorLine text={action.error ?? (activeHold.kind === "failed" ? activeHold.error : undefined)} />
			{mode === "enrol" && review && valid && (
				<Stack gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<Text>{t("machineReviewed", review.user, review.workload)}</Text>
					<Text>{t("machineReviewedEngine", review.instance, review.engine)}</Text>
					<Text>{t("machineReviewedImage", review.image)}</Text>
					<RowNote>{t("machineReviewedWarning")}</RowNote>
				</Stack>
			)}
			{mode === "sandbox" && sandboxReview && valid && (
				<Stack gap="small" role="status" style={{ overflowWrap: "anywhere" }}>
					<Text>{sandboxReview.summary}</Text>
					<Text>{t("machineReviewedEngine", sandboxReview.instance, sandboxReview.engine)}</Text>
					<Text>{t("machineReviewedImage", sandboxReview.imageId || sandboxReview.image)}</Text>
					{sandboxReview.problems.length > 0 && (
						<>
							<Text>{t("sandboxProblems")}</Text>
							{sandboxReview.problems.map((problem) => (
								<RowNote key={problem}>{problem}</RowNote>
							))}
						</>
					)}
					{sandboxReview.warnings.map((warning) => (
						<RowNote key={warning}>{warning}</RowNote>
					))}
					<RowNote>{t("machineReviewedWarning")}</RowNote>
					<details>
						<summary>{t("sandboxCompose")}</summary>
						<pre style={{ overflowX: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
							{sandboxReview.compose}
						</pre>
					</details>
				</Stack>
			)}
		</Stack>
	);
}
