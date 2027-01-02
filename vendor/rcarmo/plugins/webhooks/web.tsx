// Web facet for `rcarmo.webhooks`: the webhook kind (its view and Settings part), the seeded Pi-wide limits, the
// session's Webhooks side pane, and Your preferences -> Webhooks (the Pi-wide limits).

import { Stack } from "@earendil-works/elanor-react";
import { contribute, defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type Command,
	command,
	RowNote,
	thingPage,
	useCommand,
	useEvents,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useSessionTabs } from "@earendil-works/pi-roam/v1/web/coding";
import { preferenceSection } from "@earendil-works/pi-roam/v1/web/preferences";
import {
	type SessionPart,
	SessionParts,
	type SideCommandsProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { closableSidePaneIds } from "../../shared/pane-close/pane-close.ts";
import { WebhookKind, WebhookLimitsKind, WebhooksPaneClose, WebhookView } from "./contract.ts";
import { WebhooksPane, webhooksPaneRoute } from "./contract.web.ts";
import { WebhooksIcon } from "./icon.tsx";
import { LIMITS_READ, LimitsSettings, PiLimits } from "./limits-settings.tsx";
import { messages } from "./messages.ts";
import { webhooksPlugin } from "./plugin.ts";
import { WEBHOOK_READ, WEBHOOK_SETTINGS_READ, WebhookScreen, WebhookSettingsPart } from "./webhook-view.tsx";
import { WebhooksSidePane } from "./webhooks-pane.tsx";

export { WebhooksIcon } from "./icon.tsx";

export const OpenWebhooksPaneCommand: Command = {
	id: webhooksPlugin.id("open-pane"),
	title: messages.message("commandOpenPane"),
	icon: WebhooksIcon,
};

// The tab-name reporter is mounted for background tabs too, so a close request reaches them.
const CLOSE_READ = [] as const;

function PaneCloseWatcher({ session }: { readonly session: SessionId }) {
	const tabs = useSessionTabs();
	const hold = useHeld(WebhooksPaneClose, tabs ? { session } : undefined, CLOSE_READ);
	const read = hold.kind === "ready" ? hold.held.can.read : undefined;
	useEvents(read?.requested, () => {
		if (!tabs) return;
		const ids = closableSidePaneIds(tabs.views, WebhooksPane.part);
		if (ids.length > 0) tabs.close(ids);
	});
	return null;
}

function WebhooksSessionCommands({ open }: SideCommandsProps<ConversationKey | undefined>) {
	useCommand(OpenWebhooksPaneCommand, () => open(undefined));
	return null;
}

const SIDE_PARTS: readonly SessionPart[] = [
	sidePart({
		token: WebhooksPane,
		title: messages.message("paneTitle"),
		icon: WebhooksIcon,
		component: WebhooksSidePane,
		tabName: PaneCloseWatcher,
		route: webhooksPaneRoute,
		keepMounted: false,
		opens: "menu",
		commands: WebhooksSessionCommands,
	}),
];

export default defineFacet((host, self) => {
	thingPage(self, WebhookKind, {
		title: messages.message("kindTitle"),
		icon: WebhooksIcon,
		views: [
			{
				id: WebhookView,
				title: messages.message("viewTitle"),
				area: "main",
				component: WebhookScreen,
				keepMounted: true,
				read: WEBHOOK_READ,
			},
		],
		configuration: true,
		settings: { component: WebhookSettingsPart, read: WEBHOOK_SETTINGS_READ },
	});
	thingPage(self, WebhookLimitsKind, {
		title: messages.message("limitsTitle"),
		icon: WebhooksIcon,
		views: [],
		configuration: true,
		settings: { component: LimitsSettings, read: LIMITS_READ },
	});
	contribute(host, webhooksPlugin.id("session-parts"), (partsSelf) => {
		partsSelf.contribute(SessionParts, partsSelf.writable<readonly SessionPart[]>(SIDE_PARTS));
	});
	command(self, OpenWebhooksPaneCommand);
	preferenceSection(self, {
		name: "webhooks",
		title: messages.message("sectionTitle"),
		icon: WebhooksIcon,
		component: WebhooksPreferenceSection,
	});
	self.contribute(Translations, messages.translations);
});

function WebhooksPreferenceSection() {
	const { t } = useMessages(messages);
	return (
		<Stack
			data-webhooks-settings=""
			gap="medium"
			style={{ paddingBlockStart: "var(--semantic-dimension-space-padding-medium)" }}
		>
			<RowNote>{t("sectionLead")}</RowNote>
			<PiLimits />
		</Stack>
	);
}
