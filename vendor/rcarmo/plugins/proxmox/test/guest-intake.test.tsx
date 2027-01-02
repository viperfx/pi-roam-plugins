// roam-test: server shared/test/scheme.node.ts
// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { AddThing, PageView, usePageView } from "@earendil-works/pi-roam/v1/web";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { useState } from "react";
import { fixturePage, standIn } from "../../../shared/test/component.ts";
import { ClusterKind, ClusterView, EMPTY_PROXMOX_HEALTH_STATUS, type ProxmoxClusterSummary } from "../contract.ts";
import { EnrolProxmoxGuest } from "../guest-machine.web.tsx";
import { GuestMachine, GuestMachineDraft } from "../guest-machine-contract.ts";
import proxmoxWeb from "../web.tsx";

const pi = ids.workspace("pi");
const cluster = ids.thing("pve-main", ClusterKind);
const secondCluster = ids.thing("pve-unavailable", ClusterKind);
const target = { type: "qemu", node: "pve1", vmid: 117, name: "k3s-worker" } as const;
const summary: ProxmoxClusterSummary = {
	baseUrlHost: "pve.example.test",
	tokenId: "fixture",
	tokenConfigured: true,
	tokenHint: null,
	allowInsecureTls: false,
	readOnly: false,
	allowDestructive: true,
	status: { ...EMPTY_PROXMOX_HEALTH_STATUS, state: "connected", pveVersion: "9.2.21", vmCount: 1, runningVmCount: 1 },
};
const BUILT_INS = [
	"things",
	"chrome",
	"commands",
	"preferences",
	"providers",
	"sessions",
	"transcript",
	"mentions",
	"layout",
	"coding",
] as const;
const noWrite = async () => assert.fail("Opening and reviewing the form must not use another route");

function Page() {
	return <PageView current page={usePageView()} />;
}

function GuestIntakeFixture() {
	const [direct, setDirect] = useState(false);
	return (
		<main style={{ display: "flex", flexDirection: "column", height: "100dvh", minHeight: 0 }}>
			<button type="button" onClick={() => setDirect(true)}>
				Open standalone Guest Machine form
			</button>
			<EnrolProxmoxGuest
				workspace={pi}
				source={secondCluster}
				guest={{ type: "qemu", node: "pve2", vmid: 299, name: "Unavailable VM" }}
				busy={false}
			/>
			{direct && (
				<AddThing
					workspace={pi}
					kind={GuestMachine}
					start={{ kind: GuestMachine.name }}
					onClose={() => setDirect(false)}
					onAdded={() => setDirect(false)}
				/>
			)}
			<Page />
		</main>
	);
}

