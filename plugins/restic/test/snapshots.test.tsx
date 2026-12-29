// roam-test: server plugins/restic/test/snapshots-shot.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { allow, constant, BACKGROUND_CONTEXT as context, invalid } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { Settings, useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor, within } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { RepositoryKind, type RepositorySummary, ResticDraft } from "../contract.ts";
import web, { RepositoryScreen } from "../web.tsx";
import { captureRestic } from "./snapshots-shot.node.ts";

const workspace = ids.workspace("restic-preview");
const repository = ids.thing("project-backups", RepositoryKind);
const prunePreviewId = "a8300e2d-a62c-4c55-834e-0e22e028f020";
const selectionId = "a8300e2d-a62c-4c55-834e-0e22e028f021";
const oldSnapshotId = "c7126ebb".padEnd(64, "f");
const chosenPath = "/srv/chosen file.txt";
const snapshotId = "a4f2c83d108b5e9f20cd4066efd012a97610a70ffa6fb57b262de93cb350e814";
const summary: RepositorySummary = {
	configRevision: 7,
	repository: "/srv/restic/projects",
	machine: ids.thing("build-box", Machine),
	paths: ["/srv/projects"],
	excludes: [],
	tags: [],
	retention: { keepLast: 7, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 },
	credentialConfigured: true,
	running: null,
	progress: null,
	snapshotsAt: Date.parse("2026-12-28T10:16:00Z"),
	snapshots: [
		{
			id: snapshotId,
			shortId: snapshotId.slice(0, 8),
			time: "2026-12-28T10:14:08Z",
			hostname: "build-box",
			paths: ["/srv/projects", "/srv/build-manifests"],
			tags: ["daily", "projects"],
		},
		{
			id: oldSnapshotId,
			shortId: "c7126ebb",
			time: "2026-12-27T10:09:25Z",
			hostname: "build-box",
			paths: ["/srv/projects"],
			tags: [],
		},
	],
	history: [
		{
			kind: "backup",
			startedAt: Date.parse("2026-12-28T10:12:00Z"),
			finishedAt: Date.parse("2026-12-28T10:14:08Z"),
			ok: true,
			exitCode: 0,
			summary: "Snapshot a4f2c83d · 42 files",
			trigger: "scheduled",
		},
	],
};

function Snapshots() {
	const hold = useThing(RepositoryKind, workspace, repository, ["summary"] as const);
	return hold.kind === "ready" ? (
		<div style={{ maxWidth: "54rem", margin: "1.5rem auto", paddingInline: "1rem" }}>
			<h1>Project backups</h1>
			<RepositoryScreen held={hold.held} />
		</div>
	) : null;
}

