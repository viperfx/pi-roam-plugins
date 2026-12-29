// Lossless, trivia-preserving Markdown board codec and immutable board operations for `rcarmo.kanban`.
//
// Format invariants:
// - Preserves leading UTF-8 BOM (`\uFEFF`), uniform CRLF vs LF line endings, exact BOF blank prefix
//   (`bofPrefix`) and exact EOF termination (`eofSuffix`, including unterminated files and trailing blank
//   lines), verbatim preamble, exact inter-block separators (`preambleAfterSep`, `interLaneSeps`,
//   `archiveBeforeSep`, `archiveBeforeHeadingSep`, `settingsBeforeSep`), exact lane/archive heading lines,
//   exact after-heading separators, exact inter-card separators (loose vs tight lists), and verbatim card
//   `rawLines` with surgical line-0 marker updates on checkbox/archive/restore changes.
// - Preserves 2-space-indented spaces-only continuation lines (`     ` -> `   `) inside multiline/fenced
//   cards across parse, serialize, checkbox toggle, text edit, move, archive and restore.
// - Escapes/unescapes leading `#` and `---` on card lines with an exact backslash bijection.
// - Marks malformed/unsupported constructs `editable: false` with a diagnostic `unsupportedReason`
//   (mixed LF/CRLF, bare CR, tab-indented card continuations including tab-indented blank lines consumed
//   inside cards, unclosed frontmatter, stray `---` rules before lanes, orphan tasks before lanes,
//   unclosed settings blocks, fenced code blocks, subheadings, non-task bullets or unindented prose).

export interface KanbanCard {
	readonly id: string;
	readonly title: string;
	readonly checked: boolean;
	readonly checkChar: string;
	/** Verbatim source lines of the card (`rawLines[0]` updated in-place on marker-only changes; omitted on title edits). */
	readonly rawLines?: readonly string[] | undefined;
}

export interface KanbanLane {
	readonly id: string;
	readonly title: string;
	/** Exact heading line (e.g. `"## Backlog"`), updated only when `renameLane` changes `title`. */
	readonly rawHeadingLine?: string | undefined;
	/** Exact separator between `rawHeadingLine` and `cards[0]` (default `"\n\n"`). */
	readonly afterHeadingSep?: string | undefined;
	/** Exact separators between `cards[k]` and `cards[k + 1]` (`length === Math.max(0, cards.length - 1)`). */
	readonly cardSeparators?: readonly string[] | undefined;
	readonly cards: readonly KanbanCard[];
}

export interface KanbanBoardDocument {
	readonly hasBom: boolean;
	readonly eol: "\n" | "\r\n";
	/** Exact source string when the document contained only whitespace (or `""` when empty), returned verbatim if no content is added. */
	readonly rawWhitespaceOnly?: string | undefined;
	/** Exact leading blank lines before the first non-blank line in the document (`""` or ends with `"\n"`). */
	readonly bofPrefix: string;
	/** Exact trailing blank lines + final `\n` (or `""` if unterminated; always `""` or starts with `"\n"`). */
	readonly eofSuffix: string;
	/** Verbatim lines (joined with `\n`) before the first `## ` lane heading, without leading/trailing blank lines. */
	readonly preamble: string;
	/** Exact separator between `preamble` and the first lane / archive (default `"\n\n"`). */
	readonly preambleAfterSep: string;
	readonly lanes: readonly KanbanLane[];
	/** Exact separators between `lanes[i]` and `lanes[i + 1]` (`length === Math.max(0, lanes.length - 1)`). */
	readonly interLaneSeps: readonly string[];
	readonly hasArchiveSection: boolean;
	/** Exact separator before the Archive `---` line (default `"\n\n"`). */
	readonly archiveBeforeSep: string;
	/** Exact Archive `---` separator line (default `"---"`). */
	readonly archiveSeparatorLine: string;
	/** Exact separator between `---` and `## Archive` heading (default `"\n\n"`). */
	readonly archiveBeforeHeadingSep: string;
	/** Exact Archive heading line, preserving casing such as `"## ARCHIVE"` (default `"## Archive"`). */
	readonly archiveHeadingLine: string;
	/** Exact separator between `## Archive` heading and `archive[0]` (default `"\n\n"`). */
	readonly archiveAfterHeadingSep: string;
	/** Exact separators between `archive[k]` and `archive[k + 1]`. */
	readonly archiveCardSeparators: readonly string[];
	readonly archive: readonly KanbanCard[];
	/** Exact separator before `settingsFooter` (default `"\n\n"`). */
	readonly settingsBeforeSep: string;
	/** Verbatim `%% kanban:settings ... %%` block (lines joined with `\n`), if present. */
	readonly settingsFooter: string;
	readonly editable: boolean;
	readonly unsupportedReason?: string;
}

let fallbackCounter = 0;

export function makeKanbanId(prefix: "lane" | "card"): string {
	if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
		return `${prefix}-${crypto.randomUUID()}`;
	}
	fallbackCounter += 1;
	return `${prefix}-${Date.now()}-${fallbackCounter}`;
}

function isSingleCodePoint(value: string): boolean {
	return [...value].length === 1;
}

function isTaskItemLine(line: string): boolean {
	const m = /^\s*[-*+] \[([^\r\n\]]+)\](?:\s|$)/.exec(line);
	return Boolean(m && isSingleCodePoint(m[1]!));
}

/** Joins the exact blank lines situated between two non-blank lines `p` and `q` (`q > p`). */
function joinBlankGap(blankLines: readonly string[]): string {
	return ["", ...blankLines, ""].join("\n");
}

function findFirstNonBlankIndex(lines: readonly string[]): number {
	for (let i = 0; i < lines.length; i += 1) {
		if (lines[i]!.trim() !== "") return i;
	}
	return -1;
}

function findLastNonBlankIndex(lines: readonly string[], startInclusive: number, endExclusive: number): number {
	for (let i = endExclusive - 1; i >= startInclusive; i -= 1) {
		if (lines[i]!.trim() !== "") return i;
	}
	return -1;
}

/**
 * Exact bijection for card lines starting with `#` or `---` (or backslashes preceding them):
 * - `"#tag"`      -> `"\\#tag"`
 * - `"\\#tag"`    -> `"\\\\#tag"`
 * - `"---"`       -> `"\\---"`
 * - `"normal"`    -> `"normal"`
 */
