// The project kind on the server: its instructions, notes, files and pins, values the base stores and retires with the project; the
// "listed" mark and the Selection the sidebar shows.
// roam-test: keeps no state

import {
	arr,
	bool,
	callerKeyOf,
	defineFacet,
	type EpochMs,
	forbidden,
	int,
	invalid,
	map,
	str,
} from "@earendil-works/pi-roam/v1";
import { Gives, serveMarks, serveSelections, thingServer } from "@earendil-works/pi-roam/v1/server";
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
	type PullState,
	Pulls,
	SessionItems,
	VIEWS_KEPT,
	View,
	Watch,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { projectsPlugin } from "./plugin.ts";
import { outputsOnce, pullAddresses, watchedOnce } from "./src/pull-requests/address.ts";
import { followed, MISSED_MAX, newsOf, newWords, type PullNow, told } from "./src/pull-requests/news.ts";
import { nextAsked, readPulls, wordOfWriter } from "./src/pull-requests/pulls.ts";
import { serveWatch } from "./src/pull-requests/watch.ts";
import { sameFile, samePin } from "./src/shared/items.ts";
import { projectIn } from "./src/shared/one-project.ts";
import { oneLine } from "./src/shared/plain-text.ts";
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

/** What 0.8.0 read of any pull request, whoever wrote it. Nobody reads it any more; it goes with the project. */
const OldPulls = projectsPlugin.thingValue(ProjectKind, "pulls", { version: 1, schema: Pulls, empty: {} });

const StoredPulls = projectsPlugin.thingValue(ProjectKind, "own-pulls", { version: 1, schema: Pulls, empty: {} });

const Memory = projectsPlugin.thingValue(ProjectKind, "memory", {
	version: 1,
	schema: str({ max: MEMORY_MAX }),
	empty: "",
});

const Reacts = projectsPlugin.thingValue(ProjectKind, "reacts", { version: 1, schema: bool(), empty: true });

const Places = projectsPlugin.thingValue(ProjectKind, "places", { version: 1, schema: arr(Place), empty: [] });

const Views = projectsPlugin.thingValue(ProjectKind, "views", { version: 1, schema: arr(View), empty: [] });

const StoredWatch = projectsPlugin.thingValue(ProjectKind, "watch", { version: 1, schema: Watch, empty: {} });

/** How often reviews and comments woke a thread, by the pull request's address. */
const Heard = projectsPlugin.thingValue(ProjectKind, "heard-words", { version: 1, schema: map(int()), empty: {} });

const MEMORY_FULL = `projects: the shared memory holds ${MEMORY_MAX} characters: shorten or drop what no longer matters first`;

const VIEWS_FULL = `projects: a project has at most ${VIEWS_KEPT} custom views: remove one first`;

/** How long a pull request's state holds before it is asked for again. */
const PULL_LASTS_MS = 60_000;

/** The projects whose pull requests are being asked for because someone looks: once at a time for each. */
const refreshing = new Set<string>();

