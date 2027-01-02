// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { syntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { allow, constant, BACKGROUND_CONTEXT as context, invalid } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { DESKTOP, ids, PHONE, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { useHeld, useHostedRoute, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { SessionParts, SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, getByRole, waitFor, within } from "@testing-library/dom";
import { useEffect, useState } from "react";
import {
	sidePaneId,
	TabNameReporters,
	TestSessionTabsProvider,
	tabArea,
} from "../../../shared/pane-close/test/tabs.tsx";
import { sendStandIn } from "../../../shared/send-to-agent/test/stand-in.ts";
import { type FixturePage, fixturePage } from "../../../shared/test/component.ts";
import { handledKey } from "../../../shared/test/handled-key.ts";
import {
	buildPlanSubmissionPrompt,
	DEFAULT_PLAN,
	defaultSessionPlanSnapshot,
	normalizeStoredPlanMarkdown,
	PlanPaneClose,
	PlanPanePreference,
	SessionPlanV2,
	type StructuredSessionPlan,
	structuredPlanDetails,
	toggleChecklistItemStatus,
} from "../contract.ts";
import { PlanPane, planPaneRoute } from "../contract.web.ts";
import { ProposalCard } from "../proposal.web.tsx";
import { proposalBasis } from "../result-subject.ts";
import planWeb, { PlanChecklistView, PlanIcon, PlanSidePane } from "../web.tsx";

const pi = ids.workspace("pi");
const testSession = ids.session("plan-demo");

const EMPTY_PIECE: readonly string[] = [];
const NOOP_ON_PIECE = () => {};

function StandalonePlanPane({ piece = EMPTY_PIECE }: { piece?: readonly string[] }) {
	const route = useHostedRoute(planPaneRoute, piece, NOOP_ON_PIECE);
	return (
		<div style={{ display: "flex", flexDirection: "column", width: "min(440px, 100%)", height: "560px" }}>
			<PlanSidePane conversation={ROOT_CONVERSATION} route={route} session={testSession} />
		</div>
	);
}

// Exercise a change of write access without dropping the live read or remounting the draft.
function AccessFixture({ writable }: { writable: boolean }) {
	const hold = useHeld(SessionPlanV2, { session: testSession }, ["plan"]);
	if (hold.kind !== "ready") return null;
	return (
		<div
			data-access-fixture=""
			style={{ display: "flex", flexDirection: "column", width: "min(680px, 100%)", height: "560px" }}
		>
			<PlanChecklistView
				conversation={ROOT_CONVERSATION}
				livePlan={hold.held.data.plan}
				writer={writable ? hold.held.can.send : undefined}
			/>
		</div>
	);
}

function CloseReady() {
	const hold = useHeld(PlanPaneClose, { session: testSession }, []);
	const [ready, setReady] = useState(false);
	useEffect(() => setReady(hold.kind === "ready"), [hold.kind]);
	return <span hidden data-plan-close-ready={ready ? "" : undefined} />;
}

function PreferencesRoot() {
	const Page = useRegistry(PageRoot);
	const parts = useRegistry(SessionParts);
	const planSide = parts?.find((p) => p.slot === "side" && p.part === "rcarmo.plan.pane");
	return (
		<>
			<span
				data-plan-opens={planSide?.slot === "side" ? planSide.opens : "none"}
				data-plan-keep-mounted={planSide?.slot === "side" && planSide.keepMounted}
				hidden
			/>
			<span data-plan-icon-probe="">
				<PlanIcon size={16} />
			</span>
			{Page === undefined ? null : <Page />}
		</>
	);
}

async function openPlanSource(page: FixturePage) {
	await page.user.click(document.querySelector<HTMLButtonElement>("[data-plan-edit] button")!);
	return waitFor(() => {
		const shadow = document.querySelector<HTMLElement>("[data-plan-source]")?.shadowRoot;
		const content = shadow?.querySelector<HTMLElement>(".cm-content");
		const view = content ? EditorView.findFromDOM(content) : null;
		assert.ok(shadow && content && view, "mounts the CodeMirror source editor");
		assert.equal(content.getAttribute("aria-label"), "Plan Markdown");
		assert.ok(shadow.activeElement === content, "focuses source when Edit opens");
		assert.ok(document.querySelector("[data-plan-pane] [data-selectable]") === null, "selection stays in the editor");
		assert.ok(shadow.querySelector("[data-selectable]") === null, "source is not a host selectable region");
		return { shadow, content, view };
	});
}

// Resolve the intended semantic token in the editor's shadow root, then check Chromium's rendered style.
function assertSourceStyle(view: EditorView, text: string, property: string, value: string) {
	const probe = document.createElement("span");
	probe.style.setProperty(property, value);
	probe.hidden = true;
	view.dom.after(probe);
	try {
		const style = getComputedStyle(probe);
		if (value.startsWith("var(")) assert.ok(style.getPropertyValue(value.slice(4, -1)).trim(), `defines ${value}`);
		const expected = style.getPropertyValue(property);
		const actual = [...view.contentDOM.querySelectorAll("span")]
			.filter((span) => span.textContent?.includes(text))
			.map((span) => getComputedStyle(span).getPropertyValue(property));
		assert.ok(
			actual.includes(expected),
			`styles ${text} with ${property}: ${value}; saw ${actual.join(", ") || "no matching spans"}`,
		);
	} finally {
		probe.remove();
	}
}

function assertProgress(completed: number, total: number, percent: number) {
	const pane = within(getByRole(document.body, "region", { name: "Plan" }));
	const bar = pane.getByRole<HTMLProgressElement>("progressbar", { name: "Plan progress" });
	assert.equal(pane.getAllByRole("progressbar").length, 1);
	assert.equal(bar.getAttribute("aria-description"), `${completed} of ${total} completed`);
	assert.equal(bar.value, completed);
	assert.equal(bar.max, Math.max(total, 1));
	assert.ok(bar.position >= 0, "even an empty plan has determinate progress");
	assert.equal(bar.tabIndex, -1, "the indicator does not add a keyboard stop");
	const summary = pane.getByText(`${completed}/${total} · ${percent}%`);
	assert.notEqual(getComputedStyle(summary).display, "none");
	assert.notEqual(getComputedStyle(summary).visibility, "hidden");
}

