import { SegmentedControl } from "@earendil-works/elanor-react";
import {
	contribute,
	type FacetHost,
	type FacetSelf,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	type Command,
	command,
	ErrorLine,
	pageHold,
	RowList,
	RowNote,
	useAction,
	useCommand,
	useEvents,
	useHeld,
	useMe,
	useMessages,
	ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import { MeModalRoute } from "@earendil-works/pi-roam/v1/web/chrome";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { openModalRoute } from "@earendil-works/pi-roam/v1/web/kit";
import { preferenceSection, usePreference } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useLayoutEffect } from "react";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { REFRESH_SCALES, type RefreshScale } from "../../shared/resource-dashboard/refresh.ts";
import { HydraPane } from "./contract.web.ts";
import { HydraDashboard } from "./dashboard.tsx";
import { HydraIcon } from "./icon.tsx";
import { messages } from "./messages.ts";
import { HydraPaneClose, HydraPanePreference, HydraTimeframePreference } from "./pane-contract.ts";
import { hydraPlugin } from "./plugin.ts";

const openPane: Command = {
	id: hydraPlugin.id("open-pane"),
	title: messages.message("openPane"),
	icon: HydraIcon,
};
const openPreferences: Command = {
	id: hydraPlugin.id("open-preferences"),
	title: messages.message("openPreferences"),
	icon: HydraIcon,
};

const handledByArea = new WeakMap<object, { id: number; at: number }>();

// Tab-name reporters listen even while the pane body is unmounted in a background tab.
function PaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(HydraPaneClose, tabs ? { session } : undefined, []);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, ({ value, at }) => {
		if (!tabs) return;
		const previous = handledByArea.get(tabs.area);
		if (previous?.id === value.id && previous.at === at) return;
		handledByArea.set(tabs.area, { id: value.id, at });
		const ids = closableSidePaneIds(tabs.views, HydraPane.part);
		if (ids.length > 0) tabs.close(ids);
	});
	return null;
}

function PaneCommands({ open }: SideCommandsProps<undefined>) {
	useCommand(openPane, () => open());
	return null;
}

const menuPart = sidePart({
	token: HydraPane,
	title: messages.message("paneTitle"),
	icon: HydraIcon,
	component: HydraDashboard,
	tabName: PaneCloseWatcher,
	commands: PaneCommands,
	route: { parse: () => ({ value: undefined, inner: [] }), format: () => [] },
});
const menuParts: readonly SessionPart[] = [menuPart];
// Keep the same component and reporter so changing a preference does not remount an open pane.
const hiddenParts = menuParts.map(
	(part): SessionPart => (part.slot === "side" ? { ...part, opens: "open", commands: undefined } : part),
);

function PreferenceFollower({ setMenu }: { readonly setMenu: (enabled: boolean) => void }) {
	const [enabled] = usePreference(HydraPanePreference);
	const me = useMe();
	useCommand(openPreferences, me?.kind === "person" ? () => openModalRoute(MeModalRoute, ["hydra"]) : undefined);
	useLayoutEffect(() => setMenu(enabled), [enabled, setMenu]);
	return null;
}

function HydraPreferences() {
	const { t } = useMessages(messages);
	const [enabled, setEnabled] = usePreference(HydraPanePreference);
	const paneAction = useAction();
	const [timeframe, setTimeframe] = usePreference(HydraTimeframePreference);
	const timeframeAction = useAction();
	return (
		<>
			<RowList>
				<CheckRow
					label={t("enablePane")}
					description={t("enablePaneDescription")}
					checked={enabled}
					disabled={paneAction.pending}
					onChange={(next) => void paneAction.run((ctx) => setEnabled(next, ctx))}
				/>
				<ValueRow
					label={t("defaultHistoryWindow")}
					value={
						<SegmentedControl.Root<RefreshScale>
							aria-label={t("defaultHistoryWindow")}
							density="compact"
							disabled={timeframeAction.pending}
							value={[timeframe]}
							onValueChange={([next]) => {
								if (next) void timeframeAction.run((ctx) => setTimeframe(next, ctx));
							}}
						>
							{REFRESH_SCALES.map((scale) => (
								<SegmentedControl.Item key={scale} value={scale}>
									{t(scale)}
								</SegmentedControl.Item>
							))}
						</SegmentedControl.Root>
					}
				/>
				<RowNote>{t("historyRetention")}</RowNote>
			</RowList>
			<ErrorLine text={paneAction.error ?? timeframeAction.error} />
		</>
	);
}

export function contributeHydraPane(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	let setMenu: (enabled: boolean) => void = () => {};
	contribute(host, hydraPlugin.id("session-parts"), (parts) => {
		const state = parts.writable(HydraPanePreference.default ? menuParts : hiddenParts);
		setMenu = (enabled) => state.set(enabled ? menuParts : hiddenParts);
		parts.contribute(SessionParts, state);
	});
	pageHold(self, () => <PreferenceFollower setMenu={setMenu} />);
	command(self, openPane);
	command(self, openPreferences);
	preferenceSection(self, {
		name: "hydra",
		title: messages.message("paneTitle"),
		icon: HydraIcon,
		component: HydraPreferences,
	});
}
