/**
 * Only for Marked HTML tokens. A block comment can share the token with text
 * or markup after its closing delimiter. Keep that remainder for validation
 * and escaping, and leave code spans, fences and the source Markdown alone.
 */
export function withoutComments(html: string): string {
	let rest = "";
	let at = 0;
	for (;;) {
		const start = html.indexOf("<!--", at);
		if (start < 0) break;
		const end = html.indexOf("-->", start + 4);
		if (end < 0) break;
		rest += html.slice(at, start);
		at = end + 3;
	}
	return rest + html.slice(at);
}