async function openWritablePlan(
	t: TestContext,
	{
		viewport = DESKTOP,
		beforeReset,
		beforeSubmit,
		piece,
		withCloseRequests = false,
	}: {
		viewport?: typeof DESKTOP;
		withCloseRequests?: boolean;
		beforeReset?: () => Promise<void>;
		beforeSubmit?: () => Promise<void>;
		piece?: readonly string[];
	} = {},
) {
	let currentPlan: StructuredSessionPlan = structuredPlanDetails({
		session: testSession,
		adopted: true,
		markdown: [
			"# Release rollout",
			"",
			"> Coordinate release rollout",
			"",
			"- [x] Audit `contracts`",
			"- [-] Build worker tools",
			"- [ ] Ship [Chromium tests](https://example.test/) with `release`",
			"",
			"~~Old scope~~",
			"",
			"<!-- a source comment -->",
		].join("\n"),
		updatedAt: "2026-12-23T12:00:00.000Z",
		revision: 1,
	});
	let pushPlanUpdate: ((next: StructuredSessionPlan, publish?: boolean) => void) | undefined;
	const submittedPrompts: string[] = [];
	const submittedRequests: {
		conversation: ConversationKey;
		expectedRevision?: number;
		expectedMarkdown?: string;
		markdown?: string;
	}[] = [];
	const writes: { markdown: string; expectedRevision?: number; expectedMarkdown?: string }[] = [];
	let requestClose: (() => void) | undefined;
	const resetRevisions: (number | undefined)[] = [];

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: testSession, kind: ids.kind("pi.sessions.session"), name: "Plan demo" }],
			},
			preferences: [[PlanPanePreference, true]],
			serve: [
				sendStandIn(testSession, () => assert.fail("proposal must not send")),
				{
					session: testSession,
					serve: (host) => {
						host.serve(
							PlanPaneClose,
							(_params, _principal, _admitted, self) => {
								const requested = self.events<Record<string, never>>();
								requestClose = () => requested.emit({});
								return { requested: () => requested };
							},
							{ admit: () => constant(allow({ granted: ["read"] as const })) },
						);
						host.serve(
							SessionPlanV2,
							(_params, _principal, _admitted, self) => {
								const cell = self.writable(currentPlan);
								pushPlanUpdate = (next, publish = true) => {
									currentPlan = next;
									if (publish) cell.set(next);
								};
								const mutate = (expectedRevision: number | undefined, fn: (md: string) => string) => {
									if (expectedRevision !== undefined && expectedRevision !== currentPlan.revision) {
										return {
											ok: false as const,
											conflict: true as const,
											current: currentPlan,
											error: "Conflict",
										};
									}
									const nextMd = fn(currentPlan.markdown);
									currentPlan = structuredPlanDetails({
										session: testSession,
										adopted: true,
										markdown: nextMd,
										updatedAt: new Date().toISOString(),
										revision: currentPlan.revision + 1,
									});
									cell.set(currentPlan);
									return { ok: true as const, plan: currentPlan };
								};
								return {
									plan: () => self.derive([cell], ([p]) => p),
									readPlan: async () => currentPlan,
									write: async ({ markdown, expectedRevision, expectedMarkdown }) => {
										writes.push({
											markdown,
											expectedRevision,
											...(expectedMarkdown === undefined ? {} : { expectedMarkdown }),
										});
										if (expectedMarkdown !== undefined && expectedMarkdown !== currentPlan.markdown) {
											cell.set(currentPlan);
											return {
												ok: false as const,
												conflict: true as const,
												current: currentPlan,
												error: "Conflict",
											};
										}
										return mutate(expectedRevision, () => normalizeStoredPlanMarkdown(markdown));
									},
									edit: async () => ({ ok: true as const, plan: currentPlan }),
									patch: async () => ({ ok: true as const, plan: currentPlan }),
									update: async () => ({ ok: true as const, plan: currentPlan }),
									toggle: async ({ index, status, expectedRevision }) =>
										mutate(expectedRevision, (md) => toggleChecklistItemStatus(md, index, status)),
									reset: async ({ expectedRevision }) => {
										resetRevisions.push(expectedRevision);
										await beforeReset?.();
										return mutate(expectedRevision, () => DEFAULT_PLAN);
									},
									submit: async ({ conversation, markdown, expectedRevision, expectedMarkdown }) => {
										submittedRequests.push({
											conversation,
											expectedRevision,
											markdown,
											...(expectedMarkdown === undefined ? {} : { expectedMarkdown }),
										});
										await beforeSubmit?.();
										if (expectedRevision !== undefined && expectedRevision !== currentPlan.revision) {
											return {
												ok: false as const,
												conflict: true as const,
												current: currentPlan,
												error: "Conflict",
											};
										}
										if (markdown !== undefined) {
											const m = mutate(expectedRevision, () => normalizeStoredPlanMarkdown(markdown));
											if (!m.ok) return m;
										}
										submittedPrompts.push(buildPlanSubmissionPrompt(currentPlan.markdown));
										return { ok: true as const, plan: currentPlan };
									},
								};
							},
							{ admit: () => constant(allow({ granted: ["read", "send"] as const })) },
						);
					},
				},
			],
			builtIns: ["things", "chrome", "commands", "preferences", "sessions", "transcript", "mentions", "layout"],
			facets: [{ name: "rcarmo.plan", facet: planWeb }],
			address: "/",
			viewport,
			colorScheme: "light",
		},
		context,
	);
	t.after(() => page.close(context));
	const planId = sidePaneId(PlanPane.part);
	const otherId = sidePaneId("rcarmo.other.pane");
	const editorArea = tabArea(planId, [otherId]);
	const cleanArea = tabArea(planId, []);
	const backgroundEditor = {
		...editorArea.tabs,
		shown: otherId,
		views: editorArea.tabs.views.map((tab) => ({ ...tab, shown: tab.pane === otherId })),
	};
	function renderAreas(background = false) {
		const tabs = background ? backgroundEditor : editorArea.tabs;
		page.render(
			withCloseRequests ? (
				<>
					<TestSessionTabsProvider value={tabs}>
						<div hidden={background} aria-hidden={background || undefined}>
							<StandalonePlanPane piece={piece} />
						</div>
					</TestSessionTabsProvider>
					<TabNameReporters tabs={tabs} part={PlanPane.part} session={testSession} pieces={[EMPTY_PIECE]} />
					<TabNameReporters
						tabs={cleanArea.tabs}
						part={PlanPane.part}
						session={testSession}
						pieces={[EMPTY_PIECE]}
					/>
					<CloseReady />
				</>
			) : (
				<StandalonePlanPane piece={piece} />
			),
		);
	}
	renderAreas();
	if (withCloseRequests) await waitFor(() => assert.ok(document.querySelector("[data-plan-close-ready]")));

	const reset = await page.screen.findByRole<HTMLButtonElement>("button", { name: "Reset" });
	assert.ok(pushPlanUpdate);
	return {
		page,
		reset,
		resetRevisions,
		submittedPrompts,
		submittedRequests,
		writes,
		pushPlanUpdate,
		plan: () => currentPlan,
		requestClose,
		renderAreas,
		editorArea,
		cleanArea,
		planId,
	};
}

