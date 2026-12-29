// catalogue-test: server
import assert from "node:assert/strict";
import { it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import { RepositoryKind, RepositoryView } from "../contract.ts";
import resticWeb from "../web.tsx";

async function openRepository() {
	const page = await componentPage({
		as: "editor",
		builtIns: ["things", "transcript", "mentions", "preferences", "environments"],
		facets: [{ name: "rcarmo.restic", facet: resticWeb }],
	});
	const repository = await page.make(RepositoryKind, {
		name: "Backups",
		input: {
			repository: "s3:bucket/path",
			machine: "machine-1",
			paths: ["/home/user/docs"],
			retention: { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 },
		},
	});
	page.show(repository, RepositoryView);
	return page;
}

it("shows the repository, run actions for an editor, and read-only for a viewer", async () => {
	const page = await openRepository();
	await page.screen.findByText("s3:bucket/path");
	assert.ok(page.screen.getByRole("button", { name: "Run backup" }));
	assert.equal(page.screen.queryByRole("button", { name: "Forget and prune" }), null);
	await page.setRole("viewer");
	await waitFor(() => assert.ok(page.screen.queryByRole("button", { name: "Run backup" }) === null));
	assert.ok(page.screen.queryByRole("button", { name: "Forget and prune" }) === null);
	assert.deepEqual(page.errors, []);
});
