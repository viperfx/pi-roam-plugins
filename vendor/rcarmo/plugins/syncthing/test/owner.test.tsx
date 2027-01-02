// roam-test: server shared/test/scheme.node.ts
// roam-test: server plugins/syncthing/test/screenshot.node.ts

import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, invalid, type RequestId } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import type { RequestFormProps } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import type { ReactNode } from "react";
import { fixturePage } from "../../../shared/test/component.ts";
import { SyncOwner } from "../agents-contract.ts";
import { type Change, type Snapshot, SyncService } from "../contract.ts";
import { AccessForm, ChangeForm, OfferReview, OutageForm } from "../inbox-forms.tsx";
import { AgentAccess, DaemonControls, WithOwner } from "../owner-controls.tsx";
import { Management } from "../pane.tsx";
import web from "../web.tsx";
import { capture } from "./screenshot.node.ts";

const device = "S3FNM6H-QZ5MKPS-W7TYZSN-DZQLE4F-IHXJGRD-LPBK6RU-A3TEKX4-MTV4RNY";
const session = ids.session("syncthing-agents");

function snapshot(): Snapshot {
	return {
		localID: "6SDYJLU-ZE2QKIL-D5AZCUK-YXUG6RQ-3C2J2BS-QVIW4GA-Z3S2PWT-RXYRPF4",
		version: "v2.2.0",
		listen: ["tcp://0.0.0.0:22000"],
		settings: { name: "Pi", upload: 0, download: 0, global: false, nat: false, relays: false, local: true },
		folders: [],
		revision: "1",
		root: "/private/Sync",
		pending: [{ id: device, name: "Laptop" }],
		offers: [{ id: "photos", label: "Photos", device, encrypted: false }],
		peers: [{ peer: { id: device, name: "Studio" }, paused: false, connected: true }],
	};
}

async function open(render: () => ReactNode, options: { offline?: boolean } = {}) {
	const state = snapshot();
	const calls: string[] = [];
	const changes: Change[] = [];
	const daemon = { phase: "running" as "running" | "stopped" | "starting" | "unavailable", since: 1_800_000_000_000 };
	const grants = [{ session, name: "Sync helper", scope: "operate" as const, granted: 1, until: 1_900_000_000_000 }];
	const page = await fixturePage(
		{
			tree: {
				workspace: ids.workspace("pi"),
				kind: ids.kind("pi.things.pi"),
				name: "Root",
				children: [{ workspace: session, kind: ids.kind("pi.sessions.session"), name: "Sync helper" }],
			},
			serve: [
				{
					serve: (host) => {
						host.serve(
							SyncService,
							() => ({
								status: async () => {
									if (options.offline && daemon.phase !== "running")
										throw invalid("args", "Syncthing is stopped. Start it from Syncthing preferences.");
									return state;
								},
								browse: async ({ path }) => ({
									directories: [],
									entries: 0,
									absolute: `/private/Sync/${path}`,
								}),
								apply: async ({ revision, change }) => {
									if (revision !== state.revision)
										throw invalid("args", "Configuration or invitation changed.");
									changes.push(change);
									return { saved: true as const };
								},
							}),
							{ admit: () => constant(allow({})) },
						);
						host.serve(
							SyncOwner,
							() => ({
								daemon: async () => daemon,
								control: async ({ action }) => {
									calls.push(action);
									daemon.phase = action === "stop" ? "stopped" : "running";
									daemon.since += 1000;
									return daemon;
								},
								grants: async () => ({ grants }),
								revoke: async ({ session: revoked }) => {
									calls.push(`revoke:${revoked}`);
									grants.splice(0);
									return { revoked: true };
								},
								operations: async () => ({
									operations: [
										{
											id: "op-1",
											session,
											name: "Sync helper",
											kind: "change" as const,
											summary: "Share the folder Photos",
											status: "awaiting approval" as const,
											created: 1,
										},
									],
								}),
							}),
							{ admit: () => constant(allow({})) },
						);
					},
				},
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
			],
			facets: [{ name: "rcarmo.syncthing", facet: web }],
			address: "/",
		},
		context,
	);
	page.render(<div style={{ width: "min(640px, 100vw)", minHeight: "100vh" }}>{render()}</div>);
	const click = async (name: string | RegExp) => page.user.click(await page.screen.findByRole("button", { name }));
	return { page, click, calls, changes, daemon, state };
}