export function escapeCardLine(line: string): string {
	return line.replace(/^(\\*)((?:#|---))/, "\\$1$2");
}

export function unescapeCardLine(line: string): string {
	return line.replace(/^\\(\\*)((?:#|---))/, "$1$2");
}

interface CardCodeFence {
	readonly char: "`" | "~";
	readonly len: number;
}

/**
 * Track CommonMark §4.5 fenced code blocks on card continuation lines (`idx >= 1`).
 * Returns `{ insideContent: true }` strictly for lines inside an open code fence (where `#` and `---`
 * are literal code and backslashes are literal), and `{ insideContent: false }` for fence delimiters and prose.
 */
function advanceCardCodeFence(
	currentFence: CardCodeFence | null,
	contentLine: string,
): { readonly nextFence: CardCodeFence | null; readonly insideContent: boolean } {
	if (currentFence === null) {
		const openMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(contentLine);
		if (openMatch) {
			const fenceSeq = openMatch[1]!;
			const info = openMatch[2]!;
			const char = fenceSeq[0] as "`" | "~";
			if (char === "~" || !info.includes("`")) {
				return { nextFence: { char, len: fenceSeq.length }, insideContent: false };
			}
		}
		return { nextFence: null, insideContent: false };
	}

	const closeMatch = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(contentLine);
	if (closeMatch) {
		const fenceSeq = closeMatch[1]!;
		if (fenceSeq[0] === currentFence.char && fenceSeq.length >= currentFence.len) {
			return { nextFence: null, insideContent: false };
		}
	}
	return { nextFence: currentFence, insideContent: true };
}

type EolInspection =
	| { readonly ok: true; readonly eol: "\n" | "\r\n"; readonly normalizedLf: string }
	| { readonly ok: false; readonly eol: "\n" | "\r\n"; readonly reason: string };

function inspectLineEndings(withoutBom: string): EolInspection {
	const hasCrlf = withoutBom.includes("\r\n");
	const withoutCrlf = hasCrlf ? withoutBom.replaceAll("\r\n", "") : withoutBom;
	if (withoutCrlf.includes("\r")) {
		return {
			ok: false,
			eol: hasCrlf ? "\r\n" : "\n",
			reason: "Unsupported bare carriage-return (CR) line endings; open source to inspect.",
		};
	}
	if (hasCrlf && withoutCrlf.includes("\n")) {
		return {
			ok: false,
			eol: "\r\n",
			reason:
				"Mixed LF and CRLF line endings cannot be saved without altering untouched lines; open in Files to normalize line endings.",
		};
	}
	return {
		ok: true,
		eol: hasCrlf ? "\r\n" : "\n",
		normalizedLf: hasCrlf ? withoutBom.replaceAll("\r\n", "\n") : withoutBom,
	};
}

function nonEditableDoc(
	hasBom: boolean,
	eol: "\n" | "\r\n",
	eofSuffix: string,
	settingsFooter: string,
	unsupportedReason: string,
): KanbanBoardDocument {
	return {
		hasBom,
		eol,
		bofPrefix: "",
		eofSuffix,
		preamble: "",
		preambleAfterSep: "\n\n",
		lanes: [],
		interLaneSeps: [],
		hasArchiveSection: false,
		archiveBeforeSep: "\n\n",
		archiveSeparatorLine: "---",
		archiveBeforeHeadingSep: "\n\n",
		archiveHeadingLine: "## Archive",
		archiveAfterHeadingSep: "\n\n",
		archiveCardSeparators: [],
		archive: [],
		settingsBeforeSep: "\n\n",
		settingsFooter,
		editable: false,
		unsupportedReason,
	};
}

interface ParsedCardSection {
	readonly cards: KanbanCard[];
	readonly afterHeadingSep: string;
	readonly cardSeparators: string[];
	readonly trailingBlankLines: string[];
	readonly error?: string;
}

function parseLaneCardLines(
	lines: readonly string[],
	startLineNumber: number,
	sectionLabel: string,
): ParsedCardSection {
	const cards: KanbanCard[] = [];
	const cardSeparators: string[] = [];
	const afterHeadingBlankLines: string[] = [];
	let seenFirstCard = false;

	let current: {
		id: string;
		lines: string[];
		rawLines: string[];
		checked: boolean;
		checkChar: string;
		fence: CardCodeFence | null;
	} | null = null;
	let pendingBlankRaw: string[] = [];

	const finishCurrent = () => {
		if (!current) return;
		cards.push({
			id: current.id,
			title: current.lines.join("\n"),
			checked: current.checked,
			checkChar: current.checkChar,
			rawLines: current.rawLines,
		});
		current = null;
	};

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const lineNo = startLineNumber + i;

		// Buffer blank/whitespace-only lines first so inter-card and inter-lane separator trivia
		// (such as `## Inbox\n\t\n## Done\n`) is preserved as separator trivia unless consumed by a card continuation!
		if (line.trim() === "") {
			if (!seenFirstCard) {
				afterHeadingBlankLines.push(line);
			} else {
				pendingBlankRaw.push(line);
			}
			continue;
		}

		// Task item at column 0: `- [ ] Title`, `- [x] Title`, `- [X] Title`, `- [/] Title`, `- [🟢] Title`, or `- [ ]`
		const taskMatch = /^- \[([^\r\n\]]+)\](?: ([^\r\n]*))?$/.exec(line);
		if (taskMatch && isSingleCodePoint(taskMatch[1]!)) {
			if (current) {
				finishCurrent();
				cardSeparators.push(joinBlankGap(pendingBlankRaw));
				pendingBlankRaw = [];
			}
			seenFirstCard = true;
			const checkChar = taskMatch[1]!;
			const firstText = unescapeCardLine(taskMatch[2] ?? "");
			current = {
				id: makeKanbanId("card"),
				lines: [firstText],
				rawLines: [line],
				checked: checkChar !== " ",
				checkChar,
				fence: null,
			};
			continue;
		}

		// Non-blank tab-indented continuation lines cannot be re-serialised without altering tab width.
		if (current && line.startsWith("\t")) {
			return {
				cards,
				afterHeadingSep: joinBlankGap(afterHeadingBlankLines),
				cardSeparators,
				trailingBlankLines: [],
				error: `Line ${lineNo}: unsupported tab-indented card continuation inside ${sectionLabel} (expected 2-space continuation indentation).`,
			};
		}

		// Continuation line indented by at least 2 spaces while inside a card
		if (current && line.startsWith("  ")) {
			for (let bIdx = 0; bIdx < pendingBlankRaw.length; bIdx += 1) {
				const blank = pendingBlankRaw[bIdx]!;
				// Reject tab-indented blank lines inside a card (e.g. `\t\t`) when not prefixed with 2 spaces.
				if (!blank.startsWith("  ") && blank.includes("\t")) {
					const blankLineNo = lineNo - (pendingBlankRaw.length - bIdx);
					return {
						cards,
						afterHeadingSep: joinBlankGap(afterHeadingBlankLines),
						cardSeparators,
						trailingBlankLines: [],
						error: `Line ${blankLineNo}: unsupported tab-indented blank line inside ${sectionLabel} card continuation.`,
					};
				}
				// Preserve 2-space-indented spaces-only lines (`     ` -> `   `) inside multiline/fenced cards!
				const blankContent = blank.startsWith("  ") ? blank.slice(2) : "";
				current.lines.push(current.fence ? blankContent : unescapeCardLine(blankContent));
				current.rawLines.push(blank);
			}
			pendingBlankRaw = [];
			const rawCont = line.slice(2);
			const fenceStep = advanceCardCodeFence(current.fence, rawCont);
			current.fence = fenceStep.nextFence;
			current.lines.push(fenceStep.insideContent ? rawCont : unescapeCardLine(rawCont));
			current.rawLines.push(line);
			continue;
		}

		return {
			cards,
			afterHeadingSep: joinBlankGap(afterHeadingBlankLines),
			cardSeparators,
			trailingBlankLines: [],
			error: `Line ${lineNo}: unsupported content inside ${sectionLabel} (expected a "- [ ]" task card or 2-space indented card continuation).`,
		};
	}

	if (current) {
		finishCurrent();
	}

	const trailingBlankLines = seenFirstCard ? pendingBlankRaw : afterHeadingBlankLines;
	const effectiveAfterHeading = seenFirstCard ? joinBlankGap(afterHeadingBlankLines) : "\n\n";

	return {
		cards,
		afterHeadingSep: effectiveAfterHeading,
		cardSeparators,
		trailingBlankLines,
	};
}

/**
 * Parse a `.kanban.md` document into lanes, cards, archive and exact surrounding trivia.
 * Never throws on malformed Markdown: returns `editable: false` with `unsupportedReason` so the
 * viewer can still display parsed lanes/source read-only while refusing lossy writes.
 */
export function parseKanbanMarkdown(rawInput: string): KanbanBoardDocument {
	const hasBom = rawInput.startsWith("\uFEFF");
	const withoutBom = hasBom ? rawInput.slice(1) : rawInput;
	const eolCheck = inspectLineEndings(withoutBom);
	if (!eolCheck.ok) {
		return nonEditableDoc(hasBom, eolCheck.eol, "\n", "", eolCheck.reason);
	}

	const { eol, normalizedLf } = eolCheck;

	if (normalizedLf.length === 0) {
		return {
			hasBom,
			eol,
			rawWhitespaceOnly: "",
			bofPrefix: "",
			eofSuffix: "\n",
			preamble: "",
			preambleAfterSep: "\n\n",
			lanes: [],
			interLaneSeps: [],
			hasArchiveSection: false,
			archiveBeforeSep: "\n\n",
			archiveSeparatorLine: "---",
			archiveBeforeHeadingSep: "\n\n",
			archiveHeadingLine: "## Archive",
			archiveAfterHeadingSep: "\n\n",
			archiveCardSeparators: [],
			archive: [],
			settingsBeforeSep: "\n\n",
			settingsFooter: "",
			editable: true,
		};
	}

	const allLines = normalizedLf.split("\n");
	const firstContentIdx = findFirstNonBlankIndex(allLines);
	const lastContentIdx = findLastNonBlankIndex(allLines, 0, allLines.length);

	// Whitespace-only non-empty input (e.g. `"   \n\n"` or `"   "`):
	// Keep `rawWhitespaceOnly` for untouched serialisation, and ensure `bofPrefix` ends with `\n` and `eofSuffix`
	// is `"\n"` or `""` so adding lanes/cards NEVER glues whitespace onto card text!
	if (firstContentIdx === -1 || lastContentIdx === -1) {
		const hasNewline = normalizedLf.endsWith("\n");
		const prefixLines = hasNewline ? allLines.slice(0, -1) : allLines;
		const bofPrefix = prefixLines.length > 0 ? `${prefixLines.join("\n")}\n` : "";
		const eofSuffix = hasNewline ? "\n" : "";
		return {
			hasBom,
			eol,
			rawWhitespaceOnly: normalizedLf,
			bofPrefix,
			eofSuffix,
			preamble: "",
			preambleAfterSep: "\n\n",
			lanes: [],
			interLaneSeps: [],
			hasArchiveSection: false,
			archiveBeforeSep: "\n\n",
			archiveSeparatorLine: "---",
			archiveBeforeHeadingSep: "\n\n",
			archiveHeadingLine: "## Archive",
			archiveAfterHeadingSep: "\n\n",
			archiveCardSeparators: [],
			archive: [],
			settingsBeforeSep: "\n\n",
			settingsFooter: "",
			editable: true,
		};
	}

	// `bofPrefix` holds exact leading blank lines before `firstContentIdx` (always `""` or ending in `"\n"`).
	const bofPrefix = firstContentIdx > 0 ? [...allLines.slice(0, firstContentIdx), ""].join("\n") : "";
	const rawLines = allLines.slice(firstContentIdx, lastContentIdx + 1);
	const prefixThroughLastContent = allLines.slice(0, lastContentIdx + 1).join("\n");
	// `eofSuffix` holds exact trailing blank lines + final `\n` after `lastContentIdx` (always `""` or starting with `"\n"`).
	const eofSuffix = normalizedLf.slice(prefixThroughLastContent.length);
	const lineOffset = firstContentIdx;

	// 1. Extract optional trailing `%% kanban:settings ... %%` block (column-0 only so card text isn't matched).
	let settingsStart = -1;
	for (let i = 0; i < rawLines.length; i += 1) {
		if (/^%%\s*kanban:settings\b/.test(rawLines[i]!)) {
			settingsStart = i;
			break;
		}
	}

	let settingsFooter = "";
	let settingsBeforeSep = "\n\n";
	let contentEnd = rawLines.length;

	if (settingsStart !== -1) {
		let settingsClose = -1;
		if (/%%\s*$/.test(rawLines[settingsStart]!.slice(2).trim())) {
			settingsClose = settingsStart;
		} else {
			for (let i = settingsStart + 1; i < rawLines.length; i += 1) {
				if (/^\s*%%\s*$/.test(rawLines[i]!)) {
					settingsClose = i;
					break;
				}
			}
		}

		if (settingsClose === -1) {
			return nonEditableDoc(
				hasBom,
				eol,
				eofSuffix,
				"",
				`Line ${lineOffset + settingsStart + 1}: unclosed "%% kanban:settings" block.`,
			);
		}

		for (let i = settingsClose + 1; i < rawLines.length; i += 1) {
			if (rawLines[i]!.trim() !== "") {
				return nonEditableDoc(
					hasBom,
					eol,
					eofSuffix,
					"",
					`Line ${lineOffset + i + 1}: unexpected content after "%% kanban:settings" block.`,
				);
			}
		}

		settingsFooter = rawLines.slice(settingsStart, settingsClose + 1).join("\n");
		const prevNonBlank = findLastNonBlankIndex(rawLines, 0, settingsStart);
		if (prevNonBlank !== -1) {
			settingsBeforeSep = joinBlankGap(rawLines.slice(prevNonBlank + 1, settingsStart));
			contentEnd = prevNonBlank + 1;
		} else {
			contentEnd = 0;
		}
	}

	const bodyLines = rawLines.slice(0, contentEnd);

	// 2. Check leading YAML frontmatter (only valid at line 1 of the file, `firstContentIdx === 0`)
	//    or starter `---` horizontal rule (`---\n\n## Backlog`).
	let scanStart = 0;
	if (bodyLines.length > 0 && bodyLines[0] === "---") {
		if (firstContentIdx > 0) {
			// A `---` after leading blank lines is a horizontal rule, not line-1 YAML frontmatter:
			// allow starter `---\n\n## Backlog`, reject `---\nprose...`.
			let nextNonBlank = -1;
			for (let i = 1; i < bodyLines.length; i += 1) {
				if (bodyLines[i]!.trim() !== "") {
					nextNonBlank = i;
					break;
				}
			}
			if (nextNonBlank === -1 || /^## \S/.test(bodyLines[nextNonBlank]!)) {
				scanStart = 1;
			} else {
				return nonEditableDoc(
					hasBom,
					eol,
					eofSuffix,
					settingsFooter,
					`Line ${lineOffset + 1}: unexpected "---" separator before the first lane heading.`,
				);
			}
		} else {
			let fmClose = -1;
			let sawNonBlankBeforeLane = false;
			for (let i = 1; i < bodyLines.length; i += 1) {
				const line = bodyLines[i]!;
				if (line === "---" || line === "...") {
					if (i > 1 && !sawNonBlankBeforeLane) {
						return nonEditableDoc(
							hasBom,
							eol,
							eofSuffix,
							settingsFooter,
							`Line ${lineOffset + i + 1}: unexpected "---" separator before the first lane heading.`,
						);
					}
					fmClose = i;
					break;
				}
				if (/^ {0,3}#{2,6}(?:[ \t]|$)/.test(line) || isTaskItemLine(line)) {
					if (!sawNonBlankBeforeLane && /^## \S/.test(line)) {
						// Starter board pattern: `---\n\n## Backlog` (standalone horizontal rule followed by blank lines).
						break;
					}
					return nonEditableDoc(
						hasBom,
						eol,
						eofSuffix,
						settingsFooter,
						"Line 1: unclosed YAML frontmatter block.",
					);
				}
				if (line.trim() !== "") {
					sawNonBlankBeforeLane = true;
				}
			}

			if (fmClose !== -1) {
				scanStart = fmClose + 1;
			} else if (sawNonBlankBeforeLane) {
				return nonEditableDoc(hasBom, eol, eofSuffix, settingsFooter, "Line 1: unclosed YAML frontmatter block.");
			} else {
				scanStart = 1;
			}
		}
	}

	// 3. Locate the first `## ` lane heading outside CommonMark §4.5 fenced code blocks (0-3 leading spaces).
	let firstLaneIdx = -1;
	let preambleFence: CardCodeFence | null = null;
	for (let i = scanStart; i < bodyLines.length; i += 1) {
		const line = bodyLines[i]!;
		const wasInFence = preambleFence !== null;
		const fenceStep = advanceCardCodeFence(preambleFence, line);
		preambleFence = fenceStep.nextFence;
		if (wasInFence || preambleFence !== null) {
			continue;
		}

		if (/^---\s*$/.test(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				eofSuffix,
				settingsFooter,
				`Line ${lineOffset + i + 1}: unexpected "---" separator before the first lane heading.`,
			);
		}

		if (/^## \S/.test(line)) {
			firstLaneIdx = i;
			break;
		}

		// Refuse non-canonical CommonMark ATX H2 headings (`##`, `##  Title`, `##\tTitle`, ` ## Title`) outside fences
		// rather than silently swallowing them into preamble!
		if (/^ {0,3}##(?:[ \t]+[^\r\n]*|[ \t]*)$/.test(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				eofSuffix,
				settingsFooter,
				`Line ${lineOffset + i + 1}: unsupported "##" lane heading format; expected "## Title" at column 0 with a single space.`,
			);
		}

		if (isTaskItemLine(line)) {
			return nonEditableDoc(
				hasBom,
				eol,
				eofSuffix,
				settingsFooter,
				`Line ${lineOffset + i + 1}: task item appears before any "## " lane heading.`,
			);
		}
	}

	if (preambleFence !== null) {
		return nonEditableDoc(hasBom, eol, eofSuffix, settingsFooter, "Unclosed fenced code block in board preamble.");
	}

	if (firstLaneIdx === -1) {
		let lanelessFence: CardCodeFence | null = null;
		for (let i = scanStart; i < bodyLines.length; i += 1) {
			const line = bodyLines[i]!;
			const wasInFence = lanelessFence !== null;
			const fenceStep = advanceCardCodeFence(lanelessFence, line);
			lanelessFence = fenceStep.nextFence;
			if (wasInFence || lanelessFence !== null) continue;

			if (/^ {0,3}#{3,6}(?:[ \t]|$)/.test(line)) {
				return nonEditableDoc(
					hasBom,
					eol,
					eofSuffix,
					settingsFooter,
					`Line ${lineOffset + i + 1}: expected second-level "## " headings for board lanes.`,
				);
			}
		}

		const preamble = bodyLines.join("\n");
		return {
			hasBom,
			eol,
			bofPrefix,
			eofSuffix,
			preamble,
			preambleAfterSep: "\n\n",
			lanes: [],
			interLaneSeps: [],
			hasArchiveSection: false,
			archiveBeforeSep: "\n\n",
			archiveSeparatorLine: "---",
			archiveBeforeHeadingSep: "\n\n",
			archiveHeadingLine: "## Archive",
			archiveAfterHeadingSep: "\n\n",
			archiveCardSeparators: [],
			archive: [],
			settingsBeforeSep,
			settingsFooter,
			editable: true,
		};
	}

	let preamble = "";
	let preambleAfterSep = "\n\n";
	if (firstLaneIdx > 0) {
		const lastPreambleIdx = findLastNonBlankIndex(bodyLines, 0, firstLaneIdx);
		if (lastPreambleIdx !== -1) {
			preamble = bodyLines.slice(0, lastPreambleIdx + 1).join("\n");
			preambleAfterSep = joinBlankGap(bodyLines.slice(lastPreambleIdx + 1, firstLaneIdx));
		}
	}

	// 4. Split `firstLaneIdx .. bodyLines.length` at column-0 `---` archive separator (if any).
	let hrIdx = -1;
	for (let i = firstLaneIdx; i < bodyLines.length; i += 1) {
		if (/^---\s*$/.test(bodyLines[i]!)) {
			hrIdx = i;
			break;
		}
	}

	const laneLinesEnd = hrIdx === -1 ? bodyLines.length : hrIdx;

	// 5. Parse active `## ` lanes in `firstLaneIdx .. laneLinesEnd`.
	const lanes: KanbanLane[] = [];
	const interLaneSeps: string[] = [];
	let trailingBlanksAfterLastLane: string[] = [];
	let unsupportedReason: string | undefined;

	let idx = firstLaneIdx;
	while (idx < laneLinesEnd) {
		const headerLine = bodyLines[idx]!;
		const headerMatch = /^## (\S[^\r\n]*)$/.exec(headerLine);
		if (!headerMatch) {
			unsupportedReason ??= `Line ${lineOffset + idx + 1}: expected a "## " lane heading.`;
			break;
		}
		const laneTitle = headerMatch[1]!.trim();
		let nextLaneIdx = idx + 1;
		while (nextLaneIdx < laneLinesEnd && !/^## (?:\S[^\r\n]*)?$/.test(bodyLines[nextLaneIdx]!)) {
			nextLaneIdx += 1;
		}
		if (nextLaneIdx < laneLinesEnd && /^##\s*$/.test(bodyLines[nextLaneIdx]!)) {
			unsupportedReason ??= `Line ${lineOffset + nextLaneIdx + 1}: lane heading "##" must have a title.`;
		}

		const section = parseLaneCardLines(
			bodyLines.slice(idx + 1, nextLaneIdx),
			lineOffset + idx + 2,
			`lane "${laneTitle}"`,
		);
		if (section.error && !unsupportedReason) {
			unsupportedReason = section.error;
		}
		lanes.push({
			id: makeKanbanId("lane"),
			title: laneTitle,
			rawHeadingLine: headerLine,
			afterHeadingSep: section.afterHeadingSep,
			cardSeparators: section.cardSeparators,
			cards: section.cards,
		});
		if (nextLaneIdx < laneLinesEnd) {
			interLaneSeps.push(joinBlankGap(section.trailingBlankLines));
		} else {
			trailingBlanksAfterLastLane = section.trailingBlankLines;
		}
		idx = nextLaneIdx;
	}

	// 6. Parse optional `---` -> `## Archive` section.
	let hasArchiveSection = false;
	let archiveBeforeSep = "\n\n";
	let archiveSeparatorLine = "---";
	let archiveBeforeHeadingSep = "\n\n";
	let archiveHeadingLine = "## Archive";
	let archiveAfterHeadingSep = "\n\n";
	let archiveCardSeparators: string[] = [];
	let archive: KanbanCard[] = [];

	if (hrIdx !== -1 && !unsupportedReason) {
		archiveBeforeSep = joinBlankGap(trailingBlanksAfterLastLane);
		archiveSeparatorLine = bodyLines[hrIdx]!;
		let cursor = hrIdx + 1;
		while (cursor < bodyLines.length && bodyLines[cursor]!.trim() === "") {
			cursor += 1;
		}
		if (cursor < bodyLines.length) {
			const archiveHeader = /^## (\S[^\r\n]*)$/.exec(bodyLines[cursor]!);
			if (!archiveHeader || archiveHeader[1]!.trim().toLowerCase() !== "archive") {
				unsupportedReason = `Line ${lineOffset + cursor + 1}: expected "## Archive" after "---" separator, found "${bodyLines[cursor]!.slice(0, 48)}".`;
			} else {
				hasArchiveSection = true;
				archiveBeforeHeadingSep = joinBlankGap(bodyLines.slice(hrIdx + 1, cursor));
				archiveHeadingLine = bodyLines[cursor]!;
				const parsedArchive = parseLaneCardLines(
					bodyLines.slice(cursor + 1),
					lineOffset + cursor + 2,
					'section "Archive"',
				);
				if (parsedArchive.error) {
					unsupportedReason = parsedArchive.error;
				} else {
					archive = parsedArchive.cards;
					archiveAfterHeadingSep = parsedArchive.afterHeadingSep;
					archiveCardSeparators = parsedArchive.cardSeparators;
				}
			}
		} else {
			unsupportedReason = `Line ${lineOffset + hrIdx + 1}: trailing "---" separator without an "## Archive" section.`;
		}
	}

	return {
		hasBom,
		eol,
		bofPrefix,
		eofSuffix,
		preamble,
		preambleAfterSep,
		lanes,
		interLaneSeps,
		hasArchiveSection,
		archiveBeforeSep,
		archiveSeparatorLine,
		archiveBeforeHeadingSep,
		archiveHeadingLine,
		archiveAfterHeadingSep,
		archiveCardSeparators,
		archive,
		settingsBeforeSep,
		settingsFooter,
		editable: unsupportedReason === undefined,
		...(unsupportedReason !== undefined ? { unsupportedReason } : {}),
	};
}

function serializeFreshCardLines(checked: boolean, checkChar: string, title: string): string[] {
	const marker = checked ? (checkChar !== " " && isSingleCodePoint(checkChar) ? checkChar : "x") : " ";
	const lines = title.split("\n");
	const first = escapeCardLine(lines[0] ?? "");
	const out: string[] = [first.length > 0 ? `- [${marker}] ${first}` : `- [${marker}]`];
	let fence: CardCodeFence | null = null;
	for (let i = 1; i < lines.length; i += 1) {
		const cont = lines[i]!;
		if (cont === "") {
			out.push("");
		} else {
			const step = advanceCardCodeFence(fence, cont);
			fence = step.nextFence;
			out.push(`  ${step.insideContent ? cont : escapeCardLine(cont)}`);
		}
	}
	return out;
}

function serializeCardLines(card: KanbanCard): readonly string[] {
	if (card.rawLines !== undefined) {
		return card.rawLines;
	}
	return serializeFreshCardLines(card.checked, card.checkChar, card.title);
}

function serializeCardListWithSeparators(cards: readonly KanbanCard[], separators: readonly string[]): string {
	let out = "";
	for (let i = 0; i < cards.length; i += 1) {
		if (i > 0) {
			out += separators[i - 1] ?? "\n";
		}
		out += serializeCardLines(cards[i]!).join("\n");
	}
	return out;
}

function serializeLaneBlock(lane: KanbanLane): string {
	const cleanTitle = lane.title.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
	if (!cleanTitle) {
		throw new Error("Lane title must not be empty.");
	}
	const headingLine = lane.rawHeadingLine ?? `## ${cleanTitle}`;
	if (lane.cards.length === 0) {
		return headingLine;
	}
	const afterHeading = lane.afterHeadingSep ?? "\n\n";
	const cardsText = serializeCardListWithSeparators(lane.cards, lane.cardSeparators ?? []);
	return `${headingLine}${afterHeading}${cardsText}`;
}

/**
 * Serialise an editable `KanbanBoardDocument` back to Markdown, preserving exact boundary trivia.
 * Throws if `board.editable` is `false` or if an Archive section has zero active lanes before it.
 */
export function serializeKanbanMarkdown(board: KanbanBoardDocument): string {
	if (!board.editable) {
		throw new Error(board.unsupportedReason ?? "Board contains unsupported Markdown and cannot be saved.");
	}
	const includeArchive = board.hasArchiveSection || board.archive.length > 0;
	if (includeArchive && board.lanes.length === 0) {
		throw new Error("Cannot save a board with an Archive section and no active lanes.");
	}

	let core = "";

	if (board.preamble.length > 0) {
		core = board.preamble;
	}

	if (board.lanes.length > 0) {
		let lanesStr = "";
		for (let i = 0; i < board.lanes.length; i += 1) {
			if (i > 0) {
				lanesStr += board.interLaneSeps[i - 1] ?? "\n\n";
			}
			lanesStr += serializeLaneBlock(board.lanes[i]!);
		}
		core = core.length > 0 ? `${core}${board.preambleAfterSep}${lanesStr}` : lanesStr;
	}

	if (includeArchive) {
		const archiveHeading = board.archiveHeadingLine || "## Archive";
		const archiveSection =
			board.archive.length === 0
				? `${board.archiveSeparatorLine}${board.archiveBeforeHeadingSep}${archiveHeading}`
				: `${board.archiveSeparatorLine}${board.archiveBeforeHeadingSep}${archiveHeading}${board.archiveAfterHeadingSep}${serializeCardListWithSeparators(board.archive, board.archiveCardSeparators)}`;
		core = `${core}${board.archiveBeforeSep}${archiveSection}`;
	}

	if (board.settingsFooter.length > 0) {
		core = core.length > 0 ? `${core}${board.settingsBeforeSep}${board.settingsFooter}` : board.settingsFooter;
	}

	if (core.length === 0) {
		let wsOut: string;
		if (board.rawWhitespaceOnly !== undefined) {
			wsOut = board.rawWhitespaceOnly;
		} else if (board.bofPrefix.length > 0 && board.eofSuffix.startsWith("\n")) {
			wsOut = `${board.bofPrefix}${board.eofSuffix.slice(1)}`;
		} else if (board.bofPrefix.length > 0) {
			wsOut = board.bofPrefix;
		} else if (board.eofSuffix.startsWith("\n")) {
			wsOut = board.eofSuffix.slice(1);
		} else {
			wsOut = board.eofSuffix;
		}
		const wsEol = board.eol === "\r\n" ? wsOut.replaceAll("\n", "\r\n") : wsOut;
		return board.hasBom ? `\uFEFF${wsEol}` : wsEol;
	}

	const fullLf = `${board.bofPrefix}${core}${board.eofSuffix}`;
	const withEol = board.eol === "\r\n" ? fullLf.replaceAll("\n", "\r\n") : fullLf;
	return board.hasBom ? `\uFEFF${withEol}` : withEol;
}

// ---------------------------------------------------------------------------
// Pure immutable board editing operations
// ---------------------------------------------------------------------------

export function normalizeLaneTitle(raw: string): string {
	return raw.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

export function normalizeCardTitle(raw: string): string {
	// Keep leading empty lines (`- [ ]\n  Sample`) and all interior continuation whitespace intact;
	// strip trailing blank/whitespace-only lines using the exact same `.trim() === ""` predicate as `parseLaneCardLines`!
	const lines = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n");
	while (lines.length > 1 && lines[lines.length - 1]!.trim() === "") {
		lines.pop();
	}
	return lines.join("\n");
}

function continuationFenceFlags(lines: readonly string[]): boolean[] {
	const flags: boolean[] = [];
	let fence: CardCodeFence | null = null;
	for (let i = 1; i < lines.length; i += 1) {
		const content = lines[i]!;
		if (content === "") {
			flags.push(fence !== null);
		} else {
			const step = advanceCardCodeFence(fence, content);
			fence = step.nextFence;
			flags.push(step.insideContent);
		}
	}
	return flags;
}

function findUniqueAnchorLis(
	oldCont: readonly string[],
	newCont: readonly string[],
	oldStart: number,
	oldEnd: number,
	newStart: number,
	newEnd: number,
): Array<{ readonly oldIdx: number; readonly newIdx: number }> {
	const oldIndexOrDup = new Map<string, number>();
	for (let i = oldStart; i < oldEnd; i += 1) {
		const line = oldCont[i]!;
		oldIndexOrDup.set(line, oldIndexOrDup.has(line) ? -1 : i);
	}
	const newCounts = new Map<string, number>();
	for (let j = newStart; j < newEnd; j += 1) {
		const line = newCont[j]!;
		if ((oldIndexOrDup.get(line) ?? -1) >= 0) {
			newCounts.set(line, (newCounts.get(line) ?? 0) + 1);
		}
	}

	const pairs: Array<{ readonly oldIdx: number; readonly newIdx: number }> = [];
	for (let j = newStart; j < newEnd; j += 1) {
		const line = newCont[j]!;
		if (newCounts.get(line) === 1) {
			const oldIdx = oldIndexOrDup.get(line);
			if (oldIdx !== undefined && oldIdx >= 0) {
				pairs.push({ oldIdx, newIdx: j });
			}
		}
	}

	if (pairs.length <= 1) return pairs;

	// O(K log K) Longest Increasing Subsequence over `oldIdx`
	const tails: number[] = [];
	const prev = new Int32Array(pairs.length).fill(-1);
	for (let k = 0; k < pairs.length; k += 1) {
		const target = pairs[k]!.oldIdx;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (pairs[tails[mid]!]!.oldIdx < target) lo = mid + 1;
			else hi = mid;
		}
		if (lo > 0) prev[k] = tails[lo - 1]!;
		tails[lo] = k;
	}

	const lis: Array<{ readonly oldIdx: number; readonly newIdx: number }> = [];
	let cur = tails[tails.length - 1]!;
	while (cur >= 0) {
		lis.push(pairs[cur]!);
		cur = prev[cur]!;
	}
	lis.reverse();
	return lis;
}

function alignContinuationSlice(
	oldCont: readonly string[],
	newCont: readonly string[],
	rawOldStart: number,
	rawOldEnd: number,
	rawNewStart: number,
	rawNewEnd: number,
	matchedOldForNew: Array<number | undefined>,
): void {
	let oldStart = rawOldStart;
	let oldEnd = rawOldEnd;
	let newStart = rawNewStart;
	let newEnd = rawNewEnd;

	while (oldStart < oldEnd && newStart < newEnd && oldCont[oldStart] === newCont[newStart]) {
		matchedOldForNew[newStart] = oldStart;
		oldStart += 1;
		newStart += 1;
	}
	while (oldStart < oldEnd && newStart < newEnd && oldCont[oldEnd - 1] === newCont[newEnd - 1]) {
		oldEnd -= 1;
		newEnd -= 1;
		matchedOldForNew[newEnd] = oldEnd;
	}

	const m = oldEnd - oldStart;
	const n = newEnd - newStart;
	if (m <= 0 || n <= 0) return;

	if (m * n <= 262_144) {
		const cols = n + 1;
		const dp = new Uint32Array((m + 1) * cols);
		for (let i = m - 1; i >= 0; i -= 1) {
			const rowOff = i * cols;
			const nextRowOff = (i + 1) * cols;
			const oldVal = oldCont[oldStart + i]!;
			for (let j = n - 1; j >= 0; j -= 1) {
				if (oldVal === newCont[newStart + j]!) {
					dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
				} else {
					const down = dp[nextRowOff + j]!;
					const right = dp[rowOff + j + 1]!;
					dp[rowOff + j] = down >= right ? down : right;
				}
			}
		}
		let i = 0;
		let j = 0;
		while (i < m && j < n) {
			if (oldCont[oldStart + i] === newCont[newStart + j]) {
				matchedOldForNew[newStart + j] = oldStart + i;
				i += 1;
				j += 1;
			} else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
				i += 1;
			} else {
				j += 1;
			}
		}
		return;
	}

	// Patience Diff unique-line anchors split arbitrarily large cards into small DP slices in O(N log N).
	const anchors = findUniqueAnchorLis(oldCont, newCont, oldStart, oldEnd, newStart, newEnd);
	if (anchors.length > 0) {
		let curOld = oldStart;
		let curNew = newStart;
		for (const anchor of anchors) {
			alignContinuationSlice(oldCont, newCont, curOld, anchor.oldIdx, curNew, anchor.newIdx, matchedOldForNew);
			matchedOldForNew[anchor.newIdx] = anchor.oldIdx;
			curOld = anchor.oldIdx + 1;
			curNew = anchor.newIdx + 1;
		}
		alignContinuationSlice(oldCont, newCont, curOld, oldEnd, curNew, newEnd, matchedOldForNew);
		return;
	}

	if (m === n) {
		for (let k = 0; k < m; k += 1) {
			if (oldCont[oldStart + k] === newCont[newStart + k]) {
				matchedOldForNew[newStart + k] = oldStart + k;
			}
		}
		return;
	}

	let oi = oldStart;
	for (let nj = newStart; nj < newEnd && oi < oldEnd; nj += 1) {
		const want = newCont[nj]!;
		const limit = Math.min(oldEnd, oi + 32);
		for (let scan = oi; scan < limit; scan += 1) {
			if (oldCont[scan] === want) {
				matchedOldForNew[nj] = scan;
				oi = scan + 1;
				break;
			}
		}
	}
}

/**
 * Reconcile edited `nextTitle` against `oldCard.rawLines` using Patience-anchored LCS
 * over continuation lines, retaining every verified matching prefix, interior and suffix raw line
 * (such as unescaped `  ## details`, `  ---`, or exact `"  "` blank lines) across multi-line edits of any size.
 */
function buildEditedCardRawLines(oldCard: KanbanCard, nextTitle: string): readonly string[] {
	const fresh = serializeFreshCardLines(oldCard.checked, oldCard.checkChar, nextTitle);
	if (!oldCard.rawLines) return fresh;
	const oldLines = oldCard.title.split("\n");
	const newLines = nextTitle.split("\n");
	if (oldCard.rawLines.length !== oldLines.length) return fresh;

	const line0 = newLines[0] === oldLines[0] ? oldCard.rawLines[0]! : fresh[0]!;
	const oldCont = oldLines.slice(1);
	const newCont = newLines.slice(1);
	const oldRawCont = oldCard.rawLines.slice(1);
	const freshCont = fresh.slice(1);
	const m = oldCont.length;
	const n = newCont.length;

	if (n === 0) {
		const single = [line0];
		const check = parseLaneCardLines(single, 1, "edited card");
		return !check.error && check.cards.length === 1 && check.cards[0]!.title === nextTitle ? single : fresh;
	}

	const matchedOldForNew = new Array<number | undefined>(n);
	alignContinuationSlice(oldCont, newCont, 0, m, 0, n, matchedOldForNew);

	const oldInsideFence = continuationFenceFlags(oldLines);
	const newInsideFence = continuationFenceFlags(newLines);

	const candidate: string[] = [line0];
	for (let j = 0; j < n; j += 1) {
		const oldIdx = matchedOldForNew[j];
		if (oldIdx !== undefined && oldInsideFence[oldIdx] === newInsideFence[j]) {
			candidate.push(oldRawCont[oldIdx]!);
		} else {
			candidate.push(freshCont[j]!);
		}
	}

	const verified = parseLaneCardLines(candidate, 1, "edited card");
	if (!verified.error && verified.cards.length === 1 && verified.cards[0]!.title === nextTitle) {
		return candidate;
	}
	return fresh;
}

/** Update ONLY the `- [c]` marker in `card.rawLines[0]`, retaining all remaining card bytes verbatim. */
function updateCardMarkerOnly(card: KanbanCard, nextChecked: boolean, nextCheckChar: string): KanbanCard {
	const marker = nextChecked ? (nextCheckChar !== " " && isSingleCodePoint(nextCheckChar) ? nextCheckChar : "x") : " ";
	if (card.rawLines && card.rawLines.length > 0) {
		const updatedFirst = card.rawLines[0]!.replace(/^- \[([^\r\n\]]+)\]/, `- [${marker}]`);
		return {
			...card,
			checked: nextChecked,
			checkChar: marker,
			rawLines: [updatedFirst, ...card.rawLines.slice(1)],
		};
	}
	return {
		...card,
		checked: nextChecked,
		checkChar: marker,
	};
}

function removeGapAt(separators: readonly string[], originalItemCount: number, removedIndex: number): string[] {
	if (originalItemCount <= 1 || separators.length === 0) return [];
	if (removedIndex <= 0) return separators.slice(1);
	if (removedIndex >= originalItemCount - 1) return separators.slice(0, originalItemCount - 2);
	const left = separators[removedIndex - 1] ?? "\n";
	const right = separators[removedIndex] ?? "\n";
	const merged = left.length >= right.length ? left : right;
	return [...separators.slice(0, removedIndex - 1), merged, ...separators.slice(removedIndex + 1)];
}

function insertGapAt(
	separators: readonly string[],
	itemCountBeforeInsert: number,
	insertIndex: number,
	fallbackGap = "\n",
): string[] {
	// Keep the original separator once. Never multiply large runs of source trivia.
	const fresh = (gap: string) => (gap.length > 128 ? "\n" : gap);
	if (itemCountBeforeInsert <= 0) return [];
	if (separators.length === 0) {
		return [fresh(fallbackGap)];
	}
	if (insertIndex <= 0) {
		return [fresh(separators[0] ?? fallbackGap), ...separators];
	}
	if (insertIndex >= itemCountBeforeInsert) {
		return [...separators, fresh(separators.at(-1) ?? fallbackGap)];
	}
	const gap = separators[insertIndex - 1] ?? fallbackGap;
	return [...separators.slice(0, insertIndex - 1), gap, fresh(gap), ...separators.slice(insertIndex)];
}

function preferredBoardCardGap(board: KanbanBoardDocument, lane?: KanbanLane): string {
	const laneSep = lane?.cardSeparators?.at(-1);
	if (laneSep) return laneSep;
	const existing = board.lanes.flatMap((l) => l.cardSeparators ?? []);
	if (existing.length > 0 && existing.every((sep) => sep === existing[0])) {
		return existing[0]!;
	}
	return "\n";
}

export function addLane(
	board: KanbanBoardDocument,
	rawTitle: string,
	options?: { readonly atIndex?: number | undefined; readonly id?: string | undefined },
): KanbanBoardDocument {
	const title = normalizeLaneTitle(rawTitle);
	if (!title || !board.editable) return board;
	const newLane: KanbanLane = {
		id: options?.id ?? makeKanbanId("lane"),
		title,
		rawHeadingLine: `## ${title}`,
		afterHeadingSep: "\n\n",
		cardSeparators: [],
		cards: [],
	};
	const insertAt =
		options?.atIndex === undefined ? board.lanes.length : Math.max(0, Math.min(options.atIndex, board.lanes.length));
	const nextLanes = [...board.lanes];
	nextLanes.splice(insertAt, 0, newLane);
	const nextInterSeps = insertGapAt(board.interLaneSeps, board.lanes.length, insertAt, "\n\n");
	return {
		...board,
		lanes: nextLanes,
		interLaneSeps: nextInterSeps,
	};
}

export function renameLane(board: KanbanBoardDocument, laneId: string, rawTitle: string): KanbanBoardDocument {
	const title = normalizeLaneTitle(rawTitle);
	if (!title || !board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId || lane.title === title) return lane;
		changed = true;
		const trailingHeadingWs = lane.rawHeadingLine ? (/([ \t]*)$/.exec(lane.rawHeadingLine)?.[1] ?? "") : "";
		return {
			...lane,
			title,
			rawHeadingLine: `## ${title}${trailingHeadingWs}`,
		};
	});
	return changed ? { ...board, lanes } : board;
}