it("reviews one agent proposal independently per area and never replaces an open editor", async (t) => {
	const { page, plan, writes, submittedRequests, pushPlanUpdate } = await openWritablePlan(t);
	const original = plan();
	const order = [2, 1];
	const proposal = {
		revision: original.revision,
		conversation: ROOT_CONVERSATION,
		order,
		basis: await proposalBasis(original, ROOT_CONVERSATION, order),
	};
	const planId = sidePaneId(PlanPane.part);
	const areas = [tabArea(planId, []), tabArea(planId, [])];
	const opened: number[] = [];
	const render = (writable: boolean) =>
		page.render(
			<div>
				{areas.map(({ tabs }, i) => (
					<TestSessionTabsProvider key={i === 0 ? "first" : "second"} value={tabs}>
						<SessionSideProvider
							value={{
								area: String(i),
								open: () => {
									opened.push(i);
								},
							}}
						>
							<div data-area={i}>
								<ProposalCard proposal={proposal} session={testSession} />
								<AccessFixture writable={writable || i === 1} />
							</div>
						</SessionSideProvider>
					</TestSessionTabsProvider>
				))}
			</div>,
		);
	await render(true);
	const review = { name: "Review in Plan" };
	const apply = { name: "Use in draft" };
	await waitFor(() => assert.equal(page.screen.queryAllByRole("button", review).length, 2));
	const area = (n: number) => within(document.querySelector<HTMLElement>(`[data-area="${n}"]`)!);
	const first = area(0);
	const second = area(1);
	const trigger = (n: number) => area(n).getByRole<HTMLButtonElement>("button", review);
	const source = (n: number) =>
		document
			.querySelector<HTMLElement>(`[data-area="${n}"] [data-plan-source]`)
			?.shadowRoot?.querySelector<HTMLElement>(".cm-content");
	await page.user.click(first.getByRole("button", { name: "Edit" }));
	await waitFor(() => assert.ok(trigger(0).disabled && source(0)));
	const existing = EditorView.findFromDOM(source(0)!)!;
	existing.dispatch({ changes: { from: 0, insert: "My notes\n" }, selection: { anchor: 4 } });
	assert.ok(trigger(0).disabled);
	await page.user.click(trigger(1));
	const choice = await second.findByRole<HTMLInputElement>("radio", { name: "Proposed order" });
	assert.deepEqual(opened, [1]);
	assert.equal(choice.closest("label")?.querySelector("code")?.textContent, "contracts");
	await page.user.click(choice);
	for (const viewport of [DESKTOP, PHONE]) {
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			assert.ok(document.activeElement === choice && choice.checked);
			const region = second.getByRole("region", { name: "Review order" });
			assert.ok(region.scrollWidth <= region.clientWidth);
		}
	}
	await page.user.click(second.getByRole("button", apply));
	const other = EditorView.findFromDOM(source(1)!)!;
	const proposed = original.markdown.replace(
		"- [x] Audit `contracts`\n- [-] Build worker tools",
		"- [-] Build worker tools\n- [x] Audit `contracts`",
	);
	assert.equal(other.state.doc.toString(), proposed);
	assert.equal(existing.state.doc.toString(), `My notes\n${original.markdown}`);
	assert.equal(existing.state.selection.main.head, 4);
	assert.equal(plan().revision, original.revision);
	fireEvent.keyDown(source(1)!, { key: "z", ctrlKey: true, composed: true });
	assert.equal(other.state.doc.toString(), original.markdown);
	await page.user.click(first.getByRole("button", { name: "Cancel" }));
	await page.user.click(trigger(0));
	await first.findByRole("button", apply);
	await render(false);
	await waitFor(() => assert.ok(!first.queryByRole("button", apply)));
	assert.ok(trigger(0).disabled);
	await render(true);
	await first.findByRole("button", { name: "Done" });
	await page.user.click(first.getByRole("button", { name: "Cancel" }));
	await page.user.click(trigger(0));
	await first.findByRole("button", apply);
	pushPlanUpdate(structuredPlanDetails({ ...original, markdown: original.markdown.replace("Audit", "Check") }));
	await waitFor(() => assert.equal(page.screen.queryAllByRole("button", review).length, 0));
	assert.ok(!first.queryByRole("button", apply));
	assert.deepEqual([writes, submittedRequests, page.errors], [[], [], []]);

	// Replay of the original source makes the card eligible again, but cannot reopen a review.
	pushPlanUpdate(original);
	await waitFor(() => assert.ok(trigger(1).disabled));
	assert.ok(!second.queryByRole("button", apply));
	await page.user.click(second.getByRole("button", { name: "Cancel" }));
	await page.user.click(trigger(1));
	await page.user.click(await second.findByRole("radio", { name: "Proposed order" }));
	await page.user.click(second.getByRole("button", apply));
	assert.deepEqual([writes, submittedRequests], [[], []]);
	const replaced = structuredPlanDetails({
		...original,
		markdown: original.markdown.replace("Audit", "Hidden update"),
	});
	pushPlanUpdate(replaced, false);
	await page.user.click(second.getByRole("button", { name: "Done" }));
	await second.findByRole("button", { name: "Overwrite remote" });
	const expected = { expectedRevision: original.revision, expectedMarkdown: original.markdown, markdown: proposed };
	assert.deepEqual(writes, [expected]);
	assert.equal(plan().markdown, replaced.markdown);
	assert.deepEqual(submittedRequests, []);
	assert.equal(EditorView.findFromDOM(source(1)!)!.state.doc.toString(), proposed);
	pushPlanUpdate(original);
	// The asynchronously reverified cards move both panes. Wait for their return before aiming the pointer.
	await waitFor(() => assert.equal(page.screen.queryAllByRole("button", review).length, 2));
	await waitFor(() => assert.ok(!second.getByRole<HTMLButtonElement>("button", { name: "Save and send" }).disabled));
	await page.user.click(second.getByRole("button", { name: "Save and send" }));
	await waitFor(() => assert.equal(plan().revision, original.revision + 1));
	assert.deepEqual(submittedRequests, [{ conversation: ROOT_CONVERSATION, ...expected }]);
	assert.deepEqual(writes, [expected]);
	assert.deepEqual(page.errors, []);
});

