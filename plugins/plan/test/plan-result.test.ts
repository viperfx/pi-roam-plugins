import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import {
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import {
	CODEMODE_TOOL_NAME,
	fauxAssistantMessage,
	fauxToolCall,
	ToolResultEntry,
} from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { SessionPlan } from "../contract.ts";
import { previewPlanMarkdown, proposedOrder } from "../markdown.ts";
import { planResultRevision, proposalSubject } from "../result-subject.ts";

it("uses top-level Markdown headings and source identities, ignoring headings without visible steps", () => {
	const preview = previewPlanMarkdown(
		[
			"- [ ] Before headings",
			"",
			"# Empty section",
			"",
			"## Investigate ##",
			"",
			"1. [x] Duplicate",
			"   ### Nested heading",
			"   - [ ] Duplicate",
			"",
			"> ## Quote",
			"> - [ ] Example",
			"",
			"```markdown",
			"## Fenced",
			"- [x] Example",
			"```",
			"",
			"## <!-- no section -->",
			"- [ ] Still investigating",
			"",
			"Fix and",
			"verify <em>now</em>",
			"--------------",
			"- [-] <img src=x onerror=alert(1)>",
			"",
			"## Investigate",
			"- [ ] Duplicate",
			"",
			"## No tasks follow",
		].join("\r\n"),
	);
	assert.deepEqual(
		preview.sections.map(({ heading, steps }) => [heading?.label, steps.map(({ step }) => step)]),
		[
			[undefined, ["Before headings"]],
			["Investigate", ["Duplicate", "Duplicate", "Still investigating"]],
			["Fix and verify now", ["<img src=x onerror=alert(1)>"]],
			["Investigate", ["Duplicate"]],
		],
	);
	const offsets = preview.sections.flatMap(({ steps }) => steps.map(({ from }) => from));
	assert.equal(new Set(offsets).size, 6);
	assert.equal(preview.sections[2]?.steps[0]?.status, "in_progress");
	assert.deepEqual(preview.summary, { completed: 1, total: 6, pending: 4, inProgress: 1, percent: 17 });
	assert.equal(preview.omittedBefore, 0);
	assert.equal(preview.omittedAfter, 0);
	const flat = previewPlanMarkdown("- [ ] One\n- [x] Two");
	assert.equal(flat.sections.length, 1);
	assert.equal(flat.sections[0]?.heading, undefined);
	assert.deepEqual(
		flat.sections[0]?.steps.map(({ step }) => step),
		["One", "Two"],
	);
	assert.deepEqual(previewPlanMarkdown("# No checklist").sections, []);
});

it("keeps headings for the visible steps and counts the whole plan", () => {
	const preview = previewPlanMarkdown(
		[
			"# Starting",
			...Array.from({ length: 5 }, (_, i) => `- [ ] Step ${i + 1}`),
			"",
			"## Done",
			"- [x] Completed step",
			"",
			"## Current",
			"- [-] Keep this step",
			"- [x] Last completed step",
		].join("\n"),
	);
	assert.equal(preview.omittedBefore, 2);
	assert.equal(preview.omittedAfter, 0);
	assert.equal(preview.summary.total, 8);
	assert.equal(preview.summary.completed, 2);
	assert.deepEqual(
		preview.sections.map(({ heading }) => heading?.label),
		["Starting", "Done", "Current"],
	);
	assert.deepEqual(
		preview.sections.flatMap(({ steps }) => steps.map(({ step }) => step)),
		["Step 3", "Step 4", "Step 5", "Completed step", "Keep this step", "Last completed step"],
	);
});

it("centres the current step, clamps the window at either end, and shows the tail without a current step", () => {
	for (const [current, omittedBefore, omittedAfter] of [
		[1, 0, 4],
		[5, 2, 2],
		[10, 4, 0],
		[undefined, 4, 0],
	] as const) {
		const markdown = Array.from({ length: 10 }, (_, i) => `- [${i + 1 === current ? "-" : " "}] Step ${i + 1}`).join(
			"\n",
		);
		const preview = previewPlanMarkdown(markdown);
		assert.equal(preview.omittedBefore, omittedBefore);
		assert.equal(preview.omittedAfter, omittedAfter);
		assert.equal(preview.summary.total, 10);
		const steps = preview.sections.flatMap((section) => section.steps);
		assert.deepEqual(
			steps.map(({ step }) => step),
			Array.from({ length: 6 }, (_, i) => `Step ${omittedBefore + i + 1}`),
		);
		assert.equal(steps.find(({ status }) => status === "in_progress")?.step, current ? `Step ${current}` : undefined);
	}
});

it("accepts only positive safe revision-only subjects", () => {
	assert.equal(planResultRevision({ revision: 1 }), 1);
	for (const subject of [
		undefined,
		null,
		{},
		{ revision: -1 },
		{ revision: 0 },
		{ revision: 0.5 },
		{ revision: "1" },
		{ revision: Number.MAX_SAFE_INTEGER + 1 },
		{ revision: 1, markdown: "private" },
	]) {
		assert.equal(planResultRevision(subject), undefined);
	}
});

it("rejects ambiguous runs, attached content, partial moves and malformed subjects", () => {
	const saved = "- [ ] One\n- [x] Two\n- [-] Three";
	const plan = proposedOrder(saved, [3, 1, 2]);
	assert.deepEqual(plan?.proposed, ["- [-] Three", "- [ ] One", "- [x] Two"]);
	for (const order of [[1], [1, 2], [2, 2], [3, 1], [2, 1, 3], [4, 3], [2, 0], [1.5, 2], [7, 6, 5, 4, 3, 2, 1]])
		assert.equal(proposedOrder(saved, order), undefined);
	for (const markdown of [
		`${saved}\n  note`,
		`${saved}\n  - [ ] Child`,
		saved.replace("Three", "One"),
		saved.replace("Two", "Two\n\n## Next"),
		saved.replace("Two", "A".repeat(121)),
	])
		assert.equal(proposedOrder(markdown, [3, 2]), undefined);
	const valid = { revision: 1, order: [2, 1], basis: "a".repeat(64), conversation: "1" };
	for (const change of [
		{ revision: 0 },
		{ conversation: "bad" },
		{ basis: "x" },
		{ order: [2, 2] },
		{ markdown: "Hidden" },
	])
		assert.equal(proposalSubject({ ...valid, ...change }), undefined);
});

it("keeps only checked reorder metadata on proposals, revisions on mutations and neither on failures", async (test) => {
	const root = await mkdtemp(join(tmpdir(), "plan-result-worker-"));
	test.after(() => rm(root, { recursive: true, force: true }));
	const plugin = await stagePlugin(root, "plan", ["@lezer/markdown", "@lezer/common", "@lezer/highlight"]);
	const server = await testServer({ plugins: [root, TEST_MODEL_PROVIDER] }, context);
	test.after(() => server.close(context));
	const harness = await testHarness(server, { plugins: [plugin] }, context);
	try {
		const code = `
			const plan = tools.rcarmo__plan__plan;
			const markdown = '# Starting\\n- [ ] Private step\\n- [ ] Next';
			await tools.rcarmo__plan__write({ markdown });
			const request = { action: 'propose', order: [2,1], expectedRevision: 1 };
			const receipt = await plan(request);
			if (JSON.stringify(receipt).includes("Private") || receipt.revision !== 1) throw Error("proposal leaked or wrote");
			for (const bad of [{expectedRevision: 2}, {order: [2,2]}, {markdown: "Never write"}]) {
				try { await plan({...request, ...bad}); } catch {}
			}
			const reread = await plan({ action: 'read' });
			if (reread.markdown !== markdown || reread.revision !== 1) throw Error("plan changed");
			await plan({ action: 'get' });
			await plan({ expectedRevision: 1 });
			await tools.rcarmo__plan__read({});
			try { await tools.rcarmo__plan__write({ markdown, expectedRevision: 0 }); } catch {}
			try { await tools.rcarmo__plan__write({ markdown: '- [-] One\\n- [-] Two' }); } catch {}
			await plan({ markdown });
			await plan({ action: 'set', markdown });
			await tools.rcarmo__plan__patch({ patches: [{ operation: 'update', index: 1, status: 'completed' }] });
			await tools.rcarmo__plan__edit({ oldText: 'Private step', newText: 'Another step' });
			await tools.rcarmo__plan__update({ plan: [{ step: 'Flat plan', status: 'pending' }] });
			return await tools.rcarmo__plan__reset({});`;
		harness.respond([
			() => fauxAssistantMessage(fauxToolCall(CODEMODE_TOOL_NAME, { code }), { stopReason: "toolUse" }),
			() => fauxAssistantMessage("Done with the calls."),
		]);
		assert.equal((await harness.ask("Exercise Plan tools", context)).status, "done");
		const open = await harness.harness(context);
		const conv = await open.durable.conversation(conversationId(ROOT_CONVERSATION), context);
		const entries = await conv!.entries({ order: "descending" }, 20, undefined, context);
		const results = entries.items.filter(ToolResultEntry.is);
		assert.equal(results.length, 1);
		const result = results[0]?.model?.[0];
		assert.ok(result?.role === "toolResult" && result.toolName === CODEMODE_TOOL_NAME);
		const { calls } = result.details as { calls: { name: string; status: string; subject?: unknown }[] };
		const proposal = proposalSubject(calls[1]?.subject);
		assert.ok(proposal);
		assert.deepEqual(proposal.order, [2, 1]);
		assert.equal(proposal.conversation, ROOT_CONVERSATION);
		assert.equal(proposal.revision, 1);
		assert.deepEqual(
			calls.map(({ name, status, subject }) => [name.replace(/^rcarmo__plan__/, ""), status, subject]),
			[
				["write", "ok", { revision: 1 }],
				["plan", "ok", proposal],
				["plan", "error", {}],
				["plan", "error", {}],
				["plan", "error", {}],
				["plan", "ok", {}],
				["plan", "ok", {}],
				["plan", "ok", {}],
				["read", "ok", undefined],
				["write", "error", {}],
				["write", "error", {}],
				["plan", "ok", { revision: 2 }],
				["plan", "ok", { revision: 3 }],
				["patch", "ok", { revision: 4 }],
				["edit", "ok", { revision: 5 }],
				["update", "ok", { revision: 6 }],
				["reset", "ok", { revision: 7 }],
			],
		);
		assert.match(harness.results().at(-1)?.text ?? "", /"revision":7/);
		const outsider = await person(server, { name: "Without access" }, context);
		await assert.rejects(
			harness.host.root(
				async (call) => {
					const plan = await call.get(SessionPlan, { session: harness.session });
					try {
						return await plan.readPlan!({}, call);
					} finally {
						plan.release();
					}
				},
				context,
				{ principal: outsider },
			),
		);
	} finally {
		await harness.close(context);
	}
});
