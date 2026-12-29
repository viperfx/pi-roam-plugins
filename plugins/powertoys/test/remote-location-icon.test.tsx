// catalogue-test: preferences
// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, TargetNames } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineAccess, Machines } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
import { AgentKind, ROOT_MAIN, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { plugin } from "@earendil-works/pi-roam/v1/web";
import { SessionLocation } from "@earendil-works/pi-roam/v1/web/sessions";
import { ComposerFooterView, type ComposerFooterViewProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import type { ComponentProps } from "react";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { HydraLocationIconPreference, SystemMetersPreference, TerminalDropPastePreference } from "../contract.ts";
import powertoysWeb from "../web.tsx";
import { allowlistPageServices } from "./allowlist-page-services.ts";

const pi = ids.workspace("pi");
const session = ids.session("hydra-preview");
const agent = ids.thing("a", AgentKind);
const hydra = ids.thing("hydra-build-box", Machine);
const other = ids.thing("ordinary-machine", Machine);
const hydraKind = ids.kind("rcarmo.hydra.machine");
const otherKind = ids.kind("pi.ssh.host");
const sub = "2" as ConversationKey;
const remote: Location = { machine: hydra, folder: ids.folder("/work/build") };
const alternate: Location = { machine: other, folder: ids.folder("/work/alternate") };
const marker = "[data-powertoys-hydra-glyph]";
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
	{ machine: hydra, name: "build-box", sortName: "build-box", access, status: "ready" as const, agentsWork: true },
	{
		machine: other,
		name: "ordinary",
		sortName: "ordinary",
		access: "use" as const,
		status: "ready" as const,
		agentsWork: true,
	},
];

for (const viewport of [DESKTOP, PHONE]) {
	it(`changes only the native Hydra glyph at ${viewport.width}px`, async (test) => {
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
				facets: [{ name: "rcarmo.powertoys", facet: powertoysWeb }],
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Pi",
					children: [
						{
							workspace: session,
							kind: SessionWorkspace.name,
							name: "Hydra preview",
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
						settings: constant({ rows: [{ conversation: sub, location: alternate }], moreAfter: false }),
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
							host.serve(
								TargetNames,
								({ things, at }) => ({
									workspaces: empty,
									things: constant({
										rows:
											at === session
												? [
														{ thing: hydra, workspace: session, kind: hydraKind, name: "build-box" },
														{ thing: other, workspace: session, kind: otherKind, name: "ordinary" },
													].filter((row) => things.split(",").includes(row.thing))
												: [],
										moreAfter: false,
									}),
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
		const glyph = button.querySelector("svg > path");
		assert.ok(glyph);
		const nativePath = glyph.getAttribute("d");
		const painted = () => getComputedStyle(glyph).d.includes("160 -700");
		const hasMarker = () => Boolean(document.querySelector(marker));
		const size = () => [button.offsetWidth, button.offsetHeight];
		const baseline = size();
		assert.equal(painted(), false);
		button.focus();
		await page.behavior.setPreference(HydraLocationIconPreference, true);
		await waitFor(() => assert.equal(painted(), true));
		assert.equal(document.activeElement === button, true, "keeps the native button focused when enabled");
		assert.deepEqual(size(), baseline);
		assert.equal(glyph.getAttribute("d"), nativePath, "leaves the native glyph node and path attribute intact");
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
		await waitFor(() => assert.equal(hasMarker(), false));
		assert.equal(painted(), false);
		machines.set(rows("use"));
		await waitFor(() => assert.equal(painted(), true));
		page.render(<Preview conversation={sub} />);
		await waitFor(() => assert.equal(hasMarker(), false));
		await page.screen.findByRole("button", { name: nativeLabel });
		page.render(<Preview foreign />);
		await page.screen.findByRole("button", { name: "Another provider’s control" });
		assert.equal(hasMarker(), false);
		assert.deepEqual(
			page.log.calls.filter((call) => call.method === "moveLocation"),
			[],
		);
	});
}