it("reviews draft order locally and disarms on edits, lost access or a new revision", async (t) => {
	const saving = Promise.withResolvers<void>();
	const { page, plan, pushPlanUpdate, writes, submittedRequests } = await openWritablePlan(t, {
		beforeSubmit: async () => {
			await saving.promise;
			throw invalid("args", "Send refused.");
		},
	});
	const original = plan();
	const a = "- [x] Audit `contracts`";
	const b = "- [-] Build worker tools";
	const proposed = original.markdown.replace(`${a}\n${b}`, `${b}\n${a}`);
	const access = (writable: boolean) => page.render(<AccessFixture writable={writable} />);
	await access(true);
	await waitFor(() => assert.ok(document.querySelector("[data-access-fixture] [data-plan-edit]")));
	const { view, shadow, content } = await openPlanSource(page);
	const button = { name: "Review order" };
	const apply = { name: "Use in draft" };
	const open = async () => {
		const trigger = await page.screen.findByRole("button", button);
		trigger.focus();
		await page.user.keyboard("{Enter}");
		const radio = await page.screen.findByRole<HTMLInputElement>("radio", { name: "Draft order" });
		await waitFor(() => assert.ok(document.activeElement === radio));
		assert.ok(!page.screen.queryByRole("textbox"));
		return trigger;
	};
	const edit = (insert: string) =>
		view.dispatch({
			changes: { from: 0, to: view.state.doc.length, insert },
			selection: { anchor: 8, head: 12 },
		});
	edit(proposed);
	const trigger = await open();
	const steps = (name: string) =>
		within(page.screen.getByRole("list", { name }))
			.getAllByRole("listitem")
			.map((li) => li.textContent);
	assert.deepEqual(steps("Current · v1"), [a.slice(2), b.slice(2)]);
	assert.deepEqual(steps("Proposed"), [b.slice(2), a.slice(2)]);
	await page.user.keyboard("2");
	const saved = page.screen.getByRole<HTMLInputElement>("radio", { name: "Saved order" });
	for (const viewport of [DESKTOP, PHONE]) {
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			assert.ok(document.activeElement === saved && saved.checked);
			const region = page.screen.getByRole("region", button);
			assert.ok(region.scrollWidth <= region.clientWidth);
			assert.ok(region.getBoundingClientRect().right <= window.innerWidth);
		}
	}
	handledKey(saved);
	assert.ok(document.activeElement === saved && saved.checked);
	await page.user.keyboard("{Escape}");
	assert.ok(document.activeElement === trigger);
	assert.equal(view.state.selection.main.head, 12);
	assert.equal(view.state.selection.main.anchor, 8);
	await open();
	await page.user.keyboard("1");
	await page.user.click(page.screen.getByRole("button", apply));
	assert.equal(view.state.doc.toString(), proposed);
	assert.ok(shadow.activeElement === content);
	await open();
	await page.user.keyboard("2");
	await page.user.click(page.screen.getByRole("button", apply));
	assert.equal(view.state.doc.toString(), original.markdown);
	assert.ok(shadow.activeElement === content);
	fireEvent.keyDown(content, { key: "z", ctrlKey: true, composed: true });
	assert.equal(view.state.doc.toString(), proposed);
	await open();
	await page.user.keyboard("2");
	edit(`${proposed}\n`);
	await waitFor(() => assert.ok(!page.screen.queryByRole("button", apply)));
	assert.ok(!page.screen.queryByRole("button", button));
	edit(proposed);
	await open();
	await page.user.keyboard("2");
	await access(false);
	await waitFor(() => assert.ok(view.state.readOnly));
	assert.ok(document.activeElement === page.screen.getByRole("button", { name: "Cancel" }));
	assert.ok(!page.screen.queryByRole("button", apply));
	assert.ok(!page.screen.queryByRole("button", button));
	assert.equal(view.state.doc.toString(), proposed);
	await access(true);
	await open();
	await page.user.keyboard("2");
	assert.deepEqual([writes, submittedRequests], [[], []], "review does not save or send");
	try {
		await page.user.click(page.screen.getByRole("button", { name: "Save and send" }));
		await waitFor(() => assert.ok(view.state.readOnly));
		assert.ok(!page.screen.queryByRole("button", apply));
		assert.ok(!page.screen.queryByRole("button", button));
	} finally {
		saving.resolve();
	}
	await page.screen.findByText(/Send refused/);
	assert.equal(view.state.doc.toString(), proposed);
	await open();
	await page.user.keyboard("2");
	pushPlanUpdate({ ...original, revision: 2 });
	await page.screen.findByText("v2");
	assert.ok(!page.screen.queryByRole("button", apply));
	assert.ok(!page.screen.queryByRole("button", button));
	pushPlanUpdate(structuredPlanDetails({ ...original, revision: 3, markdown: "- [ ] Changed elsewhere" }));
	await page.screen.findByRole("button", { name: "Overwrite remote" });
	assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled);
	assert.equal(view.state.doc.toString(), proposed);
	assert.deepEqual(submittedRequests, [{ conversation: ROOT_CONVERSATION, expectedRevision: 1, markdown: proposed }]);
	assert.deepEqual([writes, page.errors], [[], []]);
});

it("protects a reordered draft and open overwrite sheet when the same revision is replaced", async (t) => {
	const { page, plan, pushPlanUpdate, writes, submittedRequests } = await openWritablePlan(t);
	const original = plan();
	const { view, content } = await openPlanSource(page);
	const draft = original.markdown.replace(
		"- [x] Audit `contracts`\n- [-] Build worker tools",
		"- [-] Build worker tools\n- [x] Audit `contracts`",
	);
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draft } });
	await page.user.click(await page.screen.findByRole("button", { name: "Review order" }));
	await page.screen.findByRole("radio", { name: "Draft order" });
	const replacement = structuredPlanDetails({ ...original, markdown: "- [x] Replacement" });
	pushPlanUpdate(replacement);
	await waitFor(() => assert.ok(!page.screen.queryByRole("button", { name: "Use in draft" })));
	const done = page.screen.getByRole<HTMLButtonElement>("button", { name: "Done" });
	const send = page.screen.getByRole<HTMLButtonElement>("button", { name: "Save and send" });
	assert.ok(done.disabled && send.disabled);
	done.click();
	send.click();
	assert.match(
		page.screen.getByRole("alert").textContent ?? "",
		/shared plan changed\. Your local draft is preserved/,
	);
	for (const key of ["s", "Enter"]) fireEvent.keyDown(content, { key, ctrlKey: true, composed: true });
	assert.equal(view.state.doc.toString(), draft);
	await page.user.click(page.screen.getByRole("button", { name: "Overwrite remote" }));
	const sheet = within(await page.screen.findByRole("dialog", { name: "Replace the shared plan?" }));
	await page.user.click(sheet.getByText("Review shared revision 1"));
	assert.ok(sheet.getByText(replacement.markdown));
	assert.equal(plan(), replacement);
	// The conflict clears when the original returns, but the open sheet still shows the replacement.
	pushPlanUpdate(original);
	await waitFor(() => assert.equal(done.disabled, false));
	await page.user.click(sheet.getByRole("button", { name: "Replace plan" }));
	await waitFor(() => assert.match(sheet.queryByRole("alert")?.textContent ?? "", /review the latest revision/i));
	assert.equal(view.state.doc.toString(), draft);
	assert.deepEqual([writes, submittedRequests, page.errors], [[], [], []]);
});