it(
	"keeps the exact QEMU card target and never substitutes the sole editable cluster",
	{ timeout: 40_000 },
	async (t) => {
		const review = "07090789-0583-4f25-849d-fa88496c36db";
		const page = await fixturePage(
			{
				as: { person: ids.person("guest-machine-card-owner"), name: "Fixture owner", owner: true },
				tree: {
					workspace: pi,
					kind: ids.kind("pi.things.pi"),
					name: "Fixture",
					things: [
						{ thing: cluster, kind: ClusterKind.name, name: "Lab", ticks: ["use", "edit"] },
						{ thing: secondCluster, kind: ClusterKind.name, name: "Unavailable Lab", ticks: ["use"] },
					],
				},
				serve: [
					standIn(ClusterKind, () => ({
						guestReadinessSource: () => constant(null),
						reviewGuestReadiness: noWrite,
						openGuestConsole: noWrite,
						readGuestConsole: noWrite,
						inputGuestConsole: noWrite,
						resizeGuestConsole: noWrite,
						closeGuestConsole: noWrite,
						machineLinkRevision: noWrite,
						reviewMachineLink: noWrite,
						saveMachineLink: noWrite,
						openMachineLink: noWrite,
						forgetMachineLink: noWrite,
						summary: () => constant(summary),
						config: () =>
							constant({
								...summary,
								baseUrl: "https://pve.example.test/api2/json",
								origin: "https://pve.example.test",
							}),
						overview: async () => ({
							summary,
							nodes: [],
							storages: [],
							guests: [
								{
									...target,
									status: "running",
									template: false,
									tags: null,
									cpuRatio: null,
									maxCpu: null,
									memBytes: null,
									maxMemBytes: null,
									diskBytes: null,
									maxDiskBytes: null,
									uptimeSeconds: null,
								},
							],
						}),
						workflow: async () => ({ workflow: "metrics.vm", summary: "", result: [] }),
						request: noWrite,
						setConnection: noWrite,
						setToken: noWrite,
						clearToken: noWrite,
						setSafety: noWrite,
						testConnection: noWrite,
					})),
					{
						serve: (host) =>
							host.serve(
								GuestMachineDraft,
								() => ({
									review: async ({ source, guest, account, standingDelegation }) => {
										assert.equal(source, cluster);
										assert.deepEqual(guest, target);
										assert.equal(account, "fixture");
										assert.equal(standingDelegation, true);
										return {
											review,
											guest,
											account,
											uid: 1001,
											gid: 1002,
											home: "/home/fixture",
											registration: null,
										};
									},
								}),
								{ admit: () => constant(allow({})) },
							),
					},
				],
				builtIns: [...BUILT_INS, "environments"],
				facets: [{ name: "rcarmo.proxmox", facet: proxmoxWeb }],
				address: `/w/${pi}/t/${cluster}?view=${ClusterView}`,
			},
			context,
		);
		t.after(() => page.close(context));
		page.render(<GuestIntakeFixture />);
		const { screen, user } = page;
		const form = () => within(screen.getByRole("dialog"));
		const make = () => form().getByRole<HTMLButtonElement>("button", { name: "Make" });
		const close = async () => {
			await user.keyboard("{Escape}");
			await waitFor(() => assert.equal(screen.queryByRole("dialog"), null));
		};
		await page.behavior.setViewport(PHONE, "light");
		await user.click(await screen.findByRole("button", { name: "Show details for k3s-worker #117" }));
		const launchers = await waitFor(
			() => {
				const buttons = screen.queryAllByRole("button", { name: "Enrol QEMU Machine" });
				assert.equal(buttons.length, 2);
				return buttons;
			},
			{ timeout: 5000 },
		);
		await user.click(launchers[1]!);
		await screen.findByRole("dialog");
		await form().findByText("Lab · pve1 · QEMU #117: k3s-worker");
		assert.equal(form().queryByRole("textbox", { name: "Node" }), null);
		assert.equal(form().queryByRole("checkbox", { name: /certificate|self-signed/i }), null);
		assert.ok(make().disabled);
		const account = form().getByRole<HTMLInputElement>("textbox", { name: "Linux guest account" });
		await user.type(account, "fixture");
		await page.behavior.setViewport(PHONE, "dark");
		assert.equal(document.activeElement === account, true);
		assert.equal(account.value, "fixture");
		assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
		const consent = form().getByRole("checkbox", { name: /Delegate Files and Work/ });
		const reviewButton = form().getByRole<HTMLButtonElement>("button", { name: "Review guest Machine" });
		assert.ok(reviewButton.disabled);
		await user.click(consent);
		await user.click(reviewButton);
		await form().findByText("fixture (1001:1002)");
		await waitFor(() => assert.equal(make().disabled, false));
		fireEvent.change(account, { target: { value: "another-user" } });
		assert.equal(consent.getAttribute("aria-checked"), "false");
		assert.ok(make().disabled);
		assert.ok(reviewButton.disabled);
		reviewButton.click();
		assert.equal(page.log.calls.filter(({ method }) => method === "review").length, 1);
		fireEvent.change(account, { target: { value: "fixture" } });
		assert.ok(reviewButton.disabled);
		await user.click(consent);
		await user.click(reviewButton);
		await waitFor(() => assert.equal(make().disabled, false));
		const change = form().getByRole("button", { name: "Change target" });
		change.focus();
		await page.behavior.setViewport(PHONE, "light");
		assert.equal(document.activeElement === change, true);
		await user.keyboard("{Enter}");
		const group = form().getByRole("group", { name: "Guest target" });
		assert.equal(document.activeElement === group, true);
		await user.tab();
		assert.equal(document.activeElement === form().getByRole("combobox", { name: "Cluster" }), true);
		const node = form().getByRole<HTMLInputElement>("textbox", { name: "Node" });
		assert.equal(node.value, "pve1");
		assert.equal(make().disabled, false, "revealing target fields does not change the review");
		fireEvent.change(node, { target: { value: "pve2" } });
		fireEvent.change(node, { target: { value: "pve1" } });
		assert.equal(consent.getAttribute("aria-checked"), "false");
		assert.ok(make().disabled, "returning to the original target still needs a review");
		await close();
		await user.click(launchers[0]!);
		await screen.findByRole("dialog");
		await form().findByText(/selected cluster is unavailable/);
		assert.equal(form().getByRole("combobox", { name: "Cluster" }).textContent, "Choose a Proxmox cluster");
		assert.equal(form().getByRole<HTMLInputElement>("textbox", { name: "VMID" }).value, "299");
		assert.ok(make().disabled);
		await close();
		await page.behavior.setViewport(DESKTOP, "light");
		await user.click(screen.getByRole("button", { name: "Open standalone Guest Machine form" }));
		await screen.findByRole("dialog");
		await waitFor(() => assert.equal(form().getByRole("combobox", { name: "Cluster" }).textContent, "Lab"));
		const vmid = form().getByRole<HTMLInputElement>("textbox", { name: "VMID" });
		assert.equal(vmid.value, "");
		await user.type(vmid, "751");
		await page.behavior.setViewport(DESKTOP, "dark");
		assert.equal(document.activeElement === vmid, true);
		assert.equal(vmid.value, "751");
		assert.ok(make().disabled);
		await close();
		page.behavior.setTicks(secondCluster, ["use", "edit"]);
		await user.click(screen.getByRole("button", { name: "Open standalone Guest Machine form" }));
		await screen.findByRole("dialog");
		const picker = await form().findByRole("combobox", { name: "Cluster" });
		await user.click(picker);
		await screen.findByRole("option", { name: "Unavailable Lab" });
		assert.equal(picker.textContent, "Choose a Proxmox cluster");
		page.behavior.setTicks(secondCluster, ["use"]);
		await waitFor(() => assert.equal(screen.queryByRole("option", { name: "Unavailable Lab" }), null));
		assert.equal(picker.textContent, "Choose a Proxmox cluster", "a later list update does not pick for the person");
		assert.equal(page.log.calls.filter(({ method }) => method === "review").length, 2);
		assert.equal(page.log.calls.filter(({ method }) => method === "makeThing").length, 0);
		assert.deepEqual(page.errors, []);
	},
);
