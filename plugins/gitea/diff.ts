export type DiffKind = "header" | "hunk" | "context" | "add" | "remove" | "note";
export type DiffLine = { text: string; kind: DiffKind; newline: boolean };
export type DiffPart = { oldPath?: string | undefined; newPath?: string | undefined; lines: DiffLine[] };

function pathFromHeader(header: string) {
	// Unified header timestamps are separated by a tab. Git quotes unusual paths;
	// the spelling of an ordinary language extension is unchanged inside the quotes.
	const path = header
		.slice(4)
		.split("\t", 1)[0]
		?.replace(/\r$/, "")
		.replace(/^"(.*)"$/, "$1");
	return path && path !== "/dev/null" ? path : undefined;
}

/** Keep every original line and line ending, even for an unfamiliar diff format. */
export function diffParts(raw: string): DiffPart[] {
	const parts: DiffPart[] = [];
	let part: DiffPart | undefined;
	let oldPath: string | undefined;
	let newPath: string | undefined;
	let oldLeft = 0;
	let newLeft = 0;
	const lines = raw.split("\n");
	if (lines.at(-1) === "") lines.pop();
	for (const [i, text] of lines.entries()) {
		let kind: DiffKind = "header";
		const prefix = text[0];
		const next = lines[i + 1];
		if (prefix === "\\" && text.startsWith("\\ ")) {
			kind = "note";
		} else if (oldLeft > 0 && prefix === "-") {
			oldLeft--;
			kind = "remove";
		} else if (newLeft > 0 && prefix === "+") {
			newLeft--;
			kind = "add";
		} else if (oldLeft > 0 && newLeft > 0 && prefix === " ") {
			oldLeft--;
			newLeft--;
			kind = "context";
		} else {
			const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:\s|$)/.exec(text);
			oldLeft = hunk ? Number(hunk[1] ?? 1) : 0;
			newLeft = hunk ? Number(hunk[2] ?? 1) : 0;
			if (hunk) {
				kind = "hunk";
				part = { oldPath, newPath, lines: [] };
				parts.push(part);
			} else {
				if (text.startsWith("diff ")) oldPath = newPath = undefined;
				if (text.startsWith("--- ") && next?.startsWith("+++ ")) {
					oldPath = pathFromHeader(text);
					newPath = pathFromHeader(next);
				}
				if (part?.lines[0]?.kind === "hunk") part = undefined;
			}
		}
		if (!part) {
			part = { lines: [] };
			parts.push(part);
		}
		part.lines.push({ text, kind, newline: i < lines.length - 1 || raw.endsWith("\n") });
	}
	return parts;
}
