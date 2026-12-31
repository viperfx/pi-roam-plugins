// A project on a session's worker: while the session holds one, its agents get the prompt of their role (the main
// conversation orchestrates, every other one is a thread) and the tool that sets a thread's note, the orchestrator is
// refused calls that wait for a thread (they would hold the person's messages back), and it hears of each finished run of
// a thread (`src/agents/reports.ts`).

import {
	agentTool,
	arr,
	bool,
	type Context,
	contribute,
	defineFacet,
	forbidden,
	int,
	invalid,
	isFullPath,
	Locate,
	NOT_ASKED,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	ThingId,
	union,
	Workspace,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type MachineRow, Machines } from "@earendil-works/pi-roam/v1/environments";
import { FilePath } from "@earendil-works/pi-roam/v1/files";
import { conversationId, conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { SubagentToolsKind } from "@earendil-works/pi-roam/v1/subagents";
import { chord, hook, ToolTask } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	getThingWith,
	type HarnessTool,
	SessionHarness,
	SessionSettings,
	shownText,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	FILES_AT_ONCE,
	NOTE_MAX,
	type Pin,
	type Place,
	type ProjectFile,
	type ProjectId,
	ProjectKind,
	PullUrl,
	STEPS_MAX,
	Steps,
} from "./contract.ts";
import { projectsPlugin } from "./plugin.ts";
import { machineNames } from "./src/agents/machine-names.ts";
import {
	fileWords,
	followsMain,
	locationWords,
	machineNamed,
	notHere,
	notOwn,
	threadNow,
} from "./src/agents/places.ts";
import { type Item, NO_WAITING, projectPrompt, type ToolNames, waitsForThread } from "./src/agents/prompt.ts";
import { threadReports } from "./src/agents/reports.ts";
import { PROJECT_SECTION, toldSection } from "./src/agents/told.ts";
import { BRANCH_PATTERN, makeWorktree, REPO_PATTERN, removeWorktree } from "./src/agents/worktrees.ts";
import { pullAddress } from "./src/pull-requests/address.ts";
import { pullsIn } from "./src/pull-requests/pulls-in.ts";
import { fileKey, pinKey, samePin } from "./src/shared/items.ts";
import { firstProject } from "./src/shared/one-project.ts";
import { quoted } from "./src/shared/plain-text.ts";

const NOTE = agentTool(ProjectKind.name, "note");
const ADD_FILES = agentTool(ProjectKind.name, "add-files");
const SHOW_ARTIFACT = agentTool(ProjectKind.name, "show-artifact");
const REMEMBER = agentTool(ProjectKind.name, "remember");
const EDIT_MEMORY = agentTool(ProjectKind.name, "edit-memory");
const MAKE_WORKTREE = agentTool(ProjectKind.name, "make-worktree");
const REMOVE_WORKTREE = agentTool(ProjectKind.name, "remove-worktree");

/** Pi's own tools that move a thread: the orchestrator's for any, and the one a conversation moves itself with. */
const UPDATE = agentTool(SubagentToolsKind.name, "update");
const CONFIGURE = agentTool(SessionWorkspace.name, "configure");

/** Pi's own tools that take a thing out of its place. */
const TAKES_OUT: readonly string[] = [agentTool(Workspace.name, "remove"), agentTool(Workspace.name, "move")];

const STAYS =
	"projects: agents can't delete or move the project they work in: its instructions, memory and machines are the person's. " +
	"If it should go, ask the person to delete it in this session's settings.";

const BASH = "bash";
const NO_SHELL = "projects: worktrees need Bash, which you don't have here. Ask the person to switch it on.";

/** Whether the conversation of a call has Bash. */
type HasShell = (
	call: Pick<Parameters<NonNullable<HarnessTool["execute"]>>[1], "registry" | "conversationId">,
) => boolean;

/** A location as Pi's tools take it: `null` back to where the main agent works, no machine the one it is on. */
type AskedLocation = { readonly machine?: string } | null | undefined;

const NAMES: ToolNames = {
	spawn: agentTool(SubagentToolsKind.name, "spawn"),
	send: agentTool(SubagentToolsKind.name, "send"),
	stop: agentTool(SubagentToolsKind.name, "stop"),
	ask: agentTool(Workspace.name, "ask"),
	note: NOTE,
	addFiles: ADD_FILES,
	showArtifact: SHOW_ARTIFACT,
	remember: REMEMBER,
	editMemory: EDIT_MEMORY,
	makeWorktree: MAKE_WORKTREE,
	removeWorktree: REMOVE_WORKTREE,
};

