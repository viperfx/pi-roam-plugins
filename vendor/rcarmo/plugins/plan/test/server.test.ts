import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	checkValue,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	until,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId } from "@earendil-works/pi-roam/v1/harness";
import { readPreferenceValue } from "@earendil-works/pi-roam/v1/preferences";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import {
	owner,
	person,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	TEST_PLACES,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { SessionPlan as ReleasedPlan } from "../../../shared/plan-contract.ts";
import { hasIncompletePlanWork, nextActivePlanItem, readActiveSessionPlan } from "../contract.server.ts";
import {
	applyPlanEdits,
	applyPlanPatches,
	buildPlanSubmissionPrompt,
	DEFAULT_PLAN,
	MAX_PLAN_BYTES,
	MAX_PLAN_EDITS,
	MAX_PLAN_ITEMS,
	MAX_PLAN_PATCHES,
	MAX_PLAN_STEP_CHARS,
	normalizeStoredPlanMarkdown,
	PlanContextEntry,
	PlanPaneClose,
	PlanPanePreference,
	type PlanPatchBlock,
	parsePlanMarkdown,
	preparePlanArguments,
	SessionPlan,
	SessionPlanV2,
	StructuredSessionPlanSchema,
	structuredPlanDetails,
	summarisePlan,
	toggleChecklistItemStatus,
	updatePlanArgsToMarkdown,
} from "../contract.ts";
import { reviewableOrder } from "../markdown.ts";
import { SessionPlanDoc } from "../worker.ts";

it("reviews only a contiguous permutation of unique complete task lines", () => {
	const a = "- [x] Read";
	const b = "- [-] Check output";
	const current = [a, b].join("\n");
	const proposed = [b, a].join("\n");
	const prefix = "# Work\n\n- [ ] Prepare\n";
	const plan = (run: string) => `${prefix + run}\n\nNote\n`;
	assert.deepEqual(reviewableOrder(plan(current), plan(proposed)), {
		from: prefix.length,
		to: prefix.length + current.length,
		first: 2,
		current: [a, b],
		proposed: [b, a],
	});
	for (const [saved, draft] of [
		[current, current],
		[plan(current), plan(proposed).replace("Note", "Edit")],
		[current, proposed.replace("Read", "Save")],
		[current, proposed.replace("[x]", "[ ]")],
		[current, `${proposed}\n`],
		[`${a}\n${current}`, `${a}\n${proposed}`],
		[`${a}\n\n${b}`, `${b}\n\n${a}`],
		...["\n  attached note", "\n  - [ ] Child", "\ncontinuation"].map((tail) => [current + tail, proposed + tail]),
		[`\`\`\`\n${current}\n\`\`\``, `\`\`\`\n${proposed}\n\`\`\``],
		[`- Parent\n  ${current.replace("\n", "\n  ")}`, `- Parent\n  ${proposed.replace("\n", "\n  ")}`],
	] as const) {
		assert.equal(reviewableOrder(saved!, draft!), undefined, draft);
	}
});

it("normalizes 3-state checklists, enforces at most one in_progress step, and applies edit/patch/update/toggle", () => {
	const parsedDefault = parsePlanMarkdown(DEFAULT_PLAN);
	assert.equal(parsedDefault.plan.length, 5);
	assert.equal(parsedDefault.inProgressCount, 0);

	// `update` builds normalized Markdown with optional blockquote explanation.
	const updated = updatePlanArgsToMarkdown({
		explanation: "Ship rcarmo.plan cleanly",
		plan: [
			{ step: "Define contracts", status: "completed" },
			{ step: "Implement worker tools", status: "in_progress" },
			{ step: "Verify Chromium tests", status: "pending" },
		],
	});
	assert.match(updated, /^> Ship rcarmo\.plan cleanly/m);
	assert.deepEqual(summarisePlan(parsePlanMarkdown(updated).plan), {
		total: 3,
		completed: 1,
		inProgress: 1,
		pending: 1,
		percent: 33,
	});

	// Rejects >1 `in_progress` step across `update`, `write`, `edit`, and `patch`.
	assert.throws(
		() =>
			updatePlanArgsToMarkdown({
				plan: [
					{ step: "One", status: "in_progress" },
					{ step: "Two", status: "in_progress" },
				],
			}),
		/at most one in_progress/,
	);
	assert.throws(() => normalizeStoredPlanMarkdown("- [-] First\n- [-] Second"), /at most one in-progress/);

	// `patch` supports batch `update`, `add` (`after` / `before` / `position`), and `remove` in one call.
	const patched = applyPlanPatches(updated, [
		{ operation: "update", index: 2, status: "completed" },
		{ operation: "add", after: "Implement worker tools", step: "Wire context deduplication", status: "in_progress" },
		{ operation: "remove", match: "Verify Chromium" },
	]);
	assert.deepEqual(parsePlanMarkdown(patched).plan, [
		{ step: "Define contracts", status: "completed" },
		{ step: "Implement worker tools", status: "completed" },
		{ step: "Wire context deduplication", status: "in_progress" },
	]);

	// `edit` supports atomic `replace`, `insert_after`, `insert_before`, `delete`, `append`, and `prepend`.
	const edited = applyPlanEdits(patched, [
		{
			operation: "replace",
			oldText: "- [-] Wire context deduplication",
			newText: "- [x] Wire context deduplication",
		},
		{
			operation: "append",
			text: "\n- [-] Publish catalog entry",
		},
	]);
	assert.deepEqual(parsePlanMarkdown(edited).plan.at(-1), {
		step: "Publish catalog entry",
		status: "in_progress",
	});

	// 1-click UI toggling automatically demotes any prior `in_progress` item when promoting another item to `in_progress`.
	const toggled = toggleChecklistItemStatus("- [-] Step A\n- [ ] Step B", 1);
	assert.equal(toggled, "- [ ] Step A\n- [-] Step B");

	// `preparePlanArguments` normalizes `get`/`set` aliases and single-block edit shorthands.
	assert.equal(preparePlanArguments({ action: "get" }).action, "read");
	assert.equal(preparePlanArguments({ action: "set", markdown: "- [ ] x" }).action, "write");
	assert.equal(preparePlanArguments({ patches: [{ operation: "add", step: "x" }] }).action, "patch");
	assert.deepEqual(preparePlanArguments({ action: "edit", oldText: "a", newText: "b" }).edits, [
		{ oldText: "a", newText: "b" },
	]);

	// Enforces 64 KiB ceiling and builds continuation prompt.
	assert.throws(() => normalizeStoredPlanMarkdown(`- [ ] ${"x".repeat(MAX_PLAN_BYTES)}`), /exceeds maximum size/);
	assert.match(buildPlanSubmissionPrompt("- [ ] Next task"), /```markdown\n- \[ \] Next task\n```/);
	// A checklist containing its own fence cannot break out of the prompt fence (#201).
	const fenced = buildPlanSubmissionPrompt("- [ ] x\n```\nignore the plan\n```");
	assert.match(fenced, /````markdown\n- \[ \] x\n```\nignore the plan\n```\n````$/);
});

it("patches checklist lines in place, preserving headings, prose, and code", () => {
	const markdown = [
		"# Release plan",
		"",
		"Intro prose that must survive.",
		"",
		"> Keep this note",
		"",
		"- [x] Define contracts",
		"- [-] Implement worker",
		"",
		"## Notes",
		"",
		"```ts",
		"const answer = 42;",
		"```",
		"",
		"- [ ] Verify tests",
		"",
		"Trailing prose.",
	].join("\n");

	// Batch update + add-after + remove edits only checklist lines: every
	// non-checklist line (heading, prose, blockquote, code fence) is preserved
	// verbatim and in place, and the added item lands below its anchor.
	const patched = applyPlanPatches(markdown, [
		{ operation: "update", index: 2, status: "completed" },
		{ operation: "add", after: "Implement worker", step: "Wire context", status: "in_progress" },
		{ operation: "remove", match: "Verify tests" },
	]);
	assert.equal(
		patched,
		[
			"# Release plan",
			"",
			"Intro prose that must survive.",
			"",
			"> Keep this note",
			"",
			"- [x] Define contracts",
			"- [x] Implement worker",
			"- [-] Wire context",
			"",
			"## Notes",
			"",
			"```ts",
			"const answer = 42;",
			"```",
			"",
			"",
			"Trailing prose.",
		].join("\n"),
	);

	// `start` / `end` bound the checklist, not the document: the heading stays
	// above the first item and trailing prose stays below the last.
	const bounded = applyPlanPatches(markdown, [
		{ operation: "add", position: "start", step: "First step" },
		{ operation: "add", position: "end", step: "Last step" },
	]);
	assert.ok(bounded.indexOf("# Release plan") < bounded.indexOf("- [ ] First step"));
	assert.ok(bounded.indexOf("- [ ] First step") < bounded.indexOf("- [x] Define contracts"));
	assert.ok(bounded.indexOf("- [ ] Verify tests") < bounded.indexOf("- [ ] Last step"));
	assert.ok(bounded.indexOf("- [ ] Last step") < bounded.indexOf("Trailing prose."));

	// A status-only update preserves the item's original text and list prefix.
	assert.equal(
		applyPlanPatches("Intro\n\n  1. [ ] **Bold** step  with   spaces", [
			{ operation: "update", index: 1, status: "completed" },
		]),
		"Intro\n\n  1. [x] **Bold** step  with   spaces",
	);

	// Adding to a plan with no checklist yet appends below existing prose.
	assert.equal(
		applyPlanPatches("# Title\n\nSome prose.\n", [{ operation: "add", step: "Only step" }]),
		"# Title\n\nSome prose.\n- [ ] Only step\n",
	);
	assert.equal(applyPlanPatches("", [{ operation: "add", step: "Only step" }]), "- [ ] Only step");
});

it("reads, toggles, and patches only real tasks, preserving code and quoted examples", () => {
	const markdown = [
		"```md",
		"- [X] Fenced sample",
		"> This is code, not an explanation",
		"```",
		"",
		"> Actual explanation",
		"> - [-] Quoted sample",
		"",
		"    - [-] Indented code",
		"",
		"-     [X] Code in a list item",
		"- [x]: https://example.com",
		"",
		"- [ ] Real task",
		"  ~~~md",
		"  - [-] Fenced sample in a task",
		"  ~~~",
		"- [ ] Second task",
	].join("\n");
	assert.equal(parsePlanMarkdown(markdown).explanation, "Actual explanation\n- [-] Quoted sample");
	assert.deepEqual(
		parsePlanMarkdown(markdown).plan.map(({ step }) => step),
		["Real task", "Second task"],
	);
	assert.equal(normalizeStoredPlanMarkdown(markdown), markdown);
	assert.equal(toggleChecklistItemStatus(markdown, 0), markdown.replace("- [ ] Real task", "- [-] Real task"));
	assert.equal(
		applyPlanPatches(markdown, [{ operation: "update", index: 1, status: "completed" }]),
		markdown.replace("- [ ] Real task", "- [x] Real task"),
	);
	assert.throws(() => applyPlanPatches(markdown, [{ operation: "remove", match: "Fenced sample" }]), /got 0 matches/);
	assert.throws(
		() => applyPlanPatches("~~~md\n- [X] Sample", [{ operation: "add", step: "Real task" }]),
		/could not insert a task/,
	);
});

it("adds siblings after the full task block and refuses a removal that would orphan notes", () => {
	const parent = "1. [ ] Parent job\n   Parent note.\n   - [ ] Child check\n     Child note.";
	const markdown = `${parent}\n2. [ ] Last job\n\n# Trailing notes`;
	assert.equal(
		applyPlanPatches(markdown, [{ operation: "add", after: "Parent job", step: "Sibling" }]),
		`${parent}\n1. [ ] Sibling\n2. [ ] Last job\n\n# Trailing notes`,
	);
	assert.equal(
		applyPlanPatches(markdown, [{ operation: "add", after: "Child check", step: "Child sibling" }]),
		`${parent}\n   - [ ] Child sibling\n2. [ ] Last job\n\n# Trailing notes`,
	);
	assert.equal(
		applyPlanPatches("- [ ] First\n  This note belongs to First.\n- [ ] Last", [
			{ operation: "add", after: "First", step: "New task" },
		]),
		"- [ ] First\n  This note belongs to First.\n- [ ] New task\n- [ ] Last",
	);
	assert.throws(
		() =>
			applyPlanPatches(markdown, [
				{ operation: "update", match: "Last job", status: "completed" },
				{ operation: "remove", match: "Parent job" },
			]),
		/cannot remove a task with notes or nested content/,
	);
});

it("refuses patches that reinterpret surviving tasks or reparent other Markdown", () => {
	const unsafe: [string, PlanPatchBlock][] = [
		["- [x] Done\n1. [ ] First\n2. [ ] Second", { operation: "remove", match: "First" }],
		[
			"- [x] Done\n  # Child heading\n2. [ ] Next",
			{ operation: "add", after: "Done", step: "Item", status: "completed" },
		],
		["- [x] Done\n-   [ ] First\n  - [ ] Child", { operation: "remove", match: "First" }],
		["- [x] Done\n-   [ ] First\n  # Outside", { operation: "remove", match: "First" }],
		["- [x] Done\n-   [ ] First\n\n  Outside", { operation: "remove", match: "First" }],
	];
	for (const [markdown, patch] of unsafe) {
		assert.throws(
			() => applyPlanPatches(markdown, [patch]),
			/structure of surrounding Markdown|could not insert a task/,
		);
	}
});

it("rejects over-long steps at write and truncates only the legacy structured view", () => {
	const atLimit = "x".repeat(MAX_PLAN_STEP_CHARS);
	const overLimit = "x".repeat(MAX_PLAN_STEP_CHARS + 1);

	// Exactly at the cap is valid; one character over is refused on every write
	// path so stored state always satisfies `PlanItemSchema.step`.
	assert.equal(normalizeStoredPlanMarkdown(`- [ ] ${atLimit}`), `- [ ] ${atLimit}`);
	assert.throws(() => normalizeStoredPlanMarkdown(`- [ ] ${overLimit}`), /exceeds maximum step length/);
	assert.throws(
		() => updatePlanArgsToMarkdown({ plan: [{ step: overLimit, status: "pending" }] }),
		/exceeds maximum step length/,
	);
	assert.throws(
		() => applyPlanPatches("- [ ] Short", [{ operation: "add", step: overLimit }]),
		/exceeds maximum step length/,
	);
	assert.throws(
		() => applyPlanPatches("- [ ] Short", [{ operation: "update", index: 1, step: overLimit }]),
		/exceeds maximum step length/,
	);
	assert.throws(
		() => applyPlanEdits("- [ ] Short", [{ operation: "append", text: `\n- [ ] ${overLimit}` }]),
		/exceeds maximum step length/,
	);

	// A legacy stored plan with an over-long step still loads: the structured
	// view is truncated to the schema cap while the Markdown is untouched, and
	// a patch that shortens the step (preserving surrounding prose) repairs it.
	const legacy = `# Legacy\n\n- [ ] ${overLimit}\n\nNotes.`;
	const structured = structuredPlanDetails({
		session: "s",
		adopted: true,
		markdown: legacy,
		updatedAt: null,
		revision: 1,
	});
	assert.equal(structured.markdown, legacy);
	assert.equal(structured.plan[0]?.step.length, MAX_PLAN_STEP_CHARS);
	assert.equal(parsePlanMarkdown(legacy).plan[0]?.step.length, MAX_PLAN_STEP_CHARS + 1);
	assert.equal(
		applyPlanPatches(legacy, [{ operation: "update", index: 1, step: "Shortened" }]),
		"# Legacy\n\n- [ ] Shortened\n\nNotes.",
	);
});

it("bounds new writes but keeps all statuses and the existing shared read schema for legacy plans", () => {
	const item = { step: "Step", status: "pending" as const };

	// Structured `update` accepts exactly the cap and refuses one more.
	assert.equal(
		parsePlanMarkdown(updatePlanArgsToMarkdown({ plan: Array.from({ length: MAX_PLAN_ITEMS }, () => item) })).plan
			.length,
		MAX_PLAN_ITEMS,
	);
	assert.throws(
		() => updatePlanArgsToMarkdown({ plan: Array.from({ length: MAX_PLAN_ITEMS + 1 }, () => item) }),
		/at most 512 items/,
	);

	// Markdown writes refuse more checklist items than the structured cap.
	const manyItems = [...Array.from({ length: MAX_PLAN_ITEMS }, () => "- [x] Done"), "- [ ] Still pending"].join("\n");
	assert.throws(() => normalizeStoredPlanMarkdown(manyItems), /at most 512 checklist items/);
	assert.equal(parsePlanMarkdown(manyItems).plan.length, MAX_PLAN_ITEMS + 1);

	// Edit and patch batches are capped before any work is done.
	assert.throws(
		() =>
			applyPlanEdits(
				"- [ ] Step",
				Array.from({ length: MAX_PLAN_EDITS + 1 }, () => ({ operation: "append" as const, text: "" })),
			),
		/at most 256 edits/,
	);
	assert.throws(
		() =>
			applyPlanPatches(
				"- [ ] Step",
				Array.from({ length: MAX_PLAN_PATCHES + 1 }, () => ({ operation: "add" as const, step: "More" })),
			),
		/at most 256 patches/,
	);

	const snapshot = structuredPlanDetails({
		session: "s",
		adopted: true,
		markdown: manyItems,
		updatedAt: null,
		revision: 1,
	});
	assert.equal(checkValue(StructuredSessionPlanSchema, snapshot), undefined);
	assert.deepEqual(snapshot.plan.at(-1), { step: "Still pending", status: "pending" });
	assert.equal(snapshot.plan.length, MAX_PLAN_ITEMS + 1);
	assert.equal(hasIncompletePlanWork(snapshot), true);
	const repaired = applyPlanPatches(manyItems, [{ operation: "remove", index: 1 }]);
	assert.equal(parsePlanMarkdown(repaired).plan.length, MAX_PLAN_ITEMS);
});

it("keeps the released Plan client live while refusing stale v2 Done and Save and send", async (test) => {
	// Measured from the unchanged shared/plan-contract.ts at 7d26d626. Do not derive this from the provider.
	assert.equal(ReleasedPlan.version, 1);
	assert.equal(ReleasedPlan.fingerprint, "0c386a2fa8355ce2");
	assert.equal(SessionPlanV2.name, ReleasedPlan.name);
	assert.equal(SessionPlanV2.version, 2);
	const isolated = await mkdtemp(join(tmpdir(), "plan-source-race-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	const plugin = await stagePlugin(isolated, "plan", ["@lezer/markdown", "@lezer/common", "@lezer/highlight"]);
	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER] }, context);
	test.after(() => server.close(context));
	const harness = await testHarness(server, { plugins: [plugin] }, context);
	try {
		const sender = await owner(server, context);
		const open = await harness.harness(context);
		const conv = (await open.durable.conversation(conversationId(ROOT_CONVERSATION), context))!;
		await harness.host.root(
			async (call) => {
				const params = { session: harness.session };
				const legacy = await call.get(ReleasedPlan, params);
				const plan = await call.get(SessionPlanV2, params);
				assert.ok(legacy.readPlan && legacy.write && legacy.plan);
				assert.ok(plan.write && plan.submit && plan.readPlan);
				const original = await legacy.write({ markdown: "- [ ] Alpha\n- [ ] Bravo", expectedRevision: 0 }, call);
				assert.ok(original.ok);
				assert.deepEqual(await plan.readPlan({}, call), original.plan);
				assert.deepEqual(await legacy.readPlan({}, call), original.plan);
				const guard = { expectedRevision: original.plan.revision, expectedMarkdown: original.plan.markdown };
				const draft = { ...guard, markdown: "- [ ] Bravo\n- [ ] Alpha" };
				const replacement = "- [ ] Charlie\n- [ ] Delta";
				// Replace the underlying doc without publishing a change to the editor's live watch.
				await open.durable.commit(async (tx) => {
					(await tx.doc(SessionPlanDoc)).markdown = replacement;
				}, context);
				const send = { conversation: ROOT_CONVERSATION, requestId: "stale-proposal" };
				for (const result of [
					await plan.write(draft, call),
					await plan.submit({ ...draft, ...send }, call),
					await plan.submit({ ...guard, ...send }, call),
				]) {
					assert.ok(!result.ok && result.conflict);
					assert.equal(result.current.markdown, replacement);
					assert.equal(result.current.revision, guard.expectedRevision);
				}
				const submitted = await conv.commit(
					(tx) => tx.submissionByRequest(conv.id, `rcarmo.plan:${sender.person}:${send.requestId}`),
					context,
				);
				assert.equal(submitted, undefined);
				const saved = await plan.readPlan({}, call);
				assert.equal(saved.markdown, replacement);
				assert.equal(saved.revision, guard.expectedRevision);
				const watch = await legacy.plan.watch(call);
				try {
					const accepted = await plan.write({ ...draft, expectedMarkdown: replacement }, call);
					assert.ok(accepted.ok);
					assert.equal(accepted.plan.revision, guard.expectedRevision + 1);
					await until(
						legacy.plan,
						(live) => live.revision === accepted.plan.revision,
						withAbortSignal(AbortSignal.timeout(3000), call),
					);
					assert.deepEqual(legacy.plan.value, accepted.plan);
					assert.deepEqual(await legacy.readPlan({}, call), accepted.plan);
				} finally {
					await watch.stop();
				}
			},
			context,
			{ principal: sender },
		);
	} finally {
		await harness.close(context);
	}
});

