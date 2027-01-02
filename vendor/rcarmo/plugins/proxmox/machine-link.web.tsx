import { Button, Stack } from "@earendil-works/elanor-react";
import { type WorkspaceId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { SshHost } from "@earendil-works/pi-roam/v1/ssh";
import {
	type Access,
	AddThing,
	ComputerIcon,
	ConfirmPopover,
	ErrorLine,
	RowNote,
	useAction,
	useLinks,
	useMessages,
	useThings,
	useWatch,
	useWorkspace,
} from "@earendil-works/pi-roam/v1/web";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { DashboardAction } from "../../shared/resource-dashboard/dashboard-action.tsx";
import { TargetPicker } from "../../shared/target-picker/target-picker.tsx";
import { type ClusterKind, type GuestMachineSelection, messages } from "./contract.ts";
import { GuestReadinessReview } from "./guest-readiness.web.tsx";
import styles from "./proxmox.module.css";
import type { RenderGuestCard } from "./resources.tsx";

type Edit = Access<typeof ClusterKind.contract, "edit">;

type Props = { workspace: WorkspaceId; guest: GuestMachineSelection; access: Edit };
const NO_READ = [] as const;
const SSH_HOST_START = { kind: SshHost.name } as const;

export function GuestMachineLink({
	busy,
	refresh,
	readiness,
	render,
	...props
}: Props & {
	busy: boolean;
	refresh: number;
	readiness: string | null | undefined;
	render: RenderGuestCard;
}) {
	const { t } = useMessages(messages);
	const [openedAt, setOpenedAt] = useState<number>();
	const disclosure = useRef<HTMLButtonElement>(null);
	const id = useId();
	const open = openedAt !== undefined;
	return render(
		<DashboardAction
			ref={disclosure}
			label={t("machineLinkHeading", `${props.guest.name} #${props.guest.vmid}`)}
			aria-controls={open ? id : undefined}
			aria-expanded={open}
			disabled={busy}
			focusableWhenDisabled
			onClick={() => {
				if (!busy) setOpenedAt(open ? undefined : refresh);
			}}
		>
			<ComputerIcon />
		</DashboardAction>,
		open ? (
			<div id={id}>
				{readiness !== undefined && openedAt === refresh && (
					<GuestReadinessReview access={props.access} sourceRevision={readiness} guest={props.guest} />
				)}
				<MachineLinkControls {...props} onForget={() => disclosure.current?.focus()} />
			</div>
		) : null,
	);
}

function IndependentSshActions({
	workspace,
	panel,
	disabled,
}: {
	workspace: WorkspaceId;
	panel: { current: AbortController | null };
	disabled: boolean;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const held = useWorkspace(workspace, NO_READ);
	const can = held.kind === "ready" ? held.held.can : undefined;
	const makes = useWatch(can?.present?.makes);
	const canAdd = can?.make !== undefined && makes?.includes(SshHost.name) === true;
	const [adding, setAdding] = useState(false);
	return (
		<Stack gap="small">
			{canAdd && <RowNote>{t("machineLinkIndependentNote")}</RowNote>}
			<div className={styles.itemMeta}>
				{canAdd && (
					<Button density="compact" hierarchy="secondary" disabled={disabled} onClick={() => setAdding(true)}>
						{t("machineLinkAddHost")}
					</Button>
				)}
				<Button
					density="compact"
					hierarchy="tertiary"
					disabled={disabled}
					onClick={() => links.open({ kind: "workspace", workspace }, { kind: "settings" })}
				>
					{t("machineLinkWorkspaceSettings")}
				</Button>
			</div>
			{adding && (
				<AddThing
					kind={SshHost}
					start={SSH_HOST_START}
					workspace={workspace}
					onClose={() => setAdding(false)}
					onAdded={(added) => {
						if (!panel.current) return;
						setAdding(false);
						if (added.kind === "thing") {
							links.open({ kind: "thing", thing: added.thing, workspace }, { kind: "settings" });
						}
					}}
				/>
			)}
		</Stack>
	);
}

function MachineLinkControls({ workspace, guest, access, onForget }: Props & { onForget: () => void }) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const machines = useThings(workspace, { kind: SshHost });
	const action = useAction(access);
	const lifetime = useRef<AbortController | null>(null);
	const primary = useRef<HTMLButtonElement>(null);
	const selectedBinding = useRef({ key: null as string | null, epoch: 0 });
	const wantsFocus = useRef(false);
	const [revision, setRevision] = useState<string | null>();
	const [selected, setSelected] = useState<MachineId | null>(null);
	const [review, setReview] = useState<{ review: string; registration: number; uidSuffix: string; name: string }>();
	const { type, vmid } = guest;
	const slot = { type, vmid };
	const rows =
		machines.kind === "ready"
			? machines.rows.filter(
					(row) => row.available && !row.hidden && row.kind === SshHost.name && row.ticks.includes("use"),
				)
			: [];
	const options = rows.map((row) => ({
		value: row.thing as MachineId,
		label: rows.some((other) => other !== row && other.name === row.name) ? `${row.name} · ${row.thing}` : row.name,
	}));
	const current = rows.find((row) => row.thing === selected);
	const candidateLabel = options.find((option) => option.value === selected)?.label;
	const validReview = review && current?.name === review.name ? review : undefined;
	const candidate = current ? JSON.stringify([current.thing, current.name, current.from]) : null;
	useLayoutEffect(() => {
		if (selectedBinding.current.key === candidate) return;
		selectedBinding.current = { key: candidate, epoch: selectedBinding.current.epoch + 1 };
		setReview(undefined);
	}, [candidate]);
	const refresh = () =>
		action
			.run((ctx) => access.machineLinkRevision(slot, ctx))
			.then((result) => {
				if (lifetime.current && result.kind === "done") setRevision(result.value);
			});

	useLayoutEffect(() => {
		const panel = new AbortController();
		lifetime.current = panel;
		return () => {
			lifetime.current = null;
			panel.abort();
		};
	}, []);

	// Read association metadata only on explicit expansion. The metadata read never contacts Proxmox.
	const started = useRef(false);
	useLayoutEffect(() => {
		if (!started.current) {
			started.current = true;
			void refresh();
		}
	});

	useLayoutEffect(() => {
		if (action.pending || !wantsFocus.current) return;
		wantsFocus.current = false;
		if (document.activeElement === document.body) primary.current?.focus();
	}, [action.pending]);

	return (
		<Stack gap="small" data-proxmox-machine-link="">
			<RowNote>{t("machineLinkLead")}</RowNote>
			{revision === undefined && action.pending ? <LoadingStatus label={t("machineLinkLoading")} /> : null}
			<ErrorLine text={action.error} />
			<IndependentSshActions workspace={workspace} panel={lifetime} disabled={action.pending} />
			{revision === undefined ? (
				action.error && (
					<div>
						<Button hierarchy="secondary" density="compact" onClick={() => void refresh()}>
							{t("machineLinkRetry")}
						</Button>
					</div>
				)
			) : (
				<>
					{revision !== null && (
						<div className={styles.itemMeta}>
							<Button
								density="compact"
								disabled={action.pending}
								hierarchy="secondary"
								onClick={() => {
									const panel = lifetime.current;
									if (!panel) return;
									// Keep independent SSH actions disabled until this check and its navigation finish.
									void action.run(async (ctx) => {
										const thing = await access.openMachineLink({ guest, revision }, ctx);
										if (!panel.signal.aborted)
											links.open({ kind: "thing", thing, workspace }, { kind: "settings" });
									});
								}}
							>
								{t("machineLinkOpen")}
							</Button>
							<ConfirmPopover
								act={t("machineLinkForget")}
								title={t("machineLinkForgetTitle")}
								text={t("machineLinkForgetNote")}
								onConfirm={async (ctx) => {
									const panel = lifetime.current;
									if (!panel) return;
									await access.forgetMachineLink(
										{ guest: slot, revision },
										withAbortSignal(panel.signal, ctx),
									);
									if (!panel.signal.aborted) {
										setReview(undefined);
										setRevision(null);
										onForget();
									}
								}}
								trigger={
									<Button density="compact" disabled={action.pending} hierarchy="tertiary">
										{t("machineLinkForget")}
									</Button>
								}
							/>
						</div>
					)}
					{validReview ? (
						<output>
							<RowNote>
								{t(
									"machineLinkReviewPair",
									guest.name,
									`${guest.type} #${vmid}`,
									guest.node,
									candidateLabel ?? validReview.name,
									new Date(validReview.registration).toISOString(),
									validReview.uidSuffix,
								)}
							</RowNote>
							<RowNote>{revision === null ? t("machineLinkUseNote") : t("machineLinkReplaceNote")}</RowNote>
						</output>
					) : null}
					{machines.kind === "loading" ? (
						<LoadingStatus label={t("machineLinkMachinesLoading")} />
					) : machines.kind !== "ready" ? (
						<RowNote>{t("machineLinkMachinesUnavailable")}</RowNote>
					) : options.length === 0 ? (
						<RowNote>{t("machineLinkMachinesEmpty")}</RowNote>
					) : (
						<div className={styles.itemMeta}>
							<TargetPicker
								items={options}
								label={t("machineLinkPick")}
								placeholder={t("machineLinkPick")}
								value={current ? selected : null}
								onChange={(next) => {
									if (action.pending) return;
									setSelected(next);
									setReview(undefined);
								}}
							/>
							<Button
								ref={primary}
								density="compact"
								disabled={!current || action.pending}
								pending={action.pending}
								hierarchy="secondary"
								onClick={() => {
									const panel = lifetime.current;
									if (!panel || !current || selected === null) return;
									wantsFocus.current = true;
									if (validReview) {
										const request = action.run((ctx) =>
											access.saveMachineLink(
												{ review: validReview.review },
												withAbortSignal(panel.signal, ctx),
											),
										);
										setReview(undefined);
										void request.then((result) => {
											if (!panel.signal.aborted && result.kind === "done") setRevision(result.value);
										});
									} else {
										const epoch = selectedBinding.current.epoch;
										void action
											.run((ctx) => access.reviewMachineLink({ guest, machine: selected, revision }, ctx))
											.then((result) => {
												if (
													!panel.signal.aborted &&
													epoch === selectedBinding.current.epoch &&
													result.kind === "done"
												)
													setReview(result.value);
											});
									}
								}}
							>
								{validReview ? t("machineLinkUse") : t("machineLinkReview")}
							</Button>
						</div>
					)}
				</>
			)}
		</Stack>
	);
}