export default defineFacet((host) => {
	contribute(host, projectsPlugin.id("project-part"), (self) => {
		const settings = self.registry(SessionSettings);
		const harness = self.registry(SessionHarness);
		const reports = threadReports({ settings, harness });
		const machines = machineNames();
		/** Whether a conversation is the orchestrator's; `undefined` while the session's settings aren't known. */
		const orchestrates = (conversation: Parameters<typeof conversationKey>[0]) => {
			const now = settings.value;
			return now?.known === true ? conversationKey(conversation) === now.main : undefined;
		};
		/** Whether a conversation has Bash now: switched on here, and among its own tools where it was given only some. */
		const hasShell: HasShell = ({ registry, conversationId: asking }) => {
			const now = settings.value;
			const own = now?.known === true ? now.conversations.get(conversationKey(asking))?.tools : undefined;
			return registry.tools().some(({ tool }) => tool.name === BASH) && (own?.includes(BASH) ?? true);
		};
		/** Where a conversation works: its own choice, else the main one's, else the session's. */
		const locationOf = (conversation: Parameters<typeof conversationKey>[0]) => {
			const now = settings.value;
			if (now?.known !== true) return null;
			const own = now.conversations.get(conversationKey(conversation))?.location;
			if (own !== undefined) return own;
			const main = now.conversations.get(now.main)?.location;
			return main === undefined ? now.location : main;
		};
		/** How many threads that aren't resolved work on each machine. */
		const threadsOn = (machine: string) => {
			const now = settings.value;
			if (now?.known !== true) return 0;
			return [...now.conversations].filter(
				([key, { name, archived, location }]) =>
					name !== undefined &&
					archived !== true &&
					(location ?? locationOf(conversationId(key)))?.machine === machine,
			).length;
		};
		/** Where the project itself works: its orchestrator's machine. */
		const ownMachine = () => {
			const now = settings.value;
			return now?.known === true ? locationOf(conversationId(now.main))?.machine : undefined;
		};
		/**
		 * Why no thread may work on machine `asked`, an id or a name; without one, where the project does. Only machines
		 * ticked: the person's, or, before they changed any, the project's own.
		 */
		const whyNot = async (asked: string | undefined, context: Context): Promise<string | undefined> => {
			const places = placesNow();
			if (places.length === 0)
				return asked === undefined ? undefined : notOwn(asked, ownMachine(), await machinesNow(context));
			// Anything but a ticked machine's id may be a name, which only the session's own list of machines settles.
			const known = asked === undefined || places.some((place) => place.machine === asked);
			const machine = known ? (asked ?? ownMachine()) : machineNamed(asked, await machinesNow(context));
			return notHere(machine, places);
		};
		/**
		 * Why conversation `moved` may not move to `to`, as Pi's tools take a location. On its machine it moves freely, also
		 * where that isn't ticked any more: a thread goes on where it runs.
		 */
		const whyNotMove = async (
			moved: ReturnType<typeof conversationId>,
			to: AskedLocation,
			context: Context,
		): Promise<string | undefined> => {
			if (to === undefined || (to !== null && to.machine === undefined)) return undefined;
			const from = locationOf(moved)?.machine;
			const target = to === null ? ownMachine() : machineNamed(to.machine!, await machinesNow(context));
			if (target !== undefined && target === from) return undefined;
			return whyNot(to?.machine, context);
		};
		/** Threads start on, and agents move them to, only the machines ticked. */
		const onlyPlaces = hook(ToolTask, {
			beforeTool: async (call, api, context) => {
				const now = settings.value;
				if (now?.known !== true) return undefined;
				const main = orchestrates(api.conversationId) === true;
				const { location, name, session } = call.arguments as {
					readonly location?: AskedLocation;
					readonly name?: string;
					readonly session?: string;
				};
				let why: string | undefined;
				if (call.name === NAMES.spawn && main) why = await whyNot(location?.machine, context);
				else if (call.name === UPDATE && main) {
					const thread = threadNow(now.conversations, name);
					if (thread !== undefined) why = await whyNotMove(conversationId(thread), location, context);
				} else if (call.name === CONFIGURE && (session === undefined || session === sessionNow())) {
					// A thread moves itself. The orchestrator is no thread, but those without a place of their own follow it.
					if (!main) why = await whyNotMove(api.conversationId, location, context);
					else if (location !== null && [...now.conversations.values()].some(followsMain)) {
						why = await whyNotMove(api.conversationId, location, context);
						if (why !== undefined) why += " Threads without a place of their own would move along with you.";
					}
				}
				return why === undefined ? undefined : { block: why };
			},
		});
		// One hook for the plugin's life: it applies only while the session holds a project.
		const neverWait = hook(ToolTask, {
			beforeTool: async (call, api) =>
				waitsForThread(call.name, call.arguments, NAMES) && orchestrates(api.conversationId) === true
					? { block: NO_WAITING }
					: undefined,
		});
		// The project held last: the hook below is made once, as `neverWait`.
		let held: ProjectId | undefined;
		/** The project stays with its session, whatever its agents may do with other things there. */
		const keepsProject = hook(ToolTask, {
			beforeTool: async (call) =>
				held !== undefined && TAKES_OUT.includes(call.name) && call.arguments.thing === held
					? { block: STAYS }
					: undefined,
		});
		/** A pull request a thread opens with the GitHub CLI is its output, whether or not it says so. */
		const pullsOpened = hook(ToolTask, {
			afterTool: async (call, result, api, context) => {
				const pulls = pullsIn(call.name, call.arguments, result);
				const project = held;
				if (pulls.length > 0 && project !== undefined && orchestrates(api.conversationId) === false) {
					const conversation = conversationKey(api.conversationId);
					await chord(
						async (ctx) =>
							(await getThingWith(ProjectKind, project, "write", ctx)).addPulls(
								{ conversation, pulls, opened: true },
								ctx,
							),
						context,
					);
				}
				return undefined;
			},
		});
		let placesNow: () => readonly Place[] = () => [];
		let sessionNow: () => WorkspaceId | undefined = () => undefined;
		let machinesNow: (context: Context) => Promise<readonly Static<typeof MachineRow>[]> = async () => [];
		thingHarness(self, ProjectKind, (things, { agent, here }) => {
			// The panel's, too: one living above the session, or a second one here, is not this session's.
			const project = firstProject(things.filter(({ depth }) => depth === 0));
			held = project?.thing;
			// A report on its way still arrives once the project is gone.
			if (project === undefined) return { tasks: reports.tasks };
			const read = withTicks(project.ref, "read");
			placesNow = () => read?.places.value ?? [];
			sessionNow = () => here.info.value.workspace;
			machinesNow = (context) =>
				chord(async (ctx) => {
					// A list: followed for one look, then let go.
					const watch = await (await ctx.get(Machines, { workspace: here.info.value.workspace })).machines.watch(
						ctx,
					);
					await watch.stop();
					return watch.value.rows;
				}, context);
			return {
				description:
					"This session's project: the line each thread shows in the person's list, the project's files and shared memory, and worktrees for threads.",
				hooks: [neverWait, onlyPlaces, keepsProject, pullsOpened, ...reports.hooks],
				tasks: reports.tasks,
				effect: async (h, context) => {
					machines.follow(here.info.value.workspace, context);
					await reports.catchUp(h, context);
				},
				ready: machines.ready,
				tools: [
					noteTool(project.thing),
					addFilesTool(project.thing, locationOf),
					showArtifactTool(project.thing, () => here.info.value.workspace),
					...memoryTools(project.thing),
					...worktreeTools(hasShell, async (conversation, folder, context) => {
						const at = locationOf(conversation);
						if (at === null || orchestrates(conversation) !== false) return;
						const configure = withTicks(agent, "configure");
						await configure?.moveLocation(
							{ conversation: conversationKey(conversation), location: { machine: at.machine, folder } },
							context,
						);
					}),
				],
				prompt: [
					{
						key: PROJECT_SECTION,
						render: ({ conversationId: asking, shown }, context) => {
							const main = orchestrates(asking);
							// Not known yet, as while a worker starts: the text stays, never dropped and added again.
							if (main === undefined || read === undefined) return shownText(shown, PROJECT_SECTION);
							const own = locationOf(asking);
							const role = main ? "orchestrator" : "thread";
							const names = machines.now();
							return toldSection(
								harness.value,
								{ conversationId: asking, shown },
								role,
								{
									instructions: read.goal.value,
									memory: read.memory.value,
									places: placesNow().map((place) => ({
										name: place.name,
										at: locationWords(place),
										threads: threadsOn(place.machine),
									})),
									own: own === null ? undefined : locationWords(own),
									vm: placesNow().some(({ machine, vms }) => vms && machine === own?.machine),
									pins: read.pins.value.map((pin) => pinItem(pin, names)),
									files: unpinned(read.files.value, read.pins.value).map((file) => ({
										id: fileKey(file),
										words: fileWords(file, names),
									})),
								},
								(project, mark) => projectPrompt(role, project, NAMES, mark),
								context,
							);
						},
					},
				],
			};
		});
	});
});

