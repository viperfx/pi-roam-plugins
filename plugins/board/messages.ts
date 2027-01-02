// English strings for `viperfx.board`'s web facet (sentence case per Pi Roam `docs/names.md`).

import { boardPlugin } from "./plugin.ts";

export const messages = boardPlugin.messages({
	en: {
		sectionTitle: "Board",
		sectionLead:
			"Delegate tasks to external roster bots from a session, and get the bot's result delivered back in-session. The plugin's own store tracks tasks; the bot is woken over its webhook and POSTs its result straight back to Pi. No external board. Off by default.",

		enableLabel: "Enable board integration",
		enableDescription:
			"Off by default. When on, the board tools work and a delegated bot's result is delivered back into the session that created it when the bot POSTs it to Pi's result route. The bot webhook URL and key are read on the machine — never entered or stored here.",

		callbackBaseUrlLabel: "Callback base URL",
		callbackBaseUrlDescription:
			"The base URL of Pi's HTTP front a bot POSTs its result to: <base>/x/viperfx.board/result/<taskId>. Defaults to https://forge.tail87a29.ts.net. Requires the Tailscale grant letting tag:grokbot reach forge on tcp:443.",
		railFoldLabel: "Show the Board fold in the sidebar",
		railFoldDescription:
			"On by default. When on, a project scoped in the coding sidebar shows a quiet 'Board' row with that project's open-task count, expandable to those tasks. Read-only; hidden when the sidebar isn't scoped to a single project.",
		perProjectLabel: "Per-project channels",
		perProjectDescription:
			"On by default. When on, a delegated task is grouped under a per-project channel <fallback>/<project-slug> (the session's project), so each project's tasks are grouped in the pane. When off, every task is grouped under the fallback channel.",
		fallbackChannelLabel: "Fallback channel",
		fallbackChannelDescription:
			"The base/fallback channel label: the per-project prefix, and the channel used when per-project channels is off or a session resolves to no project. Defaults to work.",

		wakeLabel: "Wake bots on delegate",
		wakeDescription:
			"On by default. When on, delegating a task that names a bot fires that bot's wake webhook with the task and a one-time callback so it starts at once. Fail-open: a failed wake never blocks the delegate. The webhook URL and key are read on the machine from a per-bot file \u2014 never entered or stored here.",
		grokBotDirLabel: "Bot webhook dir (optional)",
		grokBotDirDescription:
			"Base dir for the per-bot webhook config files (~ allowed), one <bot>.env per bot. Leave empty to use the default ~/.config/grok-bot.",
		catalogFileLabel: "Bot catalog file (optional)",
		catalogFileDescription:
			"Path to the non-secret bot catalog JSON that list_bots reads (~ allowed): each bot's purpose and how to task it. Leave empty to use <bot webhook dir>/catalog.json.",

		resultsAsDocumentsLabel: "Save results as documents",
		resultsAsDocumentsDescription:
			"On by default. When on, a completed delegated task's result is also saved as a durable Roam Markdown document (a project artifact) — in addition to the in-session message — so research accumulates as real docs. The document lands in the session's project when it has one, else in the session. Fail-open: a failed document never blocks the result delivery.",
		minResultCharsLabel: "Minimum result length for a document",
		minResultCharsDescription:
			"A completed task whose result is shorter than this many characters is not turned into a document. Defaults to 200, so trivial one-line answers don't spawn docs.",
		staleHoursLabel: "Flag pending tasks stale after (hours)",
		staleHoursDescription:
			"The board is push-only, so a task a bot never answers waits forever. After this many hours a pending task is marked 'No reply' in the pane so you can dismiss it. Defaults to 24. Set to 0 to turn the cue off.",
		taskTimeoutLabel: "Time out pending tasks after (minutes)",
		taskTimeoutDescription:
			"A server watchdog closes out a task a bot never answers: after this many minutes a pending task is marked timed out and a clear 'no result' message is delivered into the session that delegated it, so a waiting caller un-blocks. Defaults to 30 (research bots take minutes). Set to 0 to turn the watchdog off. A late result that still arrives is accepted.",

		saveButton: "Save board settings",

		syncLoading: "Checking what the server has stored…",
		syncSummary: (state: string, tracked: string, delivered: string, documents: string) =>
			`Stored — ${state}; ${tracked} awaiting a result, ${delivered} delivered back, ${documents} saved as documents.`,
		syncEnabledOn: "enabled",
		syncEnabledOff: "off",
		syncOwnerOnly: "Only the machine owner can configure the board.",

		saveFailed: "Couldn't save the setting.",

		paneTitle: "Board",
		paneDisabled: "Board integration is off. Turn it on in Preferences → Board.",
		paneLoading: "Reading this project's board…",
		paneError: (message: string) => `Couldn't read the board: ${message}`,
		paneStale: "Can't read the board right now — showing the last snapshot.",
		paneHeader: (project: string) => project,
		paneHeaderNoProject: "Board",
		paneSubtitle: "Tasks delegated to roster bots",
		paneEmptyTitle: "No delegated tasks yet",
		paneEmptyBody:
			"Ask this session's agent to hand work to a roster bot (for example “delegate this to last30days”). The bot's result is delivered back here and, when it's substantial, saved as a document.",

		// State badges (icon + text, never colour alone).
		statePending: "Pending",
		stateStale: "No reply",
		stateCompleted: "Completed",
		stateFailed: "Failed",

		// Group headings.
		groupPending: "Pending",
		groupCompleted: "Completed",
		groupFailed: "Failed",
		groupCount: (label: string, n: string) => `${label} · ${n}`,

		botUnassigned: "Unassigned",
		mineLabel: "from this session",
		resultLabel: "Result",
		errorLabel: "Error",
		docLink: "Open result doc",
		ageAgo: (age: string) => `${age} ago`,
		staleHint: (hours: string) =>
			`Waiting over ${hours}h with no reply — the bot may never answer. Dismiss it to clear the list.`,

		// Dismiss / clear actions.
		dismissLabel: "Dismiss task",
		clearGroupLabel: "Clear",
		clearGroupTitle: (label: string) => `Clear all ${label.toLowerCase()} tasks`,
		clearConfirm: (n: string) =>
			`Dismiss ${n} task${n === "1" ? "" : "s"} from the board? They stay in history but leave this list.`,
		clearConfirmButton: "Dismiss",
		clearCancelButton: "Keep",
		dismissFailed: "Couldn't dismiss the task.",

		railTitle: "Board",
		railCollapse: "Collapse Board",
		railExpand: "Expand Board",
		railEmpty: "No open tasks",
	},
});
