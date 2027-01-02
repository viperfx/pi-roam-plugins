// Agent changes reviewed by the owner in Inbox, end to end through the plugin's server, against
// a stand-in Syncthing binary. Checks what each review shows, that it applies once to an
// unchanged target, and what stales or refuses it.

import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
	type Ctx,
	BACKGROUND_CONTEXT as ctx,
	type PiRoamPrincipal,
	Request,
	RequestInbox,
} from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, TEST_PLACES, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import { AccessReview, ChangeReview, SyncAgents, SyncOwner } from "../agents-contract.ts";
import { SyncService } from "../contract.ts";

const PEER = "PEERAAA-PEERAAA-PEERAAA-PEERAAA-PEERAAA-PEERAAA-PEERAAA-PEERAAA";
const OTHER = "OTHERBB-OTHERBB-OTHERBB-OTHERBB-OTHERBB-OTHERBB-OTHERBB-OTHERBB";
const THIRD = "THIRDCC-THIRDCC-THIRDCC-THIRDCC-THIRDCC-THIRDCC-THIRDCC-THIRDCC";
type Detail = { label: string; value: string };
/** The stand-in daemon's state file, as far as this test changes it. */
type FakeState = {
	pendingDevices: Record<string, { name: string; time: string }>;
	pendingFolders: Record<string, { offeredBy: Record<string, { label: string; time: string }> }>;
	folderErrors: Record<string, string>;
	config: { folders: Record<string, unknown>[]; devices: Record<string, unknown>[] };
};