/** Sets the calling conversation's line in the project's list, and its steps. */
function noteTool(project: ProjectId) {
	return defineTool({
		name: NOTE,
		description: `Sets the line your thread shows in the person's list of threads: one plain sentence, at most ${NOTE_MAX} characters. \`status\` when your work rests: \`ready\` once there is a result for the person to look at, \`waiting\` while it waits for another thread or something outside; left out, none. \`pull_request\` is the GitHub address of one you opened or work on. The line and status replace those before. \`steps\` is your plan, in order, a few words each; \`done\` how many of them, from the first, are finished. Either stays until given again, so \`{ done: 2 }\` alone is a whole call.`,
		parameters: obj({
			line: opt(str({ min: 1, max: NOTE_MAX })),
			status: opt(oneOf("ready", "waiting")),
			pull_request: opt(PullUrl),
			steps: opt(Steps),
			done: opt(int({ min: 0, max: STEPS_MAX })),
		}),
		structuredOutputSchema: obj({}),
		execute: async ({ line, status, pull_request, steps, done }, api, context) => {
			if (status !== undefined && line === undefined)
				throw invalid("args", "projects: give the `line` that goes with the status");
			if (pull_request !== undefined && pullAddress(pull_request) === undefined)
				throw invalid("args", "projects: that is no pull request's address");
			const conversation = conversationKey(api.conversationId);
			await chord(async (ctx) => {
				const write = await getThingWith(ProjectKind, project, "write", ctx);
				if (steps !== undefined || done !== undefined)
					await write.setPlan(
						{
							conversation,
							...(steps === undefined ? {} : { steps }),
							...(done === undefined ? {} : { done }),
						},
						ctx,
					);
				if (line !== undefined)
					await write.setNote({ conversation, line, ...(status === undefined ? {} : { status }) }, ctx);
				if (pull_request !== undefined) await write.addPulls({ conversation, pulls: [pull_request] }, ctx);
			}, context);
			return answered({});
		},
	});
}

