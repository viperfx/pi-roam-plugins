import { Button, Field, Input, Stack, Text } from "@earendil-works/elanor-react";
import { type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	AddThing,
	CheckRow,
	ConfirmSheet,
	ErrorLine,
	type MakeProps,
	type MakeState,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMakeState,
	useMe,
	useMessages,
	useThings,
	useWatch,
	useWorkspace,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type ClusterId, ClusterKind } from "./contract.ts";
import {
	GuestMachine,
	GuestMachineDraft,
	type GuestMachineReview,
	type GuestMachineSelection,
} from "./guest-machine-contract.ts";
import { messages } from "./messages.ts";

const EMPTY = [] as const;
const ADD = { kind: GuestMachine.name } as const;
type Start = { workspace: WorkspaceId; source: ClusterId; guest: GuestMachineSelection["guest"] };
const Selected = createContext<Start | null>(null);

export function EnrolProxmoxGuest({ workspace, source, guest, busy }: Start & { busy: boolean }) {
	const { t } = useMessages(messages);
	const held = useWorkspace(workspace, EMPTY);
	const can = held.kind === "ready" ? held.held.can : undefined;
	const makes = useWatch(can?.present?.makes);
	const [open, setOpen] = useState(false);
	if (!can?.make || makes?.includes(GuestMachine.name) !== true) return null;
	return (
		<>
			<Button density="compact" hierarchy="secondary" disabled={busy} onClick={() => setOpen(true)}>
				{t("guestMachineEnrol")}
			</Button>
			{open && (
				<Selected.Provider value={{ workspace, source, guest }}>
					<AddThing
						kind={GuestMachine}
						start={ADD}
						workspace={workspace}
						onClose={() => setOpen(false)}
						onAdded={() => setOpen(false)}
					/>
				</Selected.Provider>
			)}
		</>
	);
}

