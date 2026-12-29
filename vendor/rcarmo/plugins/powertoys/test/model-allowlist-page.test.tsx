// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { ModelChoice } from "@earendil-works/pi-roam/v1/harness";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import type { ProviderRows } from "@earendil-works/pi-roam/v1/providers";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { CommandMenuButton, useOpenCommandMenu } from "@earendil-works/pi-roam/v1/web/commands";
import { openModalRoute, PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { ModelChoices, ModelCommands, ModelPicker } from "@earendil-works/pi-roam/v1/web/providers";
import { waitFor } from "@testing-library/dom";
import { type FixturePage, fixturePage } from "../../../shared/test/component.ts";
import { type ModelAllowlistConfig, ModelAllowlistPreference } from "../contract.ts";
import powertoysWeb from "../web.tsx";
import { allowlistPageServices } from "./allowlist-page-services.ts";
import { anthropic, anthropicRow, gpt, haiku, modelRows, openai, openaiRow, sonnet } from "./model-fixtures.ts";

const pi = ids.workspace("pi");
const settingsRoute = "/?modal=pi.chrome.me/powertoys";
const popupSelector = "[data-providers-models]";
const triggerSelector = "[data-providers-model-trigger]";
const checkboxAttr = "data-powertoys-model-allowlist-checkbox";
const haikuItem = { provider: anthropic, model: haiku.model, modelName: haiku.name, providerLabel: anthropicRow.name };
const gptItem = { provider: openai, model: gpt.model, modelName: gpt.name, providerLabel: openaiRow.name };

function Root({
	picker,
	commandModels,
	value,
	onChange,
}: {
	readonly picker?: React.ReactNode;
	readonly commandModels?: readonly ProviderRows[] | undefined;
	readonly value?: ModelChoice | null | undefined;
	readonly onChange?: ((choice: ModelChoice) => void) | undefined;
}) {
	const Page = useRegistry(PageRoot);
	const openMenu = useOpenCommandMenu();
	return (
		<>
			{picker}
			{commandModels === undefined ? null : (
				<>
					<ModelCommands models={commandModels} onChange={(choice) => onChange?.(choice)} value={value ?? null} />
					<CommandMenuButton />
					<button
						data-open-model-choices=""
						onClick={() =>
							openMenu?.({
								title: "Change model",
								page: (
									<ModelChoices
										models={commandModels}
										onPick={(choice) => onChange?.(choice)}
										value={value ?? null}
									/>
								),
							})
						}
						type="button"
					>
						Open model choices
					</button>
				</>
			)}
			<button data-open-powertoys="" onClick={() => openModalRoute(MeModalRoute, ["powertoys"])} type="button">
				Open PowerToys preferences
			</button>
			{Page === undefined ? null : <Page />}
		</>
	);
}

async function mount(options?: {
	readonly settings?: boolean;
	readonly pref?: ModelAllowlistConfig;
	readonly workspaceModels?: readonly ProviderRows[];
	readonly commandModels?: readonly ProviderRows[];
	readonly value?: ModelChoice;
	readonly onChange?: (choice: ModelChoice) => void;
}) {
	const page = await fixturePage(
		{
			address: options?.settings ? settingsRoute : "/",
			tree: { workspace: pi, kind: ids.kind("pi.things.pi"), name: "Root" },
			preferences: [[ModelAllowlistPreference, options?.pref ?? ModelAllowlistPreference.default]],
			builtIns: [
				"things",
				"chrome",
				"commands",
				"preferences",
				"providers",
				"sessions",
				"transcript",
				"mentions",
				"layout",
			],
			facets: [{ name: "rcarmo.powertoys", facet: powertoysWeb }],
			serve: [allowlistPageServices(modelRows)],
		},
		context,
	);
	page.render(
		<Root
			commandModels={options?.commandModels}
			onChange={options?.onChange}
			value={options?.value ?? null}
			picker={
				options?.workspaceModels === undefined ? null : (
					<ModelPicker
						models={options.workspaceModels}
						onChange={options.onChange ?? (() => {})}
						value={options.value ?? null}
					/>
				)
			}
		/>,
	);
	return page;
}

function required<T extends Element = HTMLElement>(selector: string, scope: ParentNode = document): T {
	const element = scope.querySelector<T>(selector);
	assert.ok(element !== null, `missing ${selector}`);
	return element;
}

const pane = (side: "available" | "allowed") => required(`[data-transfer-pane="${side}"]`);
const modelItem = (scope: ParentNode, model: string) => required(`[data-providers-model="${model}"]`, scope);
const groupIds = (scope: ParentNode) =>
	Array.from(
		scope.querySelectorAll("[data-providers-group],[data-transfer-group]"),
		(el) => el.getAttribute("data-providers-group") ?? el.getAttribute("data-transfer-group"),
	).sort();
const modelIds = (scope: ParentNode) =>
	Array.from(scope.querySelectorAll("[data-providers-model]"), (el) => el.getAttribute("data-providers-model")).sort();

const writes = (page: FixturePage) =>
	page.calls.log.filter((call) => call.contract === MyPreferences.name && call.method === "set");
const readAllowlist = (page: FixturePage) => page.readPreference(ModelAllowlistPreference);

async function expectLastWrite(page: FixturePage, value: ModelAllowlistConfig) {
	const stored = { version: ModelAllowlistPreference.version, value };
	await page.loaded();
	assert.deepEqual(await readAllowlist(page), stored);
	assert.deepEqual(writes(page).at(-1), {
		contract: MyPreferences.name,
		method: "set",
		params: { key: ModelAllowlistPreference.name },
		args: [stored],
	});
}

async function openPicker(activePage: FixturePage) {
	await activePage.user.click(await waitFor(() => required(triggerSelector)));
	return waitFor(() => required(popupSelector));
}

it("searches the catalog in two panes, checks items without clearing the query, and persists both transfer directions", async () => {
	const activePage = await mount({ settings: true, pref: { enabled: true, models: [gptItem] } });
	await waitFor(() => assert.deepEqual(groupIds(pane("available")), [anthropic]));
	const available = pane("available");
	const allowed = pane("allowed");
	assert.deepEqual(groupIds(allowed), [openai]);
	assert.match(available.textContent ?? "", /Anthropic work/);
	assert.match(allowed.textContent ?? "", /OpenAI/);
	const availableSearch = required<HTMLInputElement>("[data-transfer-search]", available);
	const allowedSearch = required<HTMLInputElement>("[data-transfer-search]", allowed);

	await activePage.user.type(availableSearch, "haiku");
	assert.deepEqual(modelIds(available), [haiku.model]);
	assert.equal(allowedSearch.value, "");
	const item = modelItem(available, haiku.model);
	await activePage.user.click(item);
	assert.equal(item.getAttribute("aria-selected"), "true");
	assert.ok(item.querySelector("[data-providers-check]") !== null);
	assert.equal(availableSearch.value, "haiku");
	await activePage.user.click(required("[data-transfer-add]"));
	await waitFor(() => assert.deepEqual(modelIds(allowed), [haiku.model, gpt.model]));
	assert.deepEqual(groupIds(allowed), [anthropic, openai]);
	assert.deepEqual(modelIds(available), []);
	assert.equal(availableSearch.value, "haiku");
	await expectLastWrite(activePage, { enabled: true, models: [gptItem, haikuItem] });

	await activePage.user.type(allowedSearch, "gpt");
	assert.deepEqual(modelIds(allowed), [gpt.model]);
	await activePage.user.dblClick(modelItem(allowed, gpt.model));
	await waitFor(() => assert.deepEqual(modelIds(allowed), []));
	await expectLastWrite(activePage, { enabled: true, models: [haikuItem] });
	assert.equal(allowedSearch.value, "gpt");
	await activePage.user.clear(availableSearch);
	assert.deepEqual(groupIds(available), [anthropic, openai]);
	await activePage.user.dblClick(modelItem(available, gpt.model));
	await waitFor(() => assert.deepEqual(groupIds(available), [anthropic]));
	await expectLastWrite(activePage, { enabled: true, models: [haikuItem, gptItem] });
	assert.deepEqual(activePage.errors, []);
});

it("keeps one transfer action per direction and moves all matching models via Select visible", async () => {
	const activePage = await mount({ settings: true, pref: { enabled: true, models: [gptItem] } });
	const controls = await waitFor(() => required("[data-transfer-controls]"));
	assert.deepEqual(
		[...controls.querySelectorAll("button")].map((button) => button.getAttribute("aria-label")),
		["Add selected models to allowlist", "Remove selected models from allowlist"],
	);
	const add = required<HTMLButtonElement>("[data-transfer-add]", controls);
	const remove = required<HTMLButtonElement>("[data-transfer-remove]", controls);
	assert.ok(add.disabled && remove.disabled);
	await waitFor(() => assert.deepEqual(groupIds(pane("available")), [anthropic]));
	const available = pane("available");
	await activePage.user.type(required("[data-transfer-search]", available), "haiku");
	const select = required('[data-transfer-select-toggle="available"]', available);
	select.focus();
	await activePage.user.keyboard("{Enter}");
	assert.ok(!add.disabled && remove.disabled);
	add.focus();
	await activePage.user.keyboard("{Enter}");
	await waitFor(() => assert.deepEqual(modelIds(pane("allowed")), [haiku.model, gpt.model]));
	await expectLastWrite(activePage, { enabled: true, models: [gptItem, haikuItem] });
	const allowed = pane("allowed");
	await activePage.user.click(required('[data-transfer-select-toggle="allowed"]', allowed));
	await activePage.user.click(remove);
	await waitFor(() => assert.deepEqual(modelIds(allowed), []));
	await expectLastWrite(activePage, { enabled: true, models: [] });
});

it("filters the shared ModelPicker and preserves the existing non-allowlisted choice while preferences change", async () => {
	const changes: ModelChoice[] = [];
	const activePage = await mount({
		pref: { enabled: true, models: [haikuItem] },
		workspaceModels: modelRows,
		value: { provider: openai, model: gpt.model, thinking: "high" },
		onChange: (choice) => changes.push(choice),
	});
	const assertChoicePreserved = () => {
		assert.match(required(triggerSelector).textContent ?? "", /GPT-5\.2/);
		assert.equal(required("[data-providers-thinking]").textContent, "high");
		assert.ok(document.querySelector("[data-providers-gone]") === null);
		assert.deepEqual(changes, []);
	};
	let popup = await openPicker(activePage);
	await waitFor(() => assert.deepEqual(modelIds(popup), [haiku.model]));
	assert.deepEqual(groupIds(popup), [anthropic]);
	assertChoicePreserved();
	await activePage.user.keyboard("{Escape}");
	await activePage.user.click(required("[data-open-powertoys]"));

	const checkbox = await waitFor(() =>
		required(`[${checkboxAttr}][role="checkbox"], [${checkboxAttr}] [role="checkbox"]`),
	);
	assert.equal(checkbox.getAttribute("aria-checked"), "true");
	await activePage.user.click(checkbox);
	await waitFor(() => assert.equal(checkbox.getAttribute("aria-checked"), "false"));
	await expectLastWrite(activePage, { enabled: false, models: [haikuItem] });
	await activePage.user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.querySelector("[data-powertoys-model-allowlist]") === null));
	popup = await openPicker(activePage);
	assert.deepEqual(modelIds(popup), [haiku.model, sonnet.model, gpt.model]);
	assert.deepEqual(groupIds(popup), [anthropic, openai]);
	assertChoicePreserved();
	await activePage.user.keyboard("{Escape}");
	await activePage.user.click(required("[data-open-powertoys]"));

	const remountedCheckbox = await waitFor(() =>
		required(`[${checkboxAttr}][role="checkbox"], [${checkboxAttr}] [role="checkbox"]`),
	);
	await activePage.user.click(remountedCheckbox);
	await waitFor(() => assert.equal(remountedCheckbox.getAttribute("aria-checked"), "true"));
	const allowedSearch = required("[data-transfer-search]", pane("allowed"));
	await activePage.user.type(allowedSearch, "not present");
	assert.deepEqual(modelIds(pane("allowed")), []);
	assert.ok(required<HTMLButtonElement>("[data-transfer-remove]").disabled);
	await activePage.user.clear(allowedSearch);
	await activePage.user.click(required('[data-transfer-select-toggle="allowed"]'));
	await activePage.user.click(required("[data-transfer-remove]"));
	await expectLastWrite(activePage, { enabled: true, models: [] });
	await waitFor(() => assert.ok(pane("allowed").querySelector('[data-transfer-empty="allowed"]') !== null));
	await activePage.user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.querySelector("[data-powertoys-model-allowlist]") === null));
	popup = await openPicker(activePage);
	assert.deepEqual(modelIds(popup), [haiku.model, sonnet.model, gpt.model]);
	assertChoicePreserved();
	assert.deepEqual(activePage.errors, []);
});

