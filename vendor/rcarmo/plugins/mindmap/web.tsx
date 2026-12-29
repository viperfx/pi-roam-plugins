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
	MINDMAP_TOOL_SWITCHES,
	MindmapPaneClose,
	type MindmapPaneCloseEvent,
	type MindmapSpot,
	MindmapToolsKind,
	messages,
} from "./contract.ts";
import { MindmapPane, mindmapPaneKey, mindmapPaneRoute } from "./contract.web.ts";
import { MindmapIcon } from "./icon.tsx";
import { MindmapSidePane } from "./mindmap-view.tsx";
import { mindmapPlugin } from "./plugin.ts";

export { MindmapIcon } from "./icon.tsx";
export { MindmapSidePane } from "./mindmap-view.tsx";

const CLOSE_READ = [] as const;
const handledByArea = new WeakMap<object, { id: number; at: number }>();

function matchesCloseTarget(piece: readonly string[], event: MindmapPaneCloseEvent): boolean {
	const spot = mindmapPaneRoute.parse(piece)?.value;
	if (!spot) return false;
	if (event.machine !== undefined && spot.machine !== event.machine) return false;
	if (event.path !== undefined && spot.path !== event.path) return false;
	return true;
}

export function MindmapPaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(MindmapPaneClose, tabs ? { session } : undefined, CLOSE_READ);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, ({ value, at }) => {
		if (!tabs) return;
		const handled = handledByArea.get(tabs.area);
		if (handled?.id === value.id && handled.at === at) return;
		handledByArea.set(tabs.area, { id: value.id, at });
		const targeted = value.machine !== undefined || value.path !== undefined;
		const ids = closableSidePaneIds(
			tabs.views,
			MindmapPane.part,
			targeted ? (piece) => matchesCloseTarget(piece, value) : undefined,
		);
		const clean = unprotectedSidePaneIds(tabs.area, ids, MindmapPane.part, (piece) => {
			const parsed = mindmapPaneRoute.parse(piece);
			return parsed && mindmapPaneKey(parsed.value);
		});
		if (clean.length > 0) tabs.close(clean);
	});
	return null;
}

export const OpenMindmapPaneCommand: Command = {
	id: mindmapPlugin.id("open-pane"),
	title: messages.message("commandOpenPane"),
	icon: MindmapIcon,
};

function MindmapSessionCommands({ open }: SideCommandsProps<MindmapSpot | undefined>) {
	useCommand(OpenMindmapPaneCommand, () => {
		open(undefined);
	});
	return null;
}

const MINDMAP_PART: SessionPart = sidePart({
	token: MindmapPane,
	title: messages.message("paneTitle"),
	icon: MindmapIcon,
	component: MindmapSidePane,
	tabName: MindmapPaneCloseWatcher,
	route: mindmapPaneRoute,
	tabs: "each",
	keepMounted: true,
	opens: "menu",
	commands: MindmapSessionCommands,
	tabTitle: (spot) => (spot ? lastName(spot.path) || spot.path : undefined),
});

export default defineFacet((host, self) => {
	self.contribute(Translations, messages.translations);
	switchesPage(self, MindmapToolsKind, {
		makeRow: CheckRow,
		title: messages.message("toolsKindTitle"),
		icon: MindmapIcon,
		switches: MINDMAP_TOOL_SWITCHES,
		note: messages.message("toolsNote"),
		hiddenLine: messages.message("toolsHidden"),
		labels: {
			read: { label: messages.message("toolRead") },
			view: { label: messages.message("toolView") },
			change: {
				label: messages.message("toolChange"),
				line: messages.message("toolChangeLine"),
			},
			guide: { label: messages.message("toolGuide") },
			open: { label: messages.message("toolOpen") },
			close: { label: messages.message("toolClose") },
		},
	});
	contribute(host, mindmapPlugin.id("session-parts"), (partSelf) => {
		partSelf.contribute(SessionParts, [MINDMAP_PART]);
	});
	command(self, OpenMindmapPaneCommand);
});
