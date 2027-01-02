// Session Plan checklist side-pane (`~side/rcarmo.plan.pane`) for `rcarmo.plan`.
// Uses a local Markdown draft and adheres to Elanor's side-pane bar and button hierarchy.

import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { Button, Text } from "@earendil-works/elanor-react";
import { type Context, type SessionId, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type Access,
	ConfirmSheet,
	ErrorLine,
	NotAvailable,
	RowNote,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { LoadingStatus } from "../../shared/loading-status/loading-status.tsx";
import { usePaneCloseProtection } from "../../shared/pane-close/protection.ts";
import { ChecklistStatusGlyph } from "./checklist-preview.tsx";
import {
	type PlanItemStatus,
	type PlanMutationResult,
	parsePlanMarkdown,
	SessionPlanV2,
	type StructuredSessionPlan,
	summarisePlan,
} from "./contract.ts";
import { PlanPane } from "./contract.web.ts";
import { proposedOrder, reviewableOrder } from "./markdown.ts";
import { messages } from "./messages.ts";
import { OrderReview } from "./order-review.tsx";
import styles from "./plan.module.css";
import { PlanSource } from "./plan-source.tsx";
import { type Offer, usePlanDestination, usePlanOffer } from "./proposal.web.tsx";

const PLAN_STATE_READ = ["plan"] as const;

type Draft = {
	readonly base: StructuredSessionPlan;
	readonly origin?: ConversationKey;
	readonly markdown: string;
};

type Confirmation = {
	readonly kind: "reset" | "overwrite";
	readonly plan: StructuredSessionPlan;
};

// A confirmed overwrite pins the newly reviewed remote source instead of the original draft base.
function writeGuard(draft: Draft | null, plan: StructuredSessionPlan, overwrite = false) {
	if (!draft?.origin) return { expectedRevision: plan.revision };
	const base = overwrite ? plan : draft.base;
	return { expectedRevision: base.revision, expectedMarkdown: base.markdown };
}

function hasDraftConflict(draft: Draft, current: StructuredSessionPlan, markdown = draft.markdown): boolean {
	// A replacement can reuse a revision. A proposal always requires its exact reviewed base.
	if (draft.origin) return current.revision !== draft.base.revision || current.markdown !== draft.base.markdown;
	return current.markdown !== draft.base.markdown && current.markdown !== markdown;
}

export function PlanSidePane({ session, conversation, route }: SidePartProps<ConversationKey | undefined>) {
	const targetConversation = route.value ?? conversation;
	return <PlanSessionHost conversation={targetConversation} key={session} session={session} />;
}

function PlanSessionHost({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const { t } = useMessages(messages);
	const hold = useHeld(SessionPlanV2, { session }, PLAN_STATE_READ);
	usePlanDestination(
		session,
		conversation,
		hold.kind === "ready"
			? !hold.held.can.read || !hold.held.can.send || hold.held.data.plan.session !== session
			: hold.kind !== "loading",
	);

	if (hold.kind === "loading") {
		return (
			<div className={styles.view} data-plan-pane="loading">
				<LoadingStatus label={t("loading")} />
			</div>
		);
	}

	if (hold.kind === "unavailable") {
		return (
			<div className={styles.view} data-plan-pane="unavailable">
				<NotAvailable />
				<RowNote>{hold.why ?? t("unavailable")}</RowNote>
			</div>
		);
	}

	if (hold.kind === "failed") {
		return (
			<div className={styles.view} data-plan-pane="failed">
				<ErrorLine text={hold.error} />
			</div>
		);
	}

	if (hold.held.data.plan.session !== session || !hold.held.can.read) return <NotAvailable />;
	const writer = hold.held.can.send;

	return <PlanChecklistView conversation={conversation} livePlan={hold.held.data.plan} writer={writer} />;
}

export function PlanChecklistView({
	conversation,
	livePlan,
	writer,
}: {
	readonly conversation: ConversationKey;
	readonly livePlan: StructuredSessionPlan;
	readonly writer: Access<typeof SessionPlanV2, "send"> | undefined;
}) {
	const { t } = useMessages(messages);
	const canWrite = writer !== undefined;

	const action = useAction(writer);
	const [draft, setDraft] = useState<Draft | null>(null);
	const editor = useRef<EditorView | null>(null);
	const reviewButton = useRef<HTMLButtonElement>(null);
	const cancelButton = useRef<HTMLButtonElement>(null);
	const [review, setReview] = useState<{ draft: Draft; agent?: Offer } | null>(null);
	const [responsePlan, setResponsePlan] = useState<StructuredSessionPlan | null>(null);
	const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
	const [confirmPending, setConfirmPending] = useState(false);
	useLayoutEffect(() => {
		if (!canWrite) setConfirmation(null);
	}, [canWrite]);
	const [feedback, setFeedback] = useState<{ revision: number; text: string; kind: "ok" | "warning" | "info" }>();

	// An RPC result may arrive before its state update, or after a newer revision has already arrived.
	const currentPlan = responsePlan && responsePlan.revision > livePlan.revision ? responsePlan : livePlan;
	const editing = draft !== null;
	const busy = action.pending || confirmPending;
	// The Plan entry has one tab per area even with a conversation in its route.
	usePaneCloseProtection(
		PlanPane.part,
		livePlan.session,
		draft !== null && (busy || (draft.markdown !== draft.base.markdown && draft.markdown !== currentPlan.markdown)),
	);
	const draftConflict = draft !== null && hasDraftConflict(draft, currentPlan);
	const activeMarkdown = draft?.markdown ?? currentPlan.markdown;
	const canSendPlan =
		!busy && !draftConflict && activeMarkdown.trim() !== "" && (!draft?.origin || draft.origin === conversation);
	const blocked = editing || busy || !!confirmation || !canWrite;
	const { slot, offer } = usePlanOffer(currentPlan, conversation, blocked);
	useLayoutEffect(() => {
		if (!offer || review?.agent === offer) return;
		if (blocked || editor.current || !slot.claim(offer)) {
			slot.close(offer);
			return;
		}
		const fresh = { base: currentPlan, markdown: currentPlan.markdown, origin: conversation };
		setDraft(fresh);
		setReview({ draft: fresh, agent: offer });
		setFeedback(undefined);
	}, [offer, slot, blocked, review, currentPlan, conversation]);
	useLayoutEffect(() => {
		const agent = review?.agent;
		if (agent) return () => slot.close(agent);
	}, [review, slot]);
	const parsed = useMemo(() => parsePlanMarkdown(activeMarkdown), [activeMarkdown]);
	const summary = useMemo(() => summarisePlan(parsed.plan), [parsed.plan]);

	// A review is bound to this exact immutable draft (including its original shared revision).
	// Unlike normal saves, even a new revision with identical Markdown invalidates it.
	const order = useMemo(() => {
		if (
			!canWrite ||
			busy ||
			confirmation ||
			!draft ||
			draft.base.revision !== currentPlan.revision ||
			draft.base.markdown !== currentPlan.markdown
		)
			return;
		if (review?.agent) {
			if (offer !== review.agent) return;
			return proposedOrder(currentPlan.markdown, offer.proposal.order);
		}
		return reviewableOrder(currentPlan.markdown, draft.markdown);
	}, [canWrite, busy, confirmation, draft, currentPlan.revision, currentPlan.markdown, review, offer]);
	const reviewing = !!order && review?.draft === draft;
	useLayoutEffect(() => {
		if (review && !reviewing) {
			setReview(null);
			if (document.activeElement === document.body && !busy) {
				if (canWrite) editor.current?.focus();
				else cancelButton.current?.focus();
			}
		}
	}, [review, reviewing, busy, canWrite]);

	function applyOrder(choice: "draft" | "saved") {
		const view = editor.current;
		if (
			!reviewing ||
			!review ||
			!order ||
			!view ||
			view.state.readOnly ||
			(review.agent && slot.get().offer !== review.agent) ||
			view.state.doc.toString() !== review.draft.markdown
		)
			return;
		setReview(null);
		if (choice === (review.agent ? "draft" : "saved")) {
			const { from, to } = order;
			const insert = review.agent ? order.proposed.join("\n") : review.draft.base.markdown.slice(from, to);
			view.dispatch({
				changes: { from, to, insert },
				annotations: isolateHistory.of("full"),
			});
		}
		view.focus();
	}

	function applyMutationOutcome(result: PlanMutationResult, success: string) {
		const snapshot = result.ok ? result.plan : result.current;
		setResponsePlan((previous) => (previous && previous.revision > snapshot.revision ? previous : snapshot));
		if (result.ok) setDraft(null);
		setFeedback({
			revision: snapshot.revision,
			text: result.ok ? success : t("statusConflict"),
			kind: result.ok ? "ok" : "warning",
		});
	}

	function startEditing() {
		if (busy || !writer) return;
		setDraft({ base: currentPlan, markdown: currentPlan.markdown });
		setFeedback(undefined);
	}

	function cancelEditing() {
		if (busy) return;
		setDraft(null);
		setFeedback({ revision: currentPlan.revision, text: t("statusDiscarded"), kind: "info" });
	}

	function saveDraft(markdown: string) {
		if (!writer || busy || confirmation || !draft || hasDraftConflict(draft, currentPlan, markdown)) return;
		void action.run(async (ctx) => {
			if (markdown === currentPlan.markdown && currentPlan.adopted) {
				setDraft(null);
				return;
			}
			const result = await writer.write({ markdown, ...writeGuard(draft, currentPlan) }, ctx);
			applyMutationOutcome(result, t("statusSaved"));
		});
	}

	function handleToggleItem(index: number) {
		if (!writer || busy || confirmation || editing) return;
		void action.run(async (ctx) => {
			const result = await writer.toggle({ index, expectedRevision: currentPlan.revision }, ctx);
			applyMutationOutcome(result, result.ok ? `v${result.plan.revision}` : "");
		});
	}

	async function handleConfirm(ctx: Context) {
		if (!writer || action.pending || !confirmation) return;
		const { kind, plan } = confirmation;
		const { revision } = plan;
		const conflictMessage = t(kind === "reset" ? "resetConflict" : "overwriteConflict");
		if (
			revision !== currentPlan.revision ||
			plan.markdown !== currentPlan.markdown ||
			(kind === "overwrite" && !draft)
		)
			throw new Error(conflictMessage);
		setConfirmPending(true);
		try {
			const result =
				kind === "reset"
					? await writer.reset({ expectedRevision: revision }, ctx)
					: await writer.write({ markdown: draft!.markdown, ...writeGuard(draft, plan, true) }, ctx);
			if (ctx.abortSignal?.aborted) return;
			if (!result.ok) {
				setResponsePlan((previous) =>
					previous && previous.revision > result.current.revision ? previous : result.current,
				);
				throw new Error(conflictMessage);
			}
			applyMutationOutcome(result, t(kind === "reset" ? "statusReset" : "statusSaved"));
		} finally {
			setConfirmPending(false);
		}
	}

	function handleSubmitToModel() {
		if (!writer || confirmation || !canSendPlan) return;
		void action.run(async (ctx) => {
			const result = await writer.submit(
				{
					conversation,
					...writeGuard(draft, currentPlan),
					...(activeMarkdown !== currentPlan.markdown ? { markdown: activeMarkdown } : {}),
					requestId: uuidv7(),
				},
				ctx,
			);
			applyMutationOutcome(result, t("statusSubmitted"));
		});
	}

	const statusLabelFor = (s: PlanItemStatus): string =>
		s === "completed" ? t("statusCompleted") : s === "in_progress" ? t("statusInProgress") : t("statusPending");

	const status = feedback?.revision === currentPlan.revision ? feedback : undefined;
	const statusClass =
		status?.kind === "warning"
			? `${styles.statusInline} ${styles.statusInlineWarning}`
			: status?.kind === "ok"
				? `${styles.statusInline} ${styles.statusInlineOk}`
				: styles.statusInline;

	return (
		<section
			aria-label={t("paneTitle")}
			className={styles.view}
			data-plan-editing={editing ? "" : undefined}
			data-plan-pane="ready"
		>
			<header className={styles.bar}>
				<div className={styles.metaCluster}>
					<div className={styles.progress} data-plan-percent={summary.percent} data-plan-progress="">
						<progress
							aria-description={t("progressCount", summary.completed, summary.total)}
							aria-label={t("progressLabel")}
							className={styles.progressBar}
							max={Math.max(summary.total, 1)}
							value={summary.completed}
						/>
						<span aria-hidden="true" className={styles.progressText} data-plan-progress-text="">
							{t("progressText", summary.completed, summary.total, summary.percent)}
						</span>
					</div>
					<output className={statusClass} data-plan-footer="" data-plan-revision="">
						{status?.text ?? (currentPlan.adopted ? `v${currentPlan.revision}` : t("statusDefault"))}
					</output>
				</div>

				{canWrite || editing ? (
					<div className={styles.headTools} data-plan-toolbar="">
						{editing ? (
							<>
								<span data-plan-cancel="" style={{ display: "contents" }}>
									<Button
										className={styles.quiet}
										density="compact"
										disabled={busy}
										hierarchy="tertiary"
										onClick={cancelEditing}
										ref={cancelButton}
									>
										{t("cancelButton")}
									</Button>
								</span>
								{canWrite ? (
									<>
										{order && !review?.agent ? (
											<Button
												aria-expanded={reviewing}
												density="compact"
												hierarchy="secondary"
												onClick={() => setReview(reviewing ? null : { draft })}
												ref={reviewButton}
												type="button"
											>
												{t("reviewOrder")}
											</Button>
										) : null}
										{draftConflict ? (
											<span data-plan-overwrite="" style={{ display: "contents" }}>
												<Button
													aria-haspopup="dialog"
													density="compact"
													disabled={busy}
													hierarchy="secondary"
													onClick={() => setConfirmation({ kind: "overwrite", plan: currentPlan })}
												>
													{t("overwriteButton")}
												</Button>
											</span>
										) : null}
										<span data-plan-save="" style={{ display: "contents" }}>
											<Button
												density="compact"
												disabled={busy || draftConflict}
												onClick={() => saveDraft(draft.markdown)}
											>
												{t("doneButton")}
											</Button>
										</span>
									</>
								) : null}
							</>
						) : (
							<>
								<span data-plan-reset="" style={{ display: "contents" }}>
									<Button
										aria-haspopup="dialog"
										className={styles.quiet}
										density="compact"
										disabled={busy}
										hierarchy="tertiary"
										onClick={() => setConfirmation({ kind: "reset", plan: currentPlan })}
										type="button"
									>
										{t("resetButton")}
									</Button>
								</span>
								<span data-plan-edit="" style={{ display: "contents" }}>
									<Button
										className={styles.quiet}
										density="compact"
										disabled={busy}
										hierarchy="tertiary"
										onClick={startEditing}
									>
										{t("editButton")}
									</Button>
								</span>
							</>
						)}
						{canWrite ? (
							<span data-plan-submit="" style={{ display: "contents" }}>
								<Button
									density="compact"
									disabled={!canSendPlan}
									hierarchy="secondary"
									onClick={handleSubmitToModel}
								>
									{t(editing ? "saveAndSendButton" : "sendButton")}
								</Button>
							</span>
						) : null}
					</div>
				) : null}
			</header>

			<ErrorLine text={action.error} />
			{!canWrite ? (
				<div data-plan-readonly="">
					<RowNote>{t("readOnlyNotice")}</RowNote>
				</div>
			) : null}
			{draftConflict ? (
				<div className={styles.conflictBanner} data-plan-conflict="" role="alert">
					{t("statusDraftConflict", draft.base.revision, currentPlan.revision)}
				</div>
			) : null}

			{reviewing && order && review ? (
				<OrderReview
					order={order}
					agent={!!review.agent}
					revision={review.draft.base.revision}
					onApply={applyOrder}
					onClose={() => {
						setReview(null);
						if (review.agent) editor.current?.focus();
						else reviewButton.current?.focus();
					}}
				/>
			) : null}
			{editing ? (
				<PlanSource
					className={styles.source}
					editor={editor}
					initialMarkdown={draft.markdown}
					label={t("markdownLabel")}
					onChange={(markdown) => setDraft((previous) => previous && { ...previous, markdown })}
					onSave={saveDraft}
					writable={canWrite && !busy && confirmation === null}
				/>
			) : (
				<div className={styles.scrollBody}>
					<div className={styles.readingMeasure}>
						{parsed.explanation ? (
							<blockquote className={styles.quote} data-plan-explanation="">
								<Text>{parsed.explanation}</Text>
							</blockquote>
						) : null}

						{parsed.plan.length === 0 ? (
							<p className={styles.empty} data-plan-empty="">
								{t("emptyItems")}
							</p>
						) : (
							<ol className={styles.list} data-plan-items="">
								{parsed.plan.map((item, idx) => {
									const itemClass =
										item.status === "in_progress"
											? `${styles.item} ${styles.itemInProgress}`
											: item.status === "completed"
												? `${styles.item} ${styles.itemCompleted}`
												: styles.item;
									const iconClass =
										item.status === "completed"
											? `${styles.statusBtn} ${styles.iconCompleted}`
											: item.status === "in_progress"
												? `${styles.statusBtn} ${styles.iconInProgress}`
												: `${styles.statusBtn} ${styles.iconPending}`;

									return (
										<li
											className={itemClass}
											data-plan-item={idx}
											data-plan-status={item.status}
											key={`${idx}-${item.step}`}
										>
											<button
												aria-label={`${statusLabelFor(item.status)}: ${item.step}`}
												className={iconClass}
												data-plan-toggle={idx}
												disabled={!canWrite || busy}
												onClick={() => void handleToggleItem(idx)}
												title={statusLabelFor(item.status)}
												type="button"
											>
												<ChecklistStatusGlyph status={item.status} />
											</button>
											<span
												className={
													item.status === "completed"
														? `${styles.stepText} ${styles.stepTextCompleted}`
														: styles.stepText
												}
											>
												{item.step}
											</span>
										</li>
									);
								})}
							</ol>
						)}
					</div>
				</div>
			)}
			{canWrite && confirmation ? (
				<ConfirmSheet
					act={t(confirmation.kind === "reset" ? "confirmResetButton" : "confirmOverwriteButton")}
					onClose={() => setConfirmation(null)}
					onConfirm={handleConfirm}
					text={
						confirmation.kind === "reset"
							? t("resetConsequence")
							: t("overwriteConsequence", confirmation.plan.revision)
					}
					title={t(confirmation.kind === "reset" ? "resetQuestion" : "overwriteQuestion")}
				>
					{confirmation.kind === "overwrite" ? (
						<details>
							<summary>{t("reviewSharedPlan", confirmation.plan.revision)}</summary>
							<pre className={styles.overwritePreview}>{confirmation.plan.markdown}</pre>
						</details>
					) : null}
				</ConfirmSheet>
			) : null}
		</section>
	);
}