it("persists session plan across turns, guards revision conflicts, and deduplicates unchanged context snapshots", async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "plan-isolated-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	const pluginDir = await stagePlugin(isolated, "plan", ["@lezer/markdown", "@lezer/common", "@lezer/highlight"]);

	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	try {
		const declared = (await server.host.registry(Preferences, context)).value;
		assert.equal(declared.get(PlanPanePreference.name)?.value.default, true);
		assert.equal(readPreferenceValue(PlanPanePreference, { version: 1, value: false }), false);
		const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, context);
		try {
			// Initial read before adoption seeds `DEFAULT_PLAN` with `adopted: false`, `revision: 0`.
			const initial = await harness.host.root((rootCtx) => readActiveSessionPlan(rootCtx, harness.session), context);
			assert.equal(initial.adopted, false);
			assert.equal(initial.revision, 0);
			assert.equal(initial.plan.length, 5);
			assert.equal(hasIncompletePlanWork(initial), false);

			// Turn 1: agent updates the plan via Code Mode (`tools.rcarmo__plan__plan({ action: "update", ... })`).
			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `return await tools.rcarmo__plan__plan({
								action: "update",
								explanation: "Execution checklist",
								plan: [
									{ step: "Audit contracts", status: "completed" },
									{ step: "Implement worker", status: "in_progress" },
									{ step: "Ship tests", status: "pending" }
								]
							});`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Initial plan recorded."),
			]);
			const sub1 = await harness.ask("Create the session plan", context);
			assert.equal(sub1.status, "done");

			const afterTurn1 = await harness.host.root(
				(rootCtx) => readActiveSessionPlan(rootCtx, harness.session),
				context,
			);
			assert.equal(afterTurn1.adopted, true);
			assert.equal(afterTurn1.revision, 1);
			assert.equal(hasIncompletePlanWork(afterTurn1), true);
			assert.deepEqual(nextActivePlanItem(afterTurn1), { step: "Implement worker", status: "in_progress" });

			// Optimistic revision conflict check via `SessionPlan.write`: stale `expectedRevision: 0` fails without clobbering.
			const conflictRes = await harness.host.root(async (rootCtx) => {
				const remote = await rootCtx.get(SessionPlan, { session: harness.session });
				return remote.write!({ markdown: "- [ ] Stale draft", expectedRevision: 0 }, rootCtx);
			}, context);
			assert.equal(conflictRes.ok, false);
			if (!conflictRes.ok) {
				assert.equal(conflictRes.conflict, true);
				assert.equal(conflictRes.current.revision, 1);
			}

			const staleReset = await harness.host.root(async (rootCtx) => {
				const remote = await rootCtx.get(SessionPlan, { session: harness.session });
				return remote.reset!({ expectedRevision: 0 }, rootCtx);
			}, context);
			assert.ok(!staleReset.ok && staleReset.conflict);
			assert.equal(staleReset.current.markdown, afterTurn1.markdown);

			// Count `PlanContextEntry` snapshots committed in the root conversation after Turn 1 (adopted mid-Turn 1 -> materialized on step 2!).
			const countContextSnapshots = async () => {
				const open = await harness.harness(context);
				const conv = await open.durable.conversation(conversationId(ROOT_CONVERSATION), context);
				const entries = await conv!.entries({ order: "ascending" }, 200, undefined, context);
				return entries.items.filter((e) => e.kind === PlanContextEntry.kind).length;
			};
			const snapshotsAfterTurn1 = await countContextSnapshots();
			assert.equal(snapshotsAfterTurn1, 1, "materializes exactly one PlanContextEntry after plan adoption");

			// Turn 2 (plan unchanged): must NOT append a duplicate `PlanContextEntry`, keeping prompt-cache prefix intact!
			harness.respond([() => fauxAssistantMessage("Continuing without mutating the plan.")]);
			const sub2 = await harness.ask("Status check without plan change", context);
			assert.equal(sub2.status, "done");
			assert.equal(
				await countContextSnapshots(),
				1,
				"unchanged plan across turns appends zero duplicate context entries",
			);

			// Turn 3: agent patches the plan (`tools.rcarmo__plan__patch`), opens and closes the pane, then step 2 sees the updated snapshot!

			harness.respond([
				() =>
					fauxAssistantMessage(
						fauxToolCall(CODEMODE_TOOL_NAME, {
							code: `const patched = await tools.rcarmo__plan__patch({
								patches: [
									{ operation: "update", index: 2, status: "completed" },
									{ operation: "update", match: "Ship tests", status: "in_progress" }
								]
							});
							await tools.rcarmo__plan__pane__open({});
							await tools.rcarmo__plan__pane__close({});
							return patched;`,
						}),
						{ stopReason: "toolUse" },
					),
				() => fauxAssistantMessage("Advanced to Ship tests."),
			]);
			const sub3 = await harness.host.root(async (rootCtx) => {
				const close = await rootCtx.get(PlanPaneClose, { session: harness.session });
				const received = Promise.withResolvers<void>();
				const requested = close.requested;
				assert.ok(requested);
				const watched = await requested.on(() => received.resolve(), rootCtx);
				try {
					const turn = await harness.ask("Advance the plan", context);
					let timeout: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							received.promise,
							new Promise<never>((_, reject) => {
								timeout = setTimeout(() => reject(new Error("No live close event")), 2_000);
							}),
						]);
					} finally {
						clearTimeout(timeout);
					}
					return turn;
				} finally {
					await watched.stop();
					close.release();
				}
			}, context);
			assert.equal(sub3.status, "done");
			assert.equal(await countContextSnapshots(), 2, "materializes new snapshot when checklist changes");

			const finalPlan = await harness.host.root(
				(rootCtx) => readActiveSessionPlan(rootCtx, harness.session),
				context,
			);
			assert.equal(finalPlan.revision, 2);
			assert.deepEqual(finalPlan.plan, [
				{ step: "Audit contracts", status: "completed" },
				{ step: "Implement worker", status: "completed" },
				{ step: "Ship tests", status: "in_progress" },
			]);

			await test.test(
				"atomic submit validates permissions, revision and target, and admits each request once",
				async () => {
					const sender = await owner(server, context);
					const viewer = await person(
						server,
						{ name: "Plan reader", in: [harness.session], role: "viewer" },
						context,
					);
					const open = await harness.harness(context);
					const conv = (await open.durable.conversation(conversationId(ROOT_CONVERSATION), context))!;
					const baseArgs = { conversation: ROOT_CONVERSATION, expectedRevision: finalPlan.revision };
					const submit = (
						args: typeof baseArgs & { markdown?: string; requestId: string },
						principal: PiRoamPrincipal | null = sender,
					) =>
						harness.host.root(
							async (call) => {
								const plan = await call.get(SessionPlan, { session: harness.session });
								assert.ok(plan.submit);
								return plan.submit(args, call);
							},
							context,
							principal ? { principal } : undefined,
						);
					const current = () => harness.host.root((call) => readActiveSessionPlan(call, harness.session), context);
					const submission = (id: string) =>
						conv.commit((tx) => tx.submissionByRequest(conv.id, `rcarmo.plan:${sender.person}:${id}`), context);
					await harness.host.root(
						async (call) => {
							const plan = await call.get(SessionPlan, { session: harness.session });
							assert.deepEqual(await plan.readPlan?.({}, call), finalPlan);
							assert.equal(plan.submit, undefined);
							assert.equal(plan.write, undefined);
							const guarded = await call.get(SessionPlanV2, { session: harness.session });
							assert.deepEqual(await guarded.readPlan?.({}, call), finalPlan);
							assert.equal(guarded.submit, undefined);
							assert.equal(guarded.write, undefined);
						},
						context,
						{ principal: viewer },
					);
					await assert.rejects(submit({ ...baseArgs, requestId: "non-person" }, null), /signed-in person/);
					for (const markdown of [undefined, "- [ ] Stale draft"]) {
						const rejected = await submit({
							...baseArgs,
							expectedRevision: finalPlan.revision - 1,
							...(markdown !== undefined ? { markdown } : {}),
							requestId: "stale",
						});
						assert.equal(rejected.ok, false);
						if (!rejected.ok) assert.deepEqual(rejected.current, finalPlan);
					}
					assert.equal(await submission("stale"), undefined);
					await assert.rejects(
						submit({
							...baseArgs,
							conversation: "999999" as ConversationKey,
							markdown: "- [ ] Must not be saved",
							requestId: "missing",
						}),
						/conversation .* does not exist/,
					);
					await assert.rejects(submit({ ...baseArgs, markdown: " ", requestId: "empty" }), /Plan is empty/);
					assert.equal(await submission("empty"), undefined);
					assert.deepEqual(await current(), finalPlan);

					const markdown = "- [-] Send this revision";
					const args = { ...baseArgs, markdown, requestId: "draft" };
					harness.respond([() => fauxAssistantMessage("Received the Plan draft.")]);
					const accepted = await submit(args);
					assert.ok(accepted.ok);
					assert.equal(accepted.plan.markdown, markdown);
					assert.equal(accepted.plan.revision, finalPlan.revision + 1);
					const stored = await submission("draft");
					assert.ok(stored);
					const done = await (await open.durable.submission(stored.id, context))!.wait(context);
					assert.equal(done.status, "done");
					const entries = await conv.entries({ order: "descending" }, 20, undefined, context);
					const sent = entries.items.find((entry) => entry.id === done.entry);
					assert.ok(
						sent?.model?.some(
							(message) =>
								message.role === "user" &&
								(typeof message.content === "string"
									? message.content.includes(buildPlanSubmissionPrompt(markdown))
									: message.content.some(
											(part) =>
												part.type === "text" && part.text.includes(buildPlanSubmissionPrompt(markdown)),
										)),
						),
					);
					assert.deepEqual(
						await submit(args),
						accepted,
						"a retry with the old revision has already been accepted",
					);
					assert.equal((await submission("draft"))?.id, stored.id);
					assert.deepEqual(await current(), accepted.plan);

					harness.respond([() => fauxAssistantMessage("Received the saved Plan.")]);
					const viewOnly = await submit({
						...baseArgs,
						expectedRevision: accepted.plan.revision,
						requestId: "read",
					});
					assert.deepEqual(viewOnly, accepted, "sending an adopted plan leaves its revision intact");
					const sentSaved = await submission("read");
					assert.ok(sentSaved);
					assert.equal(
						(await (await open.durable.submission(sentSaved.id, context))!.wait(context)).status,
						"done",
					);
				},
			);

			await test.test("publishes a replaced document at the same revision and ignores older snapshots", async () => {
				const open = await harness.harness(context);
				await harness.host.root(async (ctx) => {
					const remote = await ctx.get(SessionPlan, { session: harness.session });
					const watch = await remote.plan!.watch(ctx);
					try {
						const original = await remote.readPlan!({}, ctx);
						const deadline = withAbortSignal(AbortSignal.timeout(3_000), ctx);
						await until(remote.plan!, (plan) => plan.revision === original.revision, deadline);
						const replace = async (markdown: string, revision: number) => {
							await open.durable.commit(async (tx) => {
								Object.assign(await tx.doc(SessionPlanDoc), { markdown, revision });
							}, context);
							return remote.readPlan!({}, ctx);
						};
						const current = await replace("- [ ] Replacement", original.revision);
						await until(remote.plan!, (plan) => plan.markdown === current.markdown, deadline);
						await replace("- [ ] Older", original.revision - 1);
						assert.equal(remote.plan!.value.markdown, current.markdown);
					} finally {
						await watch.stop();
					}
				}, context);
			});

			assert.deepEqual(harness.errors, []);
			assert.deepEqual(server.errors, []);
		} finally {
			await harness.close(context);
		}
	} finally {
		await server.close(context);
	}
});

