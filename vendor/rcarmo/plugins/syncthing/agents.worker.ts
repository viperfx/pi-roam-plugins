// Agent tools for the managed Syncthing daemon. Every call goes to the server, which reads
// the session from the worker and checks its grant. Reviews reach the owner's Inbox.

import {
	contribute,
	type FacetHost,
	int,
	obj,
	oneOf,
	opt,
	type PiRoamPrincipal,
	str,
} from "@earendil-works/pi-roam/v1";
import { chord, defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	ChangeResultSchema,
	DaemonStatusSchema,
	DeviceChangeSchema,
	DirectoryListingSchema,
	FolderChangeSchema,
	GrantSchema,
	OperationStatusSchema,
	ScopeSchema,
	SyncAgents,
	VersionsSchema,
} from "./agents-contract.ts";
import { AgentSnapshotSchema } from "./contract.ts";
import { syncthingPlugin } from "./plugin.ts";

const REVIEW_NOTE =
	"Changes that pair, share, accept, remove, reduce retention, restore or interrupt the daemon return an operation and wait for the owner in Inbox; check it with rcarmo__syncthing__operations__status.";

// One namespace per area, so each can be switched off independently.
const extensions = [
	defineExtension({
		name: syncthingPlugin.id("access-extension"),
		namespace: {
			name: "rcarmo__syncthing__access",
			description:
				"Ask the Pi owner for time-limited Syncthing access for this session, and read the current grant.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__access__request",
				description:
					"Ask the Pi owner, through Inbox, to let this session's agents use Syncthing for 1–168 hours. scope inspect reads status, devices, folders, directories and retained versions. scope operate also pauses, resumes, dismisses requests, edits device names and addresses, starts the daemon and proposes reviewed changes. Returns an operation; wait for it with rcarmo__syncthing__operations__status. Explain why in plain words.",
				parameters: obj({ scope: ScopeSchema, hours: int({ min: 1, max: 168 }), why: str({ max: 500 }) }),
				structuredOutputSchema: obj({ operation: str() }),
				replay: "unsafe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).requestAccess(args, c), ctx)),
			}),
			defineTool({
				name: "rcarmo__syncthing__access__status",
				description:
					"Read this session's current Syncthing grant: its scope and when it ends. No grant means no access.",
				parameters: obj({}),
				structuredOutputSchema: obj({ grant: opt(GrantSchema) }),
				replay: "safe",
				execute: async (_args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).access({}, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("operations-extension"),
		namespace: {
			name: "rcarmo__syncthing__operations",
			description: "Follow a Syncthing change that waits for the owner's approval.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__operations__status",
				description:
					"Read an operation this session started: awaiting approval, applying, applied, refused, stale (the target changed; inspect and propose again) or failed. Set wait (up to 50 seconds) to wait for a change of state.",
				parameters: obj({ operation: str({ min: 1, max: 64 }), wait: opt(int({ min: 0, max: 50 })) }),
				structuredOutputSchema: obj({ status: OperationStatusSchema, summary: str(), detail: opt(str()) }),
				replay: "safe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).operation(args, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("daemon-extension"),
		namespace: {
			name: "rcarmo__syncthing__daemon",
			description: "Check, start, stop or restart the Syncthing daemon this plugin manages.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__daemon__status",
				description:
					"Read the managed daemon's state (starting, running, stopped or unavailable) and since when, in epoch milliseconds. Needs inspect access.",
				parameters: obj({}),
				structuredOutputSchema: DaemonStatusSchema,
				replay: "safe",
				execute: async (_args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).daemon({}, c), ctx)),
			}),
			defineTool({
				name: "rcarmo__syncthing__daemon__control",
				description:
					"Start the installed daemon at once, or request a stop or restart. Stop and restart interrupt synchronisation, so they wait for owner approval in Inbox. Identity, configuration and files never change. Needs operate access.",
				parameters: obj({ action: oneOf("start", "stop", "restart") }),
				structuredOutputSchema: ChangeResultSchema,
				replay: "unsafe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).control(args, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("sync-extension"),
		namespace: {
			name: "rcarmo__syncthing__sync",
			description: "Inspect Syncthing devices, folders, requests and progress, and browse the sync root.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__sync__overview",
				description:
					"Read this Pi's device ID, settings, paired devices and connections, pending pairing requests and folder offers, folders with direction, recipients, retention and per-device progress. Paths are relative to root. Needs inspect access.",
				parameters: obj({}),
				structuredOutputSchema: AgentSnapshotSchema,
				replay: "safe",
				execute: async (_args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).overview({}, c), ctx)),
			}),
			defineTool({
				name: "rcarmo__syncthing__sync__directories",
				description:
					"List up to 500 subdirectories of a path relative to the sync root ('' for the root) and its entry count; truncated means more exist. Hidden directories and links are refused. Reads names only, never file contents. Needs inspect access.",
				parameters: obj({ path: str({ max: 4096 }) }),
				structuredOutputSchema: DirectoryListingSchema,
				replay: "safe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).directories(args, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("devices-extension"),
		namespace: {
			name: "rcarmo__syncthing__devices",
			description: "Pair, edit, pause, resume, dismiss or remove Syncthing devices.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__devices__change",
				description: `Change a device. pair (by full ID) and accept (a pending request) need owner approval and share no folders. edit sets the name and optional tcp://host:port address. dismiss ignores a pending request until the device asks again. pause and resume apply at once. remove needs approval, lists the shares it ends and leaves files on disk. Needs operate access. ${REVIEW_NOTE}`,
				parameters: obj({ change: DeviceChangeSchema }),
				structuredOutputSchema: ChangeResultSchema,
				replay: "unsafe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).device(args, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("folders-extension"),
		namespace: {
			name: "rcarmo__syncthing__folders",
			description: "Share, accept, edit, pause, resume, dismiss or stop syncing Syncthing folders.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__folders__change",
				description: `Change a folder. share (a directory under the sync root, path relative to it) and accept (an offer, from the offering device) need owner approval; the review shows the destination's existing entries. Prefer an empty destination and receiveonly for offers. edit with the folder's full settings: relabelling or keeping at least as much retention applies at once; changing recipients or direction, shortening or disabling retention needs approval. dismiss ignores an offer. pause and resume apply at once. remove needs approval and leaves files on disk. Needs operate access. ${REVIEW_NOTE}`,
				parameters: obj({ change: FolderChangeSchema }),
				structuredOutputSchema: ChangeResultSchema,
				replay: "unsafe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).folder(args, c), ctx)),
			}),
		],
	}),
	defineExtension({
		name: syncthingPlugin.id("versions-extension"),
		namespace: {
			name: "rcarmo__syncthing__versions",
			description: "List and restore retained versions of files replaced or deleted by other devices.",
		},
		tools: [
			defineTool({
				name: "rcarmo__syncthing__versions__list",
				description:
					"List retained copies in a folder's .stversions, optionally below one original path. Names, archive time and size only, never contents. At most 500 rows. Needs inspect access.",
				parameters: obj({ folder: str({ min: 1, max: 128 }), under: opt(str({ max: 4096 })) }),
				structuredOutputSchema: VersionsSchema,
				replay: "safe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).versions(args, c), ctx)),
			}),
			defineTool({
				name: "rcarmo__syncthing__versions__restore",
				description:
					"Ask the owner to restore one retained copy (version, from versions__list) to a new file. By default it goes beside the original as name.restored-<time>.ext; set to for another new path relative to the folder. Never replaces an existing file; the new file syncs like any added file, except in a receiveonly folder, where it stays on this Pi. Needs operate access and owner approval.",
				parameters: obj({
					folder: str({ min: 1, max: 128 }),
					version: str({ min: 1, max: 4096 }),
					to: opt(str({ min: 1, max: 4096 })),
				}),
				structuredOutputSchema: ChangeResultSchema,
				replay: "unsafe",
				execute: async (args, _api, ctx) =>
					answered(await chord(async (c) => (await c.get(SyncAgents, {})).restore(args, c), ctx)),
			}),
		],
	}),
];

export function contributeAgentTools(host: FacetHost<PiRoamPrincipal>): void {
	contribute(host, syncthingPlugin.id("agent-tools"), (self) => {
		self.contribute(HarnessPlugins, extensions);
	});
}
