import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { useHeld, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, type ToolCall, type ToolCard, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo } from "react";
import { ChecklistPreview } from "./checklist-preview.tsx";
import { SessionPlanV2 } from "./contract.ts";
import { PlanPane } from "./contract.web.ts";
import { previewPlanMarkdown } from "./markdown.ts";
import { messages } from "./messages.ts";
import { ProposalCard } from "./proposal.web.tsx";
import { PLAN_NAMESPACE, planResultRevision, proposalSubject } from "./result-subject.ts";

const PLAN_READ = ["plan"] as const;

function settledPlanRevision(call: ToolCall): number | undefined {
	return call.status === "done" ? planResultRevision(call.subject) : undefined;
}

function settledProposal(call: ToolCall) {
	return call.status === "done" && call.name === `${PLAN_NAMESPACE}__plan` ? proposalSubject(call.subject) : undefined;
}

export const planResultCard: ToolCard = {
	hasResult: (call) => settledPlanRevision(call) !== undefined || settledProposal(call) !== undefined,
	result: ({ call, inline }) => {
		const proposal = settledProposal(call);
		if (inline && proposal) return <ProposalCard proposal={proposal} session={call.session} />;
		const revision = settledPlanRevision(call);
		return inline && revision !== undefined ? <PlanResult revision={revision} session={call.session} /> : null;
	},
};

function PlanResult({ revision, session }: { readonly revision: number; readonly session: SessionId }) {
	const hold = useHeld(SessionPlanV2, { session }, PLAN_READ);
	const plan = hold.kind === "ready" && hold.held.can.read ? hold.held.data.plan : undefined;
	if (!plan?.adopted || plan.revision !== revision || plan.session !== session || plan.plan.length === 0) return null;
	return <PlanPreview markdown={plan.markdown} />;
}

function previewLabel(label: string): string {
	const limit = 180;
	return label.length <= limit ? label : `${label.slice(0, limit).toWellFormed()}…`;
}

function PlanPreview({ markdown }: { readonly markdown: string }) {
	const { t } = useMessages(messages);
	const side = useSessionSide();
	const parts = useRegistry(SessionParts);
	const paneOffered = parts?.some(
		(part) => part.slot === "side" && part.part === PlanPane.part && part.opens === "menu",
	);
	const { sections, summary, omittedBefore, omittedAfter } = useMemo(() => previewPlanMarkdown(markdown), [markdown]);
	if (sections.length === 0) return null;

	return (
		<ChecklistPreview
			action={
				side && paneOffered ? (
					<Button density="compact" hierarchy="tertiary" onClick={() => side.open(PlanPane)}>
						{t("openPlan")}
					</Button>
				) : undefined
			}
			omittedBefore={omittedBefore > 0 ? t("previewOmittedBefore", omittedBefore) : undefined}
			omittedAfter={omittedAfter > 0 ? t("previewOmittedAfter", omittedAfter) : undefined}
			progress={t("previewCount", summary.completed, summary.total)}
			sections={sections.map(({ heading, steps }) => ({
				id: heading?.from ?? "untitled",
				heading: heading ? previewLabel(heading.label) : undefined,
				steps: steps.map(({ from, step, status }) => ({ id: from, label: previewLabel(step), status })),
			}))}
			statusLabels={{
				completed: t("statusCompleted"),
				in_progress: t("statusInProgress"),
				pending: t("statusPending"),
			}}
			title={t("paneTitle")}
		/>
	);
}