/**
 * Whether `laneId` can be deleted without making an existing `## Archive` section ambiguous on reopen.
 */
export function canDeleteLane(board: KanbanBoardDocument, laneId: string): boolean {
	if (!board.editable) return false;
	if (!board.lanes.some((lane) => lane.id === laneId)) return false;
	if (board.lanes.length <= 1 && (board.hasArchiveSection || board.archive.length > 0)) {
		return false;
	}
	return true;
}

export function deleteLane(board: KanbanBoardDocument, laneId: string): KanbanBoardDocument {
	if (!canDeleteLane(board, laneId)) return board;
	const removeIdx = board.lanes.findIndex((lane) => lane.id === laneId);
	if (removeIdx === -1) return board;
	const nextLanes = board.lanes.filter((_, idx) => idx !== removeIdx);
	const nextInterSeps = removeGapAt(board.interLaneSeps, board.lanes.length, removeIdx);
	return {
		...board,
		lanes: nextLanes,
		interLaneSeps: nextInterSeps,
	};
}

export function moveLane(board: KanbanBoardDocument, laneId: string, toIndex: number): KanbanBoardDocument {
	if (!board.editable) return board;
	const fromIndex = board.lanes.findIndex((lane) => lane.id === laneId);
	if (fromIndex === -1) return board;
	const clamped = Math.max(0, Math.min(toIndex, board.lanes.length - 1));
	if (clamped === fromIndex) return board;
	const next = [...board.lanes];
	const [moved] = next.splice(fromIndex, 1);
	if (!moved) return board;
	next.splice(clamped, 0, moved);
	return { ...board, lanes: next };
}

