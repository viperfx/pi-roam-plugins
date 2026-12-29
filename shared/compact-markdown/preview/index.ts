import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import { CompactMarkdown } from "../compact-markdown.tsx";

export default {
	group: "collaborate",
	summary:
		"Read-only Markdown excerpts and log records in narrow panes, with compact headings, image links, and copy support.",
	entry: "Web: [`CompactMarkdown`](compact-markdown.tsx).",
	caption: "A read-only log entry with a compact heading and emphasis.",
	html: render(
		h(CompactMarkdown, {
			text: "## Gateway rollout\n\n- Warm the **cache** on Harbour.\n- Check the error rate before switching traffic.",
		}),
	),
};