export function ProxmoxGuestMachineMake({ workspace, onState, blocked }: MakeProps<{ review: string }>) {
	const { t } = useMessages(messages);
	const me = useMe();
	const prefill = useContext(Selected);
	const initial = prefill?.workspace === workspace ? prefill : null;
	const candidates = useThings(workspace, { kind: ClusterKind });
	const choices =
		candidates.kind === "ready"
			? candidates.rows
					.filter((row) => row.available && !row.hidden && row.ticks.includes("edit"))
					.map((row) => ({ value: row.thing as ClusterId, label: row.name }))
			: [];
	const [source, setSource] = useState<ClusterId | null>(initial?.source ?? null);
	const [editingTarget, setEditingTarget] = useState(false);
	const targetEditor = useRef<HTMLFieldSetElement>(null);
	const focusTargetEditor = useRef(false);
	useLayoutEffect(() => {
		if (!editingTarget || !focusTargetEditor.current) return;
		focusTargetEditor.current = false;
		targetEditor.current?.focus();
	}, [editingTarget]);
	const [node, setNode] = useState(initial?.guest.node ?? "");
	const [vmid, setVmid] = useState(initial ? String(initial.guest.vmid) : "");
	const [name, setName] = useState(initial?.guest.name ?? "");
	const [account, setAccount] = useState("");
	const [consent, setConsent] = useState(false);
	const [review, setReview] = useState<{ value: GuestMachineReview; key: string }>();
	const running = useRef<{ controller: AbortController; key: string } | null>(null);
	const owner = me?.kind === "person" && me.owner;
	const held = useHeld(GuestMachineDraft, owner ? { workspace } : undefined, EMPTY);
	const api = held.kind === "ready" ? held.held.plain : undefined;
	const action = useAction(api);
	const destination = useWorkspace(workspace, EMPTY);
	const can = destination.kind === "ready" ? destination.held.can : undefined;
	const makes = useWatch(can?.present?.makes);
	const canMake = Boolean(can?.make && makes?.includes(GuestMachine.name));
	const onlyChoice = choices.length === 1 ? choices[0]?.value : undefined;
	const checkedDefault = useRef(false);
	useLayoutEffect(() => {
		// Only the first complete, admitted list can pick a default for an untouched Add.
		if (
			checkedDefault.current ||
			initial ||
			editingTarget ||
			source !== null ||
			!owner ||
			!canMake ||
			candidates.kind !== "ready"
		)
			return;
		checkedDefault.current = true;
		if (onlyChoice) setSource(onlyChoice);
	}, [initial, editingTarget, source, owner, canMake, candidates.kind, onlyChoice]);
	const sourceChoice = choices.find((choice) => choice.value === source);
	const canReviewTarget = Boolean(sourceChoice && api);
	const id = Number(vmid);
	const guestValid =
		/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(node) &&
		/^[1-9][0-9]{2,8}$/.test(vmid) &&
		Number.isSafeInteger(id) &&
		name.trim().length > 0;
	const key = JSON.stringify([workspace, source, node, vmid, name, account, consent]);
	const valid =
		canReviewTarget && consent && guestValid && /^[a-z_][a-z0-9_-]{0,30}$/.test(account) && account !== "root";
	const compactTarget = initial && !editingTarget && sourceChoice && guestValid;
	const reviewed = review?.key === key ? review.value : undefined;
	const invalidateReview = () => {
		running.current?.controller.abort();
		setReview(undefined);
	};
	useLayoutEffect(() => {
		if (canReviewTarget) return;
		running.current?.controller.abort();
		setReview(undefined);
		setConsent(false);
	}, [canReviewTarget]);
	useEffect(
		() => () => {
			if (running.current?.key === key) running.current.controller.abort();
		},
		[key],
	);
	useEffect(() => {
		if (!review) return;
		const expires = setTimeout(() => setReview(undefined), 115_000);
		return () => clearTimeout(expires);
	}, [review]);
	useMakeState(onState, (): MakeState<{ review: string }> => {
		if (action.pending) return { kind: "waiting", name };
		if (!owner || !valid || !reviewed)
			return { kind: "missing", name, line: t(owner ? "guestMachineReviewFirst" : "guestMachineOwnerRequired") };
		return { kind: "ready", name, input: { review: reviewed.review } };
	}, [action.pending, name, owner, valid, reviewed, t]);
	const disabled = blocked || action.pending;
	const changeTargetField = (set: (value: string) => void) => (value: string) => {
		invalidateReview();
		setConsent(false);
		set(value);
	};
	const field = (label: string, value: string, set: (value: string) => void, maxLength: number) => (
		<Field.Root disabled={disabled}>
			<Field.Label>{label}</Field.Label>
			<Input value={value} onChange={(event) => set(event.target.value)} maxLength={maxLength} />
		</Field.Root>
	);
	return (
		<Stack gap="small">
			<RowNote>{t("guestMachineLead")}</RowNote>
			{!owner ? (
				<RowNote>{t("guestMachineOwnerRequired")}</RowNote>
			) : (
				<>
					{compactTarget ? (
						<Stack gap="small" style={{ overflowWrap: "anywhere" }}>
							<Text>{t("guestMachineTarget", sourceChoice.label, node, id, name)}</Text>
							<div>
								<Button
									type="button"
									density="compact"
									hierarchy="tertiary"
									disabled={disabled}
									onClick={() => {
										focusTargetEditor.current = true;
										setEditingTarget(true);
									}}
								>
									{t("guestMachineChangeTarget")}
								</Button>
							</div>
						</Stack>
					) : (
						<fieldset
							ref={targetEditor}
							tabIndex={-1}
							aria-label={t("guestMachineTargetFields")}
							onFocus={() => setEditingTarget(true)}
							style={{ border: 0, margin: 0, minInlineSize: 0, padding: 0 }}
						>
							<Stack gap="small">
								{source && candidates.kind !== "loading" && !sourceChoice && (
									<RowNote>{t("guestMachineClusterMissing")}</RowNote>
								)}
								<TargetPicker
									label={t("guestReadinessCluster")}
									items={choices}
									value={sourceChoice?.value ?? null}
									onChange={(next) => {
										if (next === source) return;
										invalidateReview();
										setConsent(false);
										setSource(next);
										if (source !== null) {
											setNode("");
											setVmid("");
											setName("");
										}
									}}
									placeholder={t("guestMachineChooseCluster")}
									disabled={disabled}
								/>
								{field(t("guestReadinessNode"), node, changeTargetField(setNode), 63)}
								{field(t("guestReadinessVmid"), vmid, changeTargetField(setVmid), 9)}
								{field(t("guestReadinessGuest"), name, changeTargetField(setName), 255)}
							</Stack>
						</fieldset>
					)}
					{field(t("guestMachineAccount"), account, changeTargetField(setAccount), 31)}
					<CheckRow
						label={t("guestMachineStandingConsent")}
						checked={consent}
						onChange={(value) => {
							invalidateReview();
							setConsent(value);
						}}
						disabled={disabled}
					/>
					<div>
						<Button
							density="compact"
							hierarchy="secondary"
							pending={action.pending}
							disabled={!valid || blocked}
							onClick={() => {
								if (!source || !api || !valid || action.pending) return;
								setReview(undefined);
								const request = new AbortController();
								running.current?.controller.abort();
								running.current = { controller: request, key };
								void action
									.run((ctx) =>
										api.review(
											{
												source,
												guest: { type: "qemu", node, name: name.trim(), vmid: id },
												account,
												standingDelegation: true,
											},
											withAbortSignal(request.signal, ctx),
										),
									)
									.then((result) => {
										if (running.current?.controller === request) running.current = null;
										if (result.kind === "done" && !request.signal.aborted)
											setReview({ value: result.value, key });
									});
							}}
						>
							{t("guestMachineReview")}
						</Button>
					</div>
					<ErrorLine text={action.error} />
					{reviewed && (
						<RowList>
							<ValueRow label={t("guestReadinessClusterThing")} value={source ?? ""} />
							<ValueRow label={t("guestReadinessType")} value={t("guestReadinessQemu")} />
							<ValueRow label={t("guestReadinessNode")} value={reviewed.guest.node} />
							<ValueRow label={t("guestReadinessVmid")} value={String(reviewed.guest.vmid)} />
							<ValueRow
								label={t("guestMachineAccount")}
								value={`${reviewed.account} (${reviewed.uid}:${reviewed.gid})`}
							/>
							<ValueRow label={t("guestMachineHome")} value={reviewed.home} />
							<ValueRow
								label={t("guestReadinessRegistration")}
								value={
									reviewed.registration
										? `${reviewed.registration.uid} · ${reviewed.registration.rtime}`
										: t("guestMachineRunningInstance")
								}
							/>
							<ValueRow label={t("guestMachineRoute")} value={t("guestMachineWorkFiles")} />
						</RowList>
					)}
				</>
			)}
		</Stack>
	);
}