it("highlights all three checklist markers as editable syntax and updates them on edit and undo", async (t) => {
	const { page } = await openWritablePlan(t);
	const { view, shadow, content } = await openPlanSource(page);
	const source = view.state.doc.toString();
	assertSourceStyle(view, "[ ]", "color", "var(--semantic-color-text-secondary)");
	assertSourceStyle(view, "[-]", "color", "var(--semantic-color-text-warning)");
	assertSourceStyle(view, "[x]", "color", "var(--semantic-color-text-positive)");
	const from = source.indexOf("[-]") + 1;
	view.dispatch({ changes: { from, to: from + 1, insert: "X" }, selection: { anchor: from + 1 } });
	await waitFor(() => assertSourceStyle(view, "[X]", "color", "var(--semantic-color-text-positive)"));
	assert.equal(view.state.selection.main.head, from + 1);
	assert.ok(shadow.activeElement === content);
	fireEvent.keyDown(content, { key: "z", ctrlKey: true, composed: true });
	assert.equal(view.state.doc.toString(), source);
	// CodeMirror can finish an incremental parse on its next view update.
	await waitFor(() => assertSourceStyle(view, "[-]", "color", "var(--semantic-color-text-warning)"));

	const mixed = [
		"1. [X] Ordered",
		"   * [-]Nested **step**",
		"   * [ ]",
		"",
		"- [x](https://example.test/) and `[-]`",
		"",
		"```",
		"- [-] Example",
		"```",
	].join("\n");
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: mixed } });
	await waitFor(() => {
		assertSourceStyle(view, "step", "font-weight", "700");
		assertSourceStyle(view, "https://example.test/", "color", "var(--semantic-color-text-link)");
		assertSourceStyle(view, "[-]", "color", "var(--semantic-color-text-code-string)");
	});
	const tasks: string[] = [];
	syntaxTree(view.state).iterate({
		enter(node) {
			if (node.name === "Task") tasks.push(view.state.sliceDoc(node.from, node.to));
		},
	});
	assert.deepEqual(tasks, ["[X] Ordered", "[-]Nested **step**", "[ ]"], "ignore links and code examples");
});

it("updates Plan progress and preserves Markdown highlighting, conflict, save, cancel, and send behaviour", async (t) => {
	const { page, plan, submittedPrompts, pushPlanUpdate } = await openWritablePlan(t);
	// Verify initial progress, blockquote explanation, and all three checklist states.
	await waitFor(() => {
		assertProgress(1, 3, 33);
		assert.match(document.querySelector("[data-plan-explanation]")?.textContent ?? "", /Coordinate release rollout/);
		assert.equal(document.querySelector('[data-plan-item="0"]')?.getAttribute("data-plan-status"), "completed");
		assert.equal(document.querySelector('[data-plan-item="1"]')?.getAttribute("data-plan-status"), "in_progress");
		assert.equal(document.querySelector('[data-plan-item="2"]')?.getAttribute("data-plan-status"), "pending");
		assert.ok(document.querySelector("[data-plan-pane] [data-selectable]") === null, "do not select item controls");
	});

	// Complete the in-progress step by keyboard and verify that the live plan updates.
	getByRole(document.body, "button", { name: "In progress: Build worker tools" }).focus();
	await page.user.keyboard("[Space]");
	await waitFor(() => {
		assertProgress(2, 3, 67);
		assert.equal(document.querySelector('[data-plan-item="1"]')?.getAttribute("data-plan-status"), "completed");
		assert.equal(document.querySelector<HTMLButtonElement>("[data-plan-edit] button")?.disabled, false);
	});

	// Editor is not loaded: Plan's source still gets the same semantic Markdown styling.
	const { shadow, content: cmContent, view: cmView } = await openPlanSource(page);
	assertProgress(2, 3, 67);
	assert.equal(cmView.state.doc.toString(), plan().markdown);
	assert.equal(cmContent.classList.contains("cm-lineWrapping"), true);
	for (const [text, property, value] of [
		["Release rollout", "font-size", "1.5em"],
		[">", "color", "var(--semantic-color-text-code-punctuation)"],
		["contracts", "color", "var(--semantic-color-text-code-string)"],
		["release", "color", "var(--semantic-color-text-code-string)"],
		["Chromium tests", "color", "var(--semantic-color-text-link)"],
		["https://example.test/", "color", "var(--semantic-color-text-link)"],
		["Old scope", "text-decoration", "line-through"],
		["a source comment", "color", "var(--semantic-color-text-code-comment)"],
	] as const) {
		assertSourceStyle(cmView, text, property, value);
	}

	// jsdom cannot simulate contenteditable insertion; use a CodeMirror transaction and real keyboard events.
	const localDraft = "- [x] Local preserved draft\n- [-] Keep local edits\n- [ ] Finish";
	cmView.dispatch({
		changes: { from: 0, to: cmView.state.doc.length, insert: localDraft },
		selection: { anchor: localDraft.length },
	});
	assert.deepEqual(
		[...cmContent.querySelectorAll(".cm-line")].map((line) => line.textContent),
		localDraft.split("\n"),
	);
	fireEvent.keyDown(cmContent, { key: "Enter", composed: true });
	assert.equal(cmView.state.doc.toString(), `${localDraft}\n- [ ] `, "Enter continues a pending checklist item");
	fireEvent.keyDown(cmContent, { key: "z", ctrlKey: true, composed: true });
	assert.equal(cmView.state.doc.toString(), localDraft, "undo restores the source");
	cmView.dispatch({ selection: { anchor: 18 } });

	pushPlanUpdate(
		structuredPlanDetails({
			session: testSession,
			adopted: true,
			markdown: "- [x] Remote concurrent update",
			updatedAt: new Date().toISOString(),
			revision: 5,
		}),
	);

	await waitFor(() => {
		assert.ok(document.querySelector("[data-plan-conflict]") !== null, "renders conflict alert banner");
		assertProgress(1, 3, 33);
		assert.equal(cmView.state.doc.toString(), localDraft, "retains the local draft on remote conflict");
		assert.equal(cmView.state.selection.main.head, 18, "conflict does not move the caret");
		assert.ok(shadow.activeElement === cmContent, "conflict does not move focus");
	});

	// Confirm the displayed revision before replacing it with the preserved draft.
	assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name: "Done" }).disabled);
	assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name: "Save and send" }).disabled);
	fireEvent.keyDown(cmContent, { key: "s", ctrlKey: true, composed: true });
	assert.equal(plan().revision, 5, "Ctrl+S cannot overwrite the shared revision");
	await page.user.click(page.screen.getByRole("button", { name: "Overwrite remote" }));
	const replaceSheet = within(await page.screen.findByRole("dialog", { name: "Replace the shared plan?" }));
	await page.user.click(replaceSheet.getByRole("button", { name: "Replace plan" }));
	await waitFor(() => {
		assert.ok(document.querySelector("[data-plan-source]") === null);
		assertProgress(1, 3, 33);
		assert.equal(document.querySelector<HTMLButtonElement>("[data-plan-submit] button")?.disabled, false);
	});

	// Both save shortcuts work from inside the shadow root and persist literal Markdown.
	let savedMarkdown = localDraft;
	for (const key of ["s", "Enter"]) {
		const { content, view } = await openPlanSource(page);
		const suffix = `\n\n<!-- Saved with Ctrl+${key} -->`;
		view.dispatch({ changes: { from: view.state.doc.length, insert: suffix } });
		savedMarkdown += suffix;
		assert.equal(fireEvent.keyDown(content, { key, ctrlKey: true, composed: true }), false);
		await waitFor(() => {
			assert.ok(document.querySelector("[data-plan-source]") === null, "save closes the source editor");
			assert.equal(plan().markdown, savedMarkdown);
		});
	}
	const { view: canceledView } = await openPlanSource(page);
	canceledView.dispatch({ changes: { from: 0, to: canceledView.state.doc.length } });
	await waitFor(() => assertProgress(0, 0, 0));
	assert.ok(page.screen.getByRole<HTMLButtonElement>("button", { name: "Save and send" }).disabled);
	await page.user.click(getByRole(document.body, "button", { name: "Cancel" }));
	await waitFor(() => {
		assertProgress(1, 3, 33);
		assert.ok(document.querySelector("[data-plan-source]") === null, "cancel closes the source editor");
		assert.equal(plan().markdown, savedMarkdown, "cancel leaves the persisted plan unchanged");
	});

	await page.user.click(document.querySelector<HTMLButtonElement>("[data-plan-submit] button")!);
	await waitFor(() => {
		assert.deepEqual(submittedPrompts, [buildPlanSubmissionPrompt(savedMarkdown)]);
	});

	assert.deepEqual(page.errors, []);
});

