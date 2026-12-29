// roam-test: server shared/test/scheme.node.ts
// catalogue-test: preferences
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as ctx, deny, type SessionId } from "@earendil-works/pi-roam/v1";
import { PiKeys } from "@earendil-works/pi-roam/v1/commands";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import type { RefreshScale } from "../../../shared/resource-dashboard/refresh.ts";
import { fixturePage, standIn } from "../../../shared/test/component.ts";
import { Hydra, type HydraId } from "../contract.ts";
import { HydraDashboard } from "../dashboard.tsx";
import { LinkMetrics, type Report, windows } from "../metrics.ts";
import { HydraTimeframePreference } from "../pane-contract.ts";
import web from "../web.tsx";

function SettingsPage() {
	return <PageView current page={usePageView()} />;
}

function reading(scale: RefreshScale, path: "relay" | "direct"): Report {
	const { step } = windows[scale];
	const end = Math.floor(Date.now() / 1000 / step) * step;
	return {
		path,
		samples: Array.from({ length: 5 }, (_, i) => {
			const at = end - (4 - i) * step;
			return {
				at,
				last: at,
				path,
				rtt: (path === "relay" ? 2 : 12) + i,
				streams: 2,
				rx: i * 100,
				tx: 1200,
				rxPackets: 5,
				txPackets: 3,
				lost: 0,
				window: 8192,
			};
		}),
	};
}

