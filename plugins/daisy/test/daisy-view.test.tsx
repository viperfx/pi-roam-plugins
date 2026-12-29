// Daisy pane in Chromium, with fixture machines and scan results.
// catalogue-test: preferences

// roam-test: server shared/test/scheme.node.ts
// roam-test: server plugins/daisy/test/screenshot.node.ts
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, deny, type Static } from "@earendil-works/pi-roam/v1";
import { Machine, type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import type { Send } from "@earendil-works/pi-roam/v1/sessions";
import { ids, ROOT_CONVERSATION } from "@earendil-works/pi-roam/v1/testing";
import { useRegistry } from "@earendil-works/pi-roam/v1/web";
import { PreferenceSections } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionSideProvider } from "@earendil-works/pi-roam/v1/web/transcript";
import { fireEvent, waitFor } from "@testing-library/dom";
import { CloseReady } from "../../../shared/pane-close/test/close-request.tsx";
import {
	sidePaneId,
	TabNameReporters,
	TestSessionTabsProvider,
	tabArea,
} from "../../../shared/pane-close/test/tabs.tsx";
import { sendStandIn } from "../../../shared/send-to-agent/test/stand-in.ts";
import { fixturePage, type StandIn, standInValue } from "../../../shared/test/component.ts";
import {
	DaisyAdmin,
	DaisyDepthPreference,
	DaisyLivePreference,
	DaisyPaneClose,
	DaisyPanePreference,
	DaisyPollPreference,
	DaisySession,
	type DaisyShared,
	type DaisyView,
	type ScanArgs,
	type ScanResult,
	type SegmentDetailQueryArgs,
	segmentDetail,
} from "../contract.ts";
import { DaisyPane } from "../contract.web.ts";
import { watchKey } from "../updates.ts";
import daisyWeb, { DaisySidePane } from "../web.tsx";
import { captureDaisyPane } from "./screenshot.node.ts";

const pi = ids.workspace("pi");
const session = ids.session("daisy-demo");
const thisDevice = ids.thing("this-device", Machine);
const watchHost = ids.thing("watch-host", Machine);

const rows = [
	{
		machine: thisDevice,
		name: "This device",
		sortName: "this device",
		access: "use",
		agentsWork: true,
		status: "ready",
	},
	{
		machine: watchHost,
		name: "Watch host",
		sortName: "watch host",
		access: "read",
		agentsWork: false,
		status: "unavailable",
	},
] as Static<typeof MachineRow>[];

const sampleResult: ScanResult = {
	scanId: "fixture-1",
	machine: thisDevice,
	machineName: "This device",
	root: "/home/example",
	method: "du",
	totalBytes: 100 * 1024 ** 2,
	capacityBytes: 500 * 1024 ** 3,
	freeBytes: 200 * 1024 ** 3,
	scannedAt: "2026-12-29T10:00:00.000Z",
	depth: 6,
	nodes: [
		{
			path: "/home/example",
			name: "/home/example",
			parent: -1,
			size: 100 * 1024 ** 2,
			kind: "dir",
			depth: 0,
			partial: false,
		},
		{
			path: "/home/example/Videos",
			name: "Videos",
			parent: 0,
			size: 60 * 1024 ** 2,
			kind: "dir",
			depth: 1,
			partial: false,
		},
		{
			path: "/home/example/Projects",
			name: "Projects",
			parent: 0,
			size: 30 * 1024 ** 2,
			kind: "dir",
			depth: 1,
			partial: false,
		},
		{
			path: "/home/example/(other)",
			name: "(other)",
			parent: 0,
			size: 10 * 1024 ** 2,
			kind: "other",
			depth: 1,
			partial: false,
		},
	],
	truncated: false,
	skipped: 2,
	warnings: [],
	trigger: "manual",
	previousScanId: null,
	changedCount: 1,
	totalDeltaBytes: 5 * 1024 ** 2,
	changed: [{ path: "/home/example/Videos", deltaBytes: 5 * 1024 ** 2 }],
};

const watchOptions = { depth: 6, ignoreDefaults: true, extraIgnores: [], oneFileSystem: false };
type PresentedView = Omit<DaisyView, "byName" | "updatedAt">;
const summaryTitle = "Send to Agent";
const askTitle = "Ask Agent about segment";

function resultFor(scanId: string, root: string, machine: string, depth = 6): ScanResult {
	const resolved = root === "~" ? sampleResult.root : root;
	return {
		...sampleResult,
		scanId,
		root: resolved,
		machine,
		depth,
		nodes: sampleResult.nodes.map((node) => ({
			...node,
			path: node.path.replace(sampleResult.root, resolved),
			name: node.depth === 0 ? resolved : node.name,
		})),
		changed: [],
	};
}