export function addCard(
	board: KanbanBoardDocument,
	laneId: string,
	rawTitle: string,
	options?: {
		readonly atIndex?: number | undefined;
		readonly checked?: boolean | undefined;
		readonly checkChar?: string | undefined;
		readonly id?: string | undefined;
	},
): { readonly board: KanbanBoardDocument; readonly cardId?: string } {
	const title = normalizeCardTitle(rawTitle);
	if (!title.trim() || !board.editable) return { board };
	const checked = options?.checked ?? false;
	const rawCheckChar = options?.checkChar;
	const checkChar = checked
		? rawCheckChar && rawCheckChar !== " " && isSingleCodePoint(rawCheckChar)
			? rawCheckChar
			: "x"
		: " ";
	const cardId = options?.id ?? makeKanbanId("card");
	let added = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		added = true;
		const insertAt =
			options?.atIndex === undefined ? lane.cards.length : Math.max(0, Math.min(options.atIndex, lane.cards.length));
		const fallbackGap = preferredBoardCardGap(board, lane);
		const nextSeps = insertGapAt(lane.cardSeparators ?? [], lane.cards.length, insertAt, fallbackGap);
		const nextCards = [...lane.cards];
		nextCards.splice(insertAt, 0, { id: cardId, title, checked, checkChar });
		return {
			...lane,
			cardSeparators: nextSeps,
			cards: nextCards,
		};
	});
	return added ? { board: { ...board, lanes }, cardId } : { board };
}

