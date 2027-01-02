/** LinkeDOM escapes the child combinator in SVG styles as XML text. Restore only
 * `>` in serialized style bodies, leaving all surrounding HTML and entities alone. */
export function restoreBookStyleCombinators(html: string): string {
	return html.replace(
		/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/giu,
		(_tag, start: string, css: string, end: string) => `${start}${css.replace(/&(?:amp;)*gt;/gu, ">")}${end}`,
	);
}
