// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import {
	allow,
	constant,
	BACKGROUND_CONTEXT as context,
	deny,
	NO_TIME,
	PI_WORKSPACE,
	SelectionList,
	type SelectionRow,
} from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import { Machine, type MachineAccess, Machines } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, type ConversationInfo, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { navigate, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PageRoot } from "@earendil-works/pi-roam/v1/web/kit";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { ActiveAgentContext, type ContextSample } from "../active-agent-context.ts";
import { ActiveAgentSessions } from "../active-agents.ts";
import {
	ActiveAgentsPreference,
	PowertoysModelCatalog,
	PowertoysSystemMetrics,
	PowertoysTerminalUpload,
	SystemMetersPreference,
	TerminalDropPastePreference,
} from "../contract.ts";
import powertoysWeb from "../web.tsx";
import { gpt, openai, sonnet } from "./model-fixtures.ts";

const pi = ids.workspace("pi");
const open = ids.session("open");
const refused = ids.session("refused");
const thing = ids.thing("agent", AgentKind);
const scout = "2" as ConversationKey;
const coding = "/?app=pi.coding.app";
const trigger = "[data-powertoys-active-agents]";
const popup = "[data-powertoys-active-agents-popover]";
const slot = '[data-rcarmo-rail-foot-slot="powertoys-active-agents"]';
const dock = "[data-rcarmo-rail-dock]";
const logo = "[data-coding-pi-mark]";

function Root() {
	const Page = useRegistry(PageRoot);
	return Page ? <Page /> : null;
}

function listed(row: typeof open, name: string, busy: number): SelectionRow {
	return {
		row,
		kind: SessionWorkspace.name,
		name,
		parent: pi,
		touchedAt: NO_TIME,
		marks: {},
		attention: busy ? "working" : "none",
		summary: { busy, run: busy ? "busy" : "idle", main: ROOT_MAIN, answeredAt: 0 },
		g: "",
		m1: false,
		n1: -busy,
		s1: "",
		m2: false,
		n2: 0,
		s2: "",
		t: "",
	};
}

