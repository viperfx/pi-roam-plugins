import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as ctx, idOf, sessionOf, type ViewId, Workspace } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	BROWSER_SKIP,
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
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { StewardModels } from "../contract.ts";
import { AUTO_MODEL_ID } from "../model.ts";

it(
	"Auto shows the chosen model on the reply and in parentheses in the composer",
	{ skip: BROWSER_SKIP, timeout: 90000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "steward-route-ui-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		await stagePlugin(root, "steward");
		const page = await openPage(
			{ plugins: [root, TEST_MODEL_PROVIDER], as: owner, viewport: DESKTOP, colorScheme: "light" },
			ctx,
		);
		const { server, browser, as } = page;
		try {
			const admin = await server.client(as, ctx);
			const pi = await server.host.root(async (call) => (await call.get(Things, {})).pi({}, call), ctx);
			const upstream = await testModelProvider(server, { workspace: pi, by: as, script: ["Fixture response"] }, ctx);
			const provider = await admin.root(async (c) => {
				const at = await c.get(Workspace, { workspace: pi });
				const made = await at.makeThing!({ kind: StewardModels.name, name: "Test Steward", input: {} }, c);
				const provider = idOf(ModelProvider, {
					thing: made.thing,
					kind: StewardModels.name,
					implements: ModelProvider.name,
				});
				assert.ok(provider);
				const ref = await c.get(StewardModels.contract, { workspace: pi, thing: provider });
				await ref.setUpstream!({ upstream }, c);
				await ref.setWhitelist!({ whitelist: [{ model: ids.model("faux-1"), modelName: "Faux" }] }, c);
				await ref.setRouter!(
					{ routerEnabled: true, order: [ids.model("faux-1")], routerModel: "", fallbackModel: "" },
					c,
				);
				return provider;
			}, ctx);
			const { workspace } = await server.host.root(
				async (call) =>
					makeWorkspace(
						await call.get(Things, {}),
						SessionWorkspace,
						{
							workspace: pi,
							name: "Routed answer",
							by: { kind: "person", person: as.person },
							input: { model: { provider, model: AUTO_MODEL_ID, thinking: "off" }, location: null },
						},
						call,
					),
				ctx,
			);
			const session = sessionOf(workspace);
			await page.open(
				targetPath(
					[pi, workspace],
					{ kind: "workspace", workspace },
					{ kind: "app", app: "pi.coding.app" as ViewId },
					[],
				),
			);
			await admin.root(async (call) => {
				const feed = await call.get(AgentConversation, { session, conversation: ROOT_CONVERSATION });
				await feed.submit!({ parts: ["Test routing"], whenBusy: "followUp", requestId: "fixture-test" }, call);
			}, ctx);
			const footer = `Array.from(document.querySelectorAll('[data-composer-footer] span')).find(e=>e.childElementCount===0&&e.textContent==='(faux-1)')`;
			const tag = `document.body.innerText.split('(faux-1)').length===3`;
			await browser.wait(`${tag} && !!(${footer})`);
			for (const viewport of [DESKTOP, PHONE]) {
				await browser.size(viewport);
				await browser.wait(`innerWidth===${viewport.width}`);
				for (const scheme of ["light", "dark"] as const) {
					await browser.colorScheme(scheme);
					await browser.wait(
						`matchMedia('(prefers-color-scheme: ${scheme})').matches && ${tag} && (${footer})?.getBoundingClientRect().width>0`,
					);
					assert.equal(
						await browser.evaluate(`document.body.innerText.toLowerCase().includes('routed to')`),
						false,
					);
				}
			}
			assert.deepEqual(browser.errors, []);
		} finally {
			await page.close(ctx);
		}
	},
);