it("saves and sends the local draft once to the pane's routed conversation", async (t) => {
	const finish = Promise.withResolvers<void>();
	let refuse = true;
	const { page, plan, submittedPrompts, submittedRequests, writes } = await openWritablePlan(t, {
		viewport: PHONE,
		piece: ["23"],
		beforeSubmit: async () => {
			if (refuse) {
				refuse = false;
				throw invalid("args", "Send refused.");
			}
			await finish.promise;
		},
	});
	const original = plan();
	const { shadow, content, view } = await openPlanSource(page);
	const markdown = "- [-] Verify routed send";
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: markdown }, selection: { anchor: 9 } });
	await page.behavior.setViewport(PHONE, "dark");
	await waitFor(() => {
		assert.equal(view.state.doc.toString(), markdown);
		assert.equal(view.state.selection.main.head, 9);
		assert.ok(shadow.activeElement === content, "theme change preserves editor focus");
	});

	const send = page.screen.getByRole<HTMLButtonElement>("button", { name: "Save and send" });
	send.focus();
	await page.user.keyboard("{Enter}");
	assert.match((await page.screen.findByRole("alert")).textContent ?? "", /Send refused/);
	assert.equal(send.disabled, false);
	assert.equal(view.state.doc.toString(), markdown);
	assert.equal(plan(), original);
	assert.deepEqual(submittedPrompts, []);
	try {
		await page.user.click(send);
		// Press again at the same spot even if Chromium has already disabled the button.
		await page.user.mouse.down();
		await page.user.mouse.up();
		await waitFor(() => {
			assert.equal(view.state.readOnly, true);
			assert.equal(send.disabled, true);
		});
		assert.equal(submittedRequests.length, 2, "one refused, one pending");
		assert.equal(plan(), original, "sending does not first write via Done");
	} finally {
		finish.resolve();
	}
	await page.screen.findByRole("button", { name: "Send" });
	assert.equal(plan().markdown, markdown);
	assert.deepEqual(writes, []);
	assert.deepEqual(
		submittedRequests,
		Array.from({ length: 2 }, () => ({ conversation: "23", markdown, expectedRevision: 1 })),
	);
	assert.deepEqual(submittedPrompts, [buildPlanSubmissionPrompt(markdown)]);
	assert.deepEqual(page.errors, []);
});

it("refuses a stale view-only send and shows the returned revision before allowing a new send", async (t) => {
	const { page, plan, pushPlanUpdate, submittedPrompts, submittedRequests } = await openWritablePlan(t);
	const newer = structuredPlanDetails({ ...plan(), revision: 6, markdown: "- [x] New work" });
	pushPlanUpdate(newer, false); // The worker has committed it, but the live update is still in flight.
	await page.user.click(page.screen.getByRole("button", { name: "Send" }));
	await page.screen.findByText(/review the latest checklist/i);
	assertProgress(1, 1, 100);
	assert.deepEqual(submittedPrompts, []);
	await page.user.click(page.screen.getByRole("button", { name: "Send" }));
	await waitFor(() => assert.deepEqual(submittedPrompts, [buildPlanSubmissionPrompt(newer.markdown)]));
	assert.deepEqual(
		submittedRequests.map(({ expectedRevision }) => expectedRevision),
		[1, 6],
	);
	assert.deepEqual(page.errors, []);
});

