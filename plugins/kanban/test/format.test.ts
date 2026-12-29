import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	addCard,
	addLane,
	archiveCard,
	deleteCard,
	deleteLane,
	escapeCardLine,
	moveCard,
	moveLane,
	parseKanbanMarkdown,
	renameLane,
	restoreArchivedCard,
	serializeKanbanMarkdown,
	toggleCardChecked,
	unescapeCardLine,
	updateCardTitle,
} from "../board-format.ts";
import {
	isKanbanBoardPath,
	parseWikiLinkInner,
	resolveBoardLinkTargetPath,
	tokenizeCardInline,
} from "../board-links.ts";
import { applyKanbanOperations, diffKanbanBoards, readKanbanOutline } from "../board-ops.ts";

const STARTER_BOARD = `---

## Backlog

- [ ] Explore new ideas
- [ ] Read the docs

## In Progress

- [ ] Set up workspace
- [ ] Try the kanban editor

## Done

- [x] Install PiClaw
`;

describe("board-format parser & serializer", () => {
	it("round-trips the starter board byte-for-byte", () => {
		const parsed = parseKanbanMarkdown(STARTER_BOARD);
		assert.equal(parsed.editable, true);
		assert.equal(parsed.lanes.length, 3);
		assert.deepEqual(
			parsed.lanes.map((l) => l.title),
			["Backlog", "In Progress", "Done"],
		);
		assert.deepEqual(
			parsed.lanes[0]!.cards.map((c) => ({ title: c.title, checked: c.checked })),
			[
				{ title: "Explore new ideas", checked: false },
				{ title: "Read the docs", checked: false },
			],
		);
		assert.equal(parsed.lanes[2]!.cards[0]!.checked, true);
		assert.equal(serializeKanbanMarkdown(parsed), STARTER_BOARD);
	});

	it("preserves UTF-8 BOM, CRLF line endings, frontmatter, preamble notes, Archive and kanban:settings", () => {
		const raw = [
			"\uFEFF---",
			"kanban-plugin: board",
			"owner: core",
			"---",
			"",
			"# Platform Roadmap",
			"",
			"Introductory context that must survive card movement.",
			"",
			"## Ready",
			"",
			"- [ ] Draft specification",
			"  Include migration steps",
			"",
			"  Keep blank paragraph gap",
			"- [X] Custom uppercase marker",
			"",
			"---",
			"",
			"## Archive",
			"",
			"- [x] Shipped prototype",
			"",
			"%% kanban:settings",
			"```",
			'{"kanban-plugin":"board","lane-width":272}',
			"```",
			"%%",
			"",
		].join("\r\n");

		const parsed = parseKanbanMarkdown(raw);
		assert.equal(parsed.editable, true);
		assert.equal(parsed.hasBom, true);
		assert.equal(parsed.eol, "\r\n");
		assert.equal(parsed.lanes.length, 1);
		assert.equal(parsed.lanes[0]!.cards.length, 2);
		assert.equal(
			parsed.lanes[0]!.cards[0]!.title,
			"Draft specification\nInclude migration steps\n\nKeep blank paragraph gap",
		);
		assert.equal(parsed.lanes[0]!.cards[1]!.checkChar, "X");
		assert.equal(parsed.archive.length, 1);
		assert.equal(parsed.archive[0]!.title, "Shipped prototype");
		assert.equal(serializeKanbanMarkdown(parsed), raw);
	});

	it("maintains an exact backslash bijection for # and --- prefixes on card lines", () => {
		for (const sample of ["#tag", "\\#tag", "\\\\#tag", "---", "\\---", "## heading", "plain text"]) {
			assert.equal(unescapeCardLine(escapeCardLine(sample)), sample);
		}
		assert.equal(escapeCardLine("#issue"), "\\#issue");
		assert.equal(escapeCardLine("---"), "\\---");

		let board = parseKanbanMarkdown("## Backlog\n");
		const laneId = board.lanes[0]!.id;
		board = addCard(board, laneId, "#urgent\n---\n  indented detail\n\\#literal-backslash").board;
		const serialized = serializeKanbanMarkdown(board);
		assert.match(serialized, /- \[ \] \\#urgent\n {2}\\---\n {4}indented detail\n {2}\\\\#literal-backslash/);

		const reopened = parseKanbanMarkdown(serialized);
		assert.equal(reopened.editable, true);
		assert.equal(reopened.lanes[0]!.cards[0]!.title, "#urgent\n---\n  indented detail\n\\#literal-backslash");
	});

	it("supports card create, edit, complete, delete, reorder, cross-lane move, archive and restore", () => {
		let board = parseKanbanMarkdown(STARTER_BOARD);
		const [backlog, doing, done] = board.lanes;
		assert.ok(backlog && doing && done);

		const added = addCard(board, backlog.id, "Link [[../shared/ops|Shared ops]]");
		board = added.board;
		assert.ok(added.cardId);

		// Reorder within Backlog to index 0
		board = moveCard(board, {
			cardId: added.cardId,
			fromLaneId: backlog.id,
			toLaneId: backlog.id,
			toIndex: 0,
		});
		assert.equal(board.lanes[0]!.cards[0]!.id, added.cardId);

		// Move across lanes to In Progress index 1
		board = moveCard(board, {
			cardId: added.cardId,
			fromLaneId: backlog.id,
			toLaneId: doing.id,
			toIndex: 1,
		});
		assert.equal(board.lanes[0]!.cards.length, 2);
		assert.equal(board.lanes[1]!.cards[1]!.id, added.cardId);

		// Edit title and complete
		board = updateCardTitle(board, doing.id, added.cardId, "Updated [[ops-roadmap]]\nSecond line");
		board = toggleCardChecked(board, doing.id, added.cardId);
		assert.equal(board.lanes[1]!.cards[1]!.checked, true);

		// Add, rename, reorder and delete lanes
		board = addLane(board, "Review");
		const reviewId = board.lanes[3]!.id;
		board = renameLane(board, reviewId, "QA Review");
		board = moveLane(board, reviewId, 2);
		assert.equal(board.lanes[2]!.title, "QA Review");
		board = deleteLane(board, reviewId);
		assert.equal(board.lanes.length, 3);

		// Archive and restore
		board = archiveCard(board, doing.id, added.cardId);
		assert.equal(board.archive.length, 1);
		assert.equal(board.archive[0]!.checked, true);
		board = restoreArchivedCard(board, added.cardId, done.id);
		assert.equal(board.archive.length, 0);
		assert.equal(board.lanes[2]!.cards.at(-1)?.checked, false);

		// Delete card and round-trip
		board = deleteCard(board, done.id, added.cardId);
		const markdown = serializeKanbanMarkdown(board);
		const reopened = parseKanbanMarkdown(markdown);
		assert.equal(reopened.editable, true);
		assert.deepEqual(
			reopened.lanes.map((l) => ({
				title: l.title,
				cards: l.cards.map((c) => ({ title: c.title, checked: c.checked })),
			})),
			board.lanes.map((l) => ({
				title: l.title,
				cards: l.cards.map((c) => ({ title: c.title, checked: c.checked })),
			})),
		);
	});

	it("refuses lossy writes on malformed or unsupported Markdown structures", () => {
		const unsupportedFixtures: Array<[string, string]> = [
			["unclosed frontmatter", "---\nkanban-plugin: board\n## Backlog\n\n- [ ] Task\n"],
			["orphan task before lanes", "- [ ] Orphan item\n\n## Backlog\n\n- [ ] Task\n"],
			["non-BMP orphan task before lanes", "- [🟡] Unassigned\n\n## Backlog\n\n- [ ] Task\n"],
			["non-BMP task inside unclosed frontmatter", "---\n- [🟡] Unassigned\n---\n\n## Backlog\n\n- [ ] Task\n"],
			["unindented paragraph inside lane", "## Backlog\n\nFreeform paragraph\n\n- [ ] Task\n"],
			["plain non-task bullet inside lane", "## Backlog\n\n- Plain bullet\n- [ ] Task\n"],
			["subheading inside lane", "## Backlog\n\n### Sub-group\n\n- [ ] Task\n"],
			["fenced code block inside lane", "## Backlog\n\n```ts\nconst x = 1;\n```\n"],
			["non-Archive section after ---", "## Backlog\n\n- [ ] Task\n\n---\n\n## Notes\n\n- [ ] Item\n"],
			["unclosed kanban:settings", "## Backlog\n\n- [ ] Task\n\n%% kanban:settings\n```\n{}\n```\n"],
			["trailing text after kanban:settings", "## Backlog\n\n%% kanban:settings\n{}\n%%\nExtra line\n"],
			["third-level headings without lanes", "### Not a lane\n\n- [ ] Task\n"],
			["bare CR line endings", "## Backlog\r- [ ] Task\r"],
			[
				"unclosed frontmatter followed by archive separator",
				"---\nowner: me\n## Active\n- [ ] Foo\n---\n## Archive\n- [x] old\n",
			],
			["mixed LF and CRLF line endings", "## Backlog\r\n\r\n- [ ] First\n- [ ] Second\r\n"],
			[
				"stray separator before first lane after closed frontmatter",
				"---\nkanban-plugin: board\n---\n\n---\n\n## Archive\n\n- [x] old\n",
			],
			["tab-indented continuation inside active card", "## Backlog\n\n- [ ] Code sample\n\t\tlet x = 1;\n"],
			[
				"tab-indented continuation inside archived card",
				"## Backlog\n\n- [ ] Task\n\n---\n\n## ARCHIVE\n\n- [x] Old code\n\t\tlet x = 1;\n",
			],
			[
				"tab-only blank line inside fenced snippet in card",
				"## Backlog\n\n- [ ] Code sample\n  ```js\n  start\n\t\t\n  end\n  ```\n",
			],
			["double-space ATX H2 heading in preamble", "##  Backlog\n\n- [ ] Task\n"],
			["tab-separated ATX H2 heading in preamble", "##\tBacklog\n\n- [ ] Task\n"],
			["1-space indented ATX H2 heading", " ## Backlog\n\n- [ ] Task\n"],
			["3-space indented ATX H2 heading", "   ## Backlog\n\n- [ ] Task\n"],
			["indented H3 heading in lane-less board", "  ### Subheading\n"],
		];

		for (const [label, input] of unsupportedFixtures) {
			const parsed = parseKanbanMarkdown(input);
			assert.equal(parsed.editable, false, `Expected "${label}" to be non-editable`);
			assert.ok(parsed.unsupportedReason, `Expected unsupportedReason for "${label}"`);
			assert.throws(
				() => serializeKanbanMarkdown(parsed),
				/unsupported|unclosed|expected|before|after|mixed|separator/i,
			);
		}
	});

	it("preserves unchecked/custom archive markers, empty Archive sections, non-BMP task markers, and refuses last-lane deletion with Archive", () => {
		// 1. Unchecked card in Archive and non-BMP marker in lane + Archive must round-trip untouched when editing another card
		const rawWithArchive = [
			"## Active",
			"",
			"- [🟢] Non-BMP marker card",
			"- [ ] Editable card",
			"",
			"---",
			"",
			"## Archive",
			"",
			"- [ ] Unchecked archived item",
			"- [🟣] Non-BMP archived item",
			"",
		].join("\n");

		let board = parseKanbanMarkdown(rawWithArchive);
		assert.equal(board.editable, true);
		board = updateCardTitle(board, board.lanes[0]!.id, board.lanes[0]!.cards[1]!.id, "Edited card");
		const saved = serializeKanbanMarkdown(board);
		assert.match(saved, /- \[🟢\] Non-BMP marker card/);
		assert.match(saved, /## Archive\n\n- \[ \] Unchecked archived item\n- \[🟣\] Non-BMP archived item/);

		// 2. Empty Archive section must be preserved across edits
		const emptyArchiveRaw = "## Active\n\n- [ ] Task\n\n---\n\n## Archive\n";
		let emptyArcBoard = parseKanbanMarkdown(emptyArchiveRaw);
		assert.equal(emptyArcBoard.editable, true);
		emptyArcBoard = toggleCardChecked(
			emptyArcBoard,
			emptyArcBoard.lanes[0]!.id,
			emptyArcBoard.lanes[0]!.cards[0]!.id,
		);
		const savedEmptyArc = serializeKanbanMarkdown(emptyArcBoard);
		assert.equal(savedEmptyArc, "## Active\n\n- [x] Task\n\n---\n\n## Archive\n");

		// 3. Deleting the last active lane when an Archive section exists must be refused so Archive never reopens as an active lane
		const afterRefusedDelete = deleteLane(board, board.lanes[0]!.id);
		assert.equal(afterRefusedDelete.lanes.length, 1);
		const reopened = parseKanbanMarkdown(serializeKanbanMarkdown(afterRefusedDelete));
		assert.equal(reopened.lanes.length, 1);
		assert.equal(reopened.lanes[0]!.title, "Active");
		assert.equal(reopened.archive.length, 2);

		// 4. Custom "## ARCHIVE" heading casing and untouched archive spacing survive active-lane edits verbatim
		const upperArchiveRaw =
			"## Active\n\n- [ ] Toggle me\n\n---\n\n## ARCHIVE\n\n- [ ] Keep exact archive\n\n- [x] Second archived\n";
		let upperBoard = parseKanbanMarkdown(upperArchiveRaw);
		assert.equal(upperBoard.editable, true);
		upperBoard = toggleCardChecked(upperBoard, upperBoard.lanes[0]!.id, upperBoard.lanes[0]!.cards[0]!.id);
		assert.equal(
			serializeKanbanMarkdown(upperBoard),
			"## Active\n\n- [x] Toggle me\n\n---\n\n## ARCHIVE\n\n- [ ] Keep exact archive\n\n- [x] Second archived\n",
		);

		// 5. Spaces-only line inside a 2-space-indented fenced code snippet (`     ` = 2-space indent + 3 code spaces)
		// must preserve all 3 code spaces across checkbox toggle, card title edit, cross-lane move, and lane rename!
		const codeCardRaw = [
			"## Backlog",
			"",
			"- [ ] Snippet card",
			"  ```js",
			"  start",
			"     ",
			"  end",
			"  ```",
			"",
			"- [ ] Spaced sibling",
			"",
			"## Done",
			"",
		].join("\n");

		const parsedCode = parseKanbanMarkdown(codeCardRaw);
		assert.equal(parsedCode.editable, true);
		assert.equal(parsedCode.lanes[0]!.cards[0]!.title, "Snippet card\n```js\nstart\n   \nend\n```");

		// Checkbox-only toggle preserves both the 3 code spaces AND the blank line before Spaced sibling
		const toggledCode = toggleCardChecked(parsedCode, parsedCode.lanes[0]!.id, parsedCode.lanes[0]!.cards[0]!.id);
		const toggledMd = serializeKanbanMarkdown(toggledCode);
		assert.equal(toggledMd, codeCardRaw.replace("- [ ] Snippet card", "- [x] Snippet card"));
		assert.equal(
			parseKanbanMarkdown(toggledMd).lanes[0]!.cards[0]!.title,
			"Snippet card\n```js\nstart\n   \nend\n```",
		);

		// Editing the card heading while keeping the snippet preserves the 3 code spaces on serialize -> reopen
		const editedCode = updateCardTitle(
			toggledCode,
			toggledCode.lanes[0]!.id,
			toggledCode.lanes[0]!.cards[0]!.id,
			"Renamed snippet\n```js\nstart\n   \nend\n```",
		);
		const editedMd = serializeKanbanMarkdown(editedCode);
		assert.match(editedMd, / {2}start\n {5}\n {2}end/);
		assert.equal(
			parseKanbanMarkdown(editedMd).lanes[0]!.cards[0]!.title,
			"Renamed snippet\n```js\nstart\n   \nend\n```",
		);

		// Renaming the lane preserves inter-card blank lines and card code spaces
		const renamedLaneBoard = renameLane(toggledCode, toggledCode.lanes[0]!.id, "Ready");
		assert.equal(
			serializeKanbanMarkdown(renamedLaneBoard),
			codeCardRaw.replace("## Backlog", "## Ready").replace("- [ ] Snippet card", "- [x] Snippet card"),
		);

		// Moving the card to Done preserves the 3 code spaces
		const movedCode = moveCard(toggledCode, {
			cardId: toggledCode.lanes[0]!.cards[0]!.id,
			fromLaneId: toggledCode.lanes[0]!.id,
			toLaneId: toggledCode.lanes[1]!.id,
		});
		const movedMd = serializeKanbanMarkdown(movedCode);
		assert.equal(parseKanbanMarkdown(movedMd).lanes[1]!.cards[0]!.title, "Snippet card\n```js\nstart\n   \nend\n```");
	});

	it("preserves Kaito's full operation matrix: fenced spaces, loose lists, multi-blank block gaps and unterminated EOF", () => {
		// 1. Exact Kaito checkbox + archive + restore fixture on fenced spaces-only line
		const kaitoInput = [
			"## Inbox",
			"",
			"- [ ] Run sample",
			"  ```txt",
			"  start",
			"     ",
			"  end",
			"  ```",
			"",
		].join("\n");
		const kb = parseKanbanMarkdown(kaitoInput);
		assert.equal(
			serializeKanbanMarkdown(toggleCardChecked(kb, kb.lanes[0]!.id, kb.lanes[0]!.cards[0]!.id)),
			kaitoInput.replace("- [ ] Run sample", "- [x] Run sample"),
		);

		const archivedKb = archiveCard(kb, kb.lanes[0]!.id, kb.lanes[0]!.cards[0]!.id);
		const archivedMd = serializeKanbanMarkdown(archivedKb);
		assert.match(archivedMd, / {2}start\n {5}\n {2}end/);
		const restoredKb = restoreArchivedCard(archivedKb, archivedKb.archive[0]!.id);
		assert.equal(serializeKanbanMarkdown(restoredKb), kaitoInput);

		// 2. Creating and editing a card with spaces-only code line round-trips identically on reopen
		const sampleTitle = ["Sample", "```txt", "start", "   ", "end", "```"].join("\n");
		const created = addCard(parseKanbanMarkdown("## Inbox\n"), "", sampleTitle);
		assert.equal(created.cardId, undefined);
		const baseInbox = parseKanbanMarkdown("## Inbox\n");
		const addedSample = addCard(baseInbox, baseInbox.lanes[0]!.id, sampleTitle);
		const reopenedAdded = parseKanbanMarkdown(serializeKanbanMarkdown(addedSample.board));
		assert.equal(reopenedAdded.lanes[0]!.cards[0]!.title, sampleTitle);

		// 3. Loose Markdown list (`- [ ] A\n\n- [ ] B\n\n- [ ] C\n`) across ALL card and lane operations
		const looseRaw = "## Inbox\n\n- [ ] A\n\n- [ ] B\n\n- [ ] C\n\n## Next\n\n- [ ] X\n\n- [ ] Y\n";
		const loose = parseKanbanMarkdown(looseRaw);
		const [inbox, next] = loose.lanes;
		assert.ok(inbox && next);

		// Toggle A -> B and C remain separated by `\n\n`
		assert.equal(
			serializeKanbanMarkdown(toggleCardChecked(loose, inbox.id, inbox.cards[0]!.id)),
			looseRaw.replace("- [ ] A", "- [x] A"),
		);

		// Edit A -> B and C remain separated by `\n\n`
		assert.equal(
			serializeKanbanMarkdown(updateCardTitle(loose, inbox.id, inbox.cards[0]!.id, "A edited")),
			looseRaw.replace("- [ ] A", "- [ ] A edited"),
		);

		// Rename lane -> A, B, C remain separated by `\n\n`
		assert.equal(
			serializeKanbanMarkdown(renameLane(loose, inbox.id, "Triage")),
			looseRaw.replace("## Inbox", "## Triage"),
		);

		// Add card D to loose lane -> uses `\n\n` gap, keeping list loose
		assert.equal(
			serializeKanbanMarkdown(addCard(loose, inbox.id, "D").board),
			looseRaw.replace("\n\n## Next", "\n\n- [ ] D\n\n## Next"),
		);

		// Delete first, middle, or last card -> remaining cards stay separated by `\n\n`
		assert.equal(
			serializeKanbanMarkdown(deleteCard(loose, inbox.id, inbox.cards[0]!.id)),
			"## Inbox\n\n- [ ] B\n\n- [ ] C\n\n## Next\n\n- [ ] X\n\n- [ ] Y\n",
		);
		assert.equal(
			serializeKanbanMarkdown(deleteCard(loose, inbox.id, inbox.cards[1]!.id)),
			"## Inbox\n\n- [ ] A\n\n- [ ] C\n\n## Next\n\n- [ ] X\n\n- [ ] Y\n",
		);
		assert.equal(
			serializeKanbanMarkdown(deleteCard(loose, inbox.id, inbox.cards[2]!.id)),
			"## Inbox\n\n- [ ] A\n\n- [ ] B\n\n## Next\n\n- [ ] X\n\n- [ ] Y\n",
		);

		// Same-lane reorder (including 2-card loose lane `Next`!) preserves `\n\n`
		assert.equal(
			serializeKanbanMarkdown(
				moveCard(loose, { cardId: inbox.cards[0]!.id, fromLaneId: inbox.id, toLaneId: inbox.id, toIndex: 1 }),
			),
			"## Inbox\n\n- [ ] B\n\n- [ ] A\n\n- [ ] C\n\n## Next\n\n- [ ] X\n\n- [ ] Y\n",
		);
		assert.equal(
			serializeKanbanMarkdown(
				moveCard(loose, { cardId: next.cards[0]!.id, fromLaneId: next.id, toLaneId: next.id, toIndex: 1 }),
			),
			"## Inbox\n\n- [ ] A\n\n- [ ] B\n\n- [ ] C\n\n## Next\n\n- [ ] Y\n\n- [ ] X\n",
		);

		// Cross-lane move from loose `Inbox` to loose `Next` preserves `\n\n` in both lanes
		assert.equal(
			serializeKanbanMarkdown(
				moveCard(loose, { cardId: inbox.cards[0]!.id, fromLaneId: inbox.id, toLaneId: next.id, toIndex: 1 }),
			),
			"## Inbox\n\n- [ ] B\n\n- [ ] C\n\n## Next\n\n- [ ] X\n\n- [ ] A\n\n- [ ] Y\n",
		);

		// 4. Multi-blank-line preamble / inter-lane / archive / settings gaps AND missing final newline (unterminated EOF)
		const unterminatedCustomGaps = [
			"---",
			"owner: core",
			"---",
			"",
			"",
			"## First",
			"",
			"- [ ] Item 1",
			"",
			"",
			"## Second",
			"",
			"- [ ] Item 2",
			"",
			"",
			"---",
			"",
			"",
			"## ARCHIVE",
			"",
			"- [x] Old",
			"",
			"",
			"%% kanban:settings",
			"{}",
			"%%",
		].join("\n"); // Note: NO trailing `\n`!

		const customDoc = parseKanbanMarkdown(unterminatedCustomGaps);
		assert.equal(customDoc.editable, true);
		assert.equal(serializeKanbanMarkdown(customDoc), unterminatedCustomGaps);

		// Whole-lane reorder preserves preamble gap, inter-lane gap, archive gap, settings gap and unterminated EOF!
		const swappedLanes = moveLane(customDoc, customDoc.lanes[0]!.id, 1);
		const swappedOut = serializeKanbanMarkdown(swappedLanes);
		assert.equal(swappedOut.endsWith("\n"), false);
		assert.match(
			swappedOut,
			/---\n\n\n## Second\n\n- \[ \] Item 2\n\n\n## First\n\n- \[ \] Item 1\n\n\n---\n\n\n## ARCHIVE/,
		);
		assert.match(swappedOut, /- \[x\] Old\n\n\n%% kanban:settings\n\{\}\n%%$/);

		// Adding a card or lane to an originally unterminated board does NOT force a trailing LF!
		const addedCardUnsub = addCard(customDoc, customDoc.lanes[0]!.id, "Item 1b").board;
		assert.equal(serializeKanbanMarkdown(addedCardUnsub).endsWith("%%"), true);
		const addedLaneUnsub = addLane(customDoc, "Third");
		assert.equal(serializeKanbanMarkdown(addedLaneUnsub).endsWith("%%"), true);
	});

	it("preserves leading document blank lines, heterogeneous gap counts on mid-lane inserts, and positional gaps on same-lane reorders", () => {
		// 1. Leading LF before first lane survives parse->serialize and double checkbox toggle identically
		const leadingLfBoard = "\n## Inbox\n- [ ] A\n";
		const parsedLeading = parseKanbanMarkdown(leadingLfBoard);
		assert.equal(parsedLeading.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedLeading), leadingLfBoard);
		const toggledOnce = toggleCardChecked(
			parsedLeading,
			parsedLeading.lanes[0]!.id,
			parsedLeading.lanes[0]!.cards[0]!.id,
		);
		assert.equal(serializeKanbanMarkdown(toggledOnce), "\n## Inbox\n- [x] A\n");
		const toggledTwice = toggleCardChecked(toggledOnce, toggledOnce.lanes[0]!.id, toggledOnce.lanes[0]!.cards[0]!.id);
		assert.equal(serializeKanbanMarkdown(toggledTwice), leadingLfBoard);

		// 2. Settings-only file with leading blank lines preserves them
		const leadingSettings = "\n\n%% kanban:settings\n{}\n%%\n";
		const parsedSettings = parseKanbanMarkdown(leadingSettings);
		assert.equal(parsedSettings.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedSettings), leadingSettings);
		assert.equal(
			serializeKanbanMarkdown(addLane(parsedSettings, "Inbox")),
			"\n\n## Inbox\n\n%% kanban:settings\n{}\n%%\n",
		);

		// 3. Cross-lane insert at index 1 into heterogeneous `X\n\nY\n\n\n\nZ` keeps `separators.length === cards.length - 1` and preserves `Y\n\n\n\nZ`
		const heteroRaw = "## Source\n\n- [ ] W\n\n## Dest\n\n- [ ] X\n\n- [ ] Y\n\n\n\n- [ ] Z\n";
		const hetero = parseKanbanMarkdown(heteroRaw);
		const [srcLane, dstLane] = hetero.lanes;
		assert.ok(srcLane && dstLane);

		const crossInserted = moveCard(hetero, {
			cardId: srcLane.cards[0]!.id,
			fromLaneId: srcLane.id,
			toLaneId: dstLane.id,
			toIndex: 1,
		});
		const updatedDst = crossInserted.lanes[1]!;
		assert.equal(updatedDst.cards.length, 4);
		assert.equal(updatedDst.cardSeparators?.length, 3);
		assert.equal(
			serializeKanbanMarkdown(crossInserted),
			"## Source\n\n## Dest\n\n- [ ] X\n\n- [ ] W\n\n- [ ] Y\n\n\n\n- [ ] Z\n",
		);

		// Subsequent addCard after mid-lane insert keeps exact separator invariant and preserves `Y\n\n\n\nZ`
		const afterAdd = addCard(crossInserted, updatedDst.id, "Tail").board;
		assert.equal(afterAdd.lanes[1]!.cards.length, 5);
		assert.equal(afterAdd.lanes[1]!.cardSeparators?.length, 4);
		assert.match(serializeKanbanMarkdown(afterAdd), /- \[ \] Y\n\n\n\n- \[ \] Z\n\n\n\n- \[ \] Tail\n$/);

		// 4. Same-lane reorder keeps positional separators like `moveLane`
		const sameReordered = moveCard(hetero, {
			cardId: dstLane.cards[0]!.id,
			fromLaneId: dstLane.id,
			toLaneId: dstLane.id,
			toIndex: 2,
		});
		assert.equal(sameReordered.lanes[1]!.cardSeparators?.length, 2);
		assert.equal(
			serializeKanbanMarkdown(sameReordered),
			"## Source\n\n- [ ] W\n\n## Dest\n\n- [ ] Y\n\n- [ ] Z\n\n\n\n- [ ] X\n",
		);

		// 5. Whitespace-only input `"   \n\n"` -> addLane("Inbox") -> addCard("body") keeps `"   \n\n"` in document prefix and never glues spaces onto `"body"`
		const wsOnly = "   \n\n";
		const parsedWsOnly = parseKanbanMarkdown(wsOnly);
		assert.equal(parsedWsOnly.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedWsOnly), wsOnly);
		const wsWithLane = addLane(parsedWsOnly, "Inbox");
		const wsWithCard = addCard(wsWithLane, wsWithLane.lanes[0]!.id, "body").board;
		const wsSaved = serializeKanbanMarkdown(wsWithCard);
		const wsReopened = parseKanbanMarkdown(wsSaved);
		assert.equal(wsReopened.editable, true);
		assert.equal(wsReopened.lanes[0]!.cards[0]!.title, "body");
		assert.equal(serializeKanbanMarkdown(wsReopened), wsSaved);

		// 6. Separator-only tab line between lanes (`## Inbox\n\t\n## Done\n`) stays editable & saveable after adding a card to Inbox!
		const tabSepRaw = "## Inbox\n\t\n## Done\n";
		const parsedTabSep = parseKanbanMarkdown(tabSepRaw);
		assert.equal(parsedTabSep.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedTabSep), tabSepRaw);
		const tabSepAdded = addCard(parsedTabSep, parsedTabSep.lanes[0]!.id, "New task").board;
		const tabSepSaved = serializeKanbanMarkdown(tabSepAdded);
		const tabSepReopened = parseKanbanMarkdown(tabSepSaved);
		assert.equal(tabSepReopened.editable, true);
		assert.equal(tabSepReopened.lanes[0]!.cards[0]!.title, "New task");
		assert.equal(serializeKanbanMarkdown(tabSepReopened), tabSepSaved);

		// 7. Editing only the first line of a card with fenced `#!/bin/sh`, `# comment`, `---`, and exact `  ` blank line
		// preserves all unchanged continuation lines verbatim without adding `\#` or `\---` escapes or dropping `  `!
		const fencedShellRaw = [
			"## Backlog",
			"- [ ] Sample",
			"  ```sh",
			"  #!/bin/sh",
			"  # comment",
			"  ",
			"  echo OK",
			"  ```",
			"  ```yaml",
			"  ---",
			"  env: prod",
			"  ```",
			"",
		].join("\n");
		const parsedShell = parseKanbanMarkdown(fencedShellRaw);
		assert.equal(parsedShell.editable, true);
		const shellCard = parsedShell.lanes[0]!.cards[0]!;
		const renamedShell = updateCardTitle(
			parsedShell,
			parsedShell.lanes[0]!.id,
			shellCard.id,
			shellCard.title.replace(/^Sample/, "Renamed"),
		);
		assert.equal(serializeKanbanMarkdown(renamedShell), fencedShellRaw.replace("- [ ] Sample", "- [ ] Renamed"));

		// Creating a brand-new card with fenced `#` and `---` lines also keeps code fences unescaped in Markdown
		const freshShellTitle = ["Fresh script", "```sh", "#!/bin/sh", "# comment", "---", "echo OK", "```"].join("\n");
		const freshBoard = addCard(parseKanbanMarkdown("## Backlog\n"), "", freshShellTitle);
		assert.equal(freshBoard.cardId, undefined);
		const backlogBase = parseKanbanMarkdown("## Backlog\n");
		const withFreshShell = addCard(backlogBase, backlogBase.lanes[0]!.id, freshShellTitle).board;
		const freshShellMd = serializeKanbanMarkdown(withFreshShell);
		assert.match(freshShellMd, / {2}#!/);
		assert.doesNotMatch(freshShellMd, /\\#!/);
		assert.doesNotMatch(freshShellMd, /\\---/);
		assert.equal(parseKanbanMarkdown(freshShellMd).lanes[0]!.cards[0]!.title, freshShellTitle);

		// 8. Deleting the last active lane on `\n \n## Inbox\n  \n\n` retains explicit BOF and EOF boundary whitespace
		const paddedSingleLane = "\n \n## Inbox\n  \n\n";
		const parsedPadded = parseKanbanMarkdown(paddedSingleLane);
		assert.equal(parsedPadded.editable, true);
		const deletedLastLane = deleteLane(parsedPadded, parsedPadded.lanes[0]!.id);
		const afterDeleteMd = serializeKanbanMarkdown(deletedLastLane);
		assert.equal(afterDeleteMd, "\n \n  \n\n");
		assert.equal(serializeKanbanMarkdown(parseKanbanMarkdown(afterDeleteMd)), afterDeleteMd);

		// 9. Card with empty first line (`- [ ]\n  Sample\n  End`) preserves exact bytes on no-op Edit->Apply AND when editing continuation lines!
		const emptyHeadCardRaw = "## Backlog\n- [ ]\n  Sample\n  End\n";
		const parsedEmptyHead = parseKanbanMarkdown(emptyHeadCardRaw);
		assert.equal(parsedEmptyHead.editable, true);
		const emptyHeadCard = parsedEmptyHead.lanes[0]!.cards[0]!;
		assert.equal(emptyHeadCard.title, "\nSample\nEnd");
		const noopEdited = updateCardTitle(
			parsedEmptyHead,
			parsedEmptyHead.lanes[0]!.id,
			emptyHeadCard.id,
			emptyHeadCard.title,
		);
		assert.equal(noopEdited, parsedEmptyHead);
		assert.equal(serializeKanbanMarkdown(noopEdited), emptyHeadCardRaw);

		const modifiedEmptyHead = updateCardTitle(
			parsedEmptyHead,
			parsedEmptyHead.lanes[0]!.id,
			emptyHeadCard.id,
			"\nSample\nUpdated end",
		);
		assert.equal(serializeKanbanMarkdown(modifiedEmptyHead), "## Backlog\n- [ ]\n  Sample\n  Updated end\n");

		// 10. Two simultaneous edits in a single Apply (changing BOTH first and last lines) preserve untouched interior raw lines
		// such as unescaped `  ## details` AND exact `  ` 2-space blank lines inside fenced snippets!
		const interiorHeadingRaw = "## Backlog\n- [ ] Sample\n  ## details\n  echo OK\n";
		const parsedInterior = parseKanbanMarkdown(interiorHeadingRaw);
		const interiorCard = parsedInterior.lanes[0]!.cards[0]!;
		const dualEdited = updateCardTitle(
			parsedInterior,
			parsedInterior.lanes[0]!.id,
			interiorCard.id,
			"Renamed\n## details\necho DONE",
		);
		assert.equal(serializeKanbanMarkdown(dualEdited), "## Backlog\n- [ ] Renamed\n  ## details\n  echo DONE\n");

		const interiorTwoSpaceBlankRaw = [
			"## Backlog",
			"- [ ] Sample",
			"  ```sh",
			"  #!/bin/sh",
			"  ",
			"  echo OK",
			"  ```",
			"",
		].join("\n");
		const parsedTwoSpace = parseKanbanMarkdown(interiorTwoSpaceBlankRaw);
		const twoSpaceCard = parsedTwoSpace.lanes[0]!.cards[0]!;
		const dualEditedTwoSpace = updateCardTitle(
			parsedTwoSpace,
			parsedTwoSpace.lanes[0]!.id,
			twoSpaceCard.id,
			"Renamed\n```sh\n#!/bin/sh\n\necho DONE\n```",
		);
		assert.equal(
			serializeKanbanMarkdown(dualEditedTwoSpace),
			["## Backlog", "- [ ] Renamed", "  ```sh", "  #!/bin/sh", "  ", "  echo DONE", "  ```", ""].join("\n"),
		);

		// 11. Large (>520 continuation lines, >262k DP cells) dual edit at top & bottom preserves interior raw lines (`  ## details`)
		const largeCont = ["## details", ...Array.from({ length: 525 }, (_, i) => `item-${i}`), "tail-old"];
		const largeRaw = ["## Backlog", "- [ ] Large card", ...largeCont.map((line) => `  ${line}`), ""].join("\n");
		const parsedLarge = parseKanbanMarkdown(largeRaw);
		const largeCard = parsedLarge.lanes[0]!.cards[0]!;
		// Equal-length edit at line 0 and line 526
		const largeEqualEdited = updateCardTitle(
			parsedLarge,
			parsedLarge.lanes[0]!.id,
			largeCard.id,
			["Large renamed", "## details", ...Array.from({ length: 525 }, (_, i) => `item-${i}`), "tail-new"].join("\n"),
		);
		assert.match(serializeKanbanMarkdown(largeEqualEdited), /- \[ \] Large renamed\n {2}## details\n {2}item-0/);
		// Unequal-length edit (inserting a line at bottom too!)
		const largeUnequalEdited = updateCardTitle(
			parsedLarge,
			parsedLarge.lanes[0]!.id,
			largeCard.id,
			[
				"Large renamed",
				"inserted-top",
				"## details",
				...Array.from({ length: 525 }, (_, i) => `item-${i}`),
				"tail-new",
			].join("\n"),
		);
		assert.match(
			serializeKanbanMarkdown(largeUnequalEdited),
			/- \[ \] Large renamed\n {2}inserted-top\n {2}## details\n {2}item-0/,
		);

		// 12. CommonMark 1-3 space indented fences (and inline triple-backtick spans) in preamble:
		// fenced `## Example Lane` and `- [ ] Example Task` stay in preamble and are never parsed as real lanes/cards!
		const indentedPreambleFenceRaw = [
			"# Board Guide",
			"",
			"Use ```inline``` code or a fenced example:",
			"",
			" ```md",
			"## Example Lane",
			"- [ ] Example Task",
			"### Example H3",
			"  ```",
			"",
			"## Actual Backlog",
			"",
			"- [ ] Real Task",
			"",
		].join("\n");
		const parsedIndentedFence = parseKanbanMarkdown(indentedPreambleFenceRaw);
		assert.equal(parsedIndentedFence.editable, true);
		assert.equal(parsedIndentedFence.lanes.length, 1);
		assert.equal(parsedIndentedFence.lanes[0]!.title, "Actual Backlog");
		const afterDeletingRealTask = deleteCard(
			parsedIndentedFence,
			parsedIndentedFence.lanes[0]!.id,
			parsedIndentedFence.lanes[0]!.cards[0]!.id,
		);
		assert.equal(
			serializeKanbanMarkdown(afterDeletingRealTask),
			indentedPreambleFenceRaw.replace("\n\n- [ ] Real Task\n", "\n"),
		);

		// Lane-less preamble with 1-3 space indented fenced `###` also remains editable!
		const lanelessFencedH3 = " ```md\n### Example\n  ```\n";
		const parsedLanelessFenced = parseKanbanMarkdown(lanelessFencedH3);
		assert.equal(parsedLanelessFenced.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedLanelessFenced), lanelessFencedH3);

		// 13. Unicode trailing and interior whitespace (`\u00A0`, `\u2003`) in card titles:
		// trailing `\n\u00A0` normalizes consistently with `.trim()`, interior `\n\u00A0\n` preserves `\u00A0`, and no-op edit stays untouched!
		const baseUnicodeBoard = parseKanbanMarkdown("## Backlog\n");
		const trailingNbspAdded = addCard(baseUnicodeBoard, baseUnicodeBoard.lanes[0]!.id, "First\n\u00A0\n\u2003");
		const trailingNbspMd = serializeKanbanMarkdown(trailingNbspAdded.board);
		const reopenedTrailingNbsp = parseKanbanMarkdown(trailingNbspMd);
		assert.equal(reopenedTrailingNbsp.lanes[0]!.cards[0]!.title, "First");
		assert.equal(serializeKanbanMarkdown(reopenedTrailingNbsp), trailingNbspMd);

		const interiorNbspAdded = addCard(baseUnicodeBoard, baseUnicodeBoard.lanes[0]!.id, "First\n\u00A0\nEnd");
		const interiorNbspMd = serializeKanbanMarkdown(interiorNbspAdded.board);
		const reopenedInteriorNbsp = parseKanbanMarkdown(interiorNbspMd);
		assert.equal(reopenedInteriorNbsp.lanes[0]!.cards[0]!.title, "First\n\u00A0\nEnd");
		assert.equal(serializeKanbanMarkdown(reopenedInteriorNbsp), interiorNbspMd);

		const diskNbspLine0Raw = "## Backlog\n- [ ] \u00A0\n  Body\n";
		const parsedDiskNbsp = parseKanbanMarkdown(diskNbspLine0Raw);
		const noopDiskNbsp = updateCardTitle(
			parsedDiskNbsp,
			parsedDiskNbsp.lanes[0]!.id,
			parsedDiskNbsp.lanes[0]!.cards[0]!.id,
			parsedDiskNbsp.lanes[0]!.cards[0]!.title,
		);
		assert.equal(noopDiskNbsp, parsedDiskNbsp);
		assert.equal(serializeKanbanMarkdown(noopDiskNbsp), diskNbspLine0Raw);
	});

	it("maintains separator invariants and round-trip fixed points across 400 seeded multi-step operation sequences", () => {
		let seed = 0x5eed_155;
		const nextRand = (max: number) => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed % max;
		};

		const seeds = [
			"",
			"   \n\n",
			"\n## Inbox\n- [ ] A\n",
			"\n\n%% kanban:settings\n{}\n%%\n",
			"## Inbox\n\t\n## Done\n",
			"## Source\n\n- [ ] W\n\n## Dest\n\n- [ ] X\n\n- [ ] Y\n\n\n\n- [ ] Z\n",
			"---\nowner: team\n---\n\n\n## One\n\n- [ ] C1\n\n- [x] C2\n\n\n## Two\n\n- [🟢] C3\n\n\n---\n\n\n## ARCHIVE\n\n- [ ] Old\n\n\n%% kanban:settings\n{}\n%%",
		];

		const sampleTitles = [
			"Plain task",
			"Link [[../shared/ops|Ops]]",
			"#hash-start\n---\n  indented",
			"Snippet\n```txt\nstart\n   \nend\n```",
			"Script\n```sh\n#!/bin/sh\n# comment\n---\necho OK\n```",
			"Line\u2028sep and para\u2029sep\n  cont\u2028line",
		];

		const assertInvariants = (doc: ReturnType<typeof parseKanbanMarkdown>) => {
			assert.equal(doc.editable, true);
			assert.equal(doc.interLaneSeps.length, Math.max(0, doc.lanes.length - 1));
			for (const lane of doc.lanes) {
				assert.equal((lane.cardSeparators ?? []).length, Math.max(0, lane.cards.length - 1));
			}
			assert.equal(doc.archiveCardSeparators.length, Math.max(0, doc.archive.length - 1));
			const out = serializeKanbanMarkdown(doc);
			const reparsed = parseKanbanMarkdown(out);
			assert.equal(reparsed.editable, true, `Reparse failed on:\n${JSON.stringify(out)}`);
			assert.equal(serializeKanbanMarkdown(reparsed), out);
		};

		for (let run = 0; run < 400; run += 1) {
			let doc = parseKanbanMarkdown(seeds[run % seeds.length]!);
			assertInvariants(doc);

			const steps = 4 + nextRand(6);
			for (let step = 0; step < steps; step += 1) {
				const op = nextRand(10);
				if (op === 0 || doc.lanes.length === 0) {
					doc = addLane(doc, `Lane ${nextRand(20)}`);
				} else if (op === 1) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					doc = renameLane(doc, lane.id, `Renamed ${nextRand(20)}`);
				} else if (op === 2 && doc.lanes.length > 1) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					doc = moveLane(doc, lane.id, nextRand(doc.lanes.length));
				} else if (op === 3) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					doc = deleteLane(doc, lane.id);
				} else if (op === 4) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					doc = addCard(doc, lane.id, sampleTitles[nextRand(sampleTitles.length)]!).board;
				} else if (op === 5) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					if (lane.cards.length > 0) {
						const card = lane.cards[nextRand(lane.cards.length)]!;
						doc = toggleCardChecked(doc, lane.id, card.id);
					}
				} else if (op === 6) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					if (lane.cards.length > 0) {
						const card = lane.cards[nextRand(lane.cards.length)]!;
						doc = updateCardTitle(doc, lane.id, card.id, sampleTitles[nextRand(sampleTitles.length)]!);
					}
				} else if (op === 7) {
					const fromLane = doc.lanes[nextRand(doc.lanes.length)]!;
					const toLane = doc.lanes[nextRand(doc.lanes.length)]!;
					if (fromLane.cards.length > 0) {
						const card = fromLane.cards[nextRand(fromLane.cards.length)]!;
						doc = moveCard(doc, {
							cardId: card.id,
							fromLaneId: fromLane.id,
							toLaneId: toLane.id,
							toIndex: nextRand(toLane.cards.length + 1),
						});
					}
				} else if (op === 8) {
					const lane = doc.lanes[nextRand(doc.lanes.length)]!;
					if (lane.cards.length > 0) {
						const card = lane.cards[nextRand(lane.cards.length)]!;
						doc = archiveCard(doc, lane.id, card.id);
					}
				} else if (op === 9 && doc.archive.length > 0) {
					const card = doc.archive[nextRand(doc.archive.length)]!;
					doc = restoreArchivedCard(doc, card.id);
				}
				assertInvariants(doc);
			}
		}
	});

	it("preserves U+2028 and U+2029 in cards/existing source and normalises lane headings", () => {
		const base = parseKanbanMarkdown("## Backlog\n\n- [ ] Seed\n");
		assert.equal(base.editable, true);
		const laneId = base.lanes[0]!.id;

		// addCard + updateCardTitle with U+2028/U+2029 serialize and re-parse losslessly
		const added = addCard(base, laneId, "Alpha\u2028Beta\u2029Gamma\n```js\u2028info\nx = 1;\n```");
		assert.ok(added.cardId);
		const serializedAdded = serializeKanbanMarkdown(added.board);
		const reparsedAdded = parseKanbanMarkdown(serializedAdded);
		assert.equal(reparsedAdded.editable, true);
		assert.equal(reparsedAdded.lanes[0]!.cards[1]!.title, "Alpha\u2028Beta\u2029Gamma\n```js\u2028info\nx = 1;\n```");

		const updated = updateCardTitle(
			reparsedAdded,
			reparsedAdded.lanes[0]!.id,
			reparsedAdded.lanes[0]!.cards[0]!.id,
			"Edited\u2029first\n  second\u2028line",
		);
		const reparsedUpdated = parseKanbanMarkdown(serializeKanbanMarkdown(updated));
		assert.equal(reparsedUpdated.editable, true);
		assert.equal(reparsedUpdated.lanes[0]!.cards[0]!.title, "Edited\u2029first\n  second\u2028line");

		// addLane + renameLane normalize U+2028/U+2029 to spaces
		const withLane = addLane(reparsedUpdated, "Sprint\u2028One\u2029Two");
		assert.equal(withLane.lanes[1]!.title, "Sprint One Two");
		const renamed = renameLane(withLane, withLane.lanes[1]!.id, "Phase\u2029A\u2028B");
		assert.equal(renamed.lanes[1]!.title, "Phase A B");
		assert.equal(parseKanbanMarkdown(serializeKanbanMarkdown(renamed)).editable, true);

		// Existing source containing U+2028/U+2029 in lane headers, card lines and archive round-trips cleanly
		const existingUnicodeSource =
			"## Lane\u2028Title\n\n- [ ] Task\u2028One\u2029Two\n  cont\u2029three\n\n---\n\n## Archive\t\n\n- [x] Done\u2028Item\n";
		const parsedExisting = parseKanbanMarkdown(existingUnicodeSource);
		assert.equal(parsedExisting.editable, true);
		assert.equal(serializeKanbanMarkdown(parsedExisting), existingUnicodeSource);
	});
});