export function updateCardTitle(
	board: KanbanBoardDocument,
	laneId: string,
	cardId: string,
	rawTitle: string,
): KanbanBoardDocument {
	if (!board.editable) return board;
	const eolNormalized = rawTitle.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
	const title = normalizeCardTitle(eolNormalized);
	if (!title.trim()) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		let laneChanged = false;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId) return card;
			if (eolNormalized === card.title || title === card.title) return card;
			changed = true;
			laneChanged = true;
			return {
				...card,
				title,
				rawLines: buildEditedCardRawLines(card, title),
			};
		});
		return laneChanged ? { ...lane, cards } : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function setCardChecked(
	board: KanbanBoardDocument,
	laneId: string,
	cardId: string,
	checked: boolean,
	customCheckChar?: string,
): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		let laneChanged = false;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId) return card;
			const desiredChar = checked
				? customCheckChar && customCheckChar !== " " && isSingleCodePoint(customCheckChar)
					? customCheckChar
					: card.checkChar !== " " && isSingleCodePoint(card.checkChar)
						? card.checkChar
						: "x"
				: " ";
			if (card.checked === checked && card.checkChar === desiredChar) return card;
			changed = true;
			laneChanged = true;
			return updateCardMarkerOnly(card, checked, desiredChar);
		});
		return laneChanged ? { ...lane, cards } : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function toggleCardChecked(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		let laneChanged = false;
		const cards = lane.cards.map((card) => {
			if (card.id !== cardId) return card;
			changed = true;
			laneChanged = true;
			const nextChecked = !card.checked;
			return updateCardMarkerOnly(card, nextChecked, card.checkChar);
		});
		return laneChanged ? { ...lane, cards } : lane;
	});
	return changed ? { ...board, lanes } : board;
}

