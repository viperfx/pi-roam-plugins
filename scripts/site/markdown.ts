import { Marked, Renderer } from "marked";
import { withoutComments } from "../lib/markdown-comments.ts";

const relativeBase = new URL("https://rcarmo.github.io/pi-roam-plugins/");

/** Resolve only the URL schemes the catalogue can publish from Markdown. */
export function markdownUrl(href: string, base: string | URL = relativeBase, image = false): URL | undefined {
	const url = URL.parse(href, base);
	if (url?.protocol === "https:" || url?.protocol === "http:" || (!image && url?.protocol === "mailto:")) return url;
	return undefined;
}

function escapeText(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

// Keep the checked URL and the browser's attribute value in agreement: a literal ampersand stays literal.
// Marked already does this for autolinks. Its normal link/image renderer also preserves existing entities.
const literalUrl = (href: string) => href.replaceAll("&", "&amp;");

/** Apply the Markdown policy before the page shell, screenshot pairs and diagram SVG are assembled. */
export const catalogMarkdown = new Marked({
	renderer: {
		html: (token) => escapeText(withoutComments(token.text)),
		link(token) {
			if (!markdownUrl(token.href)) {
				return token.autolink ? escapeText(token.text) : this.parser.parseInline(token.tokens);
			}
			return Renderer.prototype.link.call(this, token.autolink ? token : { ...token, href: literalUrl(token.href) });
		},
		image(token) {
			if (!markdownUrl(token.href, relativeBase, true)) return escapeText(token.text);
			return Renderer.prototype.image.call(this, { ...token, href: literalUrl(token.href) });
		},
	},
});
