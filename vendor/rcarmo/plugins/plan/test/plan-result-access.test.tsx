// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import { Button } from "@earendil-works/elanor-react";
import { allow, constant, BACKGROUND_CONTEXT as context, deny } from "@earendil-works/pi-roam/v1";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { useHeld, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { type ToolCall, ToolCards } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { fixturePage } from "../../../shared/test/component.ts";
import { ChecklistPreview } from "../checklist-preview.tsx";
import { defaultSessionPlanSnapshot, SessionPlanV2, structuredPlanDetails } from "../contract.ts";
import planWeb from "../web.tsx";

const session = ids.session("result-access");
const noRead = [] as const;
const call: ToolCall = {
	name: "rcarmo__plan__write",
	toolCall: "script-1:0",
	session,
	status: "done",
	args: { kind: "object", value: { markdown: "Sensitive argument: do not fall back" } },
	output: "Sensitive output: do not fall back",
	images: [],
	diagnostics: [],
	subject: { revision: 1 },
};

function ResultFixture() {
	const card = useRegistry(ToolCards)?.get(call.name)?.value.card;
	const Result = card?.result;
	const hold = useHeld(SessionPlanV2, { session }, noRead);
	return (
		<div data-result-fixture={hold.kind}>
			{Result && card.hasResult?.(call) ? <Result call={call} inline /> : null}
		</div>
	);
}

function StandaloneChecklist() {
	const [reversed, setReversed] = useState(false);
	const steps = [
		{ id: "waiting", label: "Repeated label", status: "pending" },
		{ id: "now", label: "Repeated label", status: "in_progress" },
	] as const;
	return (
		<ChecklistPreview
			action={<Button onClick={() => setReversed(!reversed)}>Reverse order</Button>}
			omittedBefore="One earlier item"
			omittedAfter="Two later items"
			progress="No items done"
			sections={[{ id: "section", heading: "Review", steps: reversed ? steps.toReversed() : steps }]}
			statusLabels={{ pending: "Waiting", in_progress: "Current", completed: "Done" }}
			title="Standalone checklist"
		/>
	);
}

it("renders standalone props and preserves item identity when repeated labels move", async (test) => {
	const page = await fixturePage({ facets: [] }, context);
	test.after(() => page.close(context));
	await page.render(<StandaloneChecklist />);
	const preview = within(await page.screen.findByRole("region", { name: "Standalone checklist" }));
	assert.equal(preview.getByRole("heading", { name: "Review" }).textContent, "Review");
	assert.equal(preview.getByText("No items done").textContent, "No items done");
	assert.equal(preview.getByText("One earlier item").textContent, "One earlier item");
	assert.ok(
		preview.getByText("One earlier item").compareDocumentPosition(preview.getByRole("heading", { name: "Review" })) &
			Node.DOCUMENT_POSITION_FOLLOWING,
	);
	assert.ok(
		preview.getAllByRole("listitem")[1]!.compareDocumentPosition(preview.getByText("Two later items")) &
			Node.DOCUMENT_POSITION_FOLLOWING,
	);
	const current = preview.getAllByRole("listitem")[1];
	assert.equal(current?.textContent, "Current Repeated label");
	assert.equal(current?.getAttribute("aria-current"), "step");
	const action = preview.getByRole("button", { name: "Reverse order" });
	await page.user.click(action);
	await waitFor(() => assert.ok(preview.getAllByRole("listitem")[0] === current));
});

for (const admitted of [false, true]) {
	it(`renders a settled Plan result ${admitted ? "for an admitted reader" : "only if Read is admitted"}`, async (test) => {
		const plan = structuredPlanDetails({
			...defaultSessionPlanSnapshot(session),
			adopted: true,
			markdown: "- [x] Admitted revision text",
			revision: 1,
		});
		const page = await fixturePage(
			{
				builtIns: ["things", "chrome", "commands", "preferences", "sessions", "transcript", "mentions", "layout"],
				facets: [{ name: "rcarmo.plan", facet: planWeb }],
				serve: [
					{
						session,
						serve: (host) => {
							const unexpected = async () => {
								throw new Error("The transcript only reads the plan watch");
							};
							host.serve(
								SessionPlanV2,
								() => ({
									plan: () => constant(plan),
									readPlan: unexpected,
									write: unexpected,
									edit: unexpected,
									patch: unexpected,
									update: unexpected,
									toggle: unexpected,
									reset: unexpected,
									submit: unexpected,
								}),
								{
									admit: () =>
										constant(admitted ? allow({ granted: ["read"] as const }) : deny("No Plan Read")),
								},
							);
						},
					},
				],
			},
			context,
		);
		test.after(() => page.close(context));
		await page.render(<ResultFixture />);
		await waitFor(() =>
			assert.equal(
				document.querySelector("[data-result-fixture]")?.getAttribute("data-result-fixture"),
				admitted ? "ready" : "unavailable",
			),
		);
		await page.loaded();
		assert.equal(document.querySelectorAll("[data-checklist-preview]").length, admitted ? 1 : 0);
		assert.equal(document.body.textContent?.includes("Admitted revision text"), admitted);
		assert.equal(document.body.textContent?.includes("Sensitive"), false);
		assert.equal(
			document.querySelectorAll("[data-checklist-preview] button").length,
			0,
			"no opener outside a session area",
		);
	});
}