export function deleteCard(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	let changed = false;
	const lanes = board.lanes.map((lane) => {
		if (lane.id !== laneId) return lane;
		const removeIdx = lane.cards.findIndex((card) => card.id === cardId);
		if (removeIdx === -1) return lane;
		changed = true;
		const nextCards = lane.cards.filter((_, idx) => idx !== removeIdx);
		const nextSeps = removeGapAt(lane.cardSeparators ?? [], lane.cards.length, removeIdx);
		return { ...lane, cards: nextCards, cardSeparators: nextSeps };
	});
	return changed ? { ...board, lanes } : board;
}

export function archiveCard(board: KanbanBoardDocument, laneId: string, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	const lane = board.lanes.find((item) => item.id === laneId);
	if (!lane) return board;
	const removeIdx = lane.cards.findIndex((card) => card.id === cardId);
	if (removeIdx === -1) return board;
	const target = lane.cards[removeIdx]!;
	const archivedCard = updateCardMarkerOnly(target, true, target.checkChar);
	const archiveGap = board.archiveCardSeparators.at(-1) ?? preferredBoardCardGap(board, lane);
	const nextArchiveSeps = insertGapAt(
		board.archiveCardSeparators,
		board.archive.length,
		board.archive.length,
		archiveGap,
	);

	return {
		...board,
		lanes: board.lanes.map((item) => {
			if (item.id !== laneId) return item;
			return {
				...item,
				cards: item.cards.filter((_, idx) => idx !== removeIdx),
				cardSeparators: removeGapAt(item.cardSeparators ?? [], item.cards.length, removeIdx),
			};
		}),
		archive: [...board.archive, archivedCard],
		archiveCardSeparators: nextArchiveSeps,
	};
}