it("inspects snapshots read-only and pins restores and pruning to their reviewed revisions", async (test) => {
	const sample = standInValue(summary);
	const seen: unknown[] = [];
	let previewHasMatches = true;
	let diffRefused = true;
	const unexpected = async () => {
		throw new Error("This fixture only reviews restores and pruning");
	};
	const page = await fixturePage(
		{
			viewport: DESKTOP,
			builtIns: ["things", "chrome", "preferences", "transcript", "mentions", "environments"],
			facets: [{ name: "rcarmo.restic", facet: web }],
			tree: {
				workspace,
				kind: ids.kind("pi.things.pi"),
				name: "Pi",
				things: [
					{
						thing: repository,
						kind: RepositoryKind.name,
						name: "Project backups",
						ticks: ["read", "run", "inspect", "destructive", "edit"],
					},
				],
			},
			serve: [
				{
					serve: (host) =>
						host.serve(ResticDraft, () => ({ stageCredential: unexpected, dropCredential: unexpected }), {
							admit: () => constant(allow({})),
						}),
				},
				standIn(RepositoryKind, ({ self }) => ({
					summary: () => sample.watch(self),
					schedule: () => self.derive([], () => null),
					scheduleAudit: () => self.derive([], () => []),
					setSchedule: unexpected,
					pauseSchedule: unexpected,
					fireScheduledBackup: unexpected,
					backup: unexpected,
					check: unexpected,
					listSnapshots: unexpected,
					init: unexpected,
					browseSnapshot: async (input) => {
						seen.push(input);
						return input.directory === "/"
							? { entries: [{ path: "/srv", kind: "directory", size: null }], partial: false }
							: {
									entries: [
										{ path: chosenPath, kind: "file", size: 15 },
										{ path: "/srv/bracket[1]", kind: "file", size: 2 },
									],
									partial: true,
								};
					},
					diffSnapshots: async (input) => {
						seen.push(input);
						if (diffRefused) throw invalid("args", "Restic: cannot fetch the comparison");
						return { changes: [{ path: chosenPath, modifier: "M" }], partial: true };
					},
					previewRestore: async (input) => {
						seen.push(input);
						return { paths: [chosenPath], selectionId, expiresAt: Date.now() + 60_000 };
					},
					setRepository: async (input) => {
						seen.push(input);
						return {
							...summary,
							configRevision: input.expectedRevision + 1,
							excludes: input.excludes ?? [],
							tags: input.tags ?? [],
						};
					},
					setCredential: unexpected,
					clearCredential: unexpected,
					restore: async (input) => {
						seen.push(input);
						throw invalid("args", "Restic: choose a new folder");
					},
					previewPrune: async (input) => {
						seen.push(input);
						return {
							previewId: previewHasMatches ? prunePreviewId : null,
							expiresAt: Date.now() + 60_000,
							snapshotIds: previewHasMatches ? [snapshotId] : [],
						};
					},
					forgetPrune: async (input) => {
						seen.push(input);
						throw invalid("args", "Restic: review the updated retention policy");
					},
				})),
			],
		},
		context,
	);
	test.after(() => page.close(context));
	await page.render(<Snapshots />);
	await page.screen.findByText(/Scheduled · Succeeded/);
	const details = await page.screen.findByRole("button", { name: "Details for snapshot a4f2c83d" });
	details.focus();
	await page.user.keyboard("{Enter}");
	await page.screen.findByText(snapshotId);
	assert.ok(page.screen.getByText("/srv/build-manifests"));
	assert.ok(page.screen.getByText("daily, projects"));
	for (const scheme of ["light", "dark"] as const) {
		await page.behavior.setViewport(DESKTOP, scheme);
		assert.equal(details.getAttribute("aria-expanded"), "true");
		await captureRestic(scheme);
		await page.behavior.setViewport(PHONE, scheme);
		assert.equal(document.documentElement.scrollWidth <= document.documentElement.clientWidth, true);
	}
	const restore = page.screen.getByRole("button", { name: "Restore snapshot a4f2c83d" });
	await page.user.click(restore);
	const target = await page.screen.findByRole("textbox", { name: "New restore folder (absolute path)" });
	assert.equal(page.screen.queryByRole("checkbox", { name: /overwrite/i }) === null, true);
	await page.user.type(target, "/srv/restore");
	await page.behavior.setViewport(PHONE, "light");
	assert.equal(document.activeElement === target, true);
	assert.equal((target as HTMLInputElement).value, "/srv/restore");
	await page.user.type(page.screen.getByRole("textbox", { name: "Type a4f2c83d to confirm" }), "a4f2c83d");
	sample.set({ ...summary, configRevision: 8 });
	await page.user.click(page.screen.getByRole("button", { name: "Restore" }));
	await page.screen.findByText(/choose a new folder/);
	assert.deepEqual(seen, [{ snapshotId, expectedRevision: 7, target: "/srv/restore", confirm: "a4f2c83d" }]);
	await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
	await waitFor(() => assert.equal(document.activeElement === restore, true));
	page.behavior.setTicks(repository, ["read"]);
	await waitFor(() =>
		assert.equal(page.screen.queryByRole("button", { name: "Restore snapshot a4f2c83d" }) === null, true),
	);
	assert.ok(page.screen.getByText(snapshotId));
	assert.equal(page.screen.queryByRole("button", { name: "Browse files in snapshot a4f2c83d" }) === null, true);
	page.behavior.setTicks(repository, ["read", "inspect"]);
	const opener = await page.screen.findByRole("button", { name: "Browse files in snapshot a4f2c83d" });
	await page.user.click(opener);
	await page.screen.findByRole("region", { name: "Snapshot folder: /" });
	assert.deepEqual(seen.at(-1), { snapshotId, directory: "/", expectedRevision: 8 });
	await page.user.click(page.screen.getByRole("button", { name: "Open snapshot folder /srv" }));
	const viewedFolder = await page.screen.findByRole("region", { name: "Snapshot folder: /srv" });
	await waitFor(() => assert.equal(document.activeElement === viewedFolder, true));
	assert.deepEqual(seen.at(-1), { snapshotId, directory: "/srv", expectedRevision: 8 });
	assert.ok(page.screen.getByText(/^Partial listing:/));
	assert.equal(page.screen.queryByRole("checkbox", { name: /Select .* for restore/ }) === null, true);
	await page.user.click(page.screen.getByRole("button", { name: "Close file browser" }));
	assert.equal(document.activeElement === opener, true);
	const pickSnapshot = async (label: string, name: RegExp) => {
		const trigger = page.screen.getByRole("combobox", { name: label });
		await page.user.click(trigger);
		// The previous picker's closing popup may still have the same options.
		// Use this trigger's list and wait until the option can receive the click.
		const option = await waitFor(() => {
			assert.equal(trigger.getAttribute("aria-expanded"), "true");
			const list = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
			assert.ok(list !== null);
			const item = within(list).getByRole("option", { name });
			const { left, top, width, height } = item.getBoundingClientRect();
			assert.ok(
				width > 0 && height > 0 && item.contains(document.elementFromPoint(left + width / 2, top + height / 2)),
			);
			return item;
		});
		await page.user.click(option);
		await waitFor(() => {
			assert.equal(trigger.getAttribute("aria-expanded"), "false");
			assert.match(trigger.textContent ?? "", name);
		});
	};
	await pickSnapshot("From snapshot", /^c7126ebb/);
	await pickSnapshot("To snapshot", /^a4f2c83d/);
	await page.user.click(page.screen.getByRole("button", { name: "Compare snapshots" }));
	await page.screen.findByText(/cannot fetch the comparison/);
	assert.equal(page.screen.queryByRole("region", { name: /Changes from/ }) === null, true);
	diffRefused = false;
	await page.user.click(page.screen.getByRole("button", { name: "Compare snapshots" }));
	await page.screen.findByRole("region", { name: "Changes from c7126ebb to a4f2c83d" });
	assert.ok(page.screen.getByText(/^Partial comparison:/));
	assert.deepEqual(seen.at(-1), { snapshotId: oldSnapshotId, otherSnapshotId: snapshotId, expectedRevision: 8 });
	page.behavior.setTicks(repository, ["read", "run", "inspect", "destructive", "edit"]);
	await page.render(<Settings target={{ kind: "thing", workspace, thing: repository }} />);
	await page.user.click(await page.screen.findByRole("button", { name: "Review pruning…" }));
	assert.ok(await page.screen.findByRole("list", { name: "Reviewed snapshot IDs" }));
	assert.ok(page.screen.getByText(snapshotId));
	assert.deepEqual(seen.at(-1), { expectedRevision: 8 });
	await page.user.type(await page.screen.findByRole("textbox", { name: "Type prune to confirm" }), "prune");
	sample.set({ ...summary, configRevision: 9, retention: { ...summary.retention, keepLast: 3 } });
	await page.user.click(page.screen.getByRole("button", { name: "Forget and prune" }));
	await page.screen.findByText(/review the updated retention policy/);
	assert.deepEqual(seen.at(-1), { confirm: "prune", expectedRevision: 8, previewId: prunePreviewId });
	await page.user.click(page.screen.getByRole("button", { name: "Cancel" }));
	previewHasMatches = false;
	await page.user.click(page.screen.getByRole("button", { name: "Review pruning…" }));
	await page.screen.findByText(/found no snapshots to remove/i);
	assert.equal(page.screen.queryByRole("button", { name: "Forget and prune" }) === null, true);
	const excludesField = page.screen.getByRole("textbox", { name: "Exclude patterns (one per line)" });
	await page.user.type(excludesField, "**/*.tmp");
	await page.user.type(page.screen.getByRole("textbox", { name: "Backup tags (one per line)" }), "daily");
	await page.user.click(page.screen.getByRole("button", { name: "Save settings" }));
	await waitFor(() =>
		assert.deepEqual(seen.at(-1), {
			repository: summary.repository,
			machine: summary.machine,
			paths: summary.paths,
			retention: summary.retention,
			expectedRevision: 8,
			excludes: ["**/*.tmp"],
			tags: ["daily"],
		}),
	);
	await page.render(<Snapshots />);
	await page.user.click(await page.screen.findByRole("button", { name: "Browse files in snapshot a4f2c83d" }));
	await page.user.click(await page.screen.findByRole("button", { name: "Open snapshot folder /srv" }));
	const checkbox = await page.screen.findByRole("checkbox", { name: `Select ${chosenPath} for restore` });
	checkbox.focus();
	await page.user.keyboard(" ");
	await page.behavior.setViewport(PHONE, "dark");
	assert.equal(checkbox.getAttribute("aria-checked"), "true");
	assert.equal(document.activeElement === checkbox, true);
	assert.equal(document.documentElement.scrollWidth <= document.documentElement.clientWidth, true);
	assert.equal(page.screen.queryByRole("checkbox", { name: /bracket/ }) === null, true);
	await page.user.click(page.screen.getByRole("button", { name: "Review selected paths…" }));
	assert.ok(await page.screen.findByRole("list", { name: "Reviewed restore paths" }));
	assert.deepEqual(seen.at(-1), { snapshotId, paths: [chosenPath], expectedRevision: 9 });
	await page.user.type(
		page.screen.getByRole("textbox", { name: "New restore folder (absolute path)" }),
		"/srv/selected",
	);
	await page.user.type(page.screen.getByRole("textbox", { name: "Type a4f2c83d to confirm" }), "a4f2c83d");
	sample.set({ ...summary, configRevision: 10 });
	await page.user.click(page.screen.getByRole("button", { name: "Restore" }));
	await page.screen.findByText(/choose a new folder/);
	assert.deepEqual(seen.at(-1), {
		snapshotId,
		selectionId,
		confirm: "a4f2c83d",
		target: "/srv/selected",
		expectedRevision: 9,
	});
	assert.deepEqual(page.errors, []);
});
