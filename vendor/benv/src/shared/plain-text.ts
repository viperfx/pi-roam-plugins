// Text that agents wrote or named, as it goes into a line of a prompt or of the page: it stays the one line it is given,
// and what it says is marked as its own. No page or server code.

/** `text` on one line, without control characters. */
export function oneLine(text: string): string {
	return text.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/** `text` on one line in quotes; quotes of its own are escaped, so it ends where the last one stands. */
export function quoted(text: string): string {
	return JSON.stringify(oneLine(text));
}

/** The lines of `text` that say something, whatever ends one. */
export function linesOf(text: string): string[] {
	return text.split(/[\r\n\v\f\u0085\u2028\u2029]+/).flatMap((line) => (line.trim() === "" ? [] : [line.trimEnd()]));
}

/** The lines of `text`, each after a bar: none can pass for a line of what stands around it. */
export function barred(text: string): string {
	return linesOf(text)
		.map((line) => `| ${line}`)
		.join("\n");
}