export function deleteArchivedCard(board: KanbanBoardDocument, cardId: string): KanbanBoardDocument {
	if (!board.editable) return board;
	const archiveIdx = board.archive.findIndex((card) => card.id === cardId);
	if (archiveIdx === -1) return board;
	return {
		...board,
		archive: board.archive.filter((_, idx) => idx !== archiveIdx),
		archiveCardSeparators: removeGapAt(board.archiveCardSeparators, board.archive.length, archiveIdx),
	};
}

export function restoreArchivedCard(
	board: KanbanBoardDocument,
	cardId: string,
	targetLaneId?: string,
	atIndex?: number,
): KanbanBoardDocument {
	if (!board.editable) return board;
	const archiveIdx = board.archive.findIndex((card) => card.id === cardId);
	if (archiveIdx === -1) return board;
	const archived = board.archive[archiveIdx]!;
	const nextArchive = board.archive.filter((_, idx) => idx !== archiveIdx);
	const nextArchiveSeps = removeGapAt(board.archiveCardSeparators, board.archive.length, archiveIdx);
	const restoredCard = updateCardMarkerOnly(archived, false, " ");

	if (board.lanes.length === 0) {
		return {
			...board,
			lanes: [
				{
					id: makeKanbanId("lane"),
					title: "Backlog",
					rawHeadingLine: "## Backlog",
					afterHeadingSep: "\n\n",
					cardSeparators: [],
					cards: [restoredCard],
				},
			],
			interLaneSeps: [],
			archive: nextArchive,
			archiveCardSeparators: nextArchiveSeps,
		};
	}

	const destLane =
		(targetLaneId ? board.lanes.find((lane) => lane.id === targetLaneId) : undefined) ?? board.lanes[0]!;
	return {
		...board,
		lanes: board.lanes.map((lane) => {
			if (lane.id !== destLane.id) return lane;
			const insertAt = atIndex === undefined ? lane.cards.length : Math.max(0, Math.min(atIndex, lane.cards.length));
			const fallbackGap = preferredBoardCardGap(board, lane);
			const nextCards = [...lane.cards];
			nextCards.splice(insertAt, 0, restoredCard);
			return {
				...lane,
				cards: nextCards,
				cardSeparators: insertGapAt(lane.cardSeparators ?? [], lane.cards.length, insertAt, fallbackGap),
			};
		}),
		archive: nextArchive,
		archiveCardSeparators: nextArchiveSeps,
	};
}

