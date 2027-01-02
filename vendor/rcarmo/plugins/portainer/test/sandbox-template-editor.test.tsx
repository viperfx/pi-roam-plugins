// roam-test: server shared/test/scheme.node.ts
// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, invalid } from "@earendil-works/pi-roam/v1";
import { MyPreferences } from "@earendil-works/pi-roam/v1/preferences";
import { DESKTOP, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { fixturePage } from "../../../shared/test/component.ts";
import { MAX_TEMPLATE_IMAGE, PortainerSandboxTemplatesPreference as preference } from "../sandbox-templates.ts";
import portainerWeb, { PortainerPreferenceSection } from "../web.tsx";

it("edits personal sandbox templates, retains a refused or stale draft, and can clear all defaults", async (t) => {
	const page = await fixturePage(
		{
			builtIns: ["things", "chrome", "commands", "preferences", "coding", "sessions", "transcript", "mentions"],
			facets: [{ name: "rcarmo.portainer", facet: portainerWeb }],
		},
		context,
	);
	t.after(() => page.close(context));
	page.render(<PortainerPreferenceSection piece={[]} onPiece={() => {}} />);
	const { screen, user } = page;
	const begin = await screen.findByRole("button", { name: "Edit image templates" });
	const view = within(document.querySelector<HTMLElement>("[data-portainer-templates]")!);
	for (const { name, image } of preference.default) {
		assert.ok(view.getByText(name));
		assert.ok(view.getByText(image));
	}
	const sets = () => page.log.calls.filter((call) => call.contract === MyPreferences.name && call.method === "set");
	assert.equal(sets().length, 0, "opening settings never writes defaults");
	begin.focus();
	await user.keyboard("{Enter}");
	const name = (number: number) =>
		view.getByRole<HTMLInputElement>("textbox", { name: `Name for template ${number}` });
	const image = (number: number) =>
		view.getByRole<HTMLInputElement>("textbox", { name: `Image reference for template ${number}` });
	const save = () => view.getByRole<HTMLButtonElement>("button", { name: "Save image templates" });
	await waitFor(() => assert.equal(document.activeElement === name(1), true));
	fireEvent.change(name(1), { target: { value: "Edited Alpine" } });
	name(1).focus();
	for (const [viewport, scheme] of [
		[PHONE, "dark"],
		[PHONE, "light"],
		[DESKTOP, "dark"],
		[DESKTOP, "light"],
	] as const) {
		await page.behavior.setViewport(viewport, scheme);
		assert.equal(document.activeElement === name(1), true);
		assert.equal(name(1).value, "Edited Alpine");
		assert.ok(document.documentElement.scrollWidth <= window.innerWidth);
	}
	await user.click(view.getByRole("button", { name: "Remove template 2" }));
	const add = view.getByRole("button", { name: "Add image template" });
	await waitFor(() => assert.equal(document.activeElement === add, true));
	assert.equal(name(2).value, "Fedora");
	await user.keyboard("{Enter}");
	await waitFor(() => assert.equal(document.activeElement === name(5), true));
	fireEvent.change(name(5), { target: { value: "Lab image" } });
	fireEvent.change(image(5), { target: { value: "https://example.invalid/team/base:test" } });
	await user.click(save());
	assert.ok(await view.findByText(/Do not enter a URL or credentials/));
	assert.equal(sets().length, 0);
	// The first 255 characters are themselves a valid mutable tag. A native paste must
	// retain the digest suffix rather than truncate the input to that tag.
	const tag = `${"a".repeat(MAX_TEMPLATE_IMAGE - ":stable".length)}:stable`;
	const pinned = `${tag}@sha256:${"a".repeat(64)}`;
	const reference = image(5);
	const priorClipboard = await navigator.clipboard.readText();
	try {
		await navigator.clipboard.writeText(pinned);
		reference.focus();
		reference.select();
		const modifier = /mac/i.test(navigator.platform) ? "Meta" : "Control";
		await user.keyboard(`{${modifier}>}v{/${modifier}}`);
		await waitFor(() => assert.equal(reference.value, pinned));
	} finally {
		await navigator.clipboard.writeText(priorClipboard);
	}
	await user.click(save());
	assert.ok(await view.findByText(/255 for an image reference. Your draft was kept/));
	assert.equal(reference.value, pinned);
	assert.equal(name(1).value, "Edited Alpine");
	assert.equal(sets().length, 0, "an overlong paste writes neither the pin nor a truncated tag");
	fireEvent.change(image(5), { target: { value: "registry.example:5000/team/base:test" } });
	page.calls.refuse(MyPreferences, "set", invalid("args", "Fixture refusal"));
	await user.click(save());
	assert.ok(await view.findByText(/Fixture refusal/));
	assert.equal(name(1).value, "Edited Alpine");
	assert.equal(image(5).value, "registry.example:5000/team/base:test");
	await user.click(save());
	const edit = await view.findByRole("button", { name: "Edit image templates" });
	await waitFor(() => assert.equal(document.activeElement === edit, true));
	const persisted = await page.readPreference(preference);
	assert.deepEqual(persisted, {
		version: 1,
		value: [
			{ ...preference.default[0], name: "Edited Alpine" },
			...preference.default.slice(2),
			{ name: "Lab image", image: "registry.example:5000/team/base:test" },
		],
	});
	await user.click(edit);
	fireEvent.change(name(1), { target: { value: "My unsaved draft" } });
	const beforeUpdate = sets().length;
	await page.behavior.setPreference(preference, [{ name: "Other tab", image: "scratch:latest" }]);
	assert.ok(await view.findByText(/Your saved templates changed in another window/));
	assert.equal(name(1).value, "My unsaved draft");
	assert.ok(save().disabled);
	assert.equal(sets().length, beforeUpdate);
	await user.click(view.getByRole("button", { name: "Cancel template edits" }));
	await user.click(await view.findByRole("button", { name: "Edit image templates" }));
	assert.equal(name(1).value, "Other tab");
	await user.click(view.getByRole("button", { name: "Remove template 1" }));
	await user.click(save());
	await view.findByRole("button", { name: "Edit image templates" });
	assert.ok(view.getByText("No saved image templates."));
	assert.deepEqual(await page.readPreference(preference), { version: 1, value: [] });
	assert.equal(view.queryByText("docker.io/library/alpine:latest"), null);
	assert.deepEqual(page.errors, []);
});