/** A pin as the prompt says it: a file with its machine, or a thing by its name and id. */
function pinItem(pin: Pin, names: ReadonlyMap<string, string>): Item {
	const id = pinKey(pin);
	if (pin.kind === "file") return { id, words: fileWords(pin.file, names) };
	// One without a name is gone, or not these agents' to see: told of once it has one.
	if (pin.name === "") return { id: `${id}:hidden`, words: "" };
	return { id, words: `${quoted(pin.name)} (thing ${pin.thing} in this session)` };
}

/** The files not pinned too: each is said once. */
function unpinned(files: readonly ProjectFile[], pins: readonly Pin[]): readonly ProjectFile[] {
	return files.filter((file) => !pins.some((pin) => samePin(pin, { kind: "file", file })));
}

/** Adds files on the machine the calling conversation works on to the project. */
function addFilesTool(
	project: ProjectId,
	locationOf: (
		conversation: Parameters<typeof conversationKey>[0],
	) => { readonly machine: ProjectFile["machine"] } | null,
) {
	return defineTool({
		name: ADD_FILES,
		description:
			"Adds files or folders to the project, where the person sees and opens them (the Project panel's Threads and Context tabs). `paths` are " +
			"full paths on the machine you work on. The files stay where they are, so keep them: a deleted one shows as missing.",
		parameters: obj({ paths: arr(str({ min: 1 }), { min: 1, max: FILES_AT_ONCE }) }),
		structuredOutputSchema: obj({}),
		execute: async ({ paths }, api, context) => {
			const machine = locationOf(api.conversationId)?.machine;
			if (machine === undefined) throw forbidden("projects: you work on no machine, so there is no file to add");
			const partial = paths.find((path) => !isFullPath(path));
			if (partial !== undefined) throw forbidden(`projects: "${partial}" is not a full path`);
			const files = paths.map((path) => ({ machine, path }));
			const conversation = conversationKey(api.conversationId);
			await chord(
				async (ctx) =>
					(await getThingWith(ProjectKind, project, "write", ctx)).addFiles({ files, conversation }, ctx),
				context,
			);
			return answered({});
		},
	});
}

