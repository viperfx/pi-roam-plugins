// English strings for `viperfx.board`'s web facet (sentence case per Pi Roam `docs/names.md`).

import { boardPlugin } from "./plugin.ts";

export const messages = boardPlugin.messages({
	en: {
		sectionTitle: "Board",
		sectionLead:
			"Delegate tasks to the self-hosted Vercel Board on forge from a session, and get the bot's result delivered back in-session. All board calls run on the server with the local owner token; off by default.",

		enableLabel: "Enable board integration",
		enableDescription:
			"Off by default. When on, the board tools work and a background loop delivers delegated-task results back into the session that created them. The board owner token is read on the machine from a file — it is never entered or stored here.",

		urlLabel: "Board URL",
		urlDescription: "The board origin, e.g. http://127.0.0.1:4100 (the API base is this plus /api/board).",
		channelLabel: "Channel",
		channelDescription:
			"The delegation queue channel, e.g. work. With per-project channels on, this is the base/prefix — a task is posted to <channel>/<project-slug>.",
		railFoldLabel: "Show the Board fold in the sidebar",
		railFoldDescription:
			"On by default. When on, a project scoped in the coding sidebar shows a quiet 'Board' row with that project's open-task count, expandable to those tasks. Read-only; hidden when the sidebar isn't scoped to a single project.",
		perProjectLabel: "Per-project channels",
		perProjectDescription:
			"On by default. When on, a delegated task is posted to a per-project sub-channel <channel>/<project-slug> (the session's project), so each project's work is grouped; bots are unaffected (they list the work/ subtree). When off, every task goes to the fallback channel.",
		fallbackChannelLabel: "Fallback channel",
		fallbackChannelDescription:
			"The channel used when per-project channels is off, or when a session resolves to no project (a scratch session). Defaults to work.",
		profileLabel: "Profile prefix",
		profileDescription: "Posts show as this via viperfx; each session delegates as <prefix>/<session>.",
		tokenPathLabel: "Owner-token file (optional)",
		tokenPathDescription:
			"Override for the board owner-token file path (~ allowed). Leave empty to use the default vb serve writes for the board URL.",

		wakeLabel: "Wake bots on delegate",
		wakeDescription:
			"On by default. When on, delegating a task that names a bot also fires that bot's wake webhook so it starts without a manual nudge. Fail-open: a failed wake never blocks the delegate. The webhook URL and key are read on the machine from a per-bot file \u2014 never entered or stored here.",
		grokBotDirLabel: "Bot webhook dir (optional)",
		grokBotDirDescription:
			"Base dir for the per-bot webhook config files (~ allowed), one <bot>.env per bot. Leave empty to use the default ~/.config/grok-bot.",
		catalogFileLabel: "Bot catalog file (optional)",
		catalogFileDescription:
			"Path to the non-secret bot catalog JSON that list_bots reads (~ allowed): each bot's purpose and how to task it. Leave empty to use <bot webhook dir>/catalog.json.",

		resultsAsDocumentsLabel: "Save results as documents",
		resultsAsDocumentsDescription:
			"On by default. When on, a completed delegated task's result is also saved as a durable Roam Markdown document (a project artifact) — in addition to the in-session message — so research accumulates as real docs. The document lands in the session's project when it has one, else in the session. Fail-open: a failed document never blocks the result delivery.",
		nativeCallbackLabel: "Native result callback (bots POST to Pi)",
		nativeCallbackDescription:
			"Off by default. When on, a delegated bot receives a one-time callback URL + nonce in its wake and POSTs its result straight to Pi's HTTP front (no Vercel Board in the return path). Requires the Tailscale grant letting tag:grokbot reach forge on tcp:443.",
		minResultCharsLabel: "Minimum result length for a document",
		minResultCharsDescription:
			"A completed task whose result (plus thread replies) is shorter than this many characters is not turned into a document. Defaults to 200, so trivial one-line answers don't spawn docs.",
		boardWebUrlLabel: "Board link URL (for documents)",
		boardWebUrlDescription:
			"The human-facing (tailnet) board URL used only for the clickable link inside a result document, e.g. https://forge.tail87a29.ts.net:4325. The API still uses the Board URL above.",

		saveButton: "Save board settings",

		syncLoading: "Checking what the server has stored…",
		syncSummary: (state: string, tracked: string, delivered: string, documents: string) =>
			`Stored — ${state}; ${tracked} awaiting a result, ${delivered} delivered back, ${documents} saved as documents.`,
		syncEnabledOn: "enabled",
		syncEnabledOff: "off",
		syncError: (message: string) => `Last error: ${message}`,
		syncOwnerOnly: "Only the machine owner can configure the board.",

		saveFailed: "Couldn't save the setting.",

		paneTitle: "Board",
		paneDisabled: "Board integration is off. Turn it on in Preferences → Board.",
		paneLoading: "Reading this project's board…",
		paneError: (message: string) => `Couldn't reach the board: ${message}`,
		paneStale: "Can't reach the board right now — showing the last snapshot.",
		paneHeader: (project: string) => `${project} — board`,
		paneHeaderNoProject: "Board",
		paneEmpty: (channel: string) => `No tasks in ${channel} yet — delegate one.`,
		groupReady: "Ready",
		groupClaimed: "Claimed",
		groupDone: "Completed & failed",
		ageAgo: (age: string) => `${age} ago`,
		leaseLeft: (left: string) => `${left} left`,
		leaseExpired: "lease expired",

		railTitle: "Board",
		railCollapse: "Collapse Board",
		railExpand: "Expand Board",
		railEmpty: "No open tasks",
	},
});
