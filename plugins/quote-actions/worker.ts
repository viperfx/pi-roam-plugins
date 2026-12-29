// The plugin on a session's worker: the citation mention type's expansion, and the side chats — conversations of the
// same session that the main chat never sees, their read-only tools, and what they are told of the main chat.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { defineExtension } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { type Availability, mentionExpander } from "@earendil-works/pi-roam/v1/worker/mentions";
import { CitationMention, citationExpansionText } from "./contract.ts";
import { quoteActionsPlugin } from "./plugin.ts";
import { Answered, noteAnswers, Owner, serveSideChats } from "./src/chats.ts";
import { Hidden, Reading } from "./src/reading.ts";
import { Write } from "./src/writing.ts";

const READABLE: Availability = { kind: "readable" };

export default defineFacet((host, self) => {
	// Citations: always readable, expanded to the quoted passage and the comment.
	mentionExpander(self, CitationMention, {
		ids: () => [],
		available: () => READABLE,
		expand: async (subject) => ({
			kind: "expanded",
			attributes: subject.comment.trim() === "" ? [] : [["comment", subject.comment.trim()]],
			content: [{ type: "text", text: citationExpansionText(subject) }],
		}),
	});

	// Side chats: their tasks, the hook that notes each answer, and the read-only tools (hidden from normal
	// conversations by `Hidden`, which only a side chat leaves out).
	contribute(host, quoteActionsPlugin.id("agent"), (part) => {
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: quoteActionsPlugin.id("agent"),
				tasks: [Owner, Answered, Write],
				hooks: [noteAnswers],
			}),
			Reading,
			Hidden,
		]);
	});

	serveSideChats(host);
});
