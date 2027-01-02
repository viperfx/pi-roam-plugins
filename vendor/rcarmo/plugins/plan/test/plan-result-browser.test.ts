import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, sessionOf, type ViewId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
	type Browser,
	callAnswer,
	DESKTOP,
	ids,
	openPage,
	owner,
	PHONE,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	targetPath,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { PlanPanePreference } from "../contract.ts";

const result = "[data-checklist-preview]";
const openButton = `${result} button`;
const current = `${result} [aria-current="step"]`;
const planPane = '[data-plan-pane="ready"]';
const source = "[data-plan-source]";
const find = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const currentText = `${find(current)}?.textContent`;
const longStep = "BreakLongLabelsWithoutHorizontalScrolling".repeat(7);
const grouped = [
	"## Investigate",
	"- [x] Same label",
	"- [ ] Same label",
	"- [ ] Omitted setup",
	`- [ ] ${longStep}`,
	"- [ ] <img src=x onerror=alert(1)>",
	"",
	"Fix and verify",
	"--------------",
	"- [-] Run the final check",
	"- [x] Completed checkpoint",
	"- [ ] Report back",
	"- [ ] Check assumptions",
	"",
	"## Follow-up",
	"- [ ] Hidden follow-up",
	"- [ ] Another hidden follow-up",
	"- [ ] Last follow-up",
].join("\n");

