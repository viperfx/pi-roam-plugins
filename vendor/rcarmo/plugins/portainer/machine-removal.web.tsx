import { Button, Stack } from "@earendil-works/elanor-react";
import { type Context, formatTime, type Static } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	ConfirmSheet,
	ErrorLine,
	RowList,
	RowNote,
	type ThingSettingsProps,
	useAction,
	useHeld,
	useMessages,
	useWorkspace,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import type { ContainerMachine } from "./machine-contract.ts";
import { MachineRemoval, MachineRemovalReports, type RemovalHistory, type ReviewedTarget } from "./machine-removal.ts";
import { messages } from "./messages.ts";

const READ = [] as const;
const PARAMS = {} as const;
const REPORT_DATE = { dateStyle: "medium", timeStyle: "short" } as const;

export function MachineRemovalSettings({
	workspace,
	thing,
	held,
	readOnly,
	kept,
}: ThingSettingsProps<typeof ContainerMachine>) {
	const { t } = useMessages(messages);
	const place = useWorkspace(workspace, READ);
	const mayDetach = !readOnly && kept === null && place.kind === "ready" && place.held.can.move !== undefined;
	const hold = useHeld(MachineRemoval, mayDetach ? { workspace } : undefined, READ);
	const [open, setOpen] = useState(false);
	const cancellation = useAction();
	if (!mayDetach || hold.kind !== "ready") return null;
	const { plain } = hold.held;
	return (
		<Stack gap="small">
			<RowNote>{t("machineRemoveKeep")}</RowNote>
			<Button type="button" hierarchy="tertiary" onClick={() => setOpen(true)}>
				{t("machineRemoveTitle")}
			</Button>
			{open && (
				<RemovalConfirm
					mayReview={held.can.use !== undefined}
					onClose={() => setOpen(false)}
					review={(ctx) => plain.review({ machine: thing }, ctx)}
					cancel={(review) => void cancellation.overlap((ctx) => plain.cancel({ review }, ctx))}
					detach={(ctx) => plain.detach({ machine: thing }, ctx)}
					deleteReviewed={(review, ctx) => plain.deleteReviewed({ review }, ctx)}
				/>
			)}
		</Stack>
	);
}

type Review = { review: string; target: ReviewedTarget };
function RemovalConfirm({
	mayReview,
	onClose,
	review,
	cancel,
	detach,
	deleteReviewed,
}: {
	mayReview: boolean;
	onClose: () => void;
	review: (ctx: Context) => Promise<Review>;
	cancel: (review: string) => void;
	detach: (ctx: Context) => Promise<unknown>;
	deleteReviewed: (receipt: string, ctx: Context) => Promise<unknown>;
}) {
	const { t } = useMessages(messages);
	const [checked, setChecked] = useState(false);
	const [receipt, setReceipt] = useState<Review>();
	// Closing or losing Use invalidates this review, even if inspection is still pending.
	const intent = useRef<{ generation: number; receipt?: Review }>({ generation: 0 });
	const clearReview = useCallback(() => {
		intent.current.generation++;
		if (intent.current.receipt) cancel(intent.current.receipt.review);
		intent.current.receipt = undefined;
		setReceipt(undefined);
	}, [cancel]);
	useLayoutEffect(() => {
		if (mayReview) return;
		clearReview();
		setChecked(false);
	}, [mayReview, clearReview]);
	const [confirming, setConfirming] = useState(false);
	const reviewing = useAction();
	return (
		<ConfirmSheet
			title={t("machineRemoveTitle")}
			text={t("machineRemoveKeep")}
			act={mayReview && checked ? t("machineRemoveDelete") : t("machineRemoveDetach")}
			onClose={() => {
				clearReview();
				onClose();
			}}
			onConfirm={async (ctx) => {
				if (checked && (!mayReview || !receipt || reviewing.pending))
					throw new Error(t("machineRemoveReviewFirst"));
				setConfirming(true);
				try {
					if (checked && receipt) {
						intent.current.receipt = undefined;
						setReceipt(undefined);
						await deleteReviewed(receipt.review, ctx);
					} else await detach(ctx);
				} finally {
					setConfirming(false);
				}
			}}
		>
			{mayReview && (
				<RowList>
					<CheckRow
						checked={checked}
						disabled={confirming || reviewing.pending}
						label={t("machineRemoveAlsoDelete")}
						onChange={(next) => {
							setChecked(next);
							clearReview();
						}}
					/>
				</RowList>
			)}
			{mayReview && checked && (
				<Stack gap="small">
					<RowNote>{t("machineRemoveWarning")}</RowNote>
					<RowNote>{t("machineRemovalResultHint")}</RowNote>
					<Button
						type="button"
						hierarchy="tertiary"
						pending={reviewing.pending}
						disabled={confirming}
						onClick={() => {
							if (reviewing.pending) return;
							clearReview();
							const generation = intent.current.generation;
							void reviewing.run(async (ctx) => {
								const next = await review(ctx);
								if (intent.current.generation !== generation) cancel(next.review);
								else {
									intent.current.receipt = next;
									setReceipt(next);
								}
							});
						}}
					>
						{t("machineRemoveReview")}
					</Button>
					<ErrorLine text={reviewing.error} />
					{receipt && <TargetNote target={receipt.target} />}
				</Stack>
			)}
		</ConfirmSheet>
	);
}

function TargetNote({ target: { sourceName, environment, container } }: { target: ReviewedTarget }) {
	const { t } = useMessages(messages);
	return (
		<RowNote>
			<span style={{ overflowWrap: "anywhere" }}>
				{t("machineRemoveReviewed", sourceName, environment, container)}
			</span>
		</RowNote>
	);
}

export function MachineRemovalOutcomes() {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState(false);
	const [history, setHistory] = useState<Static<typeof RemovalHistory>>();
	const hold = useHeld(MachineRemovalReports, open ? PARAMS : undefined, READ);
	const action = useAction();
	return (
		<Stack gap="small">
			<Button type="button" hierarchy="tertiary" onClick={() => setOpen((old) => !old)} aria-expanded={open}>
				{t("machineRemovalHistory")}
			</Button>
			{open && (
				<>
					{hold.kind === "loading" && <LoadingStatus label={t("machineRemovalHistoryLoading")} />}
					{hold.kind === "failed" && <ErrorLine text={hold.error} />}
					{hold.kind === "ready" && (
						<Button
							type="button"
							hierarchy="tertiary"
							pending={action.pending}
							onClick={() => void action.run(async (ctx) => setHistory(await hold.held.plain.recent({}, ctx)))}
						>
							{t("machineRemovalReadHistory")}
						</Button>
					)}
					<ErrorLine text={action.error} />
					{history &&
						(history.length > 0 ? (
							<RowList>
								{history.map(({ review, name, at, target, outcome }) => (
									<ValueRow
										key={review}
										label={name || t("machineTitle")}
										value={
											<Stack gap="small">
												<RowNote>
													{t(
														"machineRemovalWhen",
														formatTime(at, REPORT_DATE),
														t("machineRemovalStatus", outcome),
													)}
												</RowNote>
												<TargetNote target={target} />
											</Stack>
										}
									/>
								))}
							</RowList>
						) : (
							<RowNote>{t("machineRemovalHistoryEmpty")}</RowNote>
						))}
				</>
			)}
		</Stack>
	);
}
