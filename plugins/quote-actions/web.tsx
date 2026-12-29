// The plugin on the page: the citation mention type (its pill) and the selection toolbar, plus the side chat — its tab,
// its line in the main chat's message box, its commands, the row under its answers, and the news line in its transcript.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ChatBubbleIcon, Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { mentionType } from "@earendil-works/pi-roam/v1/web/mentions";
import {
	composerPart,
	entryRenderer,
	SessionParts,
	sidePart,
	AnswerFoot as TranscriptAnswerFoot,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { CitationChip } from "./citation-chip.tsx";
import { CiteToolbarHost } from "./cite-toolbar.tsx";
import { CitationMention, News } from "./contract.ts";
import { QuoteMarksIcon } from "./icons.tsx";
import { messages } from "./messages.ts";
import { quoteActionsPlugin } from "./plugin.ts";
import { AnswerFoot } from "./src/answer-foot.tsx";
import { SideCommands, sideCommands } from "./src/commands.tsx";
import { NewsLine } from "./src/news.tsx";
import { SidePane, spotRoute } from "./src/pane-spot.ts";
import { SideLine } from "./src/side-line.tsx";
import { SideChatPane } from "./src/side-pane.tsx";

export default defineFacet((_host, self) => {
	// Citations: the pill (never offered in the @ list; only the cite flow inserts it) and the selection toolbar.
	mentionType(self, CitationMention, {
		title: messages.message("citationGroup"),
		icon: QuoteMarksIcon,
		chip: CitationChip,
		describe: () => messages.message("citationAria"),
	});
	composerPart(self, { slot: "controls", part: quoteActionsPlugin.id("cite-toolbar"), component: CiteToolbarHost });

	// Side chat: its tab, the line in the main composer, the "Use in chat" row under its answers, and its news line.
	self.contribute(SessionParts, [
		sidePart({
			token: SidePane,
			title: messages.message("sideChat"),
			icon: ChatBubbleIcon,
			component: SideChatPane,
			commands: SideCommands,
			route: spotRoute,
		}),
	]);
	composerPart(self, { slot: "below", part: quoteActionsPlugin.id("side-line"), component: SideLine });
	self.contribute(Components, [componentOf(TranscriptAnswerFoot, AnswerFoot, { replaces: true })]);
	entryRenderer(self, News, NewsLine);
	sideCommands(self);

	self.contribute(Translations, messages.translations);
});