describe("board-links wiki & relative link resolution", () => {
	it("recognises only .kanban.md board paths, never generic .md files", () => {
		assert.equal(isKanbanBoardPath("roadmap.kanban.md"), true);
		assert.equal(isKanbanBoardPath("/work/boards/SPRINT.KANBAN.MD"), true);
		assert.equal(isKanbanBoardPath("README.md"), false);
		assert.equal(isKanbanBoardPath("kanban.md"), false);
		assert.equal(isKanbanBoardPath("roadmap.kanban"), false);
	});

	it("resolves [[board]], relative paths and [[board|label]] against the current board directory", () => {
		const current = "/workspace/boards/team/current.kanban.md";

		const bare = parseWikiLinkInner("ops-roadmap");
		assert.ok(bare);
		assert.equal(bare.displayLabel, "ops-roadmap");
		assert.deepEqual(resolveBoardLinkTargetPath(current, bare.target), {
			ok: true,
			path: "/workspace/boards/team/ops-roadmap.kanban.md",
		});

		const rel = parseWikiLinkInner("../shared/backlog|Shared backlog");
		assert.ok(rel);
		assert.equal(rel.displayLabel, "Shared backlog");
		assert.deepEqual(resolveBoardLinkTargetPath(current, rel.target), {
			ok: true,
			path: "/workspace/boards/shared/backlog.kanban.md",
		});

		assert.deepEqual(resolveBoardLinkTargetPath(current, "./q4/plan.kanban.md"), {
			ok: true,
			path: "/workspace/boards/team/q4/plan.kanban.md",
		});

		assert.deepEqual(resolveBoardLinkTargetPath(current, "sprint.kanban#doing"), {
			ok: true,
			path: "/workspace/boards/team/sprint.kanban.md",
		});

		// Reject traversal above root, non-board extensions and schemes
		assert.equal(resolveBoardLinkTargetPath(current, "../../../../escape").ok, false);
		assert.equal(resolveBoardLinkTargetPath(current, "notes.md").ok, false);
		assert.equal(resolveBoardLinkTargetPath(current, "javascript:alert(1)").ok, false);

		// Preserve POSIX folder names containing literal backslashes (never splitting them as path separators)
		assert.deepEqual(resolveBoardLinkTargetPath("/workspace/dir\\with\\backslash/current.kanban.md", "ops-roadmap"), {
			ok: true,
			path: "/workspace/dir\\with\\backslash/ops-roadmap.kanban.md",
		});

		// Preserve Windows drive and UNC roots via host path operations
		assert.deepEqual(
			resolveBoardLinkTargetPath("C:\\workspace\\boards\\team\\current.kanban.md", "../shared/backlog"),
			{
				ok: true,
				path: "C:\\workspace\\boards\\shared\\backlog.kanban.md",
			},
		);
		assert.deepEqual(
			resolveBoardLinkTargetPath("\\\\fileserver\\share\\boards\\team\\current.kanban.md", "../shared/backlog"),
			{
				ok: true,
				path: "\\\\fileserver\\share\\boards\\shared\\backlog.kanban.md",
			},
		);
		assert.equal(resolveBoardLinkTargetPath("\\\\fileserver\\share\\current.kanban.md", "../escape").ok, false);
	});

	it("tokenises inline card formatting and keeps code spans inert", () => {
		const tokens = tokenizeCardInline(
			"Check `[[literal]]` then open [[../shared/backlog|Shared]] or [Docs](https://example.com)",
		);
		assert.deepEqual(
			tokens.map(({ offset: _offset, ...rest }) => rest),
			[
				{ kind: "text", text: "Check " },
				{ kind: "code", text: "[[literal]]" },
				{ kind: "text", text: " then open " },
				{ kind: "boardLink", target: "../shared/backlog", label: "Shared" },
				{ kind: "text", text: " or " },
				{ kind: "externalLink", href: "https://example.com", label: "Docs" },
			],
		);
	});
});