it("offers a one-opening workspace fallback without changing the saved allowlist", async () => {
	const activePage = await mount({ pref: { enabled: true, models: [haikuItem] }, workspaceModels: [openaiRow] });
	const baseline = await readAllowlist(activePage);
	const popup = await openPicker(activePage);
	await waitFor(() => required("[data-powertoys-allowlist-empty-workspace]", popup));
	assert.deepEqual(modelIds(popup), []);
	await activePage.user.click(required("[data-powertoys-show-workspace-models]", popup));
	await waitFor(() => assert.deepEqual(modelIds(popup), [gpt.model]));
	assert.deepEqual(groupIds(popup), [openai]);
	assert.ok(popup.querySelector("[data-powertoys-allowlist-empty-workspace]") === null);
	assert.deepEqual(writes(activePage), []);
	assert.deepEqual(await readAllowlist(activePage), baseline);
	await activePage.user.keyboard("{Escape}");
	await waitFor(() => assert.ok(document.querySelector(popupSelector) === null));
	const reopened = await openPicker(activePage);
	assert.ok(reopened.querySelector("[data-powertoys-allowlist-empty-workspace]") !== null);
	assert.deepEqual(activePage.errors, []);
});

function commandChoice(label: string): HTMLElement {
	const matches = [...document.querySelectorAll<HTMLElement>("button, [role='option'], [role='menuitem']")].filter(
		(el) => (el.textContent ?? "").trim() === label,
	);
	assert.equal(matches.length, 1, `expected one command choice ${JSON.stringify(label)}`);
	return matches[0]!;
}

