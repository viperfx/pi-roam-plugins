// roam-test: server shared/test/scheme.node.ts
import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type PersonId } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { DESKTOP, ids, PHONE } from "@earendil-works/pi-roam/v1/testing";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { fixturePage, standIn, standInValue } from "../../../shared/test/component.ts";
import { RepositoryKind, type RepositorySummary, type ScheduleAudit, type ScheduleStatus } from "../contract.ts";
import web, { RepositorySettings } from "../web.tsx";

const workspace = ids.workspace("schedule-preview");
const repository = ids.thing("restic-schedule-fixture", RepositoryKind);
const revision = "3d7de86d-ea8a-40c8-81f1-ae76713d22d7";
const paused = "30587777-96c8-4de6-aa9b-87ea77a93151";
const nextAt = Date.parse("2026-12-29T04:30:00Z");
const summary: RepositorySummary = {
	configRevision: 7,
	repository: "/srv/restic/projects",
	machine: ids.thing("build-box", Machine),
	paths: ["/srv/projects"],
	excludes: [],
	tags: [],
	retention: { keepLast: 1, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 },
	credentialConfigured: true,
	running: null,
	progress: null,
	snapshotsAt: null,
	snapshots: [],
	history: [],
};

function SettingsFixture() {
	const hold = useThing(RepositoryKind, workspace, repository, ["summary", "schedule"] as const);
	return hold.kind === "ready" ? (
		<RepositorySettings
			held={hold.held}
			workspace={workspace}
			thing={repository}
			readOnly={false}
			kept={null}
			route={{ value: undefined, inner: [], go: () => {}, replace: () => {} }}
		/>
	) : null;
}

it("updates schedule Settings without losing the draft, and hides editing when Edit is withdrawn", async (test) => {
	const sample = standInValue(summary);
	const timing = standInValue<ScheduleStatus | null>(null);
	const authorizer = "schedule-editor-fixture" as PersonId;
	const audit = standInValue<ScheduleAudit>([{ at: nextAt, outcome: "missed", authorizer }]);
	const submitted: unknown[] = [];
	const unexpected = async () => {
		throw new Error("This fixture only changes the backup schedule");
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
						ticks: ["read", "run", "destructive", "edit"],
					},
				],
			},
			serve: [
				standIn(RepositoryKind, ({ self }) => ({
					summary: () => sample.watch(self),
					schedule: () => timing.watch(self),
					scheduleAudit: () => audit.watch(self),
					backup: unexpected,
					browseSnapshot: unexpected,
					diffSnapshots: unexpected,
					previewRestore: unexpected,
					check: unexpected,
					listSnapshots: unexpected,
					init: unexpected,
					setRepository: unexpected,
					setCredential: unexpected,
					clearCredential: unexpected,
					restore: unexpected,
					previewPrune: unexpected,
					forgetPrune: unexpected,
					fireScheduledBackup: unexpected,
					setSchedule: async (input) => {
						submitted.push(input);
						timing.set({
							cron: input.cron,
							timezone: input.timezone,
							revision,
							configRevision: 7,
							nextAt,
							last: null,
							running: false,
						});
						return revision;
					},
					pauseSchedule: async (input) => {
						submitted.push(input);
						timing.set({
							cron: "30 4 * * *",
							timezone: "UTC",
							revision: paused,
							configRevision: 7,
							nextAt: null,
							last: null,
							running: false,
						});
						return paused;
					},
				})),
			],
		},
		context,
	);
	test.after(() => page.close(context));
	await page.render(<SettingsFixture />);
	await page.screen.findByText(authorizer);
	const cron = await page.screen.findByRole("textbox", { name: /Cron expression/ });
	const zone = page.screen.getByRole("textbox", { name: /Time zone/ });
	await page.user.clear(cron);
	await page.user.type(cron, "30 4 * * *");
	await page.user.clear(zone);
	await page.user.type(zone, "UTC");
	await page.behavior.setViewport(PHONE, "dark");
	assert.equal(document.activeElement === zone, true);
	assert.equal((cron as HTMLInputElement).value, "30 4 * * *");
	assert.ok(document.documentElement.scrollWidth <= document.documentElement.clientWidth);
	await page.user.click(page.screen.getByRole("button", { name: "Enable backup schedule" }));
	const pause = await page.screen.findByRole("button", { name: "Pause backup schedule" });
	assert.deepEqual(submitted[0], { cron: "30 4 * * *", timezone: "UTC", expectedRevision: 7, expectedSchedule: null });
	await waitFor(() => assert.equal((pause as HTMLButtonElement).disabled, false));
	await page.user.click(pause);
	await page.screen.findByText("Not scheduled");
	assert.deepEqual(submitted[1], { expectedSchedule: revision });
	page.behavior.setTicks(repository, ["read"]);
	await waitFor(() => assert.equal(page.screen.queryByRole("button", { name: "Enable backup schedule" }), null));
	assert.ok(page.screen.getByText("Not scheduled"));
	assert.equal(page.screen.queryByText(authorizer), null);
	assert.deepEqual(page.errors, []);
});
