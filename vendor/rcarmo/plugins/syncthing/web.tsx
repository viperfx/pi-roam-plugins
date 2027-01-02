import { Stack } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { command, useCommand, useEvents, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { preferenceSection } from "@earendil-works/pi-roam/v1/web/preferences";
import { SessionParts, type SideCommandsProps, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { unprotectedSidePaneIds } from "../../shared/pane-close/protection.ts";
import { SyncthingPaneClose } from "./contract.ts";
import { SyncthingPane, syncthingPaneRoute } from "./contract.web.ts";
import { SyncthingIcon } from "./icon.tsx";
import { registerInboxForms } from "./inbox-forms.tsx";
import { messages } from "./messages.ts";
import { AgentAccess, DaemonControls, WithOwner } from "./owner-controls.tsx";
import { Management } from "./pane.tsx";
import { syncthingPlugin } from "./plugin.ts";

const handled = new WeakMap<object, { id: number; at: number }>();
function Watcher({ session }: { session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(SyncthingPaneClose, tabs ? { session } : undefined, []);
	useEvents(hold.kind === "ready" ? hold.held.can.read?.requested : undefined, ({ value, at }) => {
		if (!tabs) return;
		const previous = handled.get(tabs.area);
		if (previous?.id === value.id && previous.at === at) return;
		handled.set(tabs.area, { id: value.id, at });
		const part = SyncthingPane.part;
		const ids = unprotectedSidePaneIds(tabs.area, closableSidePaneIds(tabs.views, part), part, (piece) => {
			const parsed = syncthingPaneRoute.parse(piece);
			return parsed ? (parsed.value ?? "") : undefined;
		});
		if (ids.length) tabs.close(ids);
	});
	return null;
}
const openCommand = { id: syncthingPlugin.id("open"), title: messages.message("open"), icon: SyncthingIcon };
function Commands({ open }: SideCommandsProps<ConversationKey | undefined>) {
	useCommand(openCommand, () => open(undefined));
	return null;
}
export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	command(self, openCommand);
	registerInboxForms(self);
	self.contribute(SessionParts, [
		sidePart({
			token: SyncthingPane,
			title: messages.message("title"),
			icon: SyncthingIcon,
			opens: "menu",
			commands: Commands,
			keepMounted: true,
			tabName: Watcher,
			route: syncthingPaneRoute,
			component: ({ route }) => <Management closeKey={route.value ?? ""} />,
		}),
	]);
	preferenceSection(self, {
		name: "syncthing",
		title: messages.message("title"),
		icon: SyncthingIcon,
		component: () => (
			<Stack gap="large">
				<Management preferences />
				<WithOwner>
					{(owner) => (
						<Stack gap="large">
							<DaemonControls owner={owner} />
							<AgentAccess owner={owner} />
						</Stack>
					)}
				</WithOwner>
			</Stack>
		),
	});
});