it("pins overwrite confirmation to the shown revision and accepts a matching remote draft", async (t) => {
	const { page, plan, pushPlanUpdate, submittedRequests, submittedPrompts, writes } = await openWritablePlan(t);
	const { view } = await openPlanSource(page);
	const markdown = "- [ ] Keep me";
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: markdown } });
	pushPlanUpdate(structuredPlanDetails({ ...plan(), revision: 2, markdown: "- [x] First concurrency update" }));
	const overwrite = await page.screen.findByRole("button", { name: "Overwrite remote" });
	overwrite.focus();
	await page.user.keyboard("{Enter}");
	const sheet = within(await page.screen.findByRole("dialog", { name: "Replace the shared plan?" }));
	assert.match(sheet.getByText(/revision 2 of the shared plan/).textContent ?? "", /with your draft/);
	await page.user.click(sheet.getByText("Review shared revision 2"));
	assert.equal(sheet.getByText("- [x] First concurrency update").textContent, "- [x] First concurrency update");
	const newer = structuredPlanDetails({ ...plan(), revision: 3, markdown: "- [-] Another edit" });
	pushPlanUpdate(newer, false); // Force the guard in the write, not just the client guard.
	const confirm = sheet.getByRole("button", { name: "Replace plan" });
	await page.user.click(confirm);
	assert.match((await sheet.findByRole("alert")).textContent ?? "", /review the latest revision/i);
	assert.equal(plan(), newer);
	await page.user.click(confirm);
	assert.deepEqual(writes, [{ markdown, expectedRevision: 2 }], "retrying cannot re-target a newer revision");
	await page.user.click(sheet.getByRole("button", { name: "Cancel" }));
	await waitFor(() =>
		assert.ok(document.activeElement === overwrite, "cancel returns focus to the overwrite trigger"),
	);
	assert.equal(view.state.doc.toString(), markdown);

	// Another collaborator saved the same text independently. Nothing would be overwritten by sending it.
	pushPlanUpdate(structuredPlanDetails({ ...newer, revision: 4, markdown }));
	const send = page.screen.getByRole<HTMLButtonElement>("button", { name: "Save and send" });
	await waitFor(() => assert.equal(send.disabled, false));
	assert.ok(!page.screen.queryByRole("button", { name: "Overwrite remote" }));
	await page.user.click(send);
	await waitFor(() => assert.deepEqual(submittedPrompts, [buildPlanSubmissionPrompt(markdown)]));
	assert.deepEqual(submittedRequests, [{ conversation: ROOT_CONVERSATION, expectedRevision: 4, markdown: undefined }]);
	assert.equal(plan().revision, 4);
	assert.deepEqual(page.errors, []);
});

it("keeps dirty and saving drafts open during agent close requests, including in the background", async (t) => {
	const finish = Promise.withResolvers<void>();
	const { page, requestClose, renderAreas, editorArea, cleanArea, planId } = await openWritablePlan(t, {
		withCloseRequests: true,
		beforeSubmit: () => finish.promise,
	});
	assert.ok(requestClose);
	const { view } = await openPlanSource(page);
	const markdown = "- [ ] Unsaved background edit";
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: markdown } });
	await page.screen.findByText("0/1 · 0%");
	renderAreas(true);
	await waitFor(() => assert.ok(!page.screen.queryByRole("region", { name: "Plan" }), "the Plan is a background tab"));
	requestClose();
	await waitFor(() => assert.deepEqual(cleanArea.closed, [[planId]]));
	assert.deepEqual(editorArea.closed, []);

	renderAreas();
	await page.screen.findByRole("region", { name: "Plan" });
	assert.equal(view.state.doc.toString(), markdown);
	await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
	await page.screen.findByRole("button", { name: "Edit" });

	// An editor without changed text is also protected while its Save and send action is out.
	const saving = await openPlanSource(page);
	try {
		await page.user.click(page.screen.getByRole("button", { name: "Save and send" }));
		await waitFor(() => assert.ok(saving.view.state.readOnly));
		requestClose();
		await waitFor(() => assert.deepEqual(cleanArea.closed, [[planId], [planId]]));
		assert.deepEqual(editorArea.closed, []);
	} finally {
		finish.resolve();
	}
	await page.screen.findByRole("button", { name: "Edit" });
	requestClose();
	await waitFor(() => assert.deepEqual(editorArea.closed, [[planId]]));
	assert.deepEqual(page.errors, []);
});

const resetDialog = { name: "Reset the session plan?" };

it("returns focus after Back and prevents a second reset while a retry is pending", async (t) => {
	const finish = Promise.withResolvers<void>();
	let refuse = true;
	const { page, reset, resetRevisions, plan } = await openWritablePlan(t, {
		beforeReset: async () => {
			if (refuse) {
				refuse = false;
				throw invalid("args", "Reset refused.");
			}
			await finish.promise;
		},
	});
	const original = plan();
	const assertClosed = () => {
		assert.ok(page.screen.queryByRole("dialog", resetDialog) === null);
		assert.ok(document.activeElement === reset);
	};
	assert.equal(reset.getAttribute("aria-haspopup"), "dialog");
	reset.focus();
	await page.user.keyboard("{Enter}");
	const modal = await page.screen.findByRole("dialog", resetDialog);
	assert.match(modal.textContent ?? "", /default checklist for everyone in this session/);
	assert.match(modal.textContent ?? "", /steps, notes and progress will be lost/);
	history.back();
	await waitFor(assertClosed);
	assert.deepEqual(resetRevisions, []);
	assert.equal(plan(), original);

	await page.user.click(reset);
	const sheet = within(await page.screen.findByRole("dialog", resetDialog));
	const confirm = sheet.getByRole<HTMLButtonElement>("button", { name: "Reset plan" });
	await page.user.click(confirm);
	assert.match((await sheet.findByRole("alert")).textContent ?? "", /Reset refused/);
	assert.equal(confirm.disabled, false);
	assert.deepEqual(resetRevisions, [1]);
	await page.behavior.setViewport(DESKTOP, "dark");
	try {
		await page.user.click(confirm);
		await waitFor(() => {
			assert.deepEqual(resetRevisions, [1, 1]);
			assert.equal(confirm.disabled, true);
			assert.equal(reset.disabled, true);
			assert.ok(sheet.queryByRole("alert") === null);
		});
		// A second physical press at the now-disabled control must not reach the service.
		await page.user.mouse.move(confirm);
		await page.user.mouse.down();
		await page.user.mouse.up();
		assert.deepEqual(resetRevisions, [1, 1]);
		assert.equal(plan(), original);
	} finally {
		finish.resolve();
	}
	await waitFor(assertClosed);
	assert.equal(plan().markdown, DEFAULT_PLAN);
	assert.equal(plan().revision, 2);
	assert.deepEqual(resetRevisions, [1, 1]);
	assertProgress(0, 5, 0);
	assert.deepEqual(page.errors, []);
});