async function mountDaisy(
	t: TestContext,
	options: {
		readonly live?: boolean;
		readonly closeTest?: boolean;
		readonly withFiles?: boolean;
		readonly machineList?: "empty" | "unavailable" | "failed";
		readonly scan?: (args: ScanArgs) => ScanResult | Promise<ScanResult>;
		readonly beforePresent?: (args: PresentedView) => Promise<void>;
		readonly cancel?: () => Promise<boolean>;
		readonly authorize?: (args: SegmentDetailQueryArgs) => boolean | Promise<boolean>;
		readonly send?: Parameters<typeof sendStandIn>[1];
	} = {},
) {
	const machines = standInValue({ rows: options.machineList === "empty" ? [] : rows, moreAfter: false });
	const closeTab = sidePaneId(DaisyPane.part);
	const closeArea = tabArea(closeTab, []);
	const cleanArea = tabArea(closeTab, []);
	let closeRequest: (() => void) | undefined;
	const scans: ScanArgs[] = [];
	const reads: string[] = [];
	const presented: PresentedView[] = [];
	const cancels: { workspace: string; machine: string; scanId: string }[] = [];
	const looks: {
		machine: string;
		root: string;
		depth: number;
		extraIgnores: readonly string[];
		following: boolean;
	}[] = [];
	const guards: SegmentDetailQueryArgs[] = [];
	const sent: Static<typeof Send>[] = [];
	const retained = new Map<string, ScanResult>();
	const shared = standInValue<DaisyShared>({
		view: null,
		here: [
			{
				tab: "peer-tab",
				by: { kind: "person", person: "peer" } as never,
				name: "Peer",
				machine: thisDevice,
				root: "~",
				zoomPath: [],
				selectedPath: "/home/example/Videos",
				hoverPath: null,
				following: true,
				visible: true,
				updatedAt: "2026-12-29T10:00:00.000Z",
			},
		],
		snapshot: null,
		updating: false,
		watching: false,
		lastError: null,
	});
	const publishView = (view: PresentedView, byName = "Peer") =>
		shared.set({
			...shared.value,
			view: { ...view, byName, updatedAt: sampleResult.scannedAt },
			here:
				byName === "Local viewer"
					? shared.value.here
					: shared.value.here.map((peer) => ({ ...peer, name: byName })),
		});
	const publish = (next: ScanResult, requestKey: string) => {
		retained.set(next.scanId, next);
		const {
			scanId,
			machine,
			machineName,
			root,
			method,
			totalBytes,
			scannedAt,
			trigger,
			changedCount,
			totalDeltaBytes,
			truncated,
		} = next;
		shared.set({
			...shared.value,
			here: shared.value.here.map((peer) => ({ ...peer, name: scanId, selectedPath: null })),
			snapshot: {
				scanId,
				requestKey,
				machine,
				machineName,
				root,
				method,
				totalBytes,
				scannedAt,
				trigger,
				changedCount,
				totalDeltaBytes,
				truncated,
			},
		});
	};
	const page = await fixturePage(
		{
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Fixture session" }],
			},
			preferences: [
				[DaisyPanePreference, true],
				[DaisyDepthPreference, 6],
				[DaisyPollPreference, 0],
				[DaisyLivePreference, options.live ?? false],
			],
			serve: [
				...(options.closeTest
					? [
							{
								session,
								serve: (host: Parameters<StandIn["serve"]>[0]) => {
									host.serve(
										DaisyPaneClose,
										(_params, _principal, _admitted, self) => {
											const event = self.events<Record<string, never>>();
											closeRequest = () => event.emit({});
											return { requested: () => event };
										},
										{ admit: () => constant(allow({ granted: ["read"] })) },
									);
								},
							},
						]
					: []),
				sendStandIn(session, async (args, conversation) => {
					assert.equal(conversation, ROOT_CONVERSATION);
					sent.push(args);
					await options.send?.(args, conversation);
				}),
				{
					serve: (host) => {
						host.serve(
							Machines,
							(_params, _principal, _admitted, self) => ({
								machines: machines.watch(self),
							}),
							{
								admit: () =>
									constant(
										options.machineList === "unavailable" ? deny("Machine list not granted") : allow({}),
									),
							},
						);
						host.serve(
							DaisyAdmin,
							(_params, _principal, _admitted, self) => {
								const cell = self.writable({ active: [] });
								return {
									progress: self.derive([cell], ([value]) => value),
									targets: async () =>
										rows.map((row) => ({
											machine: row.machine,
											name: row.name,
											kind: row.machine === thisDevice ? "pi.environments.this-device" : "pi.ssh.host",
											kindLabel: "Fixture server label",
											access: row.access,
											agentsWork: row.agentsWork,
											status: row.status,
										})),
									scan: async (args) => {
										scans.push(args);
										const result = options.scan
											? await options.scan(args)
											: resultFor(args.scanId, args.root, args.machine, args.depth);
										retained.set(result.scanId, result);
										return result;
									},
									cancel: async (args) => {
										cancels.push(args);
										return { cancelled: (await options.cancel?.()) ?? false };
									},
									lastResult: async () => {
										throw new Error("Read-only access must not request a private snapshot");
									},
									result: async ({ scanId }) => {
										reads.push(scanId);
										return retained.get(scanId) ?? null;
									},
									segments: async () => ({
										scanId: "fixture-1",
										machine: thisDevice,
										machineName: "This device",
										root: "/home/example",
										scannedAt: sampleResult.scannedAt,
										total: 0,
										offset: 0,
										segments: [],
									}),
									segment: async (args) => {
										guards.push(args);
										if (options.authorize && !(await options.authorize(args))) return null;
										const result = args.scanId ? retained.get(args.scanId) : undefined;
										const detail =
											result && segmentDetail(result.nodes, args.segmentId, undefined, args.limit);
										if (!result || !detail) return null;
										const {
											scanId,
											machine,
											machineName,
											root,
											scannedAt,
											totalBytes,
											capacityBytes,
											freeBytes,
										} = result;
										return {
											scanId,
											machine,
											machineName,
											root,
											scannedAt,
											totalBytes,
											capacityBytes,
											freeBytes,
											...detail,
											parent: detail.parent ?? null,
										};
									},
								};
							},
							{ admit: () => constant(allow({})) },
						);
						host.serve(
							DaisySession,
							(_params, _principal, _admitted, self) => ({
								shared: shared.watch(self),
								look: async (args) => {
									looks.push(args);
									return { ok: true };
								},
								leave: async () => ({ ok: true }),
								setView: async (args) => {
									presented.push(args);
									await options.beforePresent?.(args);
									const revision = shared.value.view?.revision ?? 0;
									if (args.revision !== revision) return { revision, applied: false };
									publishView({ ...args, revision: revision + 1 }, "Local viewer");
									return { revision: revision + 1, applied: true };
								},
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
			],
			builtIns: ["things", "chrome", "preferences", "sessions", "transcript", "mentions", "layout", "coding"],
			facets: [{ name: "rcarmo.daisy", facet: daisyWeb }],
		},
		context,
	);
	t.after(() => page.close(context));
	if (options.machineList === "failed") page.calls.refuseHolds(Machines, "Machine list failed");
	const pane = <DaisySidePane session={session} conversation={ROOT_CONVERSATION} />;
	page.render(
		options.closeTest ? (
			<>
				<TabNameReporters part={DaisyPane.part} pieces={[[]]} session={session} tabs={closeArea.tabs} />
				<TabNameReporters part={DaisyPane.part} pieces={[[]]} session={session} tabs={cleanArea.tabs} />
				<CloseReady contract={DaisyPaneClose} session={session} />
				<TestSessionTabsProvider value={closeArea.tabs}>{pane}</TestSessionTabsProvider>
			</>
		) : options.withFiles ? (
			<SessionSideProvider value={{ area: "fixture-area", open: () => {} }}>{pane}</SessionSideProvider>
		) : (
			pane
		),
	);
	return {
		...page,
		closeTab,
		closed: closeArea.closed,
		cleanClosed: cleanArea.closed,
		requestClose: () => {
			assert.ok(closeRequest);
			closeRequest();
		},
		scans,
		reads,
		guards,
		sent,
		machines,
		publish,
		publishView,
		presented,
		looks,
		cancels,
		evict: (scanId: string) => retained.delete(scanId),
	};
}

async function openSetup({ screen, user }: Pick<Awaited<ReturnType<typeof mountDaisy>>, "screen" | "user">) {
	const trigger = await screen.findByRole("button", { name: /^Scan setup/ });
	await user.click(trigger);
	await screen.findByRole("dialog", { name: "Scan setup" });
	return trigger;
}

it("scans the selected machine and shows the sunburst with a native Files action", async (t) => {
	const { screen, user, scans, errors } = await mountDaisy(t, {
		withFiles: true,
		scan: (args) => {
			const scan = resultFor(args.scanId, args.root, args.machine, args.depth);
			return {
				...scan,
				scannedAt: new Date().toISOString(),
				skipped: 0,
				changedCount: 0,
				totalDeltaBytes: 0,
				nodes: [
					...scan.nodes,
					{
						path: `${scan.root}/Videos/Clips`,
						name: "Clips",
						parent: 1,
						size: 35 * 1024 ** 2,
						kind: "dir",
						depth: 2,
						partial: false,
					},
					{
						path: `${scan.root}/Projects/Assets`,
						name: "Assets",
						parent: 2,
						size: 20 * 1024 ** 2,
						kind: "dir",
						depth: 2,
						partial: false,
					},
				],
			};
		},
	});
	const scan = await screen.findByRole("button", { name: "Scan" });
	await user.click(scan);
	await screen.findByText(/100 MiB in \/home\/example/);
	assert.equal(scans.length, 1);
	assert.ok(document.querySelector("[data-sunburst]") !== null);
	assert.ok(document.querySelector('[data-sunburst-segment="Videos"]') !== null);
	assert.ok(!screen.queryByText("Segments"));
	await screen.findByRole("button", { name: "Open in Files: /home/example" });
	await captureDaisyPane();
	// Zoom into Videos using its chart segment.
	fireEvent.click(document.querySelector('[data-sunburst-segment="Videos"]')!, { detail: 1 });
	await waitFor(() =>
		assert.ok(document.querySelector('[data-sunburst] [aria-current="true"]')?.textContent === "Videos"),
	);
	await screen.findByText(/people here/);
	await screen.findByText(/\/home\/example\/Videos · 60\.0 MiB/);
	assert.deepEqual(errors, []);
});

it("disables scanning for a read-only machine and says why", async (t) => {
	const { screen, user } = await mountDaisy(t);
	const picker = await screen.findByRole("combobox", { name: "Machine" });
	await screen.findByText("This device");
	picker.focus();
	await user.keyboard("{Enter}");
	await screen.findByRole("option", { name: "This device", selected: true });
	await screen.findByRole("option", { name: "Watch host · SSH host" });
	await user.keyboard("{ArrowDown}{Enter}");
	await screen.findByText(/Read only/);
	await waitFor(() => assert.ok(document.activeElement === picker, "keyboard selection returns focus to the picker"));
	assert.ok(screen.getByRole<HTMLButtonElement>("button", { name: "Scan" }).disabled);
	assert.ok(!screen.queryByRole("button", { name: "Advanced scan options" }));
	assert.ok(!screen.queryByText(/Scan this folder to see/));
	assert.equal(picker.textContent, "Watch host · SSH host");
	assert.ok(!screen.queryByText(/A scan will try to connect again/));
});

for (const [machineList, words] of [
	["unavailable", "Not available"],
	["failed", "Machine list failed"],
	["empty", "No machines are available in this workspace."],
] as const) {
	it(`shows a distinct state for a machine list that is ${machineList}`, async (t) => {
		const { screen, errors } = await mountDaisy(t, { machineList });
		await screen.findByText(words);
		assert.equal(document.querySelector("[data-daisy-pane]")?.getAttribute("data-daisy-pane"), machineList);
		assert.equal(Boolean(screen.queryByRole("alert")), machineList === "failed");
		assert.ok(!screen.queryByRole("combobox", { name: "Machine" }));
		assert.deepEqual(errors, []);
	});
}

it("distinguishes scanning and failure from idle, keeping the previous result on a failed rescan", async (t) => {
	const attempt = Promise.withResolvers<void>();
	t.after(() => attempt.resolve());
	let call = 0;
	const { screen, user, scans } = await mountDaisy(t, {
		scan: async (args) => {
			call++;
			if (call === 2) await attempt.promise;
			if (call !== 1) throw new Error("Scan refused by fixture");
			return resultFor(args.scanId, args.root, args.machine);
		},
	});
	const idle = "Scan this folder to see what’s using space.";
	await screen.findByText(idle);
	await user.click(screen.getByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in/);
	const rescan = screen.getByRole("button", { name: "Rescan" });
	await user.click(rescan);
	await screen.findByText("Scanning ~…");
	assert.equal(rescan.getAttribute("aria-busy"), "true");
	assert.ok(screen.queryByRole("button", { name: "Cancel scan" }));
	assert.ok(screen.queryByText(/100 MiB in/));
	assert.ok(!screen.queryByText(idle));
	await user.click(rescan);
	assert.equal(scans.length, 2);
	attempt.resolve();
	assert.match((await screen.findByRole("alert")).textContent ?? "", /Scan refused by fixture/);
	await screen.findByText("Last completed scan; it may be out of date.");
	assert.ok(screen.queryByText(/100 MiB in/));
	assert.ok(!screen.queryByText("Scanning ~…"));
	assert.ok(!screen.queryByText(idle));

	await openSetup({ screen, user });
	fireEvent.change(screen.getByLabelText("Folder to scan"), { target: { value: "/fixture/new" } });
	await screen.findByText(/Scan or press Enter to apply these changes/);
	assert.ok(screen.queryByText(/100 MiB in/));
	await user.click(screen.getByRole("button", { name: "Scan folder" }));
	await waitFor(() => assert.equal(scans.length, 3));
	assert.equal(scans[2]?.root, "/fixture/new");
	await screen.findByRole("alert");
	assert.ok(!screen.queryByText(idle));
	assert.ok(!screen.queryByText(/100 MiB in/));
});

it("keeps scan controls on demand and preserves focused options through width and scheme changes", async (t) => {
	const { screen, user, behavior } = await mountDaisy(t);
	const phone = { width: 320, height: 740, phone: true };
	const desktop = { width: 1040, height: 840, phone: false };
	await behavior.setViewport(phone, "light");
	assert.ok(!screen.queryByLabelText("Folder to scan"));
	const setup = await openSetup({ screen, user });
	const advanced = await screen.findByRole("button", { name: "Advanced scan options", expanded: false });
	await screen.findByRole("checkbox", { name: "Follow shared view" });
	assert.ok(!screen.queryByLabelText("Extra folders to skip"));
	advanced.focus();
	await user.keyboard("{Enter}");
	const input = await screen.findByLabelText<HTMLInputElement>("Extra folders to skip");
	await user.type(input, "cache");
	const pane = document.querySelector<HTMLElement>('[data-daisy-pane="ready"]')!;
	for (const viewport of [phone, desktop]) {
		for (const scheme of ["dark", "light"] as const) {
			await behavior.setViewport(viewport, scheme);
			assert.equal(input.value, "cache");
			assert.ok(document.activeElement === input, "focused input survives theme and size changes");
			assert.equal(advanced.getAttribute("aria-expanded"), "true");
			assert.ok(pane.scrollWidth <= pane.clientWidth, "header and disclosure fit without horizontal overflow");
		}
	}
	advanced.focus();
	await user.keyboard("{Enter}");
	await waitFor(() => assert.ok(!screen.queryByLabelText("Extra folders to skip")));
	assert.ok(document.activeElement === advanced);
	// Drafts live outside the popover and survive closing it, but not an explicit field Escape.
	await user.keyboard("{Escape}");
	await waitFor(() => {
		assert.ok(!screen.queryByRole("dialog", { name: "Scan setup" }));
		assert.ok(document.activeElement === setup);
		assert.equal(setup.getAttribute("aria-label"), "Scan setup (unapplied changes)");
	});
	await openSetup({ screen, user });
	await user.click(await screen.findByRole("button", { name: "Advanced scan options" }));
	assert.equal(screen.getByLabelText<HTMLInputElement>("Extra folders to skip").value, "cache");
});

function DaisySettings() {
	const Section = useRegistry(PreferenceSections)?.find(({ name }) => name === "daisy")?.component;
	return Section === undefined ? null : <Section onPiece={() => {}} piece={[]} />;
}

it("commits the chosen preferences and blocks a second pick while saving", async (t) => {
	const page = await fixturePage(
		{
			builtIns: ["things", "chrome", "preferences", "transcript"],
			facets: [{ name: "rcarmo.daisy", facet: daisyWeb }],
			preferences: [
				[DaisyDepthPreference, 6],
				[DaisyPollPreference, 0],
			],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<DaisySettings />);
	const { screen, user, frames } = page;
	const poll = await screen.findByRole("combobox", { name: "Remote rescan interval Off" });
	const depth = await screen.findByRole("combobox", { name: "Default scan depth 6" });
	frames.gate('"value":60');
	try {
		await user.click(poll);
		await user.click(await screen.findByRole("option", { name: "1 minute" }));
		await waitFor(() => {
			assert.equal(poll.getAttribute("aria-readonly"), "true");
			assert.equal(poll.getAttribute("aria-expanded"), "false");
			assert.equal(depth.getAttribute("aria-readonly"), "true");
			assert.equal(frames.held().filter(({ kind }) => kind === "call").length, 1);
		});
		depth.focus();
		await user.keyboard("{Enter}{ArrowDown}{Enter}");
		// Check this trigger's state, not the outgoing poll popup's animation.
		await waitFor(() => assert.equal(depth.getAttribute("aria-expanded"), "false"));
		assert.equal(
			page.log.calls.filter(({ contract, method }) => contract === MyPreferences.name && method === "set").length,
			1,
		);
	} finally {
		frames.release();
	}
	await screen.findByRole("combobox", { name: "Remote rescan interval 1 minute" });
	await waitFor(() => assert.notEqual(depth.getAttribute("aria-readonly"), "true"));
	await user.click(depth);
	await user.click(await screen.findByRole("option", { name: "12" }));
	await screen.findByRole("combobox", { name: "Default scan depth 12" });
	assert.equal((await page.readPreference(DaisyPollPreference))?.value, 60);
	assert.equal((await page.readPreference(DaisyDepthPreference))?.value, 12);
});

it("adopts only snapshots for the independent pane's exact raw root and options", async (t) => {
	const { screen, user, reads, publish } = await mountDaisy(t);
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	await openSetup({ screen, user });
	await user.click(screen.getByRole("checkbox", { name: "Follow shared view" }));
	await user.keyboard("{Escape}");

	const sameFolder = resultFor("expanded-root", "~", thisDevice);
	publish(sameFolder, watchKey(thisDevice, "/home/example", watchOptions));
	await screen.findByText("expanded-root");
	publish(resultFor("different-depth", "~", thisDevice, 9), watchKey(thisDevice, "~", { ...watchOptions, depth: 9 }));
	await screen.findByText("different-depth");
	assert.deepEqual(reads, []);

	const matching = { ...resultFor("matching-request", "~", thisDevice), totalBytes: 120 * 1024 ** 2 };
	publish(matching, watchKey(thisDevice, "~", watchOptions));
	await screen.findByText(/120 MiB in \/home\/example/);
	assert.deepEqual(reads, ["matching-request"]);
});

it("drops a late scan and revokes an open preview even with another target available", async (t) => {
	const release = Promise.withResolvers<void>();
	t.after(() => release.resolve());
	const { screen, user, machines, sent } = await mountDaisy(t, {
		scan: async (args) => {
			if (args.machine === thisDevice) await release.promise;
			return resultFor(args.scanId, args.machine === thisDevice ? "/fixture/old" : "/fixture/current", args.machine);
		},
	});
	const picker = await screen.findByRole("combobox", { name: "Machine" });
	machines.set({ rows: [rows[0]!, { ...rows[1]!, access: "use" }], moreAfter: false });
	await openSetup({ screen, user });
	fireEvent.change(await screen.findByLabelText("Folder to scan"), { target: { value: "/fixture/old" } });
	await user.click(await screen.findByRole("button", { name: "Scan folder" }));
	await screen.findByRole("button", { name: "Cancel scan" });
	await user.click(picker);
	await user.click(await screen.findByRole("option", { name: "Watch host · SSH host" }));
	await openSetup({ screen, user });
	fireEvent.change(await screen.findByLabelText("Folder to scan"), { target: { value: "/fixture/current" } });
	await user.click(await screen.findByRole("button", { name: "Scan folder" }));
	await screen.findByText(/100 MiB in \/fixture\/current/);
	release.resolve();
	await user.click(await screen.findByRole("button", { name: summaryTitle }));
	await screen.findByRole("dialog", { name: summaryTitle });
	assert.match(document.querySelector("[data-pane-send-preview]")?.textContent ?? "", /\/fixture\/current/);
	assert.equal(document.body.textContent?.includes("/fixture/old"), false);

	// First downgrade Use, then remove the source completely; neither can retain the chart or preview.
	machines.set({ rows, moreAfter: false });
	await screen.findByText(/Read only/);
	await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
	assert.equal(document.body.textContent?.includes("/fixture/current"), false);
	assert.ok(!screen.queryByLabelText("Folder to scan"));
	assert.equal(sent.length, 0);
	machines.set({ rows: [rows[0]!], moreAfter: false });
	await screen.findByText("Choose a machine");
	assert.equal(picker.textContent, "Choose a machine");
	assert.ok(screen.getByRole<HTMLButtonElement>("button", { name: "Scan" }).disabled);
	assert.ok(!screen.queryByRole("button", { name: summaryTitle }));
});

it("checks the exact segment at submit, cancels a late guard and safely retries", async (t) => {
	const allow = Promise.withResolvers<boolean>();
	const refuse = Promise.withResolvers<boolean>();
	t.after(() => {
		allow.resolve(false);
		refuse.resolve(false);
	});
	let attempt = 0;
	const { screen, user, guards, scans, sent } = await mountDaisy(t, {
		authorize: async () => {
			attempt++;
			if (attempt === 1) return allow.promise;
			if (attempt === 2) return refuse.promise;
			return true;
		},
	});
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	const segmentId = "/home/example/Videos";
	fireEvent.click(document.querySelector('[data-sunburst-segment="Videos"]')!);
	await user.click(await screen.findByRole("button", { name: askTitle }));
	await user.type(await screen.findByLabelText("Optional note"), "Cancelled draft");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => assert.equal(guards.length, 1));
	await user.keyboard("{Escape}");
	await waitFor(() => assert.ok(!screen.queryByRole("dialog")));
	allow.resolve(true);

	await user.click(screen.getByRole("button", { name: askTitle }));
	const dialog = await screen.findByRole("dialog", { name: summaryTitle });
	const text = document.querySelector("[data-pane-send-preview]")?.textContent;
	assert.ok(text?.includes(JSON.stringify({ machine: thisDevice, scanId: scans[0]?.scanId, segmentId })));
	const note = await screen.findByLabelText<HTMLTextAreaElement>("Optional note");
	assert.equal(note.value, "");
	await user.type(note, "Review the folder size");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => {
		assert.equal(guards.length, 2);
		assert.equal(note.readOnly, true);
	});
	assert.equal(sent.length, 0);
	refuse.resolve(false);
	const alert = await screen.findByRole("alert");
	assert.match(alert.textContent ?? "", /This scan is no longer available to share/);
	assert.equal(sent.length, 0);
	assert.equal(note.value, "Review the folder size");
	const retry = screen.getByRole<HTMLButtonElement>("button", { name: "Send" });
	// The refusal adds a row before the Popover repositions. Its presence does not mean the retry is ready to click.
	const retryPosition = () => {
		assert.ok(dialog.isConnected && retry.isConnected && !retry.disabled);
		assert.notEqual(retry.getAttribute("aria-disabled"), "true");
		const popup = dialog.getBoundingClientRect();
		const { x, y, width, height } = retry.getBoundingClientRect();
		assert.ok(retry.contains(document.elementFromPoint(x + width / 2, y + height / 2)));
		return [popup.x, popup.y, popup.width, popup.height, x, y, width, height].join(",");
	};
	await waitFor(async () => {
		const position = retryPosition();
		for (let frame = 0; frame < 2; frame++) {
			await new Promise(requestAnimationFrame);
			assert.equal(retryPosition(), position, "retry button and popover must be stable across frames");
		}
	});
	await user.click(retry);
	await waitFor(() => assert.equal(sent.length, 1));
	assert.deepEqual(
		guards,
		Array.from({ length: 3 }, () => ({
			workspace: session,
			machine: thisDevice,
			scanId: scans[0]?.scanId,
			segmentId,
			limit: 1,
		})),
	);
	const message = String(sent[0]?.parts[0]);
	assert.deepEqual(JSON.parse(message.split("\n")[1]!), { source: "Daisy", context: text });
	assert.match(message, /Review the folder size$/);
	assert.doesNotMatch(message, /Cancelled draft|Projects/);
});

it("keeps target drafts out of live activity and peer adoption, then submits locally after a stale refusal", async (t) => {
	const reply = Promise.withResolvers<void>();
	t.after(() => reply.resolve());
	const { screen, user, scans, presented, publishView, looks } = await mountDaisy(t, {
		live: true,
		beforePresent: () => reply.promise,
	});
	await screen.findByText(/100 MiB in \/home\/example/);
	assert.equal(scans.length, 1);
	await openSetup({ screen, user });
	const folder = screen.getByLabelText<HTMLInputElement>("Folder to scan");
	await user.click(screen.getByRole("button", { name: "Advanced scan options" }));
	const ignores = await screen.findByLabelText<HTMLInputElement>("Extra folders to skip");
	fireEvent.change(folder, { target: { value: "/fiction/draft" } });
	fireEvent.change(ignores, { target: { value: "fictional-cache" } });
	await user.click(screen.getByText("Stay on one filesystem"));
	assert.equal(presented.length, 0);
	assert.equal(scans.length, 1);
	assert.ok(screen.queryByText(/100 MiB in \/home\/example/));

	const peerView = { ...watchOptions, machine: thisDevice, root: "/fiction/peer", zoomPath: [], selectedPath: null };
	publishView({ ...peerView, revision: 1 }, "Fixture peer one");
	await screen.findByText(/Fixture peer one/);
	assert.equal(folder.value, "/fiction/draft");
	assert.ok(screen.queryByText(/100 MiB in \/home\/example/));
	assert.equal(scans.length, 1);

	fireEvent.keyDown(ignores, { key: "Enter" });
	await screen.findByText("Updating the shared view…");
	await waitFor(() => assert.equal(presented.length, 1));
	assert.equal(presented[0]?.root, "/fiction/draft");
	assert.equal(presented[0]?.revision, 1);
	publishView({ ...peerView, revision: 2, root: "/fiction/new-peer" }, "Fixture peer two");
	reply.resolve();
	await screen.findByText(/The shared view changed before this update was applied/);
	assert.equal(folder.value, "/fiction/draft");
	assert.equal(ignores.value, "fictional-cache");
	assert.equal(scans.length, 1);
	assert.ok(screen.queryByText(/100 MiB in \/home\/example/));

	await user.click(document.querySelector("[data-daisy-follow-checkbox]")!);
	await waitFor(() => assert.ok(looks.some((look) => look.machine === thisDevice && !look.following)));
	assert.ok(looks.every((look) => look.root === "~" && look.extraIgnores.length === 0));
	await user.click(screen.getByRole("button", { name: "Scan folder" }));
	await screen.findByText(/100 MiB in \/fiction\/draft/);
	assert.deepEqual(
		scans.map(({ root, extraIgnores, oneFileSystem }) => [root, extraIgnores, oneFileSystem]),
		[
			["~", [], false],
			["/fiction/draft", ["fictional-cache"], true],
		],
	);
	assert.equal(presented.length, 1, "Follow off must not write the shared view");
});

it("reports cancel refusal for a joined scan and never tries the owner's ID", async (t) => {
	const joined = Promise.withResolvers<void>();
	const cancelReply = Promise.withResolvers<boolean>();
	t.after(() => {
		joined.resolve();
		cancelReply.resolve(false);
	});
	const { screen, user, scans, cancels } = await mountDaisy(t, {
		scan: async () => {
			await joined.promise;
			return resultFor("peer-owned-scan", "~", thisDevice);
		},
		cancel: () => cancelReply.promise,
	});
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await user.click(await screen.findByRole("button", { name: "Cancel scan" }));
	await screen.findByText("Cancelling scan…");
	await waitFor(() => assert.equal(cancels.length, 1));
	assert.deepEqual(cancels, [{ workspace: session, machine: thisDevice, scanId: scans[0]?.scanId }]);
	cancelReply.resolve(false);
	await screen.findByText(/Could not cancel this scan/);
	joined.resolve();
	await screen.findByText(/100 MiB in \/home\/example/);
});

it("keeps a reviewed snapshot and retry ID through live refresh, but refuses an evicted scan", async (t) => {
	let attempts = 0;
	const { screen, user, scans, guards, sent, publish, evict } = await mountDaisy(t, {
		send: () => {
			if (++attempts === 1) throw new Error("Fixture send interrupted");
		},
	});
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	const trigger = () => screen.getByRole("button", { name: summaryTitle });
	await user.click(trigger());
	const note = await screen.findByLabelText<HTMLTextAreaElement>("Optional note");
	await user.type(note, "Keep this reviewed note");
	const key = watchKey(thisDevice, "~", watchOptions);
	const next = { ...resultFor("fixture-new", "~", thisDevice), totalBytes: 120 * 1024 ** 2 };
	publish(next, key);
	await screen.findByText(/120 MiB in \/home\/example/);
	const preview = () => document.querySelector("[data-pane-send-preview]")?.textContent;
	assert.match(preview() ?? "", /100 MiB/);
	assert.equal(note.value, "Keep this reviewed note");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await screen.findByText("Fixture send interrupted");
	assert.equal(guards[0]?.scanId, scans[0]?.scanId);
	fireEvent.click(screen.getByRole("button", { name: "Send" }));
	await waitFor(() => assert.equal(sent.length, 2));
	assert.equal(guards[1]?.scanId, scans[0]?.scanId);
	assert.equal(sent[1]?.requestId, sent[0]?.requestId);
	assert.deepEqual(sent[1]?.parts, sent[0]?.parts);
	assert.match(String(sent[1]?.parts[0]), /Keep this reviewed note$/);
	await waitFor(() => assert.ok(!screen.queryByRole("dialog")));

	// A pointer started before another refresh cannot bind the older text to the newer ID.
	fireEvent.pointerDown(trigger(), { button: 0 });
	publish({ ...next, scanId: "fixture-newest", totalBytes: 140 * 1024 ** 2 }, key);
	await screen.findByText(/140 MiB in \/home\/example/);
	fireEvent.click(trigger());
	await screen.findByRole("dialog", { name: summaryTitle });
	assert.match(preview() ?? "", /140 MiB/);
	evict("fixture-newest");
	await user.click(screen.getByRole("button", { name: "Send" }));
	await screen.findByText(/This scan is no longer available to share/);
	assert.equal(guards[2]?.scanId, "fixture-newest");
	assert.equal(sent.length, 2);
});

it("keeps keyboard zoom focused while the shared view is being acknowledged", async (t) => {
	const reply = Promise.withResolvers<void>();
	t.after(() => reply.resolve());
	const { screen, user, presented } = await mountDaisy(t, {
		beforePresent: (args) => (args.zoomPath.length > 0 ? reply.promise : Promise.resolve()),
	});
	await user.click(await screen.findByRole("button", { name: "Scan" }));
	await screen.findByText(/100 MiB in \/home\/example/);
	const path = document.querySelector<SVGPathElement>('[data-sunburst-segment="Videos"]');
	assert.ok(path);
	path.focus();
	await user.keyboard("{Enter}");
	await screen.findByText("Updating the shared view…");
	await waitFor(() => assert.equal(document.activeElement?.textContent, "Videos"));
	await user.keyboard("{Escape}");
	await waitFor(() => assert.equal(document.activeElement?.getAttribute("data-sunburst-segment"), "Videos"));
	assert.ok(screen.queryByText("Updating the shared view…"), "zoomed out while sharing was pending");
	reply.resolve();
	await waitFor(() => assert.equal(presented.length, 3));
	assert.deepEqual(
		presented.map(({ zoomPath }) => zoomPath),
		[[], ["/home/example/Videos"], []],
	);
});

it("does not close a Daisy pane with unapplied options on an agent request", async (t) => {
	const { screen, user, closeTab, cleanClosed, closed, requestClose } = await mountDaisy(t, { closeTest: true });
	await waitFor(() => assert.ok(document.querySelector("[data-close-ready]")));
	await openSetup({ screen, user });
	const folder = await screen.findByLabelText<HTMLInputElement>("Folder to scan");
	fireEvent.change(folder, { target: { value: "/fixture/private-draft" } });
	await screen.findByText(/Scan or press Enter to apply these changes/);
	requestClose();
	// The clean area receives the same event, so it can confirm delivery without a fixed delay.
	await waitFor(() => assert.deepEqual(cleanClosed, [[closeTab]]));
	assert.deepEqual(closed, []);
	assert.equal(folder.value, "/fixture/private-draft");
	folder.focus();
	await user.keyboard("{Escape}");
	await waitFor(() => assert.equal(folder.value, "~"));
	requestClose();
	await waitFor(() => assert.deepEqual(closed, [[closeTab]]));
});

for (const width of [360, 760]) {
	it(`keeps chart bounds and pane scroll stable through zoom, sharing and refresh at ${width}px`, async (t) => {
		const reply = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		t.after(() => {
			reply.resolve();
			second.resolve();
		});
		const longName = "Fictional-project-with-a-long-directory-name-".repeat(3);
		const fixture = (args: ScanArgs) => {
			const scan = resultFor(args.scanId, args.root, args.machine);
			return {
				...scan,
				truncated: true,
				warnings: ["The scan hit its entry limit; some segments were omitted."],
				nodes: [
					...scan.nodes,
					{
						path: `${scan.root}/Videos/${longName}`,
						name: longName,
						parent: 1,
						size: 35 * 1024 ** 2,
						kind: "dir" as const,
						depth: 2,
						partial: false,
					},
				],
			};
		};
		const { screen, user, publish, publishView, presented, behavior, scans } = await mountDaisy(t, {
			scan: fixture,
			beforePresent: async ({ zoomPath }) => {
				if (zoomPath.length === 1) await reply.promise;
				if (zoomPath.length === 2) {
					if (width < 600) throw new Error("Fixture shared write refused");
					await second.promise;
				}
			},
		});
		await behavior.setViewport({ width: 1100, height: 840, phone: false }, width < 600 ? "dark" : "light");
		const pane = document.querySelector<HTMLElement>("[data-daisy-pane]")!;
		pane.style.inlineSize = `${width}px`;
		pane.style.blockSize = "420px";
		await user.click(await screen.findByRole("button", { name: "Scan" }));
		const chart = () => document.querySelector<SVGSVGElement>("[data-sunburst] > svg")!;
		await waitFor(() => assert.ok(Boolean(chart())));
		const inspector = screen.getByRole("complementary", { name: "Scan details" }).getBoundingClientRect();
		const svg = chart().getBoundingClientRect();
		assert.ok(width < 600 ? inspector.top >= svg.bottom : inspector.left >= svg.right);
		assert.equal(screen.getAllByText(/some segments were omitted|some entries are not shown/).length, 1);
		assert.equal(document.querySelector("[data-daisy-toolbar]")?.querySelectorAll("button").length, 3);
		assert.ok(svg.y < 85, `chart begins at ${svg.y}px`);
		pane.scrollTop = 24;
		await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
		const initial = chart();
		const measure = () => {
			const { x, y, width, height } = chart()?.getBoundingClientRect() ?? {};
			return { x, y, width, height, scroll: pane.scrollTop, mounted: chart() === initial };
		};
		const before = measure();
		assert.ok(before.scroll > 0);
		let raf = 0;
		let frames = 0;
		const jumps = new Map<string, number>();
		const sample = () => {
			const value = JSON.stringify(measure());
			frames++;
			if (value !== JSON.stringify(before)) jumps.set(value, (jumps.get(value) ?? 0) + 1);
			raf = requestAnimationFrame(sample);
		};
		raf = requestAnimationFrame(sample);
		t.after(() => cancelAnimationFrame(raf));
		const paint = () =>
			new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
		const current = () => document.querySelector('[data-sunburst] [aria-current="true"]')?.textContent;
		fireEvent.click(document.querySelector('[data-sunburst-segment="Videos"]')!, { detail: 1 });
		await screen.findByText("Updating the shared view…");
		await paint();
		fireEvent.click(document.querySelector(`[data-sunburst-segment="${longName}"]`)!, { detail: 1 });
		await waitFor(() => assert.equal(current(), longName));
		await paint();
		reply.resolve();
		if (width < 600) await screen.findByText(/Could not update the shared view/);
		else {
			await waitFor(() => assert.equal(presented.length, 3));
			const revision = presented[2]!.revision + 1;
			publishView({ ...watchOptions, machine: thisDevice, root: "~", zoomPath: [], selectedPath: null, revision });
			await paint();
			assert.equal(current(), longName);
			second.resolve();
			await screen.findByText(/The shared view changed before this update was applied/);
		}
		assert.equal(current(), longName);
		const scanned = fixture(scans[0]!);
		const totalBytes = 120 * 1024 ** 2;
		const refreshed = {
			...scanned,
			scanId: "same-target-refresh",
			changedCount: 0,
			totalBytes,
			nodes: scanned.nodes.map((node) => (node.depth === 0 ? { ...node, size: totalBytes } : node)),
		};
		publish(refreshed, watchKey(thisDevice, "~", watchOptions));
		await screen.findByText(/120 MiB in \/home\/example/);
		assert.equal(current(), longName);
		await paint();
		fireEvent.click(document.querySelector("[data-sunburst-up]")!, { detail: 1 });
		await waitFor(() => assert.equal(current(), "Videos"));
		await paint();
		cancelAnimationFrame(raf);
		assert.ok(frames >= 8);
		assert.deepEqual([...jumps], [], `initial chart bounds: ${JSON.stringify(before)}`);
	});
}
