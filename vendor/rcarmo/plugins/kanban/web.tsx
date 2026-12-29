// Web facet for `rcarmo.kanban`: registers the splittable `Kanban` session side-pane
// (`~side/rcarmo.kanban.pane[/<machine>/<path…>]`) and the `Open kanban board` command.
// Does NOT register a generic `.md` FileViewer so plain Markdown keeps its native Files viewer.

import { contribute, defineFacet, lastName, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import { CheckRow, type Command, command, useCommand, useEvents, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { unprotectedSidePaneIds } from "../../shared/pane-close/protection.ts";
import {
	KANBAN_SWITCHES,
	type KanbanCloseTarget,
	KanbanPaneClose,
	type KanbanSpot,
	KanbanToolsKind,
	messages,
} from "./contract.ts";
import { KanbanPane, kanbanPaneKey, kanbanPaneRoute } from "./contract.web.ts";
import { KanbanIcon } from "./icon.tsx";
import { KanbanSidePane } from "./kanban-view.tsx";
import { kanbanPlugin } from "./plugin.ts";

export { KanbanIcon } from "./icon.tsx";
export { KanbanBoardEditor, KanbanSidePane } from "./kanban-view.tsx";

const CLOSE_READ = [] as const;
const handledByArea = new WeakMap<object, { id: number; at: number }>();

function matchesCloseTarget(piece: readonly string[], target: KanbanCloseTarget): boolean {
	const spot = kanbanPaneRoute.parse(piece)?.value;
	return Boolean(spot && spot.machine === target.machine && spot.path === target.path);
}

export function KanbanPaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(KanbanPaneClose, tabs ? { session } : undefined, CLOSE_READ);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, ({ value, at }) => {
		if (!tabs) return;
		const handled = handledByArea.get(tabs.area);
		if (handled?.id === value.id && handled.at === at) return;
		handledByArea.set(tabs.area, { id: value.id, at });
		const { target } = value;
		const ids = closableSidePaneIds(
			tabs.views,
			KanbanPane.part,
			target === undefined ? undefined : (piece) => matchesCloseTarget(piece, target),
		);
		const clean = unprotectedSidePaneIds(tabs.area, ids, KanbanPane.part, (piece) => {
			const parsed = kanbanPaneRoute.parse(piece);
			return parsed && kanbanPaneKey(parsed.value);
		});
		if (clean.length > 0) tabs.close(clean);
	});
	return null;
}

export const OpenKanbanPaneCommand: Command = {
	id: kanbanPlugin.id("open-pane"),
	title: messages.message("commandOpenPane"),
	icon: KanbanIcon,
};

function KanbanSessionCommands({ open }: SideCommandsProps<KanbanSpot | undefined>) {
	useCommand(OpenKanbanPaneCommand, () => open(undefined));
	return null;
}

const KANBAN_PART: SessionPart = sidePart({
	token: KanbanPane,
	title: messages.message("paneTitle"),
	icon: KanbanIcon,
	component: KanbanSidePane,
	tabName: KanbanPaneCloseWatcher,
	route: kanbanPaneRoute,
	tabs: "each",
	keepMounted: true,
	tabTitle: (spot) => (spot ? lastName(spot.path) || spot.path : undefined),
	opens: "menu",
	commands: KanbanSessionCommands,
});

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);
	contribute(host, kanbanPlugin.id("session-parts"), (partSelf) => {
		partSelf.contribute(SessionParts, [KANBAN_PART]);
	});
	command(self, OpenKanbanPaneCommand);
	switchesPage(self, KanbanToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsKindTitle"),
		icon: KanbanIcon,
		note: messages.message("toolsKindNote"),
		hiddenLine: messages.message("toolsHiddenLine"),
		switches: KANBAN_SWITCHES,
		labels: {
			read: { label: messages.message("switchRead"), line: messages.message("switchReadLine") },
			change: { label: messages.message("switchChange"), line: messages.message("switchChangeLine") },
			open: { label: messages.message("switchOpen"), line: messages.message("switchOpenLine") },
			close: { label: messages.message("switchClose"), line: messages.message("switchCloseLine") },
			guide: { label: messages.message("switchGuide"), line: messages.message("switchGuideLine") },
		},
	});
});