describe("board-ops revision-bound IDs, atomic batch change & AST diff", () => {
	const REV_A = "a1b2c3d4".repeat(8);
	it("matches exact lane titles and rejects unknown operations atomically", () => {
		const raw = "## A\u2028B\n- [ ] Desired\n## A B\n- [ ] WRONG\n";
		const doc = parseKanbanMarkdown(raw);
		const remove = { op: "delete_lane", lane: { title: "A\u2028B" }, allowNonEmpty: true } as const;
		assert.equal(applyKanbanOperations(doc, REV_A, [remove]).doc.lanes[0]?.cards[0]?.title, "WRONG");
		assert.throws(() => applyKanbanOperations(doc, REV_A, [remove, { op: "unknown" } as never]), /unknown/i);
		assert.throws(() => applyKanbanOperations(doc, REV_A, [remove, { op: "add_lane", title: "A\0B" }]), /invalid/i);
		assert.equal(serializeKanbanMarkdown(doc), raw);
	});
	it("rejects shifted duplicate selectors even with expectedTitle, invalid markers, and out-of-range default restores", () => {
		const doc = parseKanbanMarkdown(
			"## Inbox\n\n- [ ] Same\n- [ ] Same\n\n---\n\n## Archive\n\n- [x] Same\n- [x] Same\n",
		);
		const card = { lane: { index: 0 }, index: 0, expectedTitle: "Same" };
		const archived = { archiveIndex: 0, expectedTitle: "Same" };
		assert.throws(
			() =>
				applyKanbanOperations(doc, REV_A, [
					{ op: "delete_card", card },
					{ op: "delete_card", card },
				]),
			/shifted/,
		);
		assert.throws(
			() =>
				applyKanbanOperations(doc, REV_A, [
					{ op: "delete_archived_card", card: archived },
					{ op: "restore_card", card: archived },
				]),
			/shifted/,
		);
		assert.throws(
			() =>
				applyKanbanOperations(doc, REV_A, [
					{ op: "add_lane", title: "Other", atIndex: 0 },
					{ op: "delete_card", card },
				]),
			/shifted/,
		);
		assert.throws(
			() => applyKanbanOperations(doc, REV_A, [{ op: "restore_card", card: archived, atIndex: 5 }]),
			/range/,
		);
		for (const checkChar of ["\u00a0", "\0", "]", "\n"])
			assert.throws(
				() => applyKanbanOperations(doc, REV_A, [{ op: "set_checked", card, checked: true, checkChar }]),
				/checkChar/,
			);
		assert.throws(
			() =>
				applyKanbanOperations(doc, REV_A, [
					{ op: "add_lane", title: "Other", clientId: "a" },
					{ op: "add_lane", title: "Else", clientId: "a" },
				]),
			/duplicate/,
		);
	});

	it("assigns deterministic revision-bound IDs, extracts board links, and executes atomic multi-op batches", () => {
		const raw = [
			"## Backlog",
			"",
			"- [ ] Plan [[../shared/roadmap|Roadmap]]",
			"- [ ] Implement API",
			"",
			"## Doing",
			"",
			"- [/] Verify edge cases",
			"",
			"---",
			"",
			"## Archive",
			"",
			"- [x] Shipped v0",
			"",
		].join("\n");

		const parsed = parseKanbanMarkdown(raw);
		const outline1 = readKanbanOutline(parsed, REV_A);
		const outline2 = readKanbanOutline(parsed, REV_A);
		assert.deepEqual(outline1, outline2);
		assert.deepEqual(outline1.lanes[0]!.cards[0]!.links, [{ target: "../shared/roadmap", label: "Roadmap" }]);

		const card0Id = outline1.lanes[0]!.cards[0]!.id;
		const card1Id = outline1.lanes[0]!.cards[1]!.id;
		const doingLaneId = outline1.lanes[1]!.id;
		const archivedId = outline1.archive[0]!.id;

		// Multi-step atomic batch: move card by ID AND then complete + edit that same card ID in its new lane,
		// add a lane at index 1, add a card at index 0, archive a card, and restore an archived card!
		const applied = applyKanbanOperations(parsed, REV_A, [
			{ op: "move_card", card: { id: card1Id }, toLane: { id: doingLaneId }, toIndex: 0 },
			{ op: "set_checked", card: { id: card1Id }, checked: true, checkChar: "🟢" },
			{ op: "edit_card", card: { id: card1Id }, title: "Implement API v2" },
			{ op: "add_lane", title: "Review", atIndex: 2 },
			{ op: "add_card", lane: { title: "Review" }, title: "Check RBAC", atIndex: 0 },
			{ op: "archive_card", card: { id: card0Id } },
			{ op: "restore_card", card: { id: archivedId }, toLane: { title: "Backlog" }, atIndex: 0 },
		]);

		assert.equal(applied.appliedCount, 7);
		assert.equal(applied.touchedAnchors.length, 7);
		assert.equal(applied.touchedAnchors[0]!.targetId, card1Id);
		assert.deepEqual(
			applied.doc.lanes.map((l) => l.title),
			["Backlog", "Doing", "Review"],
		);
		assert.equal(applied.doc.lanes[0]!.cards[0]!.title, "Shipped v0");
		assert.equal(applied.doc.lanes[0]!.cards[0]!.checked, false);
		assert.equal(applied.doc.lanes[1]!.cards[0]!.title, "Implement API v2");
		assert.equal(applied.doc.lanes[1]!.cards[0]!.checkChar, "🟢");
		assert.equal(applied.doc.lanes[2]!.cards[0]!.title, "Check RBAC");
		assert.equal(applied.doc.archive.length, 1);
		assert.equal(applied.doc.archive[0]!.title, "Plan [[../shared/roadmap|Roadmap]]");

		const diff = diffKanbanBoards(parsed, applied.doc);
		assert.equal(diff.totalChanges >= 5, true);
		assert.equal(
			diff.items.some((i) => i.kind === "lane_added" && i.laneTitle === "Review"),
			true,
		);
		assert.equal(
			diff.items.some((i) => i.kind === "card_archived"),
			true,
		);
		assert.equal(
			diff.items.some((i) => i.kind === "card_restored"),
			true,
		);
	});

	it("fails closed without mutating input on stale IDs, duplicate lane titles, non-empty lane delete, or mismatched expectedTitle", () => {
		const dupRaw = "## Todo\n\n- [ ] First\n\n## Todo\n\n- [ ] Second\n\n---\n\n## Archive\n\n- [x] Done\n";
		const dupDoc = parseKanbanMarkdown(dupRaw);
		const outline = readKanbanOutline(dupDoc, REV_A);

		// Stale revision ID rejected even when two revisions share the exact same first 8 hex characters!
		const revSamePrefixDifferentTail = `${REV_A.slice(0, 8)}${"9".repeat(56)}`;
		assert.throws(
			() =>
				applyKanbanOperations(dupDoc, revSamePrefixDifferentTail, [
					{ op: "delete_card", card: { id: outline.lanes[0]!.cards[0]!.id } },
				]),
			/Stale card id/,
		);

		// Positional index after an earlier card-order mutation in the same lane is rejected unless expectedTitle or id is used!
		const multiCardDoc = parseKanbanMarkdown("## Inbox\n\n- [ ] One\n- [ ] Two\n");
		assert.throws(
			() =>
				applyKanbanOperations(multiCardDoc, REV_A, [
					{ op: "delete_card", card: { lane: { title: "Inbox" }, index: 0 } },
					{ op: "set_checked", card: { lane: { title: "Inbox" }, index: 0 }, checked: true },
				]),
			/shifted earlier in this batch/,
		);

		// Newly created items in a batch can be referenced unambiguously via clientId -> id: "new:<clientId>"
		const batchClient = applyKanbanOperations(multiCardDoc, REV_A, [
			{ op: "add_lane", title: "QA", clientId: "qa-lane" },
			{ op: "add_card", lane: { id: "new:qa-lane" }, title: "Smoke test", clientId: "smoke-card" },
			{ op: "set_checked", card: { id: "new:smoke-card" }, checked: true },
		]);
		assert.equal(batchClient.doc.lanes[1]!.title, "QA");
		assert.equal(batchClient.doc.lanes[1]!.cards[0]!.checked, true);

		// Ambiguous duplicate lane title rejected instead of silently picking lane 0
		assert.throws(
			() => applyKanbanOperations(dupDoc, REV_A, [{ op: "add_card", lane: { title: "Todo" }, title: "Ambiguous" }]),
			/ambiguous/i,
		);

		// Non-empty lane deletion rejected unless allowNonEmpty: true
		assert.throws(
			() => applyKanbanOperations(dupDoc, REV_A, [{ op: "delete_lane", lane: { index: 0 } }]),
			/allowNonEmpty/,
		);

		// Mismatched expectedTitle rejected
		assert.throws(
			() =>
				applyKanbanOperations(dupDoc, REV_A, [
					{
						op: "edit_card",
						card: { lane: { index: 0 }, index: 0, expectedTitle: "Wrong title" },
						title: "Replaced",
					},
				]),
			/expectedTitle/,
		);

		// Original parsed doc remains completely unmodified
		assert.equal(serializeKanbanMarkdown(dupDoc), dupRaw);
	});

	it("bounds generated separators and handles unclosed brackets without synthesizing links", () => {
		const gap = " ".repeat(35000);
		const doc = parseKanbanMarkdown(`## A\n- [ ] One\n${gap}\n- [ ] Two\n`);
		const added = applyKanbanOperations(
			doc,
			REV_A,
			Array.from({ length: 64 }, () => ({ op: "add_card" as const, lane: { index: 0 }, title: "abc" })),
		);
		assert.equal(added.markdown.split(gap).length, 2);
		assert.throws(
			() =>
				applyKanbanOperations(parseKanbanMarkdown(`## A\n- [ ] ${"é".repeat(1048575)}\n`), REV_A, [
					{ op: "add_lane", title: "More" },
				]),
			/byte/,
		);
		assert.equal(
			readKanbanOutline(parseKanbanMarkdown(`## A\n- [ ] ${"[".repeat(32768)}\n`), REV_A).lanes[0]?.cards[0]?.links
				.length,
			0,
		);
	});
	it("reports exact reordered and edited card, marker and duplicate lane changes", () => {
		const doc = parseKanbanMarkdown("## Inbox\n- [/] First\n- [ ] Second\n- [ ] Third\n");
		const card = { id: readKanbanOutline(doc, REV_A).lanes[0]!.cards[0]!.id };
		const second = { id: readKanbanOutline(doc, REV_A).lanes[0]!.cards[1]!.id };
		const reordered = applyKanbanOperations(doc, REV_A, [
			{ op: "move_card", card: second, toLane: { index: 0 }, toIndex: 0 },
			{ op: "add_card", lane: { index: 0 }, atIndex: 0, title: "Inserted" },
		]);
		assert.ok(reordered.diff.items.some((i) => i.kind === "card_moved" && i.titleExcerpt === "Second"));
		const target = readKanbanOutline(parseKanbanMarkdown("## Inbox\n- [ ] One\n## Inbox\n"), REV_A);
		const duplicate = parseKanbanMarkdown("## Inbox\n- [ ] One\n## Inbox\n");
		const crossed = applyKanbanOperations(duplicate, REV_A, [
			{ op: "move_card", card: { id: target.lanes[0]!.cards[0]!.id }, toLane: { id: target.lanes[1]!.id } },
			{ op: "set_checked", card: { id: target.lanes[0]!.cards[0]!.id }, checked: true },
		]);
		assert.deepEqual(
			crossed.diff.items.map((i) => i.kind),
			["card_moved", "card_completed"],
		);
		assert.equal(crossed.diff.items[0]?.sameLane, false);
		const moved = applyKanbanOperations(doc, REV_A, [
			{ op: "move_card", card, toLane: { index: 0 }, toIndex: 2 },
			{ op: "edit_card", card, title: "Revised" },
		]);
		assert.deepEqual(
			moved.diff.items.map((i) => [i.kind, i.titleExcerpt]),
			[
				["card_moved", "Revised"],
				["card_edited", "Revised"],
			],
		);
		assert.equal(
			diffKanbanBoards(doc, parseKanbanMarkdown("## Inbox\n- [!] First\n- [ ] Second\n- [ ] Third\n")).items[0]
				?.kind,
			"card_edited",
		);
		assert.equal(diffKanbanBoards(doc, addLane(doc, "Inbox")).items[0]?.kind, "lane_added");
		const multi = parseKanbanMarkdown("## A\n- [ ] First\n  continuation\n");
		assert.throws(
			() =>
				applyKanbanOperations(multi, REV_A, [
					{ op: "delete_card", card: { index: 0, lane: { index: 0 }, expectedTitle: "First" } },
				]),
			/expectedTitle/,
		);
	});
	it("computes truthful structural diffs for completion, rename, move, edit and delete", () => {
		const before = parseKanbanMarkdown("## Inbox\n\n- [ ] Alpha\n- [ ] Beta\n\n## Next\n\n- [ ] Gamma\n");
		const step1 = applyKanbanOperations(before, REV_A, [
			{ op: "set_checked", card: { lane: { title: "Inbox" }, index: 0 }, checked: true },
		]);
		const d1 = diffKanbanBoards(before, step1.doc);
		assert.equal(d1.summary, 'Completed "Alpha"');
		assert.equal(d1.items[0]!.kind, "card_completed");

		const step2 = applyKanbanOperations(before, REV_A, [
			{ op: "rename_lane", lane: { title: "Next" }, title: "In Review" },
		]);
		const d2 = diffKanbanBoards(before, step2.doc);
		assert.equal(d2.summary, 'Renamed lane "Next" to "In Review"');
		assert.equal(d2.items[0]!.kind, "lane_renamed");

		const step3 = applyKanbanOperations(before, REV_A, [
			{ op: "edit_card", card: { lane: { title: "Inbox" }, index: 1 }, title: "Beta updated" },
		]);
		const d3 = diffKanbanBoards(before, step3.doc);
		assert.equal(d3.summary, 'Edited "Beta updated" in Inbox');
		assert.equal(d3.items[0]!.kind, "card_edited");
	});
});
