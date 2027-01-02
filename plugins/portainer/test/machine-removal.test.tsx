// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { Settings } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage, standIn } from "../../../shared/test/component.ts";
import { changeScheme } from "../../../shared/test/scheme.node.ts";
import { ContainerMachine } from "../machine-contract.ts";
import { MachineRemoval, MachineRemovalReports } from "../machine-removal.ts";
import { MachineRemovalOutcomes } from "../machine-removal.web.tsx";
import web from "../web.tsx";

it("uses native Machine Settings, defaults to keep, and requires a separate destructive review", async (t) => {
	const pi = ids.workspace("pi");
	const machine = ids.thing("reviewed-machine", ContainerMachine);
	const target = { sourceName: "Original Portainer", environment: 12, container: "c".repeat(64) };
	const receipt = "a".repeat(32);
	const pickup = { admit: () => constant(allow({})) };
	const calls: string[] = [];
	const page = await fixturePage(
		{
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
				"coding",
				"environments",
			],
			facets: [{ name: "rcarmo.portainer", facet: web }],
			as: { person: ids.person("owner"), name: "Owner", owner: true },
			tree: {
				workspace: pi,
				kind: ids.kind("pi.things.pi"),
				name: "Home",
				things: [{ thing: machine, kind: ContainerMachine.name, name: "Test Machine", ticks: ["use"] }],
			},
			serve: [
				standIn(ContainerMachine, () => ({ status: constant<"ready" | "unavailable">("ready") })),
				{
					serve(host) {
						host.serve(
							MachineRemoval,
							() => ({
								review: async (args) => {
									assert.equal(args.machine, machine);
									calls.push("review");
									return { review: receipt, target };
								},
								cancel: async (args) => {
									assert.equal(args.review, receipt);
									calls.push("cancel");
									return null;
								},
								detach: async (args) => {
									assert.equal(args.machine, machine);
									calls.push("detach");
									return null;
								},
								deleteReviewed: async (args) => {
									assert.equal(args.review, receipt);
									calls.push("delete");
									return { outcome: "container-unconfirmed" };
								},
							}),
							pickup,
						);
						host.serve(
							MachineRemovalReports,
							() => ({
								recent: async () => [
									{
										review: receipt,
										name: "Earlier Machine",
										at: 123000,
										target,
										outcome: "container-unconfirmed",
									},
								],
							}),
							pickup,
						);
					},
				},
			],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(
		<>
			<Settings target={{ kind: "thing", thing: machine, workspace: pi }} />
			<MachineRemovalOutcomes />
		</>,
	);
	const { screen, user } = page;
	const title = "Remove Portainer Machine";
	const toggle = "Also stop and delete the Docker container";
	const open = () => screen.getByRole("button", { name: title });
	const dialog = () => within(screen.getByRole("dialog", { name: title }));
	const closed = () => screen.queryByRole("dialog", { name: title }) === null;
	const checked = () => dialog().getByRole("checkbox", { name: toggle }).getAttribute("aria-checked") === "true";
	const count = () => calls.join(",");
	await page.behavior.setViewport(PHONE, "light");
	await waitFor(() => assert.equal(Boolean(screen.queryByRole("button", { name: title })), true));
	assert.equal(Boolean(screen.queryByRole("button", { name: "Delete" })), true, "generic Delete is still available");
	await user.click(open());
	await waitFor(() => assert.equal(checked(), false));
	await user.keyboard("{Escape}");
	await waitFor(() => assert.equal(closed(), true));
	assert.equal(count(), "");

	await user.click(open());
	await waitFor(() => assert.equal(checked(), false));
	await user.click(dialog().getByRole("button", { name: "Detach Machine" }));
	await waitFor(() => assert.equal(closed(), true));
	assert.equal(count(), "detach");

	await page.behavior.setViewport(DESKTOP, "light");
	await user.click(open());
	await waitFor(() => assert.equal(checked(), false));
	await user.click(dialog().getByRole("checkbox", { name: toggle }));
	await changeScheme("dark");
	assert.equal(checked(), true);
	assert.ok(dialog().getByText(/Other connections and running work can stop/));
	await user.click(dialog().getByRole("button", { name: "Detach and delete container" }));
	await waitFor(() => assert.equal(Boolean(dialog().queryByText(/Review the original container/)), true));
	assert.equal(count(), "detach");
	await user.click(dialog().getByRole("button", { name: "Review container deletion" }));
	await waitFor(() => assert.equal(Boolean(dialog().queryByText(/Original Portainer · Docker host #12/)), true));
	await user.click(dialog().getByRole("button", { name: "Cancel" }));
	await waitFor(() => assert.equal(count(), "detach,review,cancel"));
	await waitFor(() => assert.equal(closed(), true));

	await user.click(open());
	await waitFor(() => assert.equal(checked(), false));
	await user.click(dialog().getByRole("checkbox", { name: toggle }));
	await user.click(dialog().getByRole("button", { name: "Review container deletion" }));
	await waitFor(() => assert.equal(Boolean(dialog().queryByText(/Original Portainer · Docker host #12/)), true));
	await user.click(dialog().getByRole("button", { name: "Detach and delete container" }));
	await waitFor(() => assert.equal(count(), "detach,review,cancel,review,delete"));
	await waitFor(() => assert.equal(closed(), true));

	await user.click(open());
	await waitFor(() => assert.equal(checked(), false));
	await user.click(dialog().getByRole("checkbox", { name: toggle }));
	await user.click(dialog().getByRole("button", { name: "Review container deletion" }));
	await waitFor(() => assert.equal(Boolean(dialog().queryByText(/Original Portainer · Docker host #12/)), true));
	page.behavior.setTicks(machine, ["read"]);
	await waitFor(() => assert.equal(count(), "detach,review,cancel,review,delete,review,cancel"));
	assert.equal(Boolean(dialog().queryByText(/Original Portainer · Docker host #12/)), false);
	assert.equal(Boolean(dialog().queryByRole("button", { name: "Detach and delete container" })), false);
	assert.equal(Boolean(dialog().queryByRole("checkbox", { name: toggle })), false);
	page.behavior.setTicks(machine, ["read", "use"]);
	await waitFor(() =>
		assert.equal(dialog().getByRole("checkbox", { name: toggle }).getAttribute("aria-checked"), "false"),
	);
	assert.equal(Boolean(dialog().queryByText(/Original Portainer · Docker host #12/)), false);
	page.behavior.setTicks(machine, ["read"]);
	await waitFor(() => assert.equal(Boolean(dialog().queryByRole("checkbox", { name: toggle })), false));
	await user.click(dialog().getByRole("button", { name: "Detach Machine" }));
	await waitFor(() => assert.equal(closed(), true));
	assert.equal(count(), "detach,review,cancel,review,delete,review,cancel,detach");

	await user.click(screen.getByRole("button", { name: "Recent Machine removals" }));
	await waitFor(() =>
		assert.equal(Boolean(screen.queryByRole("button", { name: "Read or refresh removal results" })), true),
	);
	await user.click(screen.getByRole("button", { name: "Read or refresh removal results" }));
	await waitFor(() => assert.equal(Boolean(screen.queryByText(/Docker deletion is not confirmed/)), true));
});
