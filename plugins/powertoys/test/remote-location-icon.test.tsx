// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, defineFacet } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineAccess, Machines, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { DescriptionIcon, plugin, thingPage } from "@earendil-works/pi-roam/v1/web";
import { SessionLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { ComposerFooterView, type ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import type { ComponentProps } from "react";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { MachineLocationIconPreference, SystemMetersPreference, TerminalDropPastePreference } from "../contract.ts";
import powertoysWeb from "../web.tsx";
import { allowlistPageServices } from "./allowlist-page-services.ts";

const pi = ids.workspace("pi");
const session = ids.session("machine-preview");
const agent = ids.thing("a", AgentKind);
const custom = plugin("test.builders");
const Builder = custom.thing("box", { implements: Machine, version: 1, ticks: {} });
const DocumentMachine = custom.thing("document", { implements: Machine, version: 1, ticks: {} });
const builderWeb = defineFacet((_host, self) => {
	const labels = custom.messages({ en: { title: "Builder", document: "Document machine" } });
	thingPage(self, DocumentMachine, { title: labels.message("document"), views: [], icon: DescriptionIcon });
	thingPage(self, Builder, {
		title: labels.message("title"),
		views: [],
		icon: () => (
			<svg aria-hidden="true" viewBox="0 0 10 10" data-builder-icon="">
				<circle cx="5" cy="5" r="4" fill="currentColor" />
			</svg>
		),
	});
});
const builder = ids.thing("builder", Machine);
const remote: Location = { machine: builder, folder: ids.folder("/work/build") };
const alternatives = [
	"pi.ssh.host",
	"pi.radius.machine",
	DocumentMachine.name,
	"test.unregistered.machine",
	ThisDevice.name,
].map((name, i) => ({
	kind: ids.kind(name),
	machine: ids.thing(`machine-${i}`, Machine),
	conversation: String(i + 2) as ConversationKey,
}));
const marker = "[data-powertoys-machine-icon]";
const buttonSelector = "button:is([data-sessions-location], [data-sessions-where])";
const nativeTooltip = "[data-sessions-location-tip]";

function BuiltIn({ pickers, location, figures }: ComposerFooterViewProps) {
	return (
		<div data-fixture-footer="">
			{pickers}
			{location}
			{figures}
		</div>
	);
}

// Production facets each load their own token function for the same registered component.
const BundledSessionLocation =
	plugin("pi.sessions").component<ComponentProps<typeof SessionLocation>>("session-location");

function Preview({ conversation = ROOT_MAIN, foreign = false }: { conversation?: ConversationKey; foreign?: boolean }) {
	return (
		<ComposerFooterView
			BuiltIn={BuiltIn}
			pickers={null}
			figures={null}
			location={
				foreign ? (
					<button data-sessions-location="" type="button">
						Another provider’s control
					</button>
				) : (
					<BundledSessionLocation look="icon" session={session} conversation={conversation} />
				)
			}
		/>
	);
}

const rows = (access: MachineAccess) => [
	{ machine: builder, name: "build-box", sortName: "build-box", access, status: "ready" as const, agentsWork: true },
	...alternatives.map(({ machine }) => ({
		machine,
		name: "Hydra",
		sortName: "hydra",
		access: "read" as const,
		status: "ready" as const,
		agentsWork: true,
	})),
];

for (const viewport of [DESKTOP, PHONE]) {
	it(`uses registered machine icons without replacing the native button at ${viewport.width}px`, async (test) => {
		const machines = standInValue(rows("use"));
		const empty = constant({ rows: [], moreAfter: false });
		const noWrite = async (): Promise<never> => {
			throw Error("No writes in this fixture");
		};
		const page = await fixturePage(
			{
				viewport,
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
					"environments",
					"sessions",
					"transcript",
					"mentions",
					"layout",
					"coding",
				],
				facets: [
					{ name: "rcarmo.powertoys", facet: powertoysWeb },
					{ name: custom.name, facet: builderWeb },
				],
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Pi",
					things: [
						{ thing: builder, kind: Builder.name, name: "build-box", ticks: ["read"] },
						...alternatives.map(({ machine, kind }) => ({
							thing: machine,
							kind,
							name: "Hydra",
							ticks: ["read"],
						})),
					],
					children: [
						{
							workspace: session,
							kind: SessionWorkspace.name,
							name: "Machine preview",
							things: [
								{
									thing: agent,
									kind: AgentKind.name,
									name: "Agent",
									ticks: viewport.phone ? ["read", "configure"] : ["read"],
								},
							],
						},
					],
				},
				serve: [
					allowlistPageServices([]),
					standIn(AgentKind, () => ({
						main: constant(ROOT_MAIN),
						model: constant(null),
						location: constant(remote),
						settings: constant({
							rows: alternatives.map(({ conversation, machine }) => ({
								conversation,
								location: { machine, folder: ids.folder("/work/alternate") },
							})),
							moreAfter: false,
						}),
						conversations: empty,
						subagents: empty,
						archivedSubagents: empty,
						moveLocation: noWrite,
						setModel: noWrite,
						setCompaction: noWrite,
						setMain: noWrite,
						addAgent: noWrite,
						setTools: noWrite,
						archiveAgent: noWrite,
					})),
					{
						serve(host) {
							host.serve(
								Machines,
								(_params, _principal, _admitted, self) => ({
									machines: self.derive([machines.watch(self)], ([current]) => ({
										rows: current,
										moreAfter: false,
									})),
								}),
								{ admit: () => constant(allow({})) },
							);
						},
					},
				],
			},
			context,
		);
		test.after(() => page.close(context));
		assert.notEqual(BundledSessionLocation, SessionLocation);
		assert.equal(BundledSessionLocation.name, SessionLocation.name);
		page.render(<Preview />);
		const nativeLabel = viewport.phone ? "Where it works" : "Where it runs";
		const button = await page.screen.findByRole<HTMLButtonElement>("button", { name: nativeLabel });
		const glyph = button.querySelector(":scope > svg");
		assert.ok(glyph);
		const nativeVisible = () => glyph.isConnected && glyph.getBoundingClientRect().width > 0;
		const painted = () => (button.querySelector("[data-builder-icon]")?.getBoundingClientRect().width ?? 0) > 0;
		const hasMarker = () => Boolean(document.querySelector(marker));
		const size = () => [button.offsetWidth, button.offsetHeight];
		const baseline = size();
		assert.equal(nativeVisible(), true);
		assert.equal(hasMarker(), false);
		button.focus();
		await page.behavior.setPreference(MachineLocationIconPreference, true);
		await waitFor(() => assert.equal(painted(), true));
		assert.equal(document.activeElement === button, true, "keeps the native button focused when enabled");
		assert.deepEqual(size(), baseline);
		assert.equal(nativeVisible(), false);
		assert.equal(button.querySelector(marker)?.getAttribute("aria-hidden"), "true");
		assert.equal(button.querySelector(marker)?.getAttribute("data-powertoys-machine-icon"), Builder.name);
		assert.equal(document.querySelectorAll(buttonSelector).length, 1);
		assert.equal(button.getAttribute("aria-label"), nativeLabel);
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(viewport, scheme);
			await waitFor(() => assert.equal(matchMedia("(prefers-color-scheme: dark)").matches, scheme === "dark"));
			assert.equal(painted(), true);
			assert.equal(document.activeElement === button, true);
		}
		if (viewport.phone) {
			await page.user.click(button);
			await page.screen.findByText("Change location");
			await page.user.keyboard("{Escape}");
		} else {
			await page.user.hover(button);
			await waitFor(() =>
				assert.equal(document.querySelector(nativeTooltip)?.textContent, "build-box · /work/build"),
			);
			await page.user.click(button);
			await page.screen.findByText("/work/build", { selector: "[data-sessions-where-folder]" });
			await page.user.keyboard("{Escape}");
		}
		machines.set(rows("none"));
		await waitFor(() => assert.equal(nativeVisible(), true));
		assert.equal(hasMarker(), false);
		machines.set(rows("read"));
		await waitFor(() => assert.equal(painted(), true));
		page.behavior.setTicks(builder, []);
		await waitFor(() => assert.equal(nativeVisible(), true));
		page.behavior.setTicks(builder, ["read"]);
		await waitFor(() => assert.equal(painted(), true));
		button.focus();
		await page.behavior.setPreference(MachineLocationIconPreference, false);
		await waitFor(() => assert.equal(nativeVisible(), true));
		assert.equal(document.activeElement === button, true);
		await page.behavior.setPreference(MachineLocationIconPreference, true);
		await waitFor(() => assert.equal(painted(), true));
		// SessionLocation swaps its trigger when Configure changes, independently of the footer.
		page.behavior.setTicks(agent, viewport.phone ? ["read"] : ["read", "configure"]);
		const nextLabel = viewport.phone ? "Where it runs" : "Where it works";
		const replacement = await page.screen.findByRole("button", { name: nextLabel });
		await waitFor(() => assert.ok(replacement.querySelector("[data-builder-icon]")));
		assert.equal(button.isConnected, false);
		for (const { conversation, kind } of alternatives) {
			page.render(<Preview conversation={conversation} />);
			// With Configure, the host keys the picker by conversation. Re-query after the switch.
			await waitFor(() => {
				const current = page.screen.getByRole("button", { name: nextLabel });
				if (kind === "pi.ssh.host" || kind === "pi.radius.machine" || kind === DocumentMachine.name) {
					assert.equal(current.querySelector(marker)?.getAttribute("data-powertoys-machine-icon"), kind);
					assert.ok(current.querySelector(`${marker} svg`)?.getBoundingClientRect().width);
				} else {
					assert.equal(hasMarker(), false);
					assert.ok(current.querySelector(":scope > svg")?.getBoundingClientRect().width);
				}
			});
		}
		page.render(<Preview foreign />);
		await page.screen.findByRole("button", { name: "Another provider’s control" });
		assert.equal(hasMarker(), false);
		assert.deepEqual(
			page.log.calls.filter((call) => call.method === "moveLocation"),
			[],
		);
	});
}