async function openModelCommand(activePage: FixturePage, title = "Change model…") {
	await activePage.loaded();
	await activePage.user.click(await activePage.screen.findByRole("button", { name: "Search Pi" }));
	await activePage.user.click(await waitFor(() => commandChoice(title)));
}

it("does not silently bypass the allowlist in the built-in Change model command", async () => {
	const picks: ModelChoice[] = [];
	const activePage = await mount({
		pref: { enabled: true, models: [haikuItem] },
		commandModels: [openaiRow],
		onChange: (choice) => picks.push(choice),
	});
	const baseline = await readAllowlist(activePage);
	await openModelCommand(activePage);
	await waitFor(() => assert.match(document.body.textContent ?? "", /None of your allowlisted models/));
	assert.doesNotMatch(document.body.textContent ?? "", /GPT-5\.2/);
	commandChoice("Edit model allowlist…");
	await activePage.user.click(commandChoice("Show all workspace models"));
	await waitFor(() => assert.match(document.body.textContent ?? "", /GPT-5\.2/));
	assert.doesNotMatch(document.body.textContent ?? "", /None of your allowlisted models/);
	assert.deepEqual(picks, []);
	// The bypass is for this opening only: reopening the menu shows the notice again.
	await activePage.user.keyboard("{Escape}");
	await waitFor(() => assert.doesNotMatch(document.body.textContent ?? "", /GPT-5\.2/));
	await openModelCommand(activePage);
	await waitFor(() => assert.match(document.body.textContent ?? "", /None of your allowlisted models/));
	assert.doesNotMatch(document.body.textContent ?? "", /GPT-5\.2/);
	assert.deepEqual(writes(activePage), []);
	assert.deepEqual(await readAllowlist(activePage), baseline);
	assert.deepEqual(activePage.errors, []);
});

