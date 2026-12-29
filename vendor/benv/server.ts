// The project kind on the server: its instructions, notes, files and pins, values the base stores and retires with the project; the
// "listed" mark and the Selection the sidebar shows.
// roam-test: keeps no state

import { arr, bool, defineFacet, type EpochMs, forbidden, invalid, str } from "@earendil-works/pi-roam/v1";
import { serveMarks, serveSelections, thingServer } from "@earendil-works/pi-roam/v1/server";
import {
	FILES_KEPT,
	GOAL_MAX,
	Listed,
	MEMORY_MAX,
	Notes,
	OUTPUTS_KEPT,
	Outputs,
	PINS_KEPT,
	Pin,
	Place,
	Plans,
	ProjectFile,
	ProjectKind,
	ProjectSessions,
	Projects,
	PULLS_KEPT,
	Pulls,
	SessionItems,
	VIEWS_KEPT,
	View,
	Watch,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { projectsPlugin } from "./plugin.ts";
import { newsOf, told } from "./src/pull-requests/news.ts";
import { readPulls } from "./src/pull-requests/pulls.ts";
import { serveWatch } from "./src/pull-requests/watch.ts";
import { sameFile, samePin } from "./src/shared/items.ts";
import { projectIn } from "./src/shared/one-project.ts";
import { planned } from "./src/shared/plan.ts";

/** How many threads' notes a project keeps, the newest: a long project's old ones go. */
const NOTES_KEPT = 200;

const Goal = projectsPlugin.thingValue(ProjectKind, "goal", {
	version: 1,
	schema: str({ max: GOAL_MAX }),
	empty: "",
});

const StoredNotes = projectsPlugin.thingValue(ProjectKind, "notes", { version: 1, schema: Notes, empty: {} });

const StoredPlans = projectsPlugin.thingValue(ProjectKind, "plans", { version: 1, schema: Plans, empty: {} });

const Files = projectsPlugin.thingValue(ProjectKind, "files", { version: 1, schema: arr(ProjectFile), empty: [] });

const Pins = projectsPlugin.thingValue(ProjectKind, "pins", { version: 1, schema: arr(Pin), empty: [] });

const StoredOutputs = projectsPlugin.thingValue(ProjectKind, "outputs", { version: 1, schema: Outputs, empty: {} });

const StoredPulls = projectsPlugin.thingValue(ProjectKind, "pulls", { version: 1, schema: Pulls, empty: {} });

const Memory = projectsPlugin.thingValue(ProjectKind, "memory", {
	version: 1,
	schema: str({ max: MEMORY_MAX }),
	empty: "",
});

const Reacts = projectsPlugin.thingValue(ProjectKind, "reacts", { version: 1, schema: bool(), empty: true });

const Places = projectsPlugin.thingValue(ProjectKind, "places", { version: 1, schema: arr(Place), empty: [] });

const Views = projectsPlugin.thingValue(ProjectKind, "views", { version: 1, schema: arr(View), empty: [] });

const StoredWatch = projectsPlugin.thingValue(ProjectKind, "watch", { version: 1, schema: Watch, empty: {} });

/** How many opened pull requests a project watches, the newest. */
const WATCHED_KEPT = 200;

const MEMORY_FULL = `projects: the shared memory holds ${MEMORY_MAX} characters: shorten or drop what no longer matters first`;

const VIEWS_FULL = `projects: a project has at most ${VIEWS_KEPT} custom views: remove one first`;

/** How long a pull request's state holds before it is asked for again. */
const PULL_LASTS_MS = 60_000;

export default defineFacet((host) => {
	serveMarks(host, [Listed]);
	serveSelections(host, [ProjectSessions, SessionItems, Projects]);
	serveWatch(host);
	thingServer(host, ProjectKind, {
		values: [
			Goal,
			StoredNotes,
			StoredPlans,
			Files,
			Pins,
			StoredOutputs,
			StoredPulls,
			Memory,
			Reacts,
			StoredWatch,
			Places,
			Views,
		],
		// A session is one project. Two made in the same moment, or one moved in, are not caught: `firstProject` is for them.
		making: async ({ workspace }, ctx) => {
			if ((await projectIn(workspace, ctx)) !== undefined)
				throw forbidden("projects: this session is a project already", { message: messages.message("makeSecond") });
		},
		implement: ({ thing, self }) => {
			const goal = Goal.at(self, thing);
			const notes = StoredNotes.at(self, thing);
			const plans = StoredPlans.at(self, thing);
			const files = Files.at(self, thing);
			const pins = Pins.at(self, thing);
			const outputs = StoredOutputs.at(self, thing);
			const pulls = StoredPulls.at(self, thing);
			const memory = Memory.at(self, thing);
			const reacts = Reacts.at(self, thing);
			const places = Places.at(self, thing);
			const views = Views.at(self, thing);
			const watch = StoredWatch.at(self, thing);
			/** Changes one thread's outputs. */
			const change = (
				conversation: string,
				to: (before: Outputs[string]) => Outputs[string],
				ctx: Parameters<typeof outputs.update>[1],
			) =>
				outputs.update((all) => {
					const next = to(all[conversation] ?? { files: [], pulls: [] });
					// The newest thread last, so the oldest go first.
					const { [conversation]: _, ...others } = all;
					return Object.fromEntries([...Object.entries(others), [conversation, next]].slice(-NOTES_KEPT));
				}, ctx);
			return {
				outputs: () => outputs.value,
				pulls: () => pulls.value,
				memory: () => memory.value,
				reacts: () => reacts.value,
				places: () => places.value,
				views: () => views.value,
				goal: () => goal.value,
				notes: () => notes.value,
				plans: () => plans.value,
				files: () => files.value,
				pins: () => pins.value,
				setGoal: async ({ goal: text }, ctx) => {
					await goal.update(() => text, ctx);
					return null;
				},
				setNote: async ({ conversation, line, status }, ctx) => {
					const at = Date.now() as EpochMs;
					await notes.update((before) => newest({ ...before, [conversation]: { line, at } }), ctx);
					await change(
						conversation,
						({ files, pulls }) => ({ files, pulls, ...(status === undefined ? {} : { status }) }),
						ctx,
					);
					return null;
				},
				setPlan: async ({ conversation, steps, done }, ctx) => {
					await plans.update((all) => {
						// The newest thread last, so the oldest go first.
						const { [conversation]: before, ...others } = all;
						const next = planned(before, steps, done);
						if (next === undefined) throw invalid("args", "projects: give `steps` before `done`");
						return Object.fromEntries([...Object.entries(others), [conversation, next]].slice(-NOTES_KEPT));
					}, ctx);
					return null;
				},
				addFiles: async ({ files: added, conversation }, ctx) => {
					await files.update((before) => {
						const kept = before.filter((file) => !added.some((one) => sameFile(file, one)));
						return [...kept, ...added].slice(-FILES_KEPT);
					}, ctx);
					if (conversation !== undefined)
						await change(
							conversation,
							(before) => ({
								...before,
								files: [
									...before.files.filter((file) => !added.some((one) => sameFile(file, one))),
									...added,
								].slice(-OUTPUTS_KEPT),
							}),
							ctx,
						);
					return null;
				},
				addPulls: async ({ conversation, pulls: added, opened }, ctx) => {
					await change(
						conversation,
						(before) => ({ ...before, pulls: [...new Set([...before.pulls, ...added])].slice(-PULLS_KEPT) }),
						ctx,
					);
					if (opened === true)
						await watch.update((before) => {
							const fresh = { conversation, failed: "", conflict: "", said: "", wakes: 0 };
							const all = Object.entries({ ...Object.fromEntries(added.map((url) => [url, fresh])), ...before });
							return Object.fromEntries(all.slice(-WATCHED_KEPT));
						}, ctx);
					return null;
				},
				remember: async ({ line }, ctx) => {
					await memory.update((before) => {
						const kept = before.trimEnd();
						const after = `${kept}${kept === "" ? "" : "\n"}- ${line.trim()}`;
						if (after.length > MEMORY_MAX) throw invalid("args", MEMORY_FULL);
						return after;
					}, ctx);
					return null;
				},
				editMemory: async ({ old, new: text }, ctx) => {
					await memory.update((before) => {
						if (before.split(old).length !== 2)
							throw invalid("args", "projects: `old` must occur exactly once in the memory");
						const after = before.replace(old, () => text);
						if (after.length > MEMORY_MAX) throw invalid("args", MEMORY_FULL);
						return after;
					}, ctx);
					return null;
				},
				setMemory: async ({ memory: text, was }, ctx) => {
					await memory.update((before) => {
						const after = before.startsWith(was) ? text + before.slice(was.length) : undefined;
						if (after === undefined || after.length > MEMORY_MAX)
							throw forbidden("projects: the memory changed meanwhile", {
								message: messages.message("memoryChanged"),
							});
						return after;
					}, ctx);
					return null;
				},
				setPlace: async ({ machine, place }, ctx) => {
					if (place !== undefined && place.machine !== machine)
						throw invalid("args", "projects: a place is of the machine it is set for");
					await places.update((before) => {
						const at = before.findIndex((one) => one.machine === machine);
						if (place === undefined) return before.filter((one) => one.machine !== machine);
						return at === -1 ? [...before, place] : before.with(at, place);
					}, ctx);
					return null;
				},
				setReacts: async ({ reacts: on }, ctx) => {
					await reacts.update(() => on, ctx);
					return null;
				},
				pullNews: async (_args, ctx) => {
					if (!reacts.value.value) return [];
					const open = Object.entries(watch.value.value).filter(([url]) => {
						const state = pulls.value.value[url]?.is.state;
						return state !== "merged" && state !== "closed";
					});
					if (open.length === 0) return [];
					const now = await readPulls(open.map(([url]) => url));
					const at = Date.now() as EpochMs;
					const read = Object.fromEntries([...now].map(([url, { is }]) => [url, { is, at }]));
					await pulls.update((before) => ({ ...before, ...read }), ctx);
					return open.flatMap(([url, before]) => {
						const is = now.get(url);
						return is === undefined ? [] : newsOf(url, before, is);
					});
				},
				newsTold: async ({ news }, ctx) => {
					await watch.update((before) => {
						const watched = before[news.url];
						return watched === undefined ? before : { ...before, [news.url]: told(watched, news) };
					}, ctx);
					return null;
				},
				refreshPulls: async (_args, ctx) => {
					const now = Date.now() as EpochMs;
					const named = new Set(Object.values(outputs.value.value).flatMap((output) => output.pulls));
					const due = [...named].filter((url) => {
						const known = pulls.value.value[url];
						return known === undefined || (known.is.state !== "merged" && now - known.at >= PULL_LASTS_MS);
					});
					if (due.length === 0) return null;
					const read = [...(await readPulls(due))].map(([url, { is }]) => [url, { is, at: now }] as const);
					await pulls.update((before) => {
						const kept = Object.entries(before).filter(([url]) => named.has(url));
						return { ...Object.fromEntries(kept), ...Object.fromEntries(read) };
					}, ctx);
					return null;
				},
				removeFile: async ({ file }, ctx) => {
					await files.update((before) => before.filter((one) => !sameFile(one, file)), ctx);
					await outputs.update(
						(all) =>
							Object.fromEntries(
								Object.entries(all).map(([key, output]) => [
									key,
									{ ...output, files: output.files.filter((one) => !sameFile(one, file)) },
								]),
							),
						ctx,
					);
					await pins.update((before) => before.filter((pin) => !samePin(pin, { kind: "file", file })), ctx);
					return null;
				},
				setPin: async ({ pin, pinned }, ctx) => {
					await pins.update((before) => {
						const others = before.filter((one) => !samePin(one, pin));
						return pinned ? [...others, pin].slice(-PINS_KEPT) : others;
					}, ctx);
					return null;
				},
				addView: async (_args, ctx) => {
					const id = newViewId();
					await views.update((before) => added(before, { id }), ctx);
					return { view: id };
				},
				setView: async ({ view: id, name, artifact }, ctx) => {
					await views.update((before) => {
						const at = before.findIndex((one) => one.id === id);
						if (at === -1) throw invalid("args", "projects: that custom view was removed");
						const { name: hadName, artifact: hadArtifact } = before[at]!;
						const named = name === undefined ? hadName : name.trim();
						const shows = artifact ?? hadArtifact;
						return before.with(at, {
							id,
							...(named === undefined || named === "" ? {} : { name: named }),
							...(shows === undefined ? {} : { artifact: shows }),
						});
					}, ctx);
					return null;
				},
				removeView: async ({ view: id }, ctx) => {
					await views.update((before) => before.filter((one) => one.id !== id), ctx);
					return null;
				},
				showArtifact: async ({ artifact }, ctx) => {
					const id = newViewId();
					await views.update((before) => {
						if (before.some((one) => one.artifact?.thing === artifact.thing)) return before;
						const at = before.findIndex((one) => one.artifact === undefined);
						return at === -1 ? added(before, { id, artifact }) : before.with(at, { ...before[at]!, artifact });
					}, ctx);
					return null;
				},
			};
		},
	});
});

/** A new custom view's id. */
function newViewId(): string {
	return crypto.randomUUID().slice(0, 8);
}

/** `views` and one more, refused when there are `VIEWS_KEPT`. */
function added(views: readonly View[], view: View): View[] {
	if (views.length >= VIEWS_KEPT) throw invalid("args", VIEWS_FULL);
	return [...views, view];
}

/** `notes`, only the newest `NOTES_KEPT`. */
function newest(notes: Notes): Notes {
	const entries = Object.entries(notes);
	if (entries.length <= NOTES_KEPT) return notes;
	return Object.fromEntries(entries.sort(([, a], [, b]) => b.at - a.at).slice(0, NOTES_KEPT));
}