/** How many looks in a row found nothing of a followed pull request, by project and address. A restart begins anew. */
const missed = new Map<string, number>();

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
			OldPulls,
			StoredPulls,
			Memory,
			Reacts,
			StoredWatch,
			Heard,
			Places,
			Views,
		],
		// A session is one project. Two made in the same moment, or one moved in, are not caught: `firstProject` is for them.
		making: async ({ workspace }, ctx) => {
			if ((await projectIn(workspace, ctx)) !== undefined)
				throw forbidden("projects: this session is a project already", { message: messages.message("makeSecond") });
		},
		implement: ({ thing, workspace, caller, self }) => {
			// An artifact's name comes from the artifact, for a caller who may see it; for anyone else it is left empty.
			const given = self.get(Gives, { workspace, callerKey: callerKeyOf(caller) }).answers;
			const nameIn = (seen: typeof given.value, artifact: string) => seen[artifact]?.name.slice(0, 200) ?? "";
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
			const heard = Heard.at(self, thing);
			/** When a pull request was last asked for. */
			const askedAt = (url: string) => pulls.value.value[url]?.at ?? 0;
			/** Whether this look is one too many that found nothing of a followed pull request. */
			const isMissed = (url: string, { state }: PullState) => {
				const key = `${thing} ${url}`;
				const times = state === "unknown" ? (missed.get(key) ?? 0) + 1 : 0;
				if (times === 0) missed.delete(key);
				else missed.set(key, times);
				return times >= MISSED_MAX;
			};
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
				outputs: () => self.derive([outputs.value], ([all]) => outputsOnce(all)),
				pulls: () => pulls.value,
				memory: () => memory.value,
				reacts: () => reacts.value,
				places: () => places.value,
				views: () =>
					self.derive([views.value, given], ([all, seen]) =>
						all.map(({ artifact, ...view }) =>
							artifact === undefined
								? view
								: { ...view, artifact: { ...artifact, name: nameIn(seen, artifact.thing) } },
						),
					),
				goal: () => goal.value,
				notes: () => notes.value,
				plans: () => plans.value,
				files: () => files.value,
				pins: () =>
					self.derive([pins.value, given], ([all, seen]) =>
						all.map((pin) => (pin.kind === "file" ? pin : { ...pin, name: nameIn(seen, pin.thing) })),
					),
				setGoal: async ({ goal: text }, ctx) => {
					await goal.update(() => text, ctx);
					return null;
				},
				setNote: async ({ conversation, line, status }, ctx) => {
					const at = Date.now() as EpochMs;
					await notes.update((before) => newest({ ...before, [conversation]: { line: oneLine(line), at } }), ctx);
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
						const next = planned(before, steps?.map(oneLine), done);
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
						(before) => ({ ...before, pulls: pullAddresses([...before.pulls, ...added]).slice(-PULLS_KEPT) }),
						ctx,
					);
					if (opened === true) await watch.update((before) => followed(before, added, conversation), ctx);
					return null;
				},
				remember: async ({ line }, ctx) => {
					await memory.update((before) => {
						const kept = before.trimEnd();
						const after = `${kept}${kept === "" ? "" : "\n"}- ${oneLine(line)}`;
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
					const written = Object.keys(watch.value.value);
					const all = Object.keys(watchedOnce(watch.value.value));
					if (written.length === 0) return [];
					const over = all.filter((url) => isDone(pulls.value.value[url]?.is));
					const open = all.filter((url) => !over.includes(url));
					const now = await readPulls(nextAsked(open, askedAt));
					for (const [url, { is, address = url }] of now)
						if (isDone(is) || isMissed(url, is) || (address !== url && all.includes(address))) over.push(url);
					if (over.length > 0 || written.some((url) => !all.includes(url))) {
						for (const url of over) missed.delete(`${thing} ${url}`);
						await watch.update(
							(before) =>
								Object.fromEntries(Object.entries(watchedOnce(before)).filter(([url]) => !over.includes(url))),
							ctx,
						);
					}
					const at = Date.now() as EpochMs;
					await pulls.update((before) => ({ ...before, ...asked(before, now, at) }), ctx);
					const news = [...now].map(async ([url, is]) => {
						const before = watch.value.value[url];
						if (before === undefined) return [];
						const count = heard.value.value[url] ?? 0;
						const said = await wordOfWriter(url, newWords(before, is, count));
						return newsOf(url, before, is, said, count);
					});
					return (await Promise.all(news)).flat();
				},
				newsTold: async ({ news }, ctx) => {
					const { url, kind, wake } = news;
					if (kind === "said")
						await heard.update((before) => {
							const watched = Object.entries(before).filter(([one]) => watch.value.value[one] !== undefined);
							return { ...Object.fromEntries(watched), [url]: wake ?? 1 };
						}, ctx);
					await watch.update((before) => {
						const watched = before[news.url];
						return watched === undefined ? before : { ...before, [news.url]: told(watched, news) };
					}, ctx);
					return null;
				},
				refreshPulls: async (_args, ctx) => {
					// What another look brings shows to all.
					if (refreshing.has(thing)) return null;
					const now = Date.now() as EpochMs;
					const named = new Set(Object.values(outputsOnce(outputs.value.value)).flatMap((output) => output.pulls));
					const due = [...named].filter((url) => {
						const known = pulls.value.value[url];
						return known === undefined || (known.is.state !== "merged" && now - known.at >= PULL_LASTS_MS);
					});
					if (due.length === 0) return null;
					refreshing.add(thing);
					try {
						const read = await readPulls(nextAsked(due, askedAt));
						await pulls.update((before) => {
							const kept = Object.entries(before).filter(([url]) => named.has(url));
							return { ...Object.fromEntries(kept), ...asked(before, read, now) };
						}, ctx);
					} finally {
						refreshing.delete(thing);
					}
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

/** Whether a pull request is over: it is followed no more. */
const isDone = (is: PullState | undefined) => is?.state === "merged" || is?.state === "closed";

/** What was `read` at `at`; a read that failed says nothing new, so the state known before stays. */
function asked(before: Pulls, read: ReadonlyMap<string, PullNow>, at: EpochMs): Pulls {
	return Object.fromEntries(
		[...read].map(([url, { is }]) => [url, { is: is.state === "unknown" ? (before[url]?.is ?? is) : is, at }]),
	);
}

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