/**
 * Move or reorder a card within a lane or across lanes.
 * Same-lane reorder keeps positional `cardSeparators` (matching `moveLane`), while cross-lane moves
 * split/merge only the affected slot gap and preserve `separators.length === cards.length - 1`.
 */
export function moveCard(
	board: KanbanBoardDocument,
	move: {
		readonly cardId: string;
		readonly fromLaneId: string;
		readonly toLaneId: string;
		readonly toIndex?: number;
	},
): KanbanBoardDocument {
	if (!board.editable) return board;
	const fromLane = board.lanes.find((lane) => lane.id === move.fromLaneId);
	const toLane = board.lanes.find((lane) => lane.id === move.toLaneId);
	if (!fromLane || !toLane) return board;

	const fromIndex = fromLane.cards.findIndex((card) => card.id === move.cardId);
	if (fromIndex === -1) return board;
	const card = fromLane.cards[fromIndex]!;

	if (move.fromLaneId === move.toLaneId) {
		const rawTarget = move.toIndex ?? fromLane.cards.length - 1;
		const targetIndex = Math.max(0, Math.min(rawTarget, fromLane.cards.length - 1));
		if (targetIndex === fromIndex) return board;

		const reordered = [...fromLane.cards];
		reordered.splice(fromIndex, 1);
		reordered.splice(targetIndex, 0, card);
		const positionalSeps = (fromLane.cardSeparators ?? []).slice(0, Math.max(0, reordered.length - 1));
		return {
			...board,
			lanes: board.lanes.map((lane) =>
				lane.id === fromLane.id ? { ...lane, cards: reordered, cardSeparators: positionalSeps } : lane,
			),
		};
	}

	const destCards = toLane.cards.filter((item) => item.id !== card.id);
	const insertAt = Math.max(0, Math.min(move.toIndex ?? destCards.length, destCards.length));
	const destFallbackGap = preferredBoardCardGap(board, toLane);
	const nextDestSeps = insertGapAt(toLane.cardSeparators ?? [], destCards.length, insertAt, destFallbackGap);
	destCards.splice(insertAt, 0, card);

	const nextSourceSeps = removeGapAt(fromLane.cardSeparators ?? [], fromLane.cards.length, fromIndex);

	return {
		...board,
		lanes: board.lanes.map((lane) => {
			if (lane.id === move.fromLaneId) {
				return {
					...lane,
					cards: lane.cards.filter((item) => item.id !== card.id),
					cardSeparators: nextSourceSeps,
				};
			}
			if (lane.id === move.toLaneId) {
				return {
					...lane,
					cards: destCards,
					cardSeparators: nextDestSeps,
				};
			}
			return lane;
		}),
	};
}