for (const width of [375, 1280])
	it(`Hydra card controls preserve focus and scope at ${width}px`, async () => {
		const session: SessionId = ids.session("lab");
		const pi = ids.workspace("pi");
		const thing = ids.thing("labbox", Hydra);
		const readOnly = ids.thing("viewbox", Hydra);
		const viewport = { width, height: 820, phone: width < 600 };
		const calls: { machine: HydraId; scale: RefreshScale }[] = [];
		const slow = Promise.withResolvers<void>();
		const page = await fixturePage(
			{
				viewport,
				as: { person: ids.person("owner"), name: "Alex", owner: true },
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Root",
					things: [
						{ thing, kind: Hydra.name, name: "Lab machine", ticks: ["read", "use", "pair"] },
						{ thing: readOnly, kind: Hydra.name, name: "View machine", ticks: ["read"] },
						{ thing: ids.thing("other", Hydra), kind: Hydra.name, name: "No access", ticks: [] },
					],
					children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Test" }],
				},
				preferences: [[HydraTimeframePreference, "week"]],
				serve: [
					{
						serve: (host) =>
							host.serve(PiKeys, () => ({ keys: constant({}), admin: constant({}) }), {
								admit: (_params, principal) =>
									constant(
										principal.kind === "person" ? allow({ person: principal.person }) : deny("Signed out"),
									),
							}),
					},
					{
						serve: (host) =>
							host.serve(
								LinkMetrics,
								({ scale, machine, workspace }, _principal, _admitted, self) => {
									assert.ok(machine === thing || machine === readOnly);
									assert.equal(workspace, session);
									const live = self.writable(reading(scale, "relay"));
									return {
										report: self.derive([live], ([report]) => report),
										refresh: async () => {
											calls.push({ machine, scale });
											if (machine === thing) await slow.promise;
											live.set(reading(scale, "direct"));
											return null;
										},
									};
								},
								{ admit: () => constant(allow({})) },
							),
					},
					standIn(Hydra, ({ thing: target }) => ({
						status: constant("unavailable"),
						linkPath: constant(target === thing ? "unpaired" : "offline"),
						paired: constant(false),
						setupMode: constant("direct"),
						pairingRevision: constant(0),
						invite: async () => assert.fail("Opening settings must not issue an invitation"),
						inviteWith: async () => assert.fail("Opening settings must not issue an invitation"),
						inviteRecord: async () => assert.fail("Opening settings must not issue an invitation"),
						revoke: async () => assert.fail("Opening settings must not revoke pairing"),
					})),
				],
				builtIns: [
					"things",
					"chrome",
					"commands",
					"environments",
					"sessions",
					"preferences",
					"transcript",
					"mentions",
					"layout",
					"coding",
				],
				facets: [{ name: "rcarmo.hydra", facet: web }],
				address: `/w/${pi}/${session}/settings`,
			},
			ctx,
		);
		try {
			page.render(<HydraDashboard session={session} />);
			await page.screen.findByRole("slider", { name: "Lab machine · RTT" });
			assert.ok(page.screen.queryByText("No access") === null);
			assert.ok(page.screen.queryByRole("button", { name: "Open machine settings for View machine" }) === null);
			await page.screen.findByRole("button", { name: "Week", pressed: true });
			await waitFor(() => assert.equal(page.screen.getAllByText("Iroh · 60 min averages").length, 2));
			const readOnlyRefresh = page.screen.getByRole("button", { name: "Refresh link for View machine" });
			readOnlyRefresh.focus();
			await page.user.keyboard("{Enter}");
			await page.screen.findByText("Connected · Direct");
			assert.deepEqual(calls, [{ machine: readOnly, scale: "week" }]);

			await page.user.click(page.screen.getByRole("button", { name: "Day" }));
			await waitFor(() => assert.equal(page.screen.getAllByText("Iroh · 15 min averages").length, 2));
			assert.ok(page.screen.queryByText("Connected · Direct") === null);
			const search = page.screen.getByPlaceholderText<HTMLInputElement>("Find a machine");
			await page.user.type(search, "Lab");
			const chart = page.screen.getByRole("slider", { name: "Lab machine · RTT" });
			chart.focus();
			await page.user.keyboard("{End}{ArrowLeft}");
			await page.screen.findByText("Iroh · 15 min averages");
			assert.match(chart.getAttribute("aria-valuetext") ?? "", /5 ms/);
			await page.user.keyboard("{Escape}");
			const settingsTrigger = page.screen.getByRole("button", { name: "Open machine settings for Lab machine" });
			const refresh = page.screen.getByRole("button", { name: "Refresh link for Lab machine" });
			settingsTrigger.focus();
			await page.user.tab();
			assert.equal(document.activeElement === refresh, true);
			await page.user.keyboard("{Enter}");
			await waitFor(() => assert.equal(refresh.getAttribute("aria-disabled"), "true"));
			await page.behavior.setViewport(viewport, "dark");
			await page.user.keyboard("{Enter}");
			assert.equal(document.activeElement === refresh, true);
			assert.deepEqual(calls, [
				{ machine: readOnly, scale: "week" },
				{ machine: thing, scale: "day" },
			]);
			assert.ok(page.screen.queryByText("Connected · Relay"), "Keep the last report while refreshing");
			slow.resolve();
			await page.screen.findByText("Connected · Direct");
			await waitFor(() => assert.notEqual(refresh.getAttribute("aria-disabled"), "true"));
			assert.equal(document.activeElement === refresh, true);
			assert.ok(page.screen.getByRole("button", { name: "Day", pressed: true }));
			assert.equal(search.value, "Lab");
			assert.ok(page.screen.queryByText("View machine") === null);
			assert.equal(page.screen.getAllByRole("slider").length, 8);
			assert.equal(chart.isConnected, true);
			assert.match(chart.getAttribute("aria-valuetext") ?? "", /15 ms/);
			chart.focus();
			await page.behavior.setViewport(viewport, "light");
			await waitFor(() => assert.equal(document.activeElement === chart, true));
			assert.match(chart.getAttribute("aria-valuetext") ?? "", /15 ms/);
			await page.user.keyboard("{Escape}");

			page.behavior.setTicks(thing, ["read"]);
			await waitFor(() => assert.equal(settingsTrigger.isConnected, false));
			assert.equal(refresh.isConnected, true);
			page.behavior.setTicks(thing, ["read", "use", "pair"]);
			const settings = await page.screen.findByRole("button", { name: "Open machine settings for Lab machine" });
			settings.focus();
			await page.behavior.setViewport(viewport, "dark");
			await waitFor(() => assert.equal(document.activeElement === settings, true));
			const callsBeforeSettings = page.log.calls.length;
			await page.user.keyboard("{Enter}");
			await waitFor(() => assert.equal(location.pathname, `/w/${pi}/${session}/t/${thing}/settings`));
			page.render(<SettingsPage />);
			const status = await page.screen.findByRole("status", { name: "Link status" });
			assert.equal(status.textContent, "Waiting for pairing");
			assert.equal(
				page.log.calls.length,
				callsBeforeSettings,
				"Opening settings does not change pairing or refresh",
			);
			assert.deepEqual(page.errors, []);
		} finally {
			slow.resolve();
			await page.close(ctx);
		}
	});
