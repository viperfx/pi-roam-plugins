import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	BACKGROUND_CONTEXT as ctx,
	Request,
	type RequestId,
	RequestInbox,
	sessionOf,
	until,
	type ViewId,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, makeWorkspace, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-roam/v1/worker";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { CHECK_MS } from "../../../shared/decision-request/store.server.ts";
import { decisions } from "../contract.ts";
import { stageModelCapture } from "./model-capture.ts";

const compact = '[data-decision-native="compact"]';
const full = '[data-decision-native="full"]';
const find = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
const inForm = (form: string, suffix: string) => `${form} ${suffix}`;
const noDisabled = (selector: string) => `${find(selector)}?.matches(':enabled')`;
const model = ids.model("faux-1");
const thinking = "off" as const;
const call = (code: string) => callAnswer(CODEMODE_TOOL_NAME, { code });

async function focusField(browser: Browser, selector: string) {
	await browser.wait(noDisabled(selector));
	// Draft status can move the form between pointer events. Interact with its focused controls.
	assert.equal(
		await browser.evaluate(`(${find(selector)}.focus(), document.activeElement === ${find(selector)})`),
		true,
	);
}

async function sendForm(browser: Browser, form: string) {
	await focusField(browser, inForm(form, "[data-kurowire-send]"));
	await browser.enter();
}

async function eventually<T>(probe: () => T | Promise<T>, want: (value: T) => boolean, why: string, ms = 20_000) {
	const end = Date.now() + ms;
	do {
		const got = await probe();
		if (want(got)) return got;
		await delay(60);
	} while (Date.now() < end);
	assert.fail(why);
}

async function checkFormTheme(browser: Browser, form: string, dark: boolean) {
	const input = inForm(form, "textarea:enabled");
	const sample = find(input);
	const formExpr = find(form);
	await browser.wait(noDisabled(input));
	await browser.evaluate(`${sample}.focus()`);
	const before = await browser.evaluate<{ fg: string; bg: string; value: string }>(`(() => {
		const field = ${sample}; const css = getComputedStyle(field); return {fg: css.color,bg: css.backgroundColor,value: field.value};
	})()`);
	assert.notEqual(before.fg, before.bg);
	await browser.colorScheme(dark ? "dark" : "light");
	await browser.wait(
		`matchMedia('(prefers-color-scheme: ${dark ? "dark" : "light"})').matches && getComputedStyle(${sample}).color !== ${JSON.stringify(before.fg)}`,
	);
	assert.equal(
		await browser.evaluate(
			`document.activeElement === ${sample} && ${sample}.value === ${JSON.stringify(before.value)}`,
		),
		true,
	);
	assert.equal(
		await browser.evaluate(`(() => {
		const form = ${formExpr}; const r = form.getBoundingClientRect();
		return r.left >= 0 && r.right <= innerWidth && form.scrollWidth <= form.clientWidth + 1;
	})()`),
		true,
	);
}

async function captureSheet(browser: Browser, directory: string) {
	const modal = '[data-sheet-frame="modal"]';
	await browser.call("Emulation.setDeviceMetricsOverride", {
		width: DESKTOP.width,
		height: DESKTOP.height,
		deviceScaleFactor: 2,
		mobile: false,
	});
	await browser.settled(modal);
	const box = await browser.box(modal);
	const clip = {
		x: Math.floor(box.x) - 12,
		y: Math.floor(box.y) - 12,
		width: Math.ceil(box.width) + 24,
		height: Math.ceil(box.height) + 24,
		scale: 1,
	};
	assert.ok(
		clip.x >= 0 && clip.y >= 0 && clip.x + clip.width <= DESKTOP.width && clip.y + clip.height <= DESKTOP.height,
	);
	await mkdir(directory, { recursive: true });
	for (const scheme of ["light", "dark"] as const) {
		if (scheme === "dark") await checkFormTheme(browser, full, true);
		await browser.evaluate(
			"document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))",
		);
		const shot = (await browser.call("Page.captureScreenshot", { format: "png", clip })) as { data: string };
		await writeFile(
			join(directory, `decisions-sheet${scheme === "dark" ? "-dark" : ""}.png`),
			Buffer.from(shot.data, "base64"),
		);
	}
	await checkFormTheme(browser, full, false);
}