async function checkTheme(browser: Browser, viewport: typeof DESKTOP, opposite: "light" | "dark") {
	const button = find(openButton);
	const card = find(result);
	const initial = opposite === "light" ? "dark" : "light";
	assert.equal(
		await browser.evaluate(
			`innerWidth === ${viewport.width} && matchMedia('(prefers-color-scheme: ${initial})').matches`,
		),
		true,
	);
	const capture = async (scheme: string) => {
		if (process.env.PI_ROAM_SHOTS) {
			await browser.evaluate(`${card}.scrollIntoView({ block: 'center' })`);
			await browser.screenshot(join(process.env.PI_ROAM_SHOTS, `plan-result-${viewport.width}-${scheme}.png`));
		}
	};
	await capture(initial);
	const foreground = await browser.evaluate<string>(`getComputedStyle(${card}).color`);
	const background = await browser.evaluate<string>(`getComputedStyle(${card}).backgroundColor`);
	assert.notEqual(background, "rgba(0, 0, 0, 0)");
	assert.notEqual(foreground, background);
	await browser.evaluate(`${button}.focus()`);
	for (const type of ["keyDown", "keyUp"])
		await browser.call("Input.dispatchKeyEvent", {
			type,
			key: "Tab",
			code: "Tab",
			windowsVirtualKeyCode: 9,
			modifiers: 8,
		});
	for (const type of ["keyDown", "keyUp"])
		await browser.call("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
	await browser.wait(`document.activeElement === ${button} && ${button}.matches(':focus-visible')`);
	assert.equal(
		await browser.evaluate(
			`getComputedStyle(${button}).outlineStyle !== 'none' || getComputedStyle(${button}).boxShadow !== 'none'`,
		),
		true,
	);
	const before = await browser.evaluate<string>(`${card}.textContent`);
	await browser.colorScheme(opposite);
	await browser.wait(`matchMedia('(prefers-color-scheme: ${opposite})').matches &&
		getComputedStyle(${card}).color !== ${JSON.stringify(foreground)} &&
		getComputedStyle(${card}).backgroundColor !== ${JSON.stringify(background)}`);
	assert.equal(
		await browser.evaluate(
			`document.activeElement === ${button} && ${card}.textContent === ${JSON.stringify(before)}`,
		),
		true,
	);
	assert.equal(
		await browser.evaluate(`(() => {
		const card = ${card};
		const rect = card.getBoundingClientRect();
		const label = [...card.querySelectorAll('li > span:last-child')].find((item) => item.textContent.startsWith('BreakLong'));
		return rect.left >= 0 && rect.right <= innerWidth && card.scrollWidth <= card.clientWidth &&
			label.getBoundingClientRect().height > parseFloat(getComputedStyle(label).lineHeight);
	})()`),
		true,
		"card stays in its column; the long label wraps",
	);
	await capture(opposite);
}

it(
	"shows the current revision in the main transcript and opens Plan without changing drafts",
	{ skip: BROWSER_SKIP, timeout: 115_000 },
	async (test) => {
		const root = await mkdtemp(join(tmpdir(), "plan-result-browser-"));
		test.after(() => rm(root, { recursive: true, force: true }));
		// Use the pinned editor and parser packages from this checkout for the staged web build.
		await stagePlugin(root, "plan", [
			"@codemirror",
			"@lezer",
			"@replit",
			"@marijn",
			"crelt",
			"style-mod",
			"w3c-keyname",
		]);
		const page = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP, colorScheme: "dark" },
			ctx,
		);
		const { server, browser, as } = page;
		try {
			assert.deepEqual(server.errors, []);
			const admin = await server.client(as, ctx);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const model = ids.model("faux-1");
			const thinking = "off" as const;
			const scriptCall = (code: string) => callAnswer(CODEMODE_TOOL_NAME, { code });
			const branchProvider = await testModelProvider(
				server,
				{
					workspace: pi,
					by: as,
					name: "Branch fixture",
					script: [
						"Branch ready.",
						scriptCall(`return tools.rcarmo__plan__write({ markdown: '- [-] Other conversation now' });`),
						"Branch plan saved.",
						scriptCall(`
							const base = await tools.rcarmo__plan__write({ markdown: '- [ ] Alpha\\n- [ ] Bravo' });
							return tools.rcarmo__plan__plan({ action: "propose", order: [2,1], expectedRevision: base.revision });
						`),
						"Branch order proposed.",
					],
				},
				ctx,
			);
			const provider = await testModelProvider(
				server,
				{
					workspace: pi,
					by: as,
					script: [
						scriptCall(
							`return tools.pi__subagents__tools__spawn({ name: 'branch', task: 'Say ready', wait: true, model: ${JSON.stringify({ provider: branchProvider, model, thinking })}, tools: ['codemode', 'rcarmo__plan'] });`,
						),
						"No plan yet.",
						scriptCall(`
					await tools.rcarmo__plan__write({ markdown: '- [ ] Superseded in one script' });
					await tools.rcarmo__plan__write({ markdown: ${JSON.stringify(grouped)} });
					try { await tools.rcarmo__plan__write({ markdown: '- [ ] Stale attempt', expectedRevision: 1 }); } catch {}
					await tools.rcarmo__plan__plan({ action: 'get' });
				`),
						"Grouped plan saved.",
						scriptCall(
							`return tools.rcarmo__plan__plan({ action: "propose", order: [9,8], expectedRevision: 2 });`,
						),
						"Suggested order.",
						scriptCall(
							`return tools.rcarmo__plan__update({ plan: [{ step: 'Start a flat plan', status: 'pending' }] });`,
						),
						"Flat plan saved.",
						scriptCall(`return tools.rcarmo__plan__write({ markdown: '- [-] Main now' });`),
						"Main plan saved.",
					],
				},
				ctx,
			);
			const { workspace } = await server.host.root(
				async (call) =>
					makeWorkspace(
						await call.get(Things, {}),
						SessionWorkspace,
						{
							workspace: pi,
							name: "Plan transcript",
							by: { kind: "person", person: as.person },
							input: { model: { provider, model, thinking }, location: null },
						},
						call,
					),
				ctx,
			);
			const session = sessionOf(workspace);
			const address = (piece: readonly string[] = []) =>
				targetPath(
					[pi, workspace],
					{ kind: "workspace", workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					piece,
				);
			const ask = (text: string, conversation = ROOT_CONVERSATION) =>
				admin.root(async (call) => {
					const feed = await call.get(AgentConversation, { session, conversation });
					try {
						assert.ok(feed.submit);
						await feed.submit({ parts: [text], whenBusy: "followUp", requestId: text }, call);
					} finally {
						feed.release();
					}
				}, ctx);
			const sawAnswer = (text: string) => browser.wait(`document.body.innerText.includes(${JSON.stringify(text)})`);
			await page.open(address());
			await ask("Start");
			await sawAnswer("No plan yet.");
			assert.equal(await browser.evaluate(`!!${find(result)}`), false);
			const openBranch = '[data-subagent-card-open="branch"]';
			await browser.wait(`!!${find(openBranch)}`);
			await browser.click(openBranch);
			await sawAnswer("Branch ready.");
			const other = await browser.evaluate<ConversationKey>(
				`${find("[data-subagents-pane]")}.getAttribute('data-subagents-pane')`,
			);
			await page.open(address());
			await ask("Build grouped plan");
			await sawAnswer("Grouped plan saved.");
			await browser.wait(`${currentText} === 'In progress Run the final check'`);
			assert.equal(await browser.evaluate(`document.querySelectorAll('${result}').length`), 1);
			assert.equal(
				await browser.evaluate(`document.querySelectorAll('[data-transcript-results]').length`),
				1,
				"the successful calls share one result row; the read and refused write do not add one",
			);
			const inMainTranscript = await browser.evaluate<boolean>(
				`!!${find(`${result} [role="list"]`)} && !!${find(result)}.closest('[data-transcript-results]') && !${find("[data-transcript-steps]")}`,
			);
			assert.ok(inMainTranscript, "native result placement with Steps closed");
			assert.equal(
				await browser.evaluate(`${find(result)}.getAttribute('aria-labelledby') === ${find(`${result} h3`)}.id`),
				true,
			);
			assert.deepEqual(
				await browser.evaluate(`[...document.querySelectorAll('${result} h4')].map(e => e.textContent)`),
				["Investigate", "Fix and verify"],
			);
			assert.deepEqual(
				await browser.evaluate(
					`[...document.querySelectorAll('${result} li')].map(e => e.getAttribute('data-checklist-status'))`,
				),
				["pending", "pending", "in_progress", "completed", "pending", "pending"],
			);
			assert.equal(
				await browser.evaluate(`${find(result)}.textContent.includes('2/12 completed') &&
			${find(result)}.textContent.includes('3 earlier steps in Plan') &&
			${find(result)}.textContent.includes('3 later steps in Plan') &&
			!${find(result)}.textContent.includes('Same label') &&
			!${find(result)}.textContent.includes('Hidden follow-up') &&
			${find(result)}.textContent.includes('Pending Report back') &&
			${find(result)}.textContent.includes('<img src=x onerror=alert(1)>') && !${find(`${result} img`)} &&
			!document.body.innerText.includes('Current session Plan checklist:')`),
				true,
			);
			assert.equal(
				await browser.evaluate(
					`${find(result)}.textContent.indexOf("3 earlier steps in Plan") < ${find(result)}.textContent.indexOf("Investigate") &&
					${find(result)}.textContent.indexOf("3 later steps in Plan") > ${find(result)}.textContent.indexOf("Check assumptions")`,
				),
				true,
			);
			await checkTheme(browser, DESKTOP, "light");
			await browser.size(PHONE);
			await browser.reload();
			await browser.wait(`${currentText} === 'In progress Run the final check'`);
			await checkTheme(browser, PHONE, "dark");
			await browser.enter();
			await browser.wait(
				`${find(planPane)}?.checkVisibility() && location.pathname.includes('/~side/rcarmo.plan.pane')`,
			);
			await browser.size(DESKTOP);

			// The settled Code Mode call, not its raw arguments, offers a private review in this area only.
			const offer = "[data-plan-proposal] button";
			await ask("Suggest moving a task");
			await sawAnswer("Suggested order.");
			await browser.wait(`!!${find(offer)} && !${find(offer)}.disabled`);
			await browser.click(offer);
			await browser.wait(`!!${find("[data-choice='Proposed order']")} && !!${find(source)}`);
			await browser.click("[data-choice='Proposed order']");
			await browser.click("[data-kurowire-send]");
			await browser.wait(`(() => {
				const text = ${find(source)}?.shadowRoot?.querySelector('.cm-content')?.textContent;
				return text && text.includes('Check assumptions') && text.indexOf('Check assumptions') < text.indexOf('Report back');
			})()`);
			assert.equal(await browser.evaluate(`${find(offer)}.disabled`), true);
			await browser.click("[data-plan-cancel] button");
			await browser.wait(`!${find(source)} && !!${find(offer)}`);

			// An existing tab can point to a different conversation. Opening from the result should focus it in place.
			await page.open(address(["~side", "rcarmo.plan.pane", other]));
			await browser.wait(`!!${find(planPane)} && !!${find(openButton)}`);
			await browser.wait(`!!${find(offer)}?.disabled`);
			await browser.click("[data-plan-edit] button");
			const editor = `${find(source)}?.shadowRoot?.querySelector('.cm-content')`;
			await browser.wait(`!!${editor}`);
			await browser.call("Input.insertText", { text: "Private local draft " });
			await browser.wait(`${editor}.textContent.includes('Private local draft ')`);
			await browser.click(openButton);
			await browser.wait(`location.pathname.endsWith('/rcarmo.plan.pane/${other}')`);
			assert.equal(await browser.evaluate(`${editor}.textContent.includes('Private local draft ')`), true);
			const setPanePreference = (value: boolean) =>
				server.host.root(
					async (call) => {
						const prefs = await call.get(MyPreferences, { key: PlanPanePreference.name });
						try {
							await prefs.set!({ version: PlanPanePreference.version, value }, call);
						} finally {
							prefs.release();
						}
					},
					ctx,
					{ principal: as },
				);
			await setPanePreference(false);
			await browser.wait(`!!${find(result)} && !${find(openButton)}`);
			assert.equal(await browser.evaluate(`${editor}.textContent.includes('Private local draft ')`), true);
			await setPanePreference(true);
			await browser.wait(`!!${find(openButton)}`);
			await browser.click("[data-plan-save] button");
			await browser.wait(`!${find(result)} && ${find(planPane)}?.textContent.includes('Saved')`);
			const gap = await browser.evaluate<{ content: number; hostRow: number } | null>(`(() => {
				const slot = ${find("[data-transcript-results]")};
				if (!slot) return null;
				const row = slot.closest('[data-row-key]');
				row.scrollIntoView({ block: 'center' });
				return { content: slot.getBoundingClientRect().height, hostRow: row.getBoundingClientRect().height };
			})()`);
			assert.equal(gap?.content ?? 0, 0, "only the native row spacing may remain after retirement");
			if (gap)
				test.diagnostic(`Retired result: ${gap.content}px of content, ${gap.hostRow}px native transcript row`);

			await ask("Replace the plan");
			await sawAnswer("Flat plan saved.");
			await browser.wait(`${find(result)}?.textContent.includes('Start a flat plan')`);
			assert.equal(
				await browser.evaluate(
					`document.querySelectorAll('${result} ul').length === 1 && !${find(`${result} h4`)}`,
				),
				true,
			);
			await browser.click("[data-plan-reset] button");
			const confirm = `[...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')].find(e => e.textContent.trim() === 'Reset plan')`;
			await browser.wait(`!!(${confirm})`);
			await browser.evaluate(`(${confirm}).click()`);
			await browser.wait(
				`!${find(result)} && ${find(planPane)}?.textContent.includes('Reset to default checklist')`,
			);

			await ask("Write in main");
			await sawAnswer("Main plan saved.");
			await browser.wait(`${currentText} === 'In progress Main now'`);
			await ask("Write in branch", other);
			await browser.wait(`!${find(result)} && ${find(planPane)}?.textContent.includes('Other conversation now')`);
			assert.equal(await browser.evaluate(`document.body.innerText.includes('Main plan saved.')`), true);
			// The branch transcript and Plan share a side stack. Opening a new Plan tab hides
			// the source card before the destination mounts. The private review must survive.
			const closePlan = 'button[aria-label="Close Plan"]';
			await browser.wait(`!!${find(closePlan)}`);
			await browser.evaluate(`${find(closePlan)}.click()`);
			await browser.wait(`!${find(planPane)}`);
			const showBranch = async () => {
				await browser.evaluate(`${find(openBranch)}.click()`);
				await browser.wait(`${find("[data-subagents-pane]")}?.getAttribute("data-subagents-pane") === "${other}"`);
			};
			await showBranch();
			await ask("Suggest a different order in the branch", other);
			await sawAnswer("Branch order proposed.");
			const fromBranch = `[data-subagents-pane] ${offer}`;
			await browser.wait(`!!${find(fromBranch)} && !${find(fromBranch)}.disabled`);
			await browser.click(fromBranch);
			const branchRoute = `location.pathname.endsWith('/rcarmo.plan.pane/${other}')`;
			await browser.wait(`${branchRoute} && !!${find("[data-choice='Proposed order']")} && !!${editor}`);
			await browser.click("[data-choice='Proposed order']");
			await browser.click("[data-kurowire-send]");
			const staged = `${editor}?.textContent.includes('Bravo- [ ] Alpha')`;
			await browser.wait(staged);
			await showBranch();
			await browser.wait(`${find(fromBranch)}?.disabled`);
			await browser.click(`[data-subagents-pane] ${openButton}`);
			await browser.wait(`${branchRoute} && ${staged}`);
			assert.deepEqual(browser.errors, []);
		} finally {
			await page.close(ctx);
		}
	},
);