it("confirms daemon stop and restart, then offers start, keeping focus on the controls", async (test) => {
	const { page, click, calls } = await open(() => (
		<WithOwner>{(owner) => <DaemonControls owner={owner} />}</WithOwner>
	));
	test.after(() => page.close(context));
	await page.screen.findByText(/Running since/);
	for (const size of [PHONE, DESKTOP])
		for (const scheme of ["dark", "light"] as const) {
			await page.behavior.setViewport(size, scheme);
			assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
		}
	const restart = await page.screen.findByRole("button", { name: "Restart" });
	await page.user.click(restart);
	await page.screen.findByText(/Synchronisation pauses briefly/);
	assert.deepEqual(calls, [], "the confirmation asks before acting");
	await page.user.click(
		within(await page.screen.findByRole("dialog", { name: "Restart Syncthing?" })).getByRole("button", {
			name: "Restart",
		}),
	);
	await waitFor(() => assert.deepEqual(calls, ["restart"]));
	await waitFor(() => assert.equal(document.activeElement === restart, true, "focus returns to Restart"));
	await click("Stop");
	await page.screen.findByText(/until you start it again/);
	await page.user.click(
		within(await page.screen.findByRole("dialog", { name: "Stop Syncthing?" })).getByRole("button", { name: "Stop" }),
	);
	await page.screen.findByText(/Stopped since/);
	const start = await page.screen.findByRole("button", { name: "Start Syncthing" });
	await waitFor(() => assert.equal(document.activeElement === start, true, "focus moves to Start"));
	await page.user.keyboard("{Enter}");
	await waitFor(() => assert.deepEqual(calls, ["restart", "stop", "start"]));
	await page.screen.findByText(/Running since/);
});

it("lists agent access by session name and revokes it after confirmation", async (test) => {
	const { page, click, calls } = await open(() => <WithOwner>{(owner) => <AgentAccess owner={owner} />}</WithOwner>);
	test.after(() => page.close(context));
	await page.screen.findByText("Sync helper");
	await page.screen.findByText(/Operate until/);
	await page.screen.findByText("Share the folder Photos");
	await page.screen.findByText(/Awaiting approval · Sync helper/);
	for (const scheme of ["light", "dark"] as const) {
		await page.behavior.setViewport(PHONE, scheme);
		assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
		await capture("agent-access", PHONE.width, scheme);
	}
	await click("Revoke");
	await page.screen.findByText(/lose Syncthing access now/);
	await page.user.click(
		within(await page.screen.findByRole("dialog", { name: "Revoke access for Sync helper?" })).getByRole("button", {
			name: "Revoke",
		}),
	);
	await waitFor(() => assert.deepEqual(calls, [`revoke:${session}`]));
	await page.screen.findByText("No session has access.");
	await waitFor(() => assert.equal(document.activeElement?.textContent, "Agent access"));
});

function formProps<I>(input: I, answers: unknown[], declines: number[]): RequestFormProps<I, { handled: boolean }> {
	return {
		request: "request-1" as RequestId,
		workspace: ids.workspace("pi"),
		place: "Root",
		openSheet: () => {},
		input,
		why: "Review",
		asker: "Syncthing",
		mine: undefined,
		progress: { answered: 0, declined: 0, of: 1 },
		compact: false,
		status: "open",
		canAnswer: true,
		pending: false,
		failed: false,
		refreshing: false,
		draft: undefined,
		setDraft: () => {},
		answer: async (value) => {
			answers.push(value);
		},
		decline: async () => {
			declines.push(1);
		},
	};
}

it("reviews a folder offer from its Inbox reminder and marks it handled only after accepting", async (test) => {
	const answers: unknown[] = [];
	const declines: number[] = [];
	const input = { kind: "folder" as const, device, name: "", folder: "photos", label: "Photos", encrypted: false };
	const { page, click, changes } = await open(() => <OfferReview {...formProps(input, answers, declines)} />);
	test.after(() => page.close(context));
	await page.screen.findByText("Photos");
	await page.screen.findByText(/Choose a destination before accepting/);
	await click("Review folder");
	await page.user.type(await page.screen.findByRole("textbox", { name: "Directory under the sync root" }), "Photos");
	await click("Choose versioning");
	await click("Review changes");
	assert.deepEqual(answers, [], "nothing is marked before the change is saved");
	await click("Accept folder");
	await waitFor(() => assert.deepEqual(answers, [{ handled: true }]));
	assert.equal(changes[0]?.kind === "folder" && changes[0].source, "offer");
	assert.equal(changes[0]?.kind === "folder" && changes[0].folder.direction, "receiveonly");
	assert.deepEqual(declines, []);
});