it("refuses an open reset confirmation when the checklist changes at the same revision", async (t) => {
	const { page, reset, resetRevisions, plan, pushPlanUpdate } = await openWritablePlan(t, { viewport: PHONE });
	await page.user.click(reset);
	const sheet = within(await page.screen.findByRole("dialog", resetDialog));
	const replacement = structuredPlanDetails({ ...plan(), markdown: "- [x] Replacement" });
	pushPlanUpdate(replacement);
	await waitFor(() => assert.equal(document.querySelector("[data-plan-items]")?.textContent, "Replacement"));
	await page.user.click(sheet.getByRole("button", { name: "Reset plan" }));
	await waitFor(() => assert.match(sheet.queryByRole("alert")?.textContent ?? "", /review the updated plan/));
	assert.equal(plan(), replacement);
	assert.deepEqual([resetRevisions, page.errors], [[], []]);
});

it("protects newer revisions during reset and requires a fresh confirmation on a phone", async (t) => {
	const finish = Promise.withResolvers<void>();
	const { page, reset, resetRevisions, plan, pushPlanUpdate } = await openWritablePlan(t, {
		viewport: PHONE,
		beforeReset: () => finish.promise,
	});
	const newer = structuredPlanDetails({ ...plan(), revision: 2, markdown: "- [x] New work" });
	await page.user.click(reset);
	const sheet = within(await page.screen.findByRole("dialog", resetDialog));
	const confirm = sheet.getByRole("button", { name: "Reset plan" });
	try {
		await page.user.click(confirm);
		await waitFor(() => assert.deepEqual(resetRevisions, [1]));
		pushPlanUpdate(newer);
	} finally {
		finish.resolve();
	}
	assert.match((await sheet.findByRole("alert")).textContent ?? "", /review the updated plan/);
	await page.behavior.setViewport(PHONE, "dark");
	await page.user.click(confirm);
	assert.deepEqual(resetRevisions, [1], "a stale confirmation cannot reset the next revision");
	await page.user.click(sheet.getByRole("button", { name: "Cancel" }));
	await waitFor(() => assert.ok(document.activeElement === reset));
	assert.equal(plan(), newer);
	assertProgress(1, 1, 100);
	assert.ok(page.screen.queryByRole("alert") === null, "a reset conflict is not an edit conflict");
	await page.user.click(reset);
	const fresh = within(await page.screen.findByRole("dialog", resetDialog));
	await page.user.click(fresh.getByRole("button", { name: "Reset plan" }));
	await waitFor(() => assert.ok(document.activeElement === reset));
	assert.deepEqual(resetRevisions, [1, 2]);
	assert.equal(plan().markdown, DEFAULT_PLAN);
	assert.deepEqual(page.errors, []);
});

it("shows determinate progress for an empty read-only plan and updates when all work is complete", async (t) => {
	let readOnlyPlan = structuredPlanDetails({
		...defaultSessionPlanSnapshot(testSession),
		adopted: true,
		markdown: "",
		revision: 1,
	});
	let pushPlanUpdate: ((next: StructuredSessionPlan) => void) | undefined;

	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: testSession, kind: ids.kind("pi.sessions.session"), name: "Plan demo" }],
			},
			preferences: [[PlanPanePreference, true]],
			serve: [
				{
					session: testSession,
					serve: (host) => {
						host.serve(
							SessionPlanV2,
							(_params, _principal, _admitted, self) => {
								const cell = self.writable(readOnlyPlan);
								pushPlanUpdate = (next) => {
									readOnlyPlan = next;
									cell.set(next);
								};
								return {
									plan: () => self.derive([cell], ([p]) => p),
									readPlan: async () => readOnlyPlan,
									write: async () => ({ ok: true as const, plan: readOnlyPlan }),
									edit: async () => ({ ok: true as const, plan: readOnlyPlan }),
									patch: async () => ({ ok: true as const, plan: readOnlyPlan }),
									update: async () => ({ ok: true as const, plan: readOnlyPlan }),
									toggle: async () => ({ ok: true as const, plan: readOnlyPlan }),
									reset: async () => ({ ok: true as const, plan: readOnlyPlan }),
									submit: async () => ({ ok: true as const, plan: readOnlyPlan }),
								};
							},
							{ admit: () => constant(allow({ granted: ["read"] as const })) },
						);
					},
				},
			],
			builtIns: ["things", "chrome", "commands", "preferences", "sessions", "transcript", "mentions", "layout"],
			facets: [{ name: "rcarmo.plan", facet: planWeb }],
			address: "/",
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<StandalonePlanPane />);

	await waitFor(() => {
		assertProgress(0, 0, 0);
		assert.ok(document.querySelector("[data-plan-empty]") !== null, "shows the empty-plan message");
		assert.ok(document.querySelector("[data-plan-readonly]") !== null, "shows read-only notice without send tick");
		assert.ok(document.querySelector("[data-plan-toolbar]") === null, "hides edit/submit toolbar for viewer");
	});

	assert.ok(pushPlanUpdate);
	pushPlanUpdate(
		structuredPlanDetails({
			...readOnlyPlan,
			markdown: "- [x] Review contracts\n- [x] Verify progress",
			revision: 2,
		}),
	);
	await waitFor(() => {
		assertProgress(2, 2, 100);
		assert.ok(document.querySelector("[data-plan-pane] [data-selectable]") === null, "read-only still has controls");
		assert.equal(
			getByRole<HTMLButtonElement>(document.body, "button", { name: "Completed: Verify progress" }).disabled,
			true,
		);
	});

	assert.deepEqual(page.errors, []);
});

it("renders PlanIcon and toggles Plan menu presence via PlanPanePreference", async (t) => {
	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
			},
			preferences: [[PlanPanePreference, true]],
			builtIns: [
				"things",
				"chrome",
				"commands",
				"preferences",
				"sessions",
				"transcript",
				"mentions",
				"layout",
				"providers",
				"coding",
			],
			facets: [{ name: "rcarmo.plan", facet: planWeb }],
			address: "/?modal=pi.chrome.me/plan",
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<PreferencesRoot />);

	await waitFor(() => {
		assert.ok(document.querySelector("[data-plan-settings]") !== null, "renders Plan preference section");
		assert.ok(document.querySelector("[data-plan-icon-probe] svg") !== null, "renders PlanIcon SVG");
		assert.equal(document.querySelector("[data-plan-opens]")?.getAttribute("data-plan-opens"), "menu");
		assert.equal(document.querySelector("[data-plan-keep-mounted]")?.getAttribute("data-plan-keep-mounted"), "true");
	});

	const checkbox = document.querySelector<HTMLElement>(
		'[data-plan-pane-checkbox][role="checkbox"], [data-plan-pane-checkbox] [role="checkbox"]',
	)!;
	await page.user.click(checkbox);

	await waitFor(() => {
		assert.equal(
			document.querySelector("[data-plan-opens]")?.getAttribute("data-plan-opens"),
			"open",
			"unchecking Enable plan pane hides Plan from the session + menu",
		);
	});

	assert.deepEqual(page.errors, []);
});