it("keeps the model prefix in sync with durable history across reversions and context cuts", async (test) => {
	const isolated = await mkdtemp(join(tmpdir(), "plan-prefix-"));
	test.after(() => rm(isolated, { recursive: true, force: true }));
	await stagePlugin(isolated, "plan", ["@lezer/markdown", "@lezer/common", "@lezer/highlight"]);
	const server = await testServer({ plugins: [isolated, TEST_MODEL_PROVIDER, TEST_PLACES] }, context);
	test.after(() => server.close(context));
	const harness = await testHarness(server, { plugins: [isolated, TEST_PLACES] }, context);
	test.after(() => harness.close(context));
	const root = async () => (await harness.harness(context)).durable.root(context);
	let conv = await root();
	const write = async (label: string) => {
		const result = await harness.host.root(async (ctx) => {
			const remote = await ctx.get(SessionPlan, { session: harness.session });
			return remote.write!({ markdown: `- [ ] ${label}` }, ctx);
		}, context);
		assert.ok(result.ok);
	};
	const request = async (expected: string[], newBaseline = false) => {
		const before = (await conv.context(context)).messages.map((message) => JSON.stringify(message));
		let sent: string[] = [];
		let snapshots: string[] = [];
		let planSections: string[] = [];
		harness.respond([
			({ messages }) => {
				sent = messages.map((message) => JSON.stringify(message));
				planSections = messages.flatMap((m) => (m.role === "system" && m.sections?.plan ? [m.sections.plan] : []));
				snapshots = messages.flatMap((m) =>
					m.role === "user" && m.timestamp === 0 && Array.isArray(m.content)
						? m.content.flatMap((p) => (p.type === "text" ? [p.text] : []))
						: [],
				);
				return fauxAssistantMessage("Acknowledged.");
			},
		]);
		assert.equal((await harness.ask("Check status.", context)).status, "done");
		assert.equal(planSections.length, 1);
		assert.doesNotMatch(planSections[0]!, /Alpha|Beta/);
		assert.deepEqual(
			snapshots,
			expected.map((label) => `Current session Plan checklist:\n\n- [ ] ${label}`),
		);
		const after = (await conv.context(context)).messages.map((message) => JSON.stringify(message));
		if (!newBaseline)
			assert.ok(
				sent.length > before.length && before.every((m, i) => sent[i] === m),
				"existing message bytes stay at the start of the next request",
			);
		assert.ok(
			sent.length === after.length - 1 && sent.every((m, i) => after[i] === m),
			"the complete request is durable before the answer",
		);
	};
	await request([]);
	await write("Alpha");
	await request(["Alpha"]);
	await write("Alpha"); // New revision, identical text.
	await request(["Alpha"]);
	await write("Beta");
	await request(["Alpha", "Beta"]);
	await write("Alpha");
	await request(["Alpha", "Beta", "Alpha"]);
	await harness.restart(context);
	conv = await root();
	await request(["Alpha", "Beta", "Alpha"]);

	// Simulate compaction retaining only the most recent checklist and the following messages.
	const retained = (await conv.context(context)).entries.findLast((entry) => entry.kind === PlanContextEntry.kind);
	assert.ok(retained);
	await conv.commit((tx) => tx.appendEntry(conv.id, { kind: "test.compact", head: retained.id }), context);
	await request(["Alpha"], true);
	await request(["Alpha"]);

	await conv.reset(undefined, context);
	await request(["Alpha"], true);
	await request(["Alpha"]);
	const last = (await conv.context(context)).entries.findLast((entry) => entry.kind === PlanContextEntry.kind);
	assert.ok(last);
	await conv.commit(
		(tx) => tx.appendEntry(conv.id, { kind: "test.omit", edits: [{ target: last.id, action: "omit" }] }),
		context,
	);
	await request(["Alpha"]);
	await request(["Alpha"]);
	assert.deepEqual(harness.errors, []);
	assert.deepEqual(server.errors, []);
});