it(
	"reviews device, folder and restore changes in full and applies each once to an unchanged target",
	{
		timeout: 240_000,
	},
	async (t) => {
		const dir = await mkdtemp(join(tmpdir(), "st-flow-"));
		const bin = join(dir, "bin");
		const root = join(dir, "root");
		await mkdir(bin, { recursive: true });
		await copyFile(new URL("./fixtures/fake-syncthing.mjs", import.meta.url), join(bin, "syncthing.mjs"));
		await chmod(join(bin, "syncthing.mjs"), 0o755);
		const previous = { bin: process.env.PI_SYNCTHING_BIN, root: process.env.PI_SYNCTHING_ROOT };
		process.env.PI_SYNCTHING_BIN = join(bin, "syncthing.mjs");
		process.env.PI_SYNCTHING_ROOT = root;
		t.after(async () => {
			for (const [key, value] of [
				["PI_SYNCTHING_BIN", previous.bin],
				["PI_SYNCTHING_ROOT", previous.root],
			] as const)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			await rm(dir, { recursive: true, force: true });
		});
		const fake = async (change: (state: FakeState) => void) => {
			const file = join(bin, "state.json");
			const state = JSON.parse(await readFile(file, "utf8"));
			change(state);
			await writeFile(file, JSON.stringify(state));
		};
		const pluginDir = await stagePlugin(join(dir, "source"), "syncthing");
		const server = await testServer({ plugins: [join(dir, "source"), TEST_MODEL_PROVIDER, TEST_PLACES] }, ctx);
		try {
			const harness = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, ctx);
			const second = await testHarness(server, { plugins: [pluginDir, TEST_PLACES] }, ctx);
			try {
				const by = await owner(server, ctx);
				const as =
					(session: typeof harness.session) =>
					<T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
						server.host.root(fn, ctx, { principal: { kind: "worker", session } });
				const agent = as(harness.session);
				const other = as(second.session);
				const asOwner = <T>(fn: (c: Ctx<PiRoamPrincipal>) => Promise<T>) =>
					server.host.root(fn, ctx, { principal: by });
				const latest = async (type: string, previousRequest?: string) => {
					for (let i = 0; i < 200; i++) {
						const row = await asOwner(async (c) =>
							(await (await c.get(RequestInbox, {})).actionablePage({ limit: 50 }, c)).rows.find(
								(r) => r.type === type && r.request !== previousRequest,
							),
						);
						if (row) return row.request;
						await delay(25);
					}
					assert.fail(`No ${type} review`);
				};
				const detailsOf = (request: string) =>
					asOwner(async (c) => {
						const read = await (await c.get(Request, { request: request as never })).read!({}, c);
						return (read.input as unknown as { details: Detail[] }).details;
					});
				const allow = (request: string) =>
					asOwner(async (c) =>
						(await c.get(Request, { request: request as never })).answer!({ answer: { allow: true } }, c),
					);
				const settled = async (operation: string, session = agent) =>
					(await session(async (c) => (await c.get(SyncAgents, {})).operation({ operation, wait: 20 }, c))).status;
				const config = () => asOwner(async (c) => (await c.get(SyncService, {})).status({}, c));
				const grant = async (scope: "inspect" | "operate") => {
					const { operation } = await agent(async (c) =>
						(await c.get(SyncAgents, {})).requestAccess({ scope, hours: 1, why: "Tidy the shares" }, c),
					);
					await allow(await latest(AccessReview.name));
					assert.equal(await settled(operation), "applied");
				};

				// Wait for the stand-in daemon, then grant operate access.
				for (let i = 0; i < 200; i++) {
					try {
						await config();
						break;
					} catch {
						await delay(50);
					}
				}
				await grant("operate");

				// Accept a pairing request: the review shows the full ID; pairing grants no folders.
				await fake((s) => {
					s.pendingDevices[PEER] = { name: "Studio", time: "2026-12-29T10:00:00Z" };
					s.pendingDevices[OTHER] = { name: "Laptop", time: "2026-12-29T10:00:00Z" };
				});
				const accept = await agent(async (c) =>
					(await c.get(SyncAgents, {})).device({ change: { action: "accept", id: PEER, name: "Studio" } }, c),
				);
				let request = await latest(ChangeReview.name);
				const pairing = await detailsOf(request);
				assert.ok(pairing.some((d) => d.label === "Device ID" && d.value.includes(PEER)));
				assert.ok(pairing.some((d) => d.value === "Pairing shares no folders."));
				await allow(request);
				assert.equal(await settled(accept.operation!), "applied");
				const acceptOther = await agent(async (c) =>
					(await c.get(SyncAgents, {})).device({ change: { action: "accept", id: OTHER, name: "Laptop" } }, c),
				);
				request = await latest(ChangeReview.name, request);
				await allow(request);
				assert.equal(await settled(acceptOther.operation!), "applied");
				assert.deepEqual((await config()).peers.map((p) => p.peer.id).sort(), [OTHER, PEER].sort());

				// Share a directory with one entry; the review shows it in full. The destination changes
				// before approval, so the change goes stale rather than merge unreviewed files.
				await mkdir(join(root, "Photos"), { recursive: true });
				await writeFile(join(root, "Photos", "one.jpg"), "1");
				const folder = {
					id: "photos",
					label: "Photos",
					path: "Photos",
					peers: [PEER],
					direction: "sendonly" as const,
					policy: "trashcan" as const,
					days: 30,
					keep: 5,
				};
				const share = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder({ change: { action: "share", folder } }, c),
				);
				const shareRequest = await latest(ChangeReview.name, request);
				const shareDetails = await detailsOf(shareRequest);
				assert.ok(shareDetails.some((d) => d.label === "Directory on this Pi" && d.value === join(root, "Photos")));
				assert.ok(shareDetails.some((d) => d.label === "Existing entries" && d.value.startsWith("1.")));
				assert.ok(shareDetails.some((d) => d.label === "Shared with" && d.value.includes(PEER)));
				await writeFile(join(root, "Photos", "two.jpg"), "2");
				await allow(shareRequest);
				assert.equal(await settled(share.operation!), "stale");
				assert.equal((await config()).folders.length, 0);
				const again = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder({ change: { action: "share", folder } }, c),
				);
				request = await latest(ChangeReview.name, shareRequest);
				await allow(request);
				assert.equal(await settled(again.operation!), "applied");

				// A relabel applies at once; adding a recipient needs review, decided against the record
				// the writer is about to change.
				const relabel = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder(
						{ change: { action: "edit", folder: { ...folder, label: "Pictures" } } },
						c,
					),
				);
				assert.equal(relabel.applied, true);
				const widen = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder(
						{ change: { action: "edit", folder: { ...folder, label: "Pictures", peers: [PEER, OTHER] } } },
						c,
					),
				);
				assert.equal(widen.applied, false);
				const widenRequest = await latest(ChangeReview.name, request);
				assert.ok(
					(await detailsOf(widenRequest)).some(
						(d) => d.label === "Starts sharing with" && d.value.includes(OTHER),
					),
				);
				// An unrelated owner change does not stale the review.
				const before = await config();
				await asOwner(async (c) =>
					(await c.get(SyncService, {})).apply(
						{
							revision: before.revision,
							change: { kind: "settings", settings: { ...before.settings, name: "Renamed" } },
						},
						c,
					),
				);
				await allow(widenRequest);
				assert.equal(await settled(widen.operation!), "applied");
				assert.deepEqual((await config()).folders[0]?.folder.peers.sort(), [OTHER, PEER].sort());

				// Removing a device lists every share it ends; if those shares change, the review stales.
				const remove = await agent(async (c) =>
					(await c.get(SyncAgents, {})).device({ change: { action: "remove", id: OTHER } }, c),
				);
				const removeRequest = await latest(ChangeReview.name, widenRequest);
				assert.ok(
					(await detailsOf(removeRequest)).some((d) => d.label === "Stops sharing" && d.value.includes("photos")),
				);
				await fake((s) => {
					s.config.folders.push({ ...s.config.folders[0], id: "docs", path: join(root, "Docs") });
				});
				await allow(removeRequest);
				assert.equal(await settled(remove.operation!), "stale");

				// Accepting an offer for a folder this Pi already syncs, from a newly offering peer, shows
				// the destination with its entries and every recipient it adds or removes.
				await fake((s) => {
					s.config.devices.push({
						deviceID: THIRD,
						name: "Tablet",
						addresses: ["dynamic"],
						paused: false,
						autoAcceptFolders: false,
						introducer: false,
					});
					s.pendingFolders = {
						photos: { offeredBy: { [THIRD]: { label: "Photos", time: "2026-12-29T10:00:00Z" } } },
					};
				});
				const narrowed = { ...folder, label: "Pictures", peers: [OTHER, THIRD] };
				const narrow = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder({ change: { action: "accept", from: THIRD, folder: narrowed } }, c),
				);
				const narrowRequest = await latest(ChangeReview.name, removeRequest);
				const narrowDetails = await detailsOf(narrowRequest);
				assert.ok(narrowDetails.some((d) => d.label === "Stops sharing with" && d.value.includes(PEER)));
				assert.ok(narrowDetails.some((d) => d.label === "Starts sharing with" && d.value.includes(THIRD)));
				assert.ok(
					narrowDetails.some((d) => d.label === "Directory on this Pi" && d.value === join(root, "Photos")),
				);
				assert.ok(narrowDetails.some((d) => d.label === "Existing entries" && d.value.startsWith("2.")));
				// The offer is withdrawn before approval: nothing changes.
				await fake((s) => {
					s.pendingFolders = {};
				});
				await allow(narrowRequest);
				assert.equal(await settled(narrow.operation!), "stale");
				assert.deepEqual((await config()).folders[0]?.folder.peers.sort(), [OTHER, PEER].sort());
				// Offered again and approved: applied once, as reviewed.
				await fake((s) => {
					s.pendingFolders = {
						photos: { offeredBy: { [THIRD]: { label: "Photos", time: "2026-12-29T11:00:00Z" } } },
					};
				});
				const accepted = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder({ change: { action: "accept", from: THIRD, folder: narrowed } }, c),
				);
				const acceptedRequest = await latest(ChangeReview.name, narrowRequest);
				await allow(acceptedRequest);
				assert.equal(await settled(accepted.operation!), "applied");
				assert.deepEqual((await config()).folders[0]?.folder.peers.sort(), [OTHER, THIRD].sort());

				// A restart is applied only once a new process is ready.
				const restart = await agent(async (c) => (await c.get(SyncAgents, {})).control({ action: "restart" }, c));
				const restartRequest = await latest(ChangeReview.name, acceptedRequest);
				await allow(restartRequest);
				assert.equal(await settled(restart.operation!), "applied");
				assert.equal((await asOwner(async (c) => (await c.get(SyncOwner, {})).daemon({}, c))).phase, "running");

				// A grant replaced while a change waits invalidates that change.
				const pause = await agent(async (c) =>
					(await c.get(SyncAgents, {})).folder({ change: { action: "remove", id: "docs" } }, c),
				);
				const pauseRequest = await latest(ChangeReview.name, restartRequest);
				await grant("operate");
				await allow(pauseRequest);
				assert.equal(await settled(pause.operation!), "refused");

				// Another session sees neither this session's operations nor any Syncthing data.
				await assert.rejects(
					other(async (c) => (await c.get(SyncAgents, {})).operation({ operation: pause.operation!, wait: 0 }, c)),
					/Unknown operation/,
				);
				await assert.rejects(
					other(async (c) => (await c.get(SyncAgents, {})).overview({}, c)),
					/no Syncthing access/,
				);

				// Folder errors reach agents as a class, never Syncthing's text.
				await fake((s) => {
					s.folderErrors.photos = `open ${root}/Photos/secret: permission denied`;
				});
				const overview = await agent(async (c) => (await c.get(SyncAgents, {})).overview({}, c));
				assert.equal(overview.folders.find((f) => f.folder.id === "photos")?.error, "permission");

				// Restore a retained copy to a new file; the review shows both paths in full.
				await mkdir(join(root, "Photos", ".stversions"), { recursive: true });
				await writeFile(join(root, "Photos", ".stversions", "one~20261229-101500.jpg"), "earlier");
				const { versions } = await agent(async (c) =>
					(await c.get(SyncAgents, {})).versions({ folder: "photos" }, c),
				);
				assert.deepEqual(
					versions.map((v) => v.original),
					["one.jpg"],
				);
				const restore = await agent(async (c) =>
					(await c.get(SyncAgents, {})).restore({ folder: "photos", version: versions[0]!.version }, c),
				);
				const restoreRequest = await latest(ChangeReview.name, pauseRequest);
				const restoreDetails = await detailsOf(restoreRequest);
				const target = join(root, "Photos", "one.restored-20261229-101500.jpg");
				assert.ok(restoreDetails.some((d) => d.label === "New file" && d.value === target));
				await allow(restoreRequest);
				assert.equal(await settled(restore.operation!), "applied");
				assert.equal(await readFile(target, "utf8"), "earlier");
				assert.equal(await readFile(join(root, "Photos", "one.jpg"), "utf8"), "1");

				// The owner's list records direct agent changes too.
				const history = (await asOwner(async (c) => (await c.get(SyncOwner, {})).operations({}, c))).operations;
				assert.ok(history.some((op) => op.summary === "Edit a folder" && op.status === "applied"));
			} finally {
				await second.close(ctx);
				await harness.close(ctx);
			}
		} finally {
			await server.close(ctx);
		}
	},
);