it("lists only allowlisted models in the built-in Change model command", async () => {
	const activePage = await mount({ pref: { enabled: true, models: [haikuItem] }, commandModels: modelRows });
	await openModelCommand(activePage);
	// The chooser first holds the allowlist when it opens; wait for its real preference before checking which rows are absent.
	await activePage.loaded();
	assert.match(document.body.textContent ?? "", new RegExp(haiku.name));
	assert.doesNotMatch(document.body.textContent ?? "", new RegExp(sonnet.name));
	assert.doesNotMatch(document.body.textContent ?? "", /GPT-5\.2/);
	assert.doesNotMatch(document.body.textContent ?? "", /None of your allowlisted models/);
	assert.deepEqual(activePage.errors, []);
});

it("also filters a command page that renders ModelChoices directly", async () => {
	const activePage = await mount({ pref: { enabled: true, models: [haikuItem] }, commandModels: [openaiRow] });
	await activePage.user.click(await activePage.screen.findByRole("button", { name: "Open model choices" }));
	await activePage.screen.findByText(/None of your allowlisted models/);
	assert.doesNotMatch(document.body.textContent ?? "", /GPT-5\.2/);
	await activePage.user.click(commandChoice("Edit model allowlist…"));
	await waitFor(() => assert.match(location.href, /modal=pi\.chrome\.me\/powertoys/));
	assert.deepEqual(activePage.errors, []);
});

