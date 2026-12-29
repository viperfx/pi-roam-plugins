import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { useHeld, useMessages, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, type ToolCall, type ToolCard, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo } from "react";
import { ChecklistPreview } from "./checklist-preview.tsx";
import { SessionPlan } from "./contract.ts";
import { PlanPane } from "./contract.web.ts";
import { previewPlanMarkdown } from "./markdown.ts";
import { messages } from "./messages.ts";
import { planResultRevision } from "./result-subject.ts";

const PLAN_READ = ["plan"] as const;

function settledPlanRevision(call: ToolCall): number | undefined {
	return call.status === "done" ? planResultRevision(call.subject) : undefined;
}

export const planResultCard: ToolCard = {
	hasResult: (call) => settledPlanRevision(call) !== undefined,
	result: ({ call, inline }) => {
		const revision = settledPlanRevision(call);
		return inline && revision !== undefined ? <PlanResult revision={revision} session={call.session} /> : null;
	},
};

function PlanResult({ revision, session }: { readonly revision: number; readonly session: SessionId }) {
	const hold = useHeld(SessionPlan, { session }, PLAN_READ);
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
	const { sections, summary, omitted } = useMemo(() => previewPlanMarkdown(markdown), [markdown]);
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
			omitted={omitted > 0 ? t("previewOmitted", omitted) : undefined}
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