it(
	"uses one activity hold for the desktop and phone footer, with live readable exact chat links",
	{ timeout: 20_000 },
	async () => {
		const base = { model: null, location: null, lastActivityAt: NO_TIME, run: { kind: "busy" } } satisfies Omit<
			ConversationInfo,
			"name" | "conversation"
		>;
		const machine = ids.thing("build-host", Machine);
		const scoutMachine = ids.thing("cloud-builder", Machine);
		const sshKind = ids.kind("pi.ssh.host");
		const radiusKind = ids.kind("pi.radius.machine");
		const model = { provider: openai, model: gpt.model, thinking: "off" } as const;
		const at = ids.epochMs(90_000);
		const access = standInValue<MachineAccess>("read");
		let sample: ContextSample | null = { model, at, tokens: 12_000, capacity: 80_000 };
		const updateSample = new Set<(next: ContextSample | null) => void>();
		const setSample = (next: ContextSample | null) => {
			sample = next;
			for (const announce of updateSample) announce(next);
		};
		const main = {
			...base,
			name: "main",
			conversation: ROOT_MAIN,
			location: { machine, folder: ids.folder("/work/main") },
		};
		const sub = {
			...base,
			name: "Scout",
			conversation: scout,
			forked: false,
			model,
			lastActivityAt: at,
			location: { machine: scoutMachine, folder: ids.folder("/work/scout") },
		};
		const agents = standInValue<ConversationInfo[]>([main, sub]);
		const subagents = standInValue<Array<Omit<typeof sub, "model"> & { model: ConversationInfo["model"] }>>([sub]);
		const rows = standInValue<SelectionRow[]>([]);
		const emptyList = constant({ rows: [], moreAfter: false });
		const noWrites = async (): Promise<never> => {
			throw new Error("Activity must never write to chats");
		};
		let selections = 0;
		let pages = 0;
		let activeReads = 0;
		let readsStarted = 0;
		const page = await fixturePage(
			{
				as: { person: ids.person("owner"), name: "Alex", owner: true },
				address: `${coding}&modal=pi.chrome.me/powertoys`,
				viewport: { width: 1200, height: 800, phone: false },
				colorScheme: "light",
				preferences: [
					[SystemMetersPreference, false],
					[TerminalDropPastePreference, false],
				],
				builtIns: [
					"things",
					"chrome",
					"commands",
					"preferences",
					"sessions",
					"transcript",
					"mentions",
					"layout",
					"coding",
					"subagents",
				],
				facets: [{ name: "rcarmo.powertoys", facet: powertoysWeb }],
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Root",
					children: [
						{
							workspace: open,
							kind: SessionWorkspace.name,
							name: "Visible chat",
							things: [
								{ thing, kind: AgentKind.name, name: "Agent", ticks: ["read"] },
								{ thing: machine, kind: sshKind, name: "Build host", ticks: ["read"] },
								{ thing: scoutMachine, kind: radiusKind, name: "Cloud builder", ticks: ["read"] },
							],
						},
						{ workspace: refused, kind: SessionWorkspace.name, name: "Unreadable chat" },
					],
				},
				serve: [
					standIn(AgentKind, ({ self }) => ({
						main: constant(ROOT_MAIN),
						model: constant(null),
						location: constant(null),
						settings: emptyList,
						conversations: self.derive([agents.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
						subagents: self.derive([subagents.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
						archivedSubagents: emptyList,
						moveLocation: noWrites,
						setModel: noWrites,
						setCompaction: noWrites,
						setMain: noWrites,
						addAgent: noWrites,
						setTools: noWrites,
						archiveAgent: noWrites,
					})),
					{
						serve(host) {
							// Default-on page holds can start before the disabled preferences reach the browser.
							const disabled = { admit: () => constant(deny("Disabled for this fixture")) };
							host.serve(PowertoysSystemMetrics, () => ({ read: noWrites }), disabled);
							host.serve(PowertoysTerminalUpload, () => ({ uploadFiles: noWrites }), disabled);
							host.serve(PiKeys, () => ({ keys: constant({}), admin: constant({}) }), {
								admit: (_params, principal) =>
									constant(
										principal.kind === "person" ? allow({ person: principal.person }) : deny("Signed out"),
									),
							});
							host.serve(PowertoysModelCatalog, () => ({ list: async () => ({ rows: [] }) }), {
								admit: () => constant(allow({})),
							});
							host.serve(
								Machines,
								({ workspace }, _principal, _admitted, self) => ({
									machines:
										workspace !== open
											? emptyList
											: self.derive([access.watch(self)], ([access]) => ({
													rows: [
														{
															machine,
															name: "Build host",
															sortName: "build host",
															access,
															agentsWork: true,
															status: "ready" as const,
														},
														{
															machine: scoutMachine,
															name: "Cloud builder",
															sortName: "cloud builder",
															access: "read" as const,
															agentsWork: true,
															status: "ready" as const,
														},
													],
													moreAfter: false,
												})),
								}),
								{ admit: () => constant(allow({})) },
							);
							host.serve(
								ActiveAgentContext,
								({ session, conversation }, _principal, _admitted, self) => ({
									sample: self.follow<ContextSample | null>(async (observer) => {
										assert.equal(session, open);
										assert.equal(conversation, scout);
										activeReads++;
										readsStarted++;
										const announce = (next: ContextSample | null) => {
											void observer.advance(
												{ kind: "value", value: next, ops: [["r", next]], retired: false },
												context,
											);
										};
										updateSample.add(announce);
										return {
											value: sample,
											detach: () => {
												activeReads--;
												updateSample.delete(announce);
											},
										};
									}),
								}),
								{ admit: () => constant(allow({})) },
							);
							host.serve(
								SelectionList,
								(params, _principal, _admitted, self) => {
									if (params.selection !== ActiveAgentSessions.name)
										return { list: emptyList, more: async () => null };
									assert.equal(params.workspace, PI_WORKSPACE);
									selections++;
									return {
										list: self.derive([rows.watch(self)], ([rows]) => ({ rows, moreAfter: false })),
										more: async () => {
											pages++;
											return null;
										},
									};
								},
								{ admit: () => constant(allow({})) },
							);
						},
					},
				],
			},
			context,
		);
		page.render(<Root />);
		const preference = await page.screen.findByRole("checkbox", { name: /Show active agents in the sidebar footer/ });
		await page.loaded();
		assert.ok(preference.matches('[aria-checked="false"], input:not(:checked)'));
		assert.equal(selections, 0);
		assert.ok(document.querySelector(slot) === null);
		await page.user.click(preference);
		await waitFor(() => assert.equal(selections, 1));
		assert.deepEqual(await page.readPreference(ActiveAgentsPreference), { version: 1, value: true });
		navigate(coding);
		await waitFor(() => assert.ok(document.querySelector("[data-coding-sidebar] [data-coding-rail-foot]") !== null));
		await page.loaded();
		assert.ok(document.querySelector(slot) === null);
		assert.ok(document.querySelector(dock) === null);

		const rail = async (container: string) =>
			within(
				await waitFor(() => {
					const element = document.querySelector<HTMLElement>(container);
					assert.ok(element);
					return element;
				}),
			);
		const foot = document.querySelector<HTMLElement>("[data-coding-sidebar] [data-coding-rail-foot]")!;
		const originalControls = [...foot.children];
		rows.set([listed(open, "Visible chat", 2), listed(refused, "Unreadable chat", 1)]);
		const desktop = await (await rail("[data-coding-sidebar] [data-coding-rail-foot]")).findByRole("button", {
			name: "2 active agents",
		});
		function checkAfterLogo(button: HTMLElement, gutter: "row" | "column") {
			const target = button.closest<HTMLElement>(slot)!;
			const footer = target.parentElement!;
			const mark = footer.querySelector<HTMLElement>(`:scope > ${logo}`)!;
			assert.ok(mark.nextElementSibling === target);
			const anchorBox = mark.getBoundingClientRect();
			const targetBox = target.getBoundingClientRect();
			const gap = gutter === "row" ? targetBox.left - anchorBox.right : targetBox.top - anchorBox.bottom;
			const style = getComputedStyle(footer);
			const nativeGap = parseFloat(gutter === "row" ? style.columnGap : style.rowGap);
			assert.ok(gap >= 0 && gap <= nativeGap + 1, `indicator gap ${gap}; expected at most ${nativeGap + 1}`);
			return mark;
		}
		const desktopLogo = checkAfterLogo(desktop, "row");
		const nativeControls = [...foot.children].filter((child) => !child.matches(slot));
		assert.equal(nativeControls.length, originalControls.length);
		assert.ok(originalControls.every((control, index) => nativeControls[index] === control));
		assert.equal(readsStarted, 0);
		assert.ok(desktop.querySelector("[data-working]"));
		assert.ok(document.querySelector("[data-coding-rail-collapse]"));
		assert.ok(document.querySelector(dock) === null);
		desktopLogo.focus();
		await page.user.keyboard("{Tab}");
		assert.ok(document.activeElement === desktop);
		await page.user.keyboard("{Enter}");
		const dialog = await page.screen.findByRole("dialog", { name: "Active agents" });
		const links = within(dialog).getAllByRole<HTMLAnchorElement>("link");
		assert.deepEqual(
			links.map((link) => link.getAttribute("href")),
			[`/at/w/${open}?app=pi.coding.app`, `/at/w/${open}/-/~side/pi.subagents.pane/${scout}?app=pi.coding.app`],
		);
		assert.ok(within(dialog).getByRole("link", { name: "Visible chat" }) === links[0]);
		assert.ok(within(dialog).getByRole("link", { name: "Scout in Visible chat" }) === links[1]);
		assert.ok(links[0]?.closest("[data-powertoys-subagents]") === null);
		assert.ok(links[1]?.closest("[data-powertoys-subagents]"));
		await waitFor(() => assert.equal(activeReads, 1));
		const meter = await within(dialog).findByRole("meter", { name: "Last confirmed context" });
		function checkCompactMeter(meter: HTMLElement) {
			const row = meter.closest<HTMLElement>("[data-powertoys-agent-row]")!;
			const name = row.querySelector<HTMLAnchorElement>("a")!;
			assert.equal(getComputedStyle(name).textDecorationLine, "none");
			const track = meter.querySelector<HTMLElement>("[data-powertoys-context-track]")!;
			const expected = document.createElement("span");
			expected.style.cssText =
				"position:absolute;visibility:hidden;inline-size:var(--semantic-dimension-size-x-large);block-size:var(--semantic-dimension-size-xxx-small)";
			meter.append(expected);
			try {
				const trackBox = track.getBoundingClientRect();
				const expectedBox = expected.getBoundingClientRect();
				assert.ok(trackBox.width > 0);
				// Drawer motion can leave fractional transform differences between adjacent boxes.
				assert.ok(Math.abs(trackBox.width - expectedBox.width) < 0.25);
				assert.ok(Math.abs(trackBox.height - expectedBox.height) < 0.25);
				const nameBox = name.getBoundingClientRect();
				const label = document.createRange();
				label.selectNodeContents(name);
				const linkStyle = getComputedStyle(name);
				const labelWidth = label.getBoundingClientRect().width;
				const padding = parseFloat(linkStyle.paddingLeft) + parseFloat(linkStyle.paddingRight);
				assert.ok(nameBox.width <= labelWidth + padding + 1, "the link's focus area hugs the name");
				const rowStyle = getComputedStyle(row);
				assert.ok(
					Math.abs(trackBox.right - (row.getBoundingClientRect().right - parseFloat(rowStyle.paddingRight))) < 1,
				);
				assert.ok(Math.abs(trackBox.top + trackBox.height / 2 - (nameBox.top + nameBox.height / 2)) < 1);
			} finally {
				expected.remove();
			}
		}
		checkCompactMeter(meter);
		assert.equal(meter.getAttribute("aria-valuetext"), "12,000 / 80,000 tokens");
		assert.equal(meter.getAttribute("aria-valuenow"), "12000");
		assert.equal(meter.getAttribute("aria-valuemax"), "80000");
		const mainLocation = within(dialog).getByRole("button", { name: "Working location for Visible chat" });
		const scoutLocation = within(dialog).getByRole("button", { name: "Working location for Scout" });
		await waitFor(() => {
			assert.equal(mainLocation.getAttribute("data-powertoys-location-kind"), sshKind);
			assert.equal(scoutLocation.getAttribute("data-powertoys-location-kind"), radiusKind);
		});
		assert.ok(scoutLocation.nextElementSibling === links[1]);
		assert.notEqual(
			mainLocation.querySelector("path")?.getAttribute("d"),
			scoutLocation.querySelector("path")?.getAttribute("d"),
		);
		assert.equal(getComputedStyle(links[0]!).textDecorationLine, "none");
		assert.ok(within(dialog).queryByText(/\/work\//) === null);
		mainLocation.focus();
		const locationPopup = await page.screen.findByRole("tooltip");
		assert.ok(within(locationPopup).getByText("/work/main on Build host"));
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.ok(document.activeElement === mainLocation));
		await waitFor(() => assert.ok(page.screen.queryByRole("tooltip") === null));
		assert.equal(activeReads, 1);
		assert.equal(readsStarted, 1);
		await page.user.click(mainLocation);
		await page.screen.findByRole("tooltip");
		access.set("none");
		await waitFor(() => {
			assert.ok(page.screen.queryByText("/work/main on Build host") === null);
			assert.ok(within(dialog).queryByRole("button", { name: "Working location for Visible chat" }) === null);
			const unavailable = within(dialog).getByRole("button", { name: "Working location unavailable" });
			assert.ok(unavailable === mainLocation);
			assert.equal(unavailable.getAttribute("aria-disabled"), "true");
		});
		access.set("read");
		links[1]!.focus();
		await page.behavior.setViewport({ width: 1200, height: 800, phone: false }, "dark");
		assert.ok(document.activeElement === links[1]);
		assert.ok(document.querySelector(popup) === dialog);
		await page.user.keyboard("{Escape}");
		await waitFor(() => assert.ok(document.activeElement === desktop));
		await waitFor(() => assert.equal(activeReads, 0));

		const collapse = foot.querySelector<HTMLElement>("[data-coding-rail-collapse]")!;
		await page.user.click(collapse);
		const compactLogo = await waitFor(() => checkAfterLogo(desktop, "column"));
		compactLogo.focus();
		await page.user.keyboard("{Tab}");
		assert.ok(document.activeElement === desktop);
		await page.user.click(collapse);
		await waitFor(() => checkAfterLogo(desktop, "row"));

		await page.behavior.setViewport({ width: 390, height: 844, phone: true }, "light");
		const drawerOpen = await waitFor(() => {
			const button = document.querySelector<HTMLElement>("[data-coding-rail-open]");
			assert.ok(button);
			return button;
		});
		await page.user.click(drawerOpen);
		const phoneRail = await rail("[data-coding-drawer] [data-coding-rail-foot]");
		const phone = await phoneRail.findByRole("button", { name: "2 active agents" });
		const phoneLogo = checkAfterLogo(phone, "row");
		phoneLogo.focus();
		await page.user.keyboard("{Tab}");
		assert.ok(document.activeElement === phone);
		await page.user.click(phone);
		const phoneDialog = await page.screen.findByRole("dialog", { name: "Active agents" });
		assert.ok(phoneDialog.closest("[data-coding-drawer]"));
		const phoneLocation = await within(phoneDialog).findByRole("button", { name: "Working location for Scout" });
		await page.user.click(phoneLocation);
		const phoneDetail = await page.screen.findByText("/work/scout on Cloud builder");
		const phoneLocationPopup = phoneDetail.closest<HTMLElement>("[role=tooltip]")!;
		assert.ok(phoneLocationPopup.closest("[data-coding-drawer]"));
		assert.ok(within(phoneLocationPopup).getByText("/work/scout on Cloud builder"));
		await page.user.keyboard("{Escape}");
		await waitFor(() => {
			assert.ok(document.activeElement === phoneLocation);
			assert.ok(page.screen.queryByRole("tooltip") === null);
		});
		await page.user.keyboard("{Tab}");
		const phoneChat = within(phoneDialog).getByRole("link", { name: "Scout in Visible chat" });
		assert.ok(document.activeElement === phoneChat);
		assert.equal(getComputedStyle(phoneChat).outlineStyle, "solid");
		await page.behavior.setViewport({ width: 390, height: 844, phone: true }, "dark");
		assert.ok(phoneDialog.contains(document.activeElement));

		checkCompactMeter(await within(phoneDialog).findByRole("meter", { name: "Last confirmed context" }));
		assert.equal(readsStarted, 2);
		subagents.set([{ ...sub, model: { ...model, model: sonnet.model } }]);
		await waitFor(() => assert.ok(within(phoneDialog).queryByRole("meter") === null));
		subagents.set([sub]);
		await page.loaded();
		assert.equal(within(phoneDialog).queryAllByText("No confirmed context").length, 2);
		const newAt = ids.epochMs(at + 1);
		setSample({ model, at: newAt, tokens: 20_000, capacity: 80_000 });
		// The worker reporter can already have seen a later tool result or user entry.
		subagents.set([{ ...sub, lastActivityAt: ids.epochMs(newAt + 1) }]);
		await waitFor(() =>
			assert.equal(within(phoneDialog).queryByRole("meter")?.getAttribute("aria-valuenow"), "20000"),
		);
		agents.set([{ ...main, run: { kind: "idle" } }, sub]);
		await phoneRail.findByRole("button", { name: "1 active agent" });
		assert.ok(within(phoneDialog).queryByRole("link", { name: "Visible chat" }) === null);
		assert.equal(phoneDialog.querySelector("[data-powertoys-agent-parent]")?.textContent, "Visible chat");
		assert.equal(
			within(phoneDialog).getByRole("link", { name: "Scout in Visible chat" }).getAttribute("href"),
			`/at/w/${open}/-/~side/pi.subagents.pane/${scout}?app=pi.coding.app`,
		);
		page.behavior.setTicks(thing, []);
		await waitFor(() => assert.ok(document.querySelector(trigger) === null));
		assert.ok(document.querySelector(popup) === null);
		assert.ok(document.querySelector(slot) === null);
		await waitFor(() => assert.equal(activeReads, 0));
		page.behavior.setTicks(thing, ["read"]);
		await phoneRail.findByRole("button", { name: "1 active agent" });
		rows.set([]);
		await waitFor(() => assert.ok(document.querySelector(slot) === null));
		assert.equal(selections, 1);
		assert.equal(pages, 0);
		assert.deepEqual(page.errors, []);
	},
);
