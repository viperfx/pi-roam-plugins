// The plugin on the page: the Projects section of the coding app's sidebar and its rows' "Remove from Projects" and "Add to Projects", the
// project panel of a session's area, what opens that panel the first time a project shows, and the threads' lines in the
// conversation.

import { contribute, defineFacet, MyMarks, Translations } from "@earendil-works/pi-roam/v1";
import { thingPage, ViewAgendaIcon } from "@earendil-works/pi-roam/v1/web";
import { CodingRailActions, CodingRailSections } from "@earendil-works/pi-roam/v1/web/coding";
import { composerPart, entryRenderer, SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { ChangesEntry, HeardEntry, Listed, ProjectKind } from "./contract.ts";
import { ThreadsPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { projectsPlugin } from "./plugin.ts";
import { TakeAsked } from "./src/chat/ask-pi.tsx";
import { isKnownProject } from "./src/chat/known-projects.ts";
import { Starters } from "./src/chat/starters.tsx";
import { threadLines } from "./src/chat/thread-lines.tsx";
import { OpenThreads } from "./src/panel/open-threads.tsx";
import { ProjectMake } from "./src/panel/project-make.tsx";
import { ThreadsPaneView, threadsRoute } from "./src/panel/threads-pane.tsx";
import { ProjectsSection } from "./src/rail.tsx";
import { listedChange } from "./src/shared/project-hold.ts";

export default defineFacet((host, self) => {
	thingPage(self, ProjectKind, {
		title: messages.message("kindTitle"),
		icon: ViewAgendaIcon,
		configuration: true,
		views: [],
		make: { component: ProjectMake },
	});
	self.contribute(CodingRailSections, [
		{ slot: "body", part: projectsPlugin.id("projects"), order: 20, component: ProjectsSection },
	]);
	// The menu items write the reader's mark, so they are contributed by an object that holds their marks.
	contribute(host, projectsPlugin.id("rail-actions"), (own) => {
		const marks = own.get(MyMarks, {});
		own.contribute(CodingRailActions, [
			{
				id: projectsPlugin.id("remove"),
				title: messages.message("removeFromProjects"),
				order: 75,
				appliesTo: (row) =>
					row.kind === "workspace" && row.presence.kind === "present" && row.presence.marks[Listed.name] === true,
				run: async (row, context) => {
					await marks.set(listedChange(row.workspace, false), context);
				},
			},
			{
				id: projectsPlugin.id("add"),
				title: messages.message("addToProjects"),
				order: 75,
				// Only a session that is a project: any other becomes one in the panel. What it holds never left it.
				appliesTo: (row) =>
					row.kind === "workspace" &&
					row.presence.kind === "present" &&
					row.presence.marks[Listed.name] !== true &&
					isKnownProject(row.workspace),
				run: async (row, context) => {
					await marks.set(listedChange(row.workspace, true), context);
				},
			},
		]);
		return {};
	});
	self.contribute(SessionParts, [
		sidePart({
			token: ThreadsPane,
			title: messages.message("projectPane"),
			icon: ViewAgendaIcon,
			component: ThreadsPaneView,
			route: threadsRoute,
		}),
	]);
	composerPart(self, { slot: "below", part: projectsPlugin.id("open-threads"), component: OpenThreads });
	composerPart(self, { slot: "below", part: projectsPlugin.id("starters"), component: Starters });
	composerPart(self, { slot: "below", part: projectsPlugin.id("take-asked"), component: TakeAsked });
	threadLines(host, self);
	entryRenderer(self, HeardEntry, () => null);
	entryRenderer(self, ChangesEntry, () => null);
	self.contribute(Translations, messages.translations);
});