/** Shows an artifact of the session in a custom view of the panel. */
function showArtifactTool(project: ProjectId, session: () => WorkspaceId) {
	return defineTool({
		name: SHOW_ARTIFACT,
		description:
			"Shows an artifact of this session (a document, a widget or a board, by its id) in a tab of its own in the " +
			"Project panel, a custom view: in the first one still empty, else in a new one. An artifact that has a tab " +
			"already keeps it. For what the person asked to have there, never for everything you make.",
		parameters: obj({ artifact: ThingId }),
		structuredOutputSchema: obj({}),
		execute: async ({ artifact: thing }, _api, context) => {
			await chord(async (ctx) => {
				const { located } = await ctx.get(Locate, { ...NOT_ASKED, workspace: session(), thing });
				const at = located.value;
				if (at.kind !== "ready" || (at.placement !== "here" && at.placement !== "above"))
					throw forbidden(`projects: there is no artifact ${thing} in this session`);
				const artifact = { thing, name: at.row.name.slice(0, 200) };
				await (await getThingWith(ProjectKind, project, "write", ctx)).showArtifact({ artifact }, ctx);
			}, context);
			return answered({});
		},
	});
}

/** The shared memory's tools: a line more, and a correction. */
function memoryTools(project: ProjectId) {
	return [
		defineTool({
			name: REMEMBER,
			description:
				"Adds one line to the project's shared memory, which the orchestrator and every thread read: a decision, a " +
				"requirement, a pitfall. Say it on one line, so that it stands alone.",
			parameters: obj({ line: str({ min: 1, max: 1_000 }) }),
			structuredOutputSchema: obj({}),
			execute: async ({ line }, _api, context) => {
				await chord(
					async (ctx) => (await getThingWith(ProjectKind, project, "write", ctx)).remember({ line }, ctx),
					context,
				);
				return answered({});
			},
		}),
		defineTool({
			name: EDIT_MEMORY,
			description:
				"Corrects the project's shared memory: replaces `old`, which must occur exactly once in it, by `new` (empty: drops it). Leave out the bar your prompt has before each line.",
			parameters: obj({ old: str({ min: 1 }), new: str() }),
			structuredOutputSchema: obj({}),
			execute: async (change, _api, context) => {
				await chord(
					async (ctx) => (await getThingWith(ProjectKind, project, "write", ctx)).editMemory(change, ctx),
					context,
				);
				return answered({});
			},
		}),
	];
}

/**
 * Worktrees on the machine the calling conversation works on; `move` makes a thread work in another folder there. git runs
 * what a repository's settings name, so they are for who has Bash: `hasShell` says whether a conversation does.
 */
const worktreeTools = (
	hasShell: HasShell,
	move: (conversation: Parameters<typeof conversationKey>[0], folder: string, context: Context) => Promise<void>,
) => [
	defineTool({
		name: MAKE_WORKTREE,
		description:
			"Makes a git worktree on the machine you work on: a new branch from the remote's default branch, in a folder of its " +
			"own. A thread works in that folder from its next tool call on. `repo` is a folder in the repository, or its " +
			"GitHub address, which is cloned there once. `fresh: false`: the remote couldn't be reached, so it starts from " +
			"what was last fetched.",
		parameters: obj({
			repo: union([str({ pattern: REPO_PATTERN }), FilePath]),
			branch: str({ min: 1, max: 120, pattern: BRANCH_PATTERN }),
		}),
		structuredOutputSchema: obj({ folder: str(), base: str(), fresh: bool() }),
		execute: async ({ repo, branch }, api, context) => {
			const { env, conversationId: caller } = api;
			if (env === undefined) throw forbidden("projects: you work on no machine");
			if (!hasShell(api)) throw forbidden(NO_SHELL);
			const made = await makeWorktree(env, repo, branch, context);
			await move(caller, made.folder, context);
			return answered(made);
		},
	}),
	defineTool({
		name: REMOVE_WORKTREE,
		description:
			"Removes a worktree made for a thread, once its work is merged or dropped. Refused while it holds uncommitted " +
			"changes, or files git ignores that no install or build makes again; its branch stays. You then work in the repository's own folder.",
		parameters: obj({ folder: str({ min: 1 }) }),
		structuredOutputSchema: obj({}),
		execute: async ({ folder }, api, context) => {
			const { env, conversationId: caller } = api;
			if (env === undefined) throw forbidden("projects: you work on no machine");
			if (!hasShell(api)) throw forbidden(NO_SHELL);
			await move(caller, await removeWorktree(env, folder, context), context);
			return answered({});
		},
	}),
];
