// Web-only side-part token and route shape for `rcarmo.syncthing`.

import { checkValue } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { plugin, type RouteShape } from "@earendil-works/pi-roam/v1/web";

const syncthingWeb = plugin("rcarmo.syncthing");

export const SyncthingPane = syncthingWeb.sidePart<ConversationKey | undefined>("pane");

export const syncthingPaneRoute: RouteShape<ConversationKey | undefined> = {
	parse: (segments) => {
		const [conversation, ...inner] = segments;
		if (conversation === undefined || conversation === "") return { value: undefined, inner: [] };
		if (checkValue(ConversationKey, conversation) !== undefined) return undefined;
		return { value: conversation as ConversationKey, inner };
	},
	format: (conversation) => (!conversation ? [] : [conversation]),
};