it("dismisses a device reminder without changing Syncthing, and offers to close a stale one", async (test) => {
	const answers: unknown[] = [];
	const declines: number[] = [];
	const pending = { kind: "device" as const, device, name: "Laptop", encrypted: false };
	const { page, click, changes } = await open(() => (
		<>
			<OfferReview {...formProps(pending, answers, declines)} />
			<OfferReview {...formProps({ ...pending, device: "GONE" }, answers, declines)} />
		</>
	));
	test.after(() => page.close(context));
	await page.screen.findByText(device);
	await page.screen.findByText(/no longer pending/);
	await page.user.click(page.screen.getAllByRole("button", { name: "Dismiss reminder" })[0]!);
	await waitFor(() => assert.deepEqual(declines, [1]));
	assert.deepEqual(changes, []);
	await click("Mark handled");
	await waitFor(() => assert.deepEqual(answers, [{ handled: true }]));
	assert.deepEqual(changes, []);
});

it("starts a stopped daemon from an outage reminder and from the unavailable pane", async (test) => {
	const answers: unknown[] = [];
	const { page, click, calls, daemon } = await open(
		() => (
			<>
				<OutageForm {...formProps({ since: 1_800_000_000_000 }, answers, [])} />
				<Management />
			</>
		),
		{ offline: true },
	);
	daemon.phase = "stopped";
	test.after(() => page.close(context));
	await page.screen.findByText(/has not been running since/);
	await waitFor(() => assert.ok(page.screen.getAllByRole("button", { name: "Start Syncthing" }).length >= 1));
	await page.user.click(page.screen.getAllByRole("button", { name: "Start Syncthing" }).at(-1)!);
	await waitFor(() => assert.deepEqual(calls, ["start"]));
	await click("Mark handled");
	await waitFor(() => assert.deepEqual(answers, [{ handled: true }]));
});

it("keeps an Inbox review's draft when Syncthing changes, marks it stale and does not mark it handled", async (test) => {
	const answers: unknown[] = [];
	const input = { kind: "folder" as const, device, name: "", folder: "photos", label: "Photos", encrypted: false };
	const { page, click, changes, state } = await open(() => <OfferReview {...formProps(input, answers, [])} />);
	test.after(() => page.close(context));
	await click("Review folder");
	const path = await page.screen.findByRole<HTMLInputElement>("textbox", { name: "Directory under the sync root" });
	await page.user.type(path, "Photos");
	await click("Choose versioning");
	await click("Review changes");
	state.revision = "2";
	await click("Accept folder");
	await page.screen.findByText(/Another change was saved/);
	assert.deepEqual(changes, []);
	assert.deepEqual(answers, []);
	// The editor returns to the versioning step with the draft kept, and cannot proceed while stale.
	assert.equal(
		(await page.screen.findByRole<HTMLInputElement>("spinbutton", { name: "Maximum age (days)" })).value,
		"30",
	);
	assert.equal(page.screen.getByRole<HTMLButtonElement>("button", { name: "Review changes" }).disabled, true);
});

it("shows an agent's review in labelled rows with Allow and Decline", async (test) => {
	const answers: unknown[] = [];
	const declines: number[] = [];
	const details = [
		{ label: "Folder ID", value: "photos" },
		{ label: "Directory on this Pi", value: "/private/Sync/Photos" },
		{ label: "Shared with", value: `Studio (${device})` },
		{ label: "Shared with", value: "Laptop (LAPTOP1-...)" },
	];
	const access = { scope: "operate" as const, hours: 2, why: "Tidy the shares" };
	const { page } = await open(() => (
		<>
			<ChangeForm
				{...(formProps({ action: "Share a folder", details }, answers, declines) as unknown as Parameters<
					typeof ChangeForm
				>[0])}
			/>
			<AccessForm {...(formProps(access, answers, declines) as unknown as Parameters<typeof AccessForm>[0])} />
		</>
	));
	test.after(() => page.close(context));
	await page.screen.findByText("/private/Sync/Photos");
	assert.equal(page.screen.getAllByText("Shared with").length, 2, "every recipient is listed");
	await page.screen.findByText("Tidy the shares");
	await page.screen.findByText("2 hours");
	for (const size of [PHONE, DESKTOP])
		for (const scheme of ["light", "dark"] as const) {
			await page.behavior.setViewport(size, scheme);
			assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
		}
	await page.user.click(page.screen.getAllByRole("button", { name: "Allow" })[0]!);
	await waitFor(() => assert.deepEqual(answers, [{ allow: true }]));
	await page.user.click(page.screen.getAllByRole("button", { name: "Decline" })[1]!);
	await waitFor(() => assert.deepEqual(declines, [1]));
});