export function ProxmoxGuestMachineSettings({ held, readOnly }: ThingSettingsProps<typeof GuestMachine>) {
	const { t } = useMessages(messages);
	const me = useMe();
	const manage = held.can.manage;
	const revoked = useWatch(manage?.revoked);
	const action = useAction(manage);
	const [confirm, setConfirm] = useState(false);
	if (readOnly || me?.kind !== "person" || !me.owner || !manage || revoked === undefined) return null;
	if (revoked) return <RowNote>{t("guestMachineRevoked")}</RowNote>;
	return (
		<Stack gap="small">
			<RowNote>{t("guestMachineManageNote")}</RowNote>
			<div>
				<Button
					type="button"
					hierarchy="secondary"
					pending={action.pending}
					disabled={confirm}
					onClick={() => void action.run((ctx) => manage.disconnect({ mode: "disconnect" }, ctx))}
				>
					{t("guestMachineDisconnect")}
				</Button>{" "}
				<Button type="button" hierarchy="tertiary" disabled={action.pending} onClick={() => setConfirm(true)}>
					{t("guestMachineRevoke")}
				</Button>
			</div>
			<ErrorLine text={action.error} />
			{confirm && (
				<ConfirmSheet
					title={t("guestMachineRevokeTitle")}
					text={t("guestMachineRevokeNote")}
					act={t("guestMachineRevoke")}
					onClose={() => setConfirm(false)}
					onConfirm={async (ctx) => {
						await manage.disconnect({ mode: "revoke" }, ctx);
					}}
				/>
			)}
		</Stack>
	);
}