it("uses current workspace offers and callback while the Change model command menu is open", async () => {
	const previous: ModelChoice[] = [];
	const current: ModelChoice[] = [];
	const choice: ModelChoice = { provider: openai, model: gpt.model, thinking: "high" };
	const activePage = await mount({
		pref: { enabled: true, models: [haikuItem] },
		commandModels: [openaiRow],
		value: choice,
		onChange: (selection) => previous.push(selection),
	});
	await openModelCommand(activePage);
	await activePage.screen.findByText(/None of your allowlisted models/);
	activePage.render(
		<Root commandModels={modelRows} value={choice} onChange={(selection) => current.push(selection)} />,
	);
	await activePage.user.click(await waitFor(() => commandChoice(haiku.name)));
	await waitFor(() => assert.deepEqual(current, [{ provider: anthropic, model: haiku.model, thinking: "high" }]));
	assert.deepEqual(previous, []);
	assert.deepEqual(activePage.errors, []);
});

it("keeps Thinking level available on the current model even if it is not allowlisted", async () => {
	const picks: ModelChoice[] = [];
	// Start on an offered level so picking high is a change, not a click on the clamped current level.
	const value: ModelChoice = { provider: openai, model: gpt.model, thinking: "off" };
	const activePage = await mount({
		pref: { enabled: true, models: [haikuItem] },
		commandModels: modelRows,
		value,
		onChange: (choice) => picks.push(choice),
	});
	await openModelCommand(activePage, "Thinking level…");
	await activePage.user.click(await waitFor(() => commandChoice("high")));
	await waitFor(() => assert.deepEqual(picks, [{ ...value, thinking: "high" }]));
	assert.deepEqual(activePage.errors, []);
});