/** See a full archived sweep finish, not just its start. The next sweep cannot start until it finishes. */
async function waitForArchivedSweep(dataDir: string, request: RequestId) {
	const db = new DatabaseSync(join(dataDir, decisions.type.name, "requests.sqlite"), { readOnly: true });
	try {
		const due = db.prepare("SELECT due FROM asks WHERE request=?");
		const readDue = () => {
			const current = Number(due.get(request)?.due);
			assert.ok(Number.isFinite(current), "the bound request vanished during the archived sweep");
			return current;
		};
		let scheduled = readDue();
		for (let i = 0; i < 2; i++) {
			scheduled = await eventually(
				readDue,
				(value) => value > scheduled,
				`archived sweep ${i + 1} did not start`,
				CHECK_MS + 12_000,
			);
		}
	} finally {
		db.close();
	}
}

it(
	"uses native forms and resumes a partially answered subagent decision after an archived sweep",
	{ skip: BROWSER_SKIP, timeout: 180_000 },
	async () => {
		const tmp = await mkdtemp(join(tmpdir(), "decision-requests-browser-"));
		try {
			const root = join(tmp, "catalogue");
			await stagePlugin(root, "decisions");
			const capture = await stageModelCapture(tmp);
			const page = await openPage(
				{
					plugins: [root, capture.pluginDir, TEST_MODEL_PROVIDER],
					as: owner,
					viewport: DESKTOP,
					colorScheme: "light",
				},
				ctx,
			);
			const { server, browser, as } = page;
			try {
				assert.deepEqual(server.errors, []);
				const { pi } = await thingsStore(server.host, ctx);
				const sub = await testModelProvider(
					server,
					{
						workspace: pi,
						by: as,
						name: "Branch fixture",
						script: [
							call(
								`return tools.rcarmo__decisions__ask_person(${JSON.stringify({ about: "Subagent review", questions: [{ question: "What access is needed?" }, { question: "Name the backup room" }], look: [{ name: "Room list", at: "javascript:inert()" }] })});`,
							),
							"Subagent is waiting.",
							"Subagent got the partial reply.",
							"Subagent got the final reply.",
						],
					},
					ctx,
				);
				const provider = await testModelProvider(
					server,
					{
						workspace: pi,
						by: as,
						name: "Main fixture",
						script: [
							call(`
					await tools.pi__subagents__tools__spawn({ name: 'branch', task: 'Ask for the backup room', wait: true, model: ${JSON.stringify({ provider: sub, model, thinking })}, tools: ['codemode', 'rcarmo__decisions'] });
					return tools.rcarmo__decisions__ask_person(${JSON.stringify({ about: "Workshop booking", summary: "Pick a time and note any room needs before I book it.", questions: [{ question: "Which time?", choices: ["Morning", "Afternoon"], suggested: ["Afternoon"] }, { question: "What does the room need?" }] })});`),
							"Main is waiting.",
							"Main got a partial reply.",
						],
					},
					ctx,
				);
				const { workspace } = await server.host.root(
					async (c) =>
						makeWorkspace(
							await c.get(Things, {}),
							SessionWorkspace,
							{
								workspace: pi,
								by: { kind: "person", person: as.person },
								name: "Workshop planning",
								input: { model: { provider, model, thinking }, location: null },
							},
							c,
						),
					ctx,
				);
				const session = sessionOf(workspace);
				const route = (piece: readonly string[] = []) =>
					targetPath(
						[pi, workspace],
						{ kind: "workspace", workspace },
						{ kind: "app", app: "pi.coding.app" as ViewId },
						piece,
					);
				const admin = await server.client(as, ctx);
				const requests = () =>
					admin.root(async (c) => (await c.get(RequestInbox, {})).actionablePage({ limit: 10 }, c), ctx);
				const read = (request: RequestId) =>
					admin.root(async (c) => (await c.get(Request, { request })).read!({}, c), ctx);
				await page.open(route());
				await admin.root(
					async (c) =>
						(await c.get(AgentConversation, { session, conversation: ROOT_CONVERSATION })).submit!(
							{
								parts: ["Start fixture"],
								requestId: "browser fixture",
								whenBusy: "followUp",
							},
							c,
						),
					ctx,
				);
				await browser.wait(noDisabled(inForm(compact, "[data-kurowire-send]")));
				const offered = (await requests()).rows;
				assert.equal(offered.length, 2);
				const main = offered.find((row) => row.description === "Workshop booking")!;
				const branch = offered.find((row) => row.description === "Subagent review")!;
				assert.equal(main.conversation?.key, ROOT_CONVERSATION);
				assert.ok(branch.conversation?.key && branch.conversation.key !== ROOT_CONVERSATION);
				await browser.type(inForm(compact, '[data-question-id="q2"] textarea'), "Room needs step-free access.");
				await checkFormTheme(browser, compact, true);
				const openButton = inForm(compact, "[data-decision-open-full]");
				await browser.wait(noDisabled(openButton));
				await browser.evaluate(`${find(openButton)}.focus()`);
				await browser.enter();
				await browser.wait(
					`${find(inForm(full, '[data-question-id="q2"] textarea'))}?.value === 'Room needs step-free access.'`,
				);
				await checkFormTheme(browser, full, false);
				if (process.env.PI_ROAM_SHOTS) await captureSheet(browser, process.env.PI_ROAM_SHOTS);
				await browser.escape();
				await browser.wait(`!${find(full)} && ${find(compact)}?.contains(document.activeElement)`);

				// Use the choice by keyboard. Typed words in another row stay private until explicitly sent.
				const words = inForm(compact, '[data-question-id="q2"] textarea');
				await browser.evaluate(`(() => { const el = ${find(words)}; el.focus(); el.select(); })()`);
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: "Backspace",
					code: "Backspace",
					windowsVirtualKeyCode: 8,
				});
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyUp",
					key: "Backspace",
					code: "Backspace",
					windowsVirtualKeyCode: 8,
				});
				const afternoon = find(inForm(compact, '[data-choice="Afternoon"] input'));
				await browser.evaluate(`${afternoon}.focus()`);
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: " ",
					code: "Space",
					windowsVirtualKeyCode: 32,
				});
				await browser.call("Input.dispatchKeyEvent", {
					type: "keyUp",
					key: " ",
					code: "Space",
					windowsVirtualKeyCode: 32,
				});
				await browser.wait(`${afternoon}.checked`);
				await sendForm(browser, compact);
				await browser.wait(
					`document.body.innerText.includes('Main got a partial reply.') && !${find(inForm(compact, '[data-question-id="q1"]'))}`,
				);
				assert.equal((await read(main.request)).canAnswer, true);

				await browser.size(PHONE);
				await page.open(route(["~inbox"]));
				await browser.click(`[data-coding-inbox-row="${branch.request}"]`);
				const q1 = inForm(full, '[data-question-id="q1"] textarea');
				const q2 = inForm(full, '[data-question-id="q2"] textarea');
				await browser.wait(noDisabled(q1));
				assert.match(await browser.text(full), /Room list.*javascript:inert\(\)/s);
				assert.equal(await browser.evaluate(`!!${find(inForm(full, "a"))}`), false);
				await focusField(browser, q1);
				await browser.call("Input.insertText", { text: "A side entrance." });
				await sendForm(browser, full);
				await browser.wait(`!${find(q1)} && ${noDisabled(q2)}`);
				await focusField(browser, q2);
				await browser.call("Input.insertText", { text: "North Hall" });
				assert.equal(await browser.evaluate(`${find(q2)}.value`), "North Hall");
				await checkFormTheme(browser, full, true);
				await checkFormTheme(browser, full, false);

				const branchKey = branch.conversation!.key as ConversationKey;
				const scope = { session, request: branch.request, conversation: branchKey };
				const readDraft = () =>
					admin.root(
						async (c) => (await c.get(decisions.desk, scope, { readyTimeout: 1_000 })).read!({}, c),
						withAbortSignal(AbortSignal.timeout(3_000), ctx),
					);
				const branchEntries = () =>
					admin.root(
						async (c) =>
							(await c.get(AgentConversation, { session, conversation: branchKey })).entries!({ limit: 80 }, c),
						ctx,
					);
				const waitForBranch = (text: string) =>
					eventually(
						branchEntries,
						(found) => JSON.stringify(found).includes(text),
						`subagent did not produce: ${text}`,
					);
				const repliesInBranch = async () =>
					(await branchEntries()).items.filter((entry) =>
						JSON.stringify(entry).includes(`Decision request ${branch.request} · reply`),
					).length;
				const archive = (archived: boolean) =>
					admin.root(async (c) => {
						const access = await c.get(SessionAccess, { session, callerKey: callerKey(as) });
						const own = await until(access.answer, Boolean, c);
						assert.ok(own);
						const ref = await c.get(AgentKind.contract, {
							workspace,
							thing: ids.thing(own.agentThing, AgentKind),
						});
						await ref.archiveAgent!({ conversation: branchKey, archived }, c);
					}, ctx);
				const probeDelivery = (conversation = branchKey, sequence = 2) =>
					server.host.root(
						async (c) =>
							(await c.get(decisions.delivery, { session })).deliver(
								{
									request: branch.request,
									sequence,
									conversation,
									person: as.person,
									name: as.name,
									text: `Decision request ${branch.request} · reply ${sequence}\narchive retry probe`,
								},
								c,
							),
						ctx,
					);
				await waitForBranch("Subagent got the partial reply.");
				assert.equal(await repliesInBranch(), 1);
				const before = await eventually(
					readDraft,
					(snapshot) => snapshot.draft.each.q2?.words === "North Hall",
					"the private backup room draft did not save",
				);
				assert.equal(before.left, 2);
				assert.equal(before.revision, 1);
				await archive(true);
				await browser.wait(`${find(inForm(full, '[data-decision-form="read-only"]'))} !== null`);
				await waitForArchivedSweep(server.dataDir, branch.request);
				assert.equal((await read(branch.request)).canAnswer, true);
				await assert.rejects(readDraft);
				assert.equal(await probeDelivery(), "paused");
				assert.equal(await probeDelivery(ids.conversation("9007199254740991")), "gone");
				assert.equal(await repliesInBranch(), 1);
				assert.doesNotMatch(JSON.stringify(await branchEntries()), /archive retry probe|North Hall/);

				await archive(false);
				await browser.wait(`${noDisabled(q2)} && ${find(q2)}.value === 'North Hall' && !${find(q1)}`);
				assert.deepEqual(await readDraft(), before);
				await sendForm(browser, full);
				await browser.wait(
					`!${find(`[data-coding-inbox-row="${branch.request}"]`)} && !!${find(`[data-coding-inbox-row="${main.request}"]`)}`,
				);
				const settled = await read(branch.request);
				assert.equal(settled.outcome?.kind, "resolved");
				assert.equal(JSON.stringify(settled.outcome).includes("North Hall"), false);
				await waitForBranch("Subagent got the final reply.");
				assert.equal(await probeDelivery(branchKey, 1), "placed");
				assert.equal(await probeDelivery(), "placed");
				assert.equal(await repliesInBranch(), 2);
				const captured = await capture.captured();
				const own = JSON.stringify(captured.filter(({ conversation }) => conversation === branchKey));
				assert.match(own, /A side entrance\./);
				assert.match(own, /North Hall/);
				const other = JSON.stringify(captured.filter(({ conversation }) => conversation === ROOT_CONVERSATION));
				assert.match(other, /Afternoon/);
				assert.doesNotMatch(other, /North Hall|A side entrance/);
				assert.doesNotMatch(JSON.stringify(captured), /Room needs step-free access\.|archive retry probe/);
				// Run pagehide's checks without waiting for about:blank to report a document load.
				await browser.open(`${page.origin}/_pi-roam/signed-in`);
				assert.deepEqual(browser.errors, []);
			} finally {
				await page.close(ctx);
			}
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	},
);
