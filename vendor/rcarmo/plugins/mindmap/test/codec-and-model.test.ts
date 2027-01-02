import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { dragTranslation, previewDrag } from "../drag-layout.ts";
import {
	computeFitTransform,
	computeMindmapLayout,
	ensureNodeVisibleTransform,
	navigateMindmapNode,
} from "../layout.ts";
import { applyMindmapOperations } from "../mindmap-diff.ts";
import {
	addChildNode,
	addCrossLink,
	addSiblingNode,
	captureSubtreeClipboard,
	deleteNode,
	EMPTY_MINDMAP_HISTORY,
	findNode,
	moveNodeGroup,
	moveNodePosition,
	pasteSubtree,
	promoteNode,
	recordHistory,
	redoHistory,
	removeCrossLink,
	reorderSibling,
	reparentNode,
	resetNodePositions,
	switchMindmapLayout,
	toggleNodeCollapsed,
	undoHistory,
	updateCrossLinkLabel,
	updateNodeText,
	validReparentTargets,
} from "../mindmap-model.ts";
import { computePngExportDimensions, MAX_EXPORT_PNG_SIDE, renderMindmapExportSvg } from "../svg-export.ts";
import { isMindmapPath, MINDMAP_LAYOUTS, parseMindmapYaml, serializeMindmapYaml } from "../yaml-codec.ts";

const sampleYamlUrl = new URL("fixtures/getting-started.mindmap.yaml", import.meta.url);

describe("mindmap YAML codec and suffix matching", () => {
	it("matches all three map suffixes case-insensitively while rejecting plain YAML", () => {
		assert.equal(isMindmapPath("getting-started.mindmap.yaml"), true);
		assert.equal(isMindmapPath("/workspace/notes/plan.mindmap.yml"), true);
		assert.equal(isMindmapPath("C:\\repo\\MAP.MINDMAP.YAML"), true);
		assert.equal(isMindmapPath(".hidden.mindmap.yml"), true);

		assert.equal(isMindmapPath("map.MYamL"), true);
		assert.equal(isMindmapPath(".myaml"), false);
		assert.equal(isMindmapPath("map.myaml.bak"), false);
		assert.equal(isMindmapPath("config.yaml"), false);
		assert.equal(isMindmapPath("docker-compose.yml"), false);
		assert.equal(isMindmapPath(".mindmap.yaml"), false);
		assert.equal(isMindmapPath("plan.mindmap.yaml.bak"), false);
		assert.equal(isMindmapPath(""), false);
	});

	it("round-trips the PiClaw getting-started.mindmap.yaml sample preserving hierarchy and order", async () => {
		const raw = await readFile(sampleYamlUrl, "utf8");
		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		assert.equal(parsed.document.root.text, "Getting Started");
		assert.deepEqual(
			parsed.document.root.children.map((c) => c.text),
			["Install", "Configure", "Explore"],
		);
		assert.deepEqual(
			parsed.document.root.children[2]!.children.map((c) => c.text),
			["Chat", "Editor", "Terminal", "Kanban", "Mindmap"],
		);

		const serialized = serializeMindmapYaml(parsed.document);
		const reparsed = parseMindmapYaml(serialized);
		assert.equal(reparsed.ok, true);
		if (!reparsed.ok) return;

		assert.equal(reparsed.document.root.text, "Getting Started");
		assert.deepEqual(
			reparsed.document.root.children.map((c) => c.text),
			["Install", "Configure", "Explore"],
		);
		assert.deepEqual(
			reparsed.document.root.children[0]!.children.map((c) => c.text),
			["Docker", "Bun (experimental)", "Windows (brave)"],
		);
	});

	it("round-trips canonical PiClaw document envelopes with Markdown, cross-references, BOM, and CRLF", () => {
		const raw = [
			"\uFEFFversion: 1",
			"layout: radial",
			"root:",
			"  id: root",
			"  text: |",
			"    **Architecture**",
			"    See `contract.ts` & <script>alert(1)</script>",
			"  children:",
			"    - id: api",
			"      text: API Gateway",
			"      side: left",
			"      children:",
			"        - id: auth",
			"          text: Auth _middleware_",
			"    - id: db",
			"      text: Primary Store",
			"      side: right",
			"      collapsed: true",
			"      position:",
			"        x: 240.5",
			"        y: -32.25",
			"      children:",
			"        - id: replica",
			"          text: Read replica",
			"links:",
			"  - from: auth",
			"    to: db",
			"    label: Verifies session",
			"",
		].join("\r\n");

		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		assert.equal(parsed.document.layout, "radial");
		assert.equal(parsed.document.format?.bom, true);
		assert.equal(parsed.document.format?.lineEnding, "\r\n");
		assert.equal(parsed.document.links.length, 1);
		assert.deepEqual(parsed.document.links[0], {
			from: "auth",
			to: "db",
			label: "Verifies session",
		});

		const output = serializeMindmapYaml(parsed.document);
		assert.equal(output.startsWith("\uFEFF"), true);
		assert.equal(output.includes("\r\n"), true);

		const roundTripped = parseMindmapYaml(output);
		assert.equal(roundTripped.ok, true);
		if (!roundTripped.ok) return;
		assert.equal(roundTripped.document.layout, "radial");
		assert.equal(roundTripped.document.root.text, parsed.document.root.text);
		assert.deepEqual(roundTripped.document.links, parsed.document.links);
		assert.deepEqual(roundTripped.document.root.children[1]?.position, { x: 240.5, y: -32.25 });
		assert.equal(roundTripped.document.root.children[1]?.collapsed, true);
	});

	it("preserves exact unrounded coordinates, keeps canonical text key, and rejects comments, anchors, tags, directives, and undeclared link IDs", () => {
		const exactCoordYaml = [
			"version: 1",
			"layout: horizontal-tree",
			"root:",
			"  id: root",
			"  text: Main",
			"  children:",
			"    - id: c1",
			"      title: Imported child 1",
			"      position:",
			"        x: 1.234567",
			"        y: -9.876543",
			"    - id: c2",
			"      title: Imported child 2",
		].join("\n");

		const parsedCoords = parseMindmapYaml(exactCoordYaml);
		assert.equal(parsedCoords.ok, true);
		if (parsedCoords.ok) {
			const serialized = serializeMindmapYaml(parsedCoords.document);
			// Canonical document envelope must keep `text:` rather than rewriting to `title:` by child majority,
			// and must preserve exact source coordinates without rounding.
			assert.match(serialized, /text: Main/);
			assert.equal(serialized.includes("title:"), false);
			assert.match(serialized, /x: 1\.234567/);
			assert.match(serialized, /y: -9\.876543/);
		}

		// Lossy YAML constructs must return read-only diagnostics instead of silently dropping metadata on save
		for (const lossy of [
			"# owner comment\ntitle: Topic\n",
			"title: Topic # inline review note\n",
			"title: &lbl Topic\nchildren:\n  - title: *lbl\n",
			"title: !important Topic\n",
			"%YAML 1.2\n---\ntitle: Topic\n",
			"title: First\n---\ntitle: Second\n",
		]) {
			const res = parseMindmapYaml(lossy);
			assert.equal(res.ok, false, `Expected diagnostic for lossy YAML:\n${lossy}`);
		}

		// Cross-links must require declared endpoint IDs (except implicit `root`) — never bind to fallback `node-1`
		const undeclaredChildLink = parseMindmapYaml(
			["title: Root", "children:", "  - title: Leaf without id", "links:", "  - from: root", "    to: node-1"].join(
				"\n",
			),
		);
		assert.equal(undeclaredChildLink.ok, false);
		if (!undeclaredChildLink.ok) {
			assert.ok(undeclaredChildLink.diagnostics.some((d) => /undeclared target node "node-1"/.test(d.message)));
		}

		const declaredChildLink = parseMindmapYaml(
			[
				"title: Root",
				"children:",
				"  - id: leaf-explicit",
				"    title: Leaf with id",
				"links:",
				"  - from: root",
				"    to: leaf-explicit",
			].join("\n"),
		);
		assert.equal(declaredChildLink.ok, true);

		// Legitimate canonical docs with `---` document marker and `# Markdown headings` inside block scalars remain valid & editable!
		const legitimateWithDocStartAndMdHash = parseMindmapYaml(
			[
				"---",
				"version: 1",
				"layout: horizontal-tree",
				"root:",
				"  id: root",
				"  text: |",
				"    # Project Overview",
				"    Keep **all** Markdown headings & `!tags` inside scalars",
				"  children:",
				"    - id: item-1",
				"      text: First topic",
			].join("\n"),
		);
		assert.equal(legitimateWithDocStartAndMdHash.ok, true);
		// Canonical document envelope requires root id to be "root", and rejects child `id: root` collision even when root omits `id`!
		const customRootId = parseMindmapYaml("version: 1\nroot:\n  id: custom-id\n  text: Root\n");
		assert.equal(customRootId.ok, false);

		const implicitRootCollisionDoc = parseMindmapYaml(
			"root:\n  text: Parent\n  children:\n    - id: root\n      text: Leaf\n",
		);
		assert.equal(implicitRootCollisionDoc.ok, false);
		if (!implicitRootCollisionDoc.ok) {
			assert.ok(implicitRootCollisionDoc.diagnostics.some((d) => /Duplicate node id "root"/.test(d.message)));
		}

		const implicitRootCollisionShorthand = parseMindmapYaml(
			"title: Parent\nchildren:\n  - id: root\n    title: Leaf\n",
		);
		assert.equal(implicitRootCollisionShorthand.ok, false);

		// Deep AST lossy-construct checks at BOTH depth 24 AND depth 64 (comments, anchors, explicit tags)
		function buildDeepLossyYaml(targetDepth: number, leafLine: string): string {
			const lines = ["title: Root"];
			for (let d = 1; d < targetDepth; d += 1) {
				const indent = "    ".repeat(d - 1);
				lines.push(`${indent}children:`);
				lines.push(`${indent}  - title: Level ${d}`);
			}
			const leafIndent = "    ".repeat(targetDepth - 1);
			lines.push(`${leafIndent}children:`);
			lines.push(`${leafIndent}  - ${leafLine}`);
			return `${lines.join("\n")}\n`;
		}

		for (const depth of [24, 64]) {
			// Legitimate plain node at depth 24 and depth 64 remains valid and editable!
			const cleanDeep = parseMindmapYaml(buildDeepLossyYaml(depth, "title: Clean Leaf"));
			assert.equal(cleanDeep.ok, true, `Expected clean node at depth ${depth} to parse valid`);

			for (const leafSpec of [
				"title: Leaf # preserve deep comment",
				"title: &metadata Leaf",
				"title: !!str Leaf",
				"title: !important Leaf",
			]) {
				const deepParsed = parseMindmapYaml(buildDeepLossyYaml(depth, leafSpec));
				assert.equal(deepParsed.ok, false, `Expected diagnostic at depth ${depth} for ${leafSpec}`);
				if (!deepParsed.ok) {
					assert.match(deepParsed.diagnostics[0]!.message, /comment|anchor|tag/i);
				}
			}
		}

		// Explicit default `%TAG ! !` and `%TAG !! tag:yaml.org,2002:` directives are rejected safely
		for (const directiveYaml of [
			"%TAG ! !\n---\ntitle: Topic\n",
			"%TAG !! tag:yaml.org,2002:\n---\ntitle: Topic\n",
		]) {
			assert.equal(parseMindmapYaml(directiveYaml).ok, false);
		}

		// Precision-losing and out-of-bounds coordinates are rejected safely
		for (const badCoordYaml of [
			"title: Precision\nposition:\n  x: 9007199254740993\n  y: 1\n",
			"title: Fractional\nposition:\n  x: 1.1234567890123456789\n  y: 1\n",
			"title: TooFar\nposition:\n  x: 120000\n  y: 0\n",
		]) {
			assert.equal(parseMindmapYaml(badCoordYaml).ok, false, `Expected coordinate diagnostic:\n${badCoordYaml}`);
		}

		// Padded IDs and padded link endpoints are rejected rather than silently normalized
		assert.equal(parseMindmapYaml('title: Root\nchildren:\n  - id: " padded "\n    title: Leaf\n').ok, false);
		assert.equal(
			parseMindmapYaml(
				'title: Root\nchildren:\n  - id: leaf\n    title: Leaf\nlinks:\n  - from: root\n    to: " leaf "\n',
			).ok,
			false,
		);

		// Preserves verbatim `image` (" a.svg " and ""), `collapsed: false`, `children: []`, `links: []`, shorthand `version` & `layout`, and `---` / `...`
		const richShorthand = [
			"---",
			"version: 1",
			"layout: horizontal-tree",
			"title: Keep Metadata",
			'image: " a.svg "',
			"collapsed: false",
			"children:",
			"  - title: Empty leaf",
			'    image: ""',
			"    collapsed: false",
			"    children: []",
			"links: []",
			"...",
			"",
		].join("\n");
		const parsedRich = parseMindmapYaml(richShorthand);
		assert.equal(parsedRich.ok, true);
		if (parsedRich.ok) {
			const renamedRoot = updateNodeText(parsedRich.document, parsedRich.document.root.id, "Renamed Metadata");
			assert.ok(renamedRoot);
			const outRich = serializeMindmapYaml(renamedRoot.document);
			assert.ok(outRich.startsWith("---\n"));
			assert.ok(outRich.trimEnd().endsWith("..."));
			assert.match(outRich, /version: 1/);
			assert.match(outRich, /layout: horizontal-tree/);
			assert.match(outRich, /image: " a\.svg "/);
			assert.match(outRich, /image: ""/);
			assert.match(outRich, /collapsed: false/);
			assert.match(outRich, /children: \[\]/);
			assert.match(outRich, /links: \[\]/);
		}

		// Near-2MiB compact flow YAML whose block serialization exceeds 2 MiB returns a diagnostic instead of throwing!
		const compactNearLimit = `root: {text: ${"a".repeat(2_097_132)}}\n`;
		assert.ok(new TextEncoder().encode(compactNearLimit).byteLength <= 2 * 1024 * 1024);
		const nearRes = parseMindmapYaml(compactNearLimit);
		assert.equal(nearRes.ok, false);

		const jsonHead = '{"version":1,"root":{"id":"root","text":"';
		const jsonTail = '"}}';
		const exact2MiBJsonFlow = jsonHead + "x".repeat(2 * 1024 * 1024 - jsonHead.length - jsonTail.length) + jsonTail;
		assert.equal(new TextEncoder().encode(exact2MiBJsonFlow).byteLength, 2 * 1024 * 1024);
		assert.equal(parseMindmapYaml(exact2MiBJsonFlow).ok, false);

		// Lossless decimal shorthand & scientific notation (.5, 1e3, -0.0000001) succeed!
		const losslessNumYaml = [
			"version: 1",
			"root:",
			"  id: root",
			"  text: Root",
			"  children:",
			"    - id: sci",
			"      text: Sci",
			"      position:",
			"        x: .5",
			"        y: 1e3",
			"    - id: tiny",
			"      text: Tiny",
			"      position:",
			"        x: -0.0000001",
			"        y: 0",
		].join("\n");
		const losslessParsed = parseMindmapYaml(losslessNumYaml);
		assert.equal(losslessParsed.ok, true);
		if (losslessParsed.ok) {
			assert.deepEqual(losslessParsed.document.root.children[0]!.position, { x: 0.5, y: 1000 });
			assert.deepEqual(losslessParsed.document.root.children[1]!.position, { x: -1e-7, y: 0 });
		}

		// Non-integer or precision-losing version (1.000000000000000000000001, 1.0) is rejected!
		assert.equal(parseMindmapYaml("version: 1.000000000000000000000001\nroot:\n  id: root\n  text: R\n").ok, false);
		assert.equal(parseMindmapYaml("version: 1.0\nroot:\n  id: root\n  text: R\n").ok, false);

		// Dual identical `text` + `title`, `children: null`, `links: null`, and `label: null` are diagnosed rather than silently dropped!
		assert.equal(parseMindmapYaml("root:\n  id: root\n  text: Same\n  title: Same\n").ok, false);
		assert.equal(parseMindmapYaml("root:\n  id: root\n  text: Root\n  children: null\n").ok, false);
		assert.equal(parseMindmapYaml("root:\n  id: root\n  text: Root\nlinks: null\n").ok, false);
		assert.equal(
			parseMindmapYaml(
				"root:\n  id: root\n  text: Root\n  children:\n    - id: a\n      text: A\nlinks:\n  - from: root\n    to: a\n    label: null\n",
			).ok,
			false,
		);

		// Explicit empty `label: ""` is preserved verbatim on round-trip!
		const emptyLabelYaml =
			'version: 1\nroot:\n  id: root\n  text: Root\n  children:\n    - id: a\n      text: A\nlinks:\n  - from: root\n    to: a\n    label: ""\n';
		const emptyLabelParsed = parseMindmapYaml(emptyLabelYaml);
		assert.equal(emptyLabelParsed.ok, true);
		if (emptyLabelParsed.ok) {
			assert.equal(emptyLabelParsed.document.links[0]!.label, "");
			assert.match(serializeMindmapYaml(emptyLabelParsed.document), /label: ""/);
		}

		// Whitespace-only and trailing-space multiline strings (`" \n"`, `"  \n"`, `"\n "`, `" \n "`, `"\t\n"`, `"a\n \nb"`)
		// round-trip verbatim across `text`/`title`, `image`, and `link.label` without YAML block-scalar space loss!
		for (const tricky of [" \n", "  \n", "\n ", " \n ", "  \n  \n", "\t\n", "a\n \nb", " \na", "a\n "]) {
			const trickyYaml = [
				`title: ${JSON.stringify(tricky)}`,
				`image: ${JSON.stringify(tricky)}`,
				"children:",
				"  - id: target",
				"    title: Target",
				"links:",
				"  - from: root",
				"    to: target",
				`    label: ${JSON.stringify(tricky)}`,
			].join("\n");
			const parsedTricky = parseMindmapYaml(trickyYaml);
			assert.equal(parsedTricky.ok, true, `Expected tricky multiline ${JSON.stringify(tricky)} to parse`);
			if (parsedTricky.ok) {
				const mutated = updateNodeText(parsedTricky.document, "target", "Target Renamed")!.document;
				const reserialized = serializeMindmapYaml(mutated);
				const reparsed = parseMindmapYaml(reserialized);
				assert.equal(reparsed.ok, true);
				if (reparsed.ok) {
					assert.equal(reparsed.document.root.text, tricky);
					assert.equal(reparsed.document.root.image, tricky);
					assert.equal(reparsed.document.links[0]!.label, tricky);
				}
			}
		}
	});

	it("reports diagnostics for malformed YAML, unrelated YAML, duplicate IDs, and inconsistent cross-references", () => {
		const syntaxBad = parseMindmapYaml("title: Broken\nchildren:\n  - [unclosed\n");
		assert.equal(syntaxBad.ok, false);
		if (!syntaxBad.ok) {
			assert.ok(syntaxBad.diagnostics.length >= 1);
			assert.equal(typeof syntaxBad.diagnostics[0]!.line, "number");
		}

		const unrelatedCompose = parseMindmapYaml("services:\n  web:\n    image: nginx:alpine\n");
		assert.equal(unrelatedCompose.ok, false);
		if (!unrelatedCompose.ok) {
			assert.match(unrelatedCompose.diagnostics[0]!.message, /Unsupported YAML structure/);
		}

		const unknownNodeKey = parseMindmapYaml(
			"version: 1\nlayout: horizontal-tree\nroot:\n  id: root\n  text: Root\n  unexpectedField: 123\n",
		);
		assert.equal(unknownNodeKey.ok, false);
		if (!unknownNodeKey.ok) {
			assert.match(unknownNodeKey.diagnostics[0]!.message, /Unsupported node property "unexpectedField"/);
		}

		const duplicateIds = parseMindmapYaml(
			[
				"version: 1",
				"root:",
				"  id: root",
				"  text: Root",
				"  children:",
				"    - id: dup",
				"      text: First",
				"    - id: dup",
				"      text: Second",
			].join("\n"),
		);
		assert.equal(duplicateIds.ok, false);
		if (!duplicateIds.ok) {
			assert.ok(duplicateIds.diagnostics.some((d) => /Duplicate node id "dup"/.test(d.message)));
		}

		const danglingLink = parseMindmapYaml(
			[
				"version: 1",
				"root:",
				"  id: root",
				"  text: Root",
				"  children:",
				"    - id: alpha",
				"      text: Alpha",
				"links:",
				"  - from: alpha",
				"    to: missing-target",
			].join("\n"),
		);
		assert.equal(danglingLink.ok, false);
		if (!danglingLink.ok) {
			assert.ok(
				danglingLink.diagnostics.some((d) => /unknown or undeclared target node "missing-target"/.test(d.message)),
			);
		}

		const selfLink = parseMindmapYaml(
			["version: 1", "root:", "  id: root", "  text: Root", "links:", "  - from: root", "    to: root"].join("\n"),
		);
		assert.equal(selfLink.ok, false);
		if (!selfLink.ok) {
			assert.ok(selfLink.diagnostics.some((d) => /cannot link node "root" to itself/.test(d.message)));
		}
	});
});

describe("mindmap editing model, cycle-safe reparenting, history, layouts, and SVG export", () => {
	it("projects both ends of tree and labelled cross-links without changing layout or hit targets", () => {
		const parsed = parseMindmapYaml(
			"title: Plan\nchildren:\n  - title: Branch\n    children:\n      - title: Leaf\n",
		);
		assert.ok(parsed.ok);
		const { root } = parsed.document;
		const child = root.children[0]!,
			leaf = child.children[0]!;
		for (const layout of ["horizontal-tree", "vertical-tree", "radial", "force-directed"] as const) {
			const base = computeMindmapLayout({
				...parsed.document,
				layout,
				links: [
					{ from: root.id, to: child.id, label: "Joined" },
					{ from: child.id, to: leaf.id, label: "Partial" },
				],
			});
			const snapshot = JSON.stringify(base);
			const ids = new Set([root.id, child.id]);
			const move = dragTranslation(
				base.nodes,
				ids,
				{ x: 51, y: 34 },
				{ x: -500, y: -500, w: 1000, h: 1000 },
				1,
				true,
			);
			assert.deepEqual(move.guides, []);
			const preview = previewDrag(base, move);
			const [both, one] = preview.crossLinks;
			assert.ok(Math.abs(both!.labelX - base.crossLinks[0]!.labelX - 51) < 1e-8);
			assert.ok(Math.abs(both!.labelY - base.crossLinks[0]!.labelY - 34) < 1e-8);
			assert.notEqual(one!.path, base.crossLinks[1]!.path);
			assert.notEqual(preview.treeEdges[0]!.path, base.treeEdges[0]!.path);
			assert.notEqual(preview.treeEdges[1]!.path, base.treeEdges[1]!.path);
			assert.equal(preview.nodes.find((n) => n.id === leaf.id) === base.nodeById.get(leaf.id), true);
			assert.equal(previewDrag(base, undefined) === base, true);
			assert.equal(JSON.stringify(base), snapshot);
		}
	});
	it("translates a group atomically without flipping, reparenting or pinning unselected nodes", () => {
		const parsed = parseMindmapYaml(
			"title: Plan\nchildren:\n  - title: Branch\n    children:\n      - title: Leaf\n",
		);
		assert.ok(parsed.ok);
		const doc = parsed.document;
		const visible = computeMindmapLayout(doc).nodeById;
		const { root } = doc;
		const branch = root.children[0]!;
		const ids = new Set([root.id, branch.id]);
		const offset = { x: -500, y: 2.5 };
		const batch = moveNodeGroup(doc, ids, visible, offset);
		assert.ok(batch);
		const next = batch.document.root.children[0]!;
		assert.equal(next.position?.x, visible.get(branch.id)!.x - 500);
		assert.equal(next.side, branch.side);
		assert.equal(next.children[0]!.position, undefined);
		assert.equal(root.position, undefined);
		assert.equal(moveNodeGroup(doc, ids, visible, { x: 99999, y: 0 }), null);
		assert.equal(moveNodeGroup(doc, ids, visible, { x: NaN, y: 1 }), null);
		assert.equal(moveNodeGroup(doc, new Set([...ids, "missing"]), visible, offset), null);
		assert.equal(moveNodeGroup(doc, ids, new Map([[root.id, { x: 0, y: 0 }]]), offset), null);
	});
	it("creates, renames, reorders, promotes, cuts/pastes, deletes subtrees + cross-links, and blocks cycles", () => {
		const initial = parseMindmapYaml(
			[
				"version: 1",
				"layout: horizontal-tree",
				"root:",
				"  id: root",
				"  text: Platform",
				"  children:",
				"    - id: backend",
				"      text: Backend",
				"      children:",
				"        - id: storage",
				"          text: Storage",
				"          children:",
				"            - id: wal",
				"              text: WAL",
				"    - id: frontend",
				"      text: Frontend",
			].join("\n"),
		);
		assert.equal(initial.ok, true);
		if (!initial.ok) return;

		let doc = initial.document;
		let history = EMPTY_MINDMAP_HISTORY;

		// Attempt cycle: reparent `backend` under its own grandchild `wal`
		const cycleAttempt = reparentNode(doc, "backend", "wal");
		assert.deepEqual(cycleAttempt, { ok: false, reason: "cycle" });

		// Valid targets for `backend` must exclude `backend`, `storage`, `wal`, and current parent `root`
		assert.deepEqual(
			validReparentTargets(doc, "backend").map((t) => t.node.id),
			["frontend"],
		);

		// Valid reparent: move `storage` under `frontend`
		const moved = reparentNode(doc, "storage", "frontend");
		assert.equal(moved.ok, true);
		if (!moved.ok) return;
		history = recordHistory(history, doc, moved.label);
		doc = moved.document;
		assert.equal(findNode(doc.root, "frontend")?.children[0]?.id, "storage");
		assert.equal(findNode(doc.root, "backend")?.children.length, 0);

		// Add cross-link between `wal` and `backend`, then delete `storage` (parent of `wal`)
		const linked = addCrossLink(doc, "wal", "backend", "Replicates");
		assert.ok(linked);
		history = recordHistory(history, doc, linked.label);
		doc = linked.document;
		assert.equal(doc.links.length, 1);

		const relabeled = updateCrossLinkLabel(doc, "wal", "backend", "Syncs");
		assert.ok(relabeled);
		doc = relabeled.document;
		assert.equal(doc.links[0]?.label, "Syncs");

		// Deleting `storage` removes `wal` AND cleans up the cross-link touching `wal`!
		const deleted = deleteNode(doc, "storage");
		assert.ok(deleted);
		history = recordHistory(history, doc, deleted.label);
		doc = deleted.document;
		assert.equal(doc.links.length, 0);
		assert.equal(findNode(doc.root, "wal"), undefined);

		// Undo restores `storage`, `wal`, and the cross-link; redo removes them again
		const undone = undoHistory(history, doc);
		assert.ok(undone.restored);
		doc = undone.restored;
		history = undone.history;
		assert.equal(findNode(doc.root, "wal")?.text, "WAL");
		assert.equal(doc.links.length, 1);

		const redone = redoHistory(history, doc);
		assert.ok(redone.restored);
		doc = redone.restored;
		history = redone.history;
		assert.equal(findNode(doc.root, "wal"), undefined);

		// Add child, sibling, rename, reorder, promote, collapse, paste, remove link
		const childAdded = addChildNode(doc, "frontend", "Router");
		assert.ok(childAdded);
		doc = childAdded.document;
		const sibAdded = addSiblingNode(doc, childAdded.createdId, "State");
		assert.ok(sibAdded);
		doc = sibAdded.document;
		const reordered = reorderSibling(doc, sibAdded.createdId, -1);
		assert.ok(reordered);
		doc = reordered.document;
		assert.equal(findNode(doc.root, "frontend")?.children[0]?.id, sibAdded.createdId);

		const renamed = updateNodeText(doc, sibAdded.createdId, "Shared State");
		assert.ok(renamed);
		doc = renamed.document;

		const promoted = promoteNode(doc, sibAdded.createdId);
		assert.equal(promoted.ok, true);
		if (promoted.ok) doc = promoted.document;
		assert.ok(doc.root.children.some((c) => c.id === sibAdded.createdId));

		const pasted = pasteSubtree(doc, "backend", findNode(doc.root, "frontend")!);
		assert.ok(pasted);
		doc = pasted.document;

		const positioned = moveNodePosition(doc, "backend", { x: 310, y: -90 });
		assert.ok(positioned);
		doc = positioned.document;
		assert.deepEqual(findNode(doc.root, "backend")?.position, { x: 310, y: -90 });

		const reset = resetNodePositions(doc);
		assert.ok(reset);
		doc = reset.document;
		assert.equal(findNode(doc.root, "backend")?.position, undefined);

		const collapsed = toggleNodeCollapsed(doc, "backend");
		assert.ok(collapsed);
		doc = collapsed.document;
		assert.equal(findNode(doc.root, "backend")?.collapsed, true);

		const newLink = addCrossLink(doc, "backend", "frontend", "REST");
		assert.ok(newLink);
		doc = newLink.document;
		const unlinked = removeCrossLink(doc, "backend", "frontend");
		assert.ok(unlinked);
		assert.equal(unlinked.document.links.length, 0);

		// Cut + paste subtree preserves collapsed state, internal subtree links, and external links
		const subChildA = addChildNode(doc, "frontend", "Sub A");
		assert.ok(subChildA);
		doc = subChildA.document;
		const subChildB = addChildNode(doc, subChildA.createdId, "Sub B");
		assert.ok(subChildB);
		doc = subChildB.document;
		const collapsedSub = toggleNodeCollapsed(doc, subChildA.createdId);
		assert.ok(collapsedSub);
		doc = collapsedSub.document;
		const internalLink = addCrossLink(doc, "frontend", subChildA.createdId, "Internal");
		assert.ok(internalLink);
		doc = internalLink.document;
		const externalLink = addCrossLink(doc, subChildA.createdId, "backend", "External");
		assert.ok(externalLink);
		doc = externalLink.document;

		const cutClip = captureSubtreeClipboard(doc, "frontend", true);
		assert.ok(cutClip);
		const afterCut = deleteNode(doc, "frontend");
		assert.ok(afterCut);
		doc = afterCut.document;

		const pastedCut = pasteSubtree(doc, "backend", cutClip);
		assert.ok(pastedCut);
		doc = pastedCut.document;
		const pastedRoot = findNode(doc.root, pastedCut.pastedId);
		assert.ok(pastedRoot);
		const pastedSubA = pastedRoot.children.find((c) => c.text === "Sub A");
		assert.equal(pastedSubA?.collapsed, true);
		assert.ok(doc.links.some((l) => l.label === "Internal"));
		assert.ok(doc.links.some((l) => l.label === "External"));

		// Bidirectional internal links (`A -> B` AND `B -> A`) survive paste, AND a deleted external
		// endpoint is NEVER retargeted onto a newly created/pasted node!
		const biDocParsed = parseMindmapYaml(
			[
				"version: 1",
				"root:",
				"  id: root",
				"  text: Root",
				"  children:",
				"    - id: branch-a",
				"      text: Branch A",
				"      children:",
				"        - id: child-b",
				"          text: Child B",
				"    - id: node-3",
				"      text: External Three",
				"    - id: host",
				"      text: Host",
				"links:",
				"  - from: branch-a",
				"    to: child-b",
				"    label: Forward",
				"  - from: child-b",
				"    to: branch-a",
				"    label: Reverse",
				"  - from: branch-a",
				"    to: node-3",
				"    label: ToExternal",
			].join("\n"),
		);
		assert.equal(biDocParsed.ok, true);
		if (biDocParsed.ok) {
			let bDoc = biDocParsed.document;
			const clipBi = captureSubtreeClipboard(bDoc, "branch-a", true)!;
			bDoc = deleteNode(bDoc, "branch-a")!.document;
			// Delete external `node-3` AND add a brand-new unrelated node before pasting!
			bDoc = deleteNode(bDoc, "node-3")!.document;
			const unrelated = addChildNode(bDoc, "host", "Unrelated");
			assert.ok(unrelated);
			bDoc = unrelated.document;

			const pastedBi = pasteSubtree(bDoc, "host", clipBi)!;
			bDoc = pastedBi.document;
			assert.ok(bDoc.links.some((l) => l.label === "Forward"));
			assert.ok(bDoc.links.some((l) => l.label === "Reverse"));
			assert.equal(
				bDoc.links.some((l) => l.label === "ToExternal"),
				false,
				"Deleted external link must not retarget onto newly created or pasted nodes",
			);
		}

		// Untouched empty (`title: ""`) or whitespace-only text is a no-op on updateNodeText;
		// `collapsed: false` survives `addChildNode`/`reparentNode`; and `switchMindmapLayout` keeps imported positions!
		const edgeMetaParsed = parseMindmapYaml(
			[
				"version: 1",
				"layout: horizontal-tree",
				"root:",
				"  id: root",
				'  text: ""',
				"  children:",
				"    - id: keep-open",
				"      text: Keep Open",
				"      collapsed: false",
				"      position:",
				"        x: 120",
				"        y: -45",
				"      children:",
				"        - id: leaf",
				"          text: Leaf",
			].join("\n"),
		);
		assert.equal(edgeMetaParsed.ok, true);
		if (edgeMetaParsed.ok) {
			let mDoc = edgeMetaParsed.document;
			assert.equal(updateNodeText(mDoc, "root", ""), null);
			const addedUnderExplicitFalse = addChildNode(mDoc, "keep-open", "Extra");
			assert.ok(addedUnderExplicitFalse);
			mDoc = addedUnderExplicitFalse.document;
			assert.equal(findNode(mDoc.root, "keep-open")?.collapsed, false);

			const switchedVertical = switchMindmapLayout(mDoc, "vertical-tree");
			assert.ok(switchedVertical);
			assert.deepEqual(findNode(switchedVertical.document.root, "keep-open")?.position, { x: 120, y: -45 });

			// Pasting a subtree reassigns only the pasted subtree root's placement while preserving
			// descendant `position` and `side` below the pasted root!
			const withGrandPos = moveNodePosition(mDoc, "leaf", { x: 333, y: -222 })!.document;
			const subClip = captureSubtreeClipboard(withGrandPos, "keep-open", false)!;
			const pastedWithDescPos = pasteSubtree(withGrandPos, "root", subClip)!;
			const pastedBranch = findNode(pastedWithDescPos.document.root, pastedWithDescPos.pastedId)!;
			assert.equal(pastedBranch.position, undefined);
			const pastedGrandLeaf = pastedBranch.children.find((c) => c.text === "Leaf");
			assert.deepEqual(pastedGrandLeaf?.position, { x: 333, y: -222 });
		}

		// Fresh isolated process verification (zero prior allocations):
		// root children `foo` and `node-2`, link `foo -> node-2`, cut `foo`, delete `node-2`, addChild under `root`, paste `foo`!
		const modelUrl = new URL("../mindmap-model.ts", import.meta.url).href;
		const codecUrl = new URL("../yaml-codec.ts", import.meta.url).href;
		const cwdPath = fileURLToPath(new URL("../../..", import.meta.url));
		const freshProc = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
				import assert from "node:assert/strict";
				import { parseMindmapYaml } from ${JSON.stringify(codecUrl)};
				import { addChildNode, captureSubtreeClipboard, deleteNode, pasteSubtree } from ${JSON.stringify(modelUrl)};

				const parsed = parseMindmapYaml([
					"version: 1",
					"root:",
					"  id: root",
					"  text: Root",
					"  children:",
					"    - id: foo",
					"      text: Foo",
					"    - id: node-2",
					"      text: Target Two",
					"links:",
					"  - from: foo",
					"    to: node-2",
					"    label: OldLink",
				].join("\\n"));
				assert.equal(parsed.ok, true);
				if (!parsed.ok) process.exit(1);

				let doc = parsed.document;
				const clip = captureSubtreeClipboard(doc, "foo", true);
				assert.ok(clip);
				doc = deleteNode(doc, "foo").document;
				doc = deleteNode(doc, "node-2").document;
				const added = addChildNode(doc, "root", "New node", clip.allReferencedIds);
				assert.ok(added);
				assert.notEqual(added.createdId, "node-2");
				doc = added.document;

				const pasted = pasteSubtree(doc, "root", clip);
				assert.ok(pasted);
				assert.deepEqual(pasted.document.links, []);
				`,
			],
			{ cwd: cwdPath, encoding: "utf8" },
		);
		assert.equal(freshProc.status, 0, `Fresh process cut-link test failed: ${freshProc.stderr}`);
	});

	it("computes finite, non-overlapping layouts across all four modes and rasterizes light & dark SVG exports", async () => {
		const raw = await readFile(sampleYamlUrl, "utf8");
		const parsed = parseMindmapYaml(raw);
		assert.equal(parsed.ok, true);
		if (!parsed.ok) return;

		const installId = parsed.document.root.children[0]!.id;
		const exploreId = parsed.document.root.children[2]!.id;
		const withLink = addCrossLink(parsed.document, installId, exploreId, "Next step");
		assert.ok(withLink);
		let doc = withLink.document;

		for (const layoutMode of MINDMAP_LAYOUTS) {
			const switched = switchMindmapLayout(doc, layoutMode);
			if (switched) doc = switched.document;

			const layoutResult = computeMindmapLayout(doc);
			assert.equal(layoutResult.layout, layoutMode);
			assert.equal(layoutResult.nodes.length, 15);
			assert.equal(layoutResult.treeEdges.length, 14);
			assert.equal(layoutResult.crossLinks.length, 1);

			// Verify finite coordinates and no two node centers share the exact same point
			for (let i = 0; i < layoutResult.nodes.length; i += 1) {
				const a = layoutResult.nodes[i]!;
				assert.ok(Number.isFinite(a.x) && Number.isFinite(a.y));
				for (let j = i + 1; j < layoutResult.nodes.length; j += 1) {
					const b = layoutResult.nodes[j]!;
					const dist = Math.hypot(a.x - b.x, a.y - b.y);
					assert.ok(dist > 20, `Nodes ${a.id} and ${b.id} collided in ${layoutMode} (dist=${dist})`);
				}
			}

			const fit = computeFitTransform(layoutResult, 900, 600);
			assert.ok(fit.zoom >= 0.001 && fit.zoom <= 4);
			assert.ok(Number.isFinite(fit.panX) && Number.isFinite(fit.panY));

			// Wide maps (including ±100,000 max coordinate span) fit inside a narrow 360px/374px viewport without clipping
			const narrowFit = computeFitTransform(layoutResult, 360, 640);
			assert.ok(layoutResult.bounds.width * narrowFit.zoom <= 360);
			assert.ok(layoutResult.bounds.height * narrowFit.zoom <= 640);

			// Focus-following pan brings an off-screen node inside a 390px viewport
			const farNode = layoutResult.nodes.at(-1)!;
			const panned = ensureNodeVisibleTransform({ panX: -4000, panY: -4000, zoom: 1 }, farNode, 390, 500);
			const leftEdge = panned.panX + (farNode.x - farNode.width / 2);
			const rightEdge = leftEdge + farNode.width;
			assert.ok(leftEdge >= 0 && rightEdge <= 390);

			// Keyboard directional navigation from root moves to a visible child
			const nextRight = navigateMindmapNode(doc, layoutResult, doc.root.id, "right");
			const nextDown = navigateMindmapNode(doc, layoutResult, doc.root.id, "down");
			assert.ok(nextRight !== doc.root.id || nextDown !== doc.root.id);

			for (const scheme of ["light", "dark"] as const) {
				const exported = renderMindmapExportSvg(doc, layoutResult, {
					scheme,
					selectedNodeId: installId,
				});
				assert.ok(exported.svg.startsWith("<svg "));
				assert.ok(exported.svg.includes("Next step"));
				assert.ok(exported.svg.includes("Getting Started"));

				// Verify standalone SVG renders to non-empty PNG pixels in Resvg without external resources
				const renderedPng = new Resvg(exported.svg).render().asPng();
				assert.ok(renderedPng.byteLength > 500);
			}
		}

		// Verify PNG rasterization dimension helper strictly enforces the 4096px cap even on huge maps
		const huge = computePngExportDimensions(20176, 8400, 2);
		assert.ok(huge.pixelWidth <= MAX_EXPORT_PNG_SIDE);
		assert.ok(huge.pixelHeight <= MAX_EXPORT_PNG_SIDE);
		assert.equal(huge.pixelWidth, MAX_EXPORT_PNG_SIDE);
	});
});

it("retains mixed and newly explicit IDs while remapping positional IDs on the PiClaw starter", async () => {
	const raw = await readFile(sampleYamlUrl, "utf8");
	const source = parseMindmapYaml(raw);
	assert.ok(source.ok);
	assert.equal(serializeMindmapYaml(source.document), raw);
	const original = source.document.root.children[0]!;
	const result = applyMindmapOperations(source.document, [
		{ op: "addNode", parentId: "root", text: "New first step", index: 0 },
		{ op: "addNode", parentId: "root", text: "Explicit task", id: "named-task" },
		{ op: "updateNode", id: "named-task", text: "Renamed task" },
		{ op: "upsertLink", from: original.id, to: "named-task", label: "Next" },
	]);
	const reopened = parseMindmapYaml(result.yaml);
	assert.ok(reopened.ok);
	const children = reopened.document.root.children;
	assert.deepEqual(
		children.map((child) => child.text),
		["New first step", "Install", "Configure", "Explore", "Renamed task"],
	);
	assert.deepEqual(result.createdIds, [children[0]!.id, "named-task"]);
	assert.deepEqual(reopened.document.links, [{ from: original.id, to: "named-task", label: "Next" }]);
	assert.equal(result.yaml.match(/\bid:/g)?.length, 2, "only the new explicit ID and needed link endpoint");
	assert.deepEqual(result.diff.addedNodeIds, result.createdIds);
	assert.deepEqual(result.diff.updatedNodeIds, []);
	assert.ok(result.idRemaps.length > 0);
	const second = applyMindmapOperations(reopened.document, [
		{ op: "updateNode", id: original.id, text: "Modified link endpoint" },
		{ op: "removeLink", from: original.id, to: "named-task" },
	]);
	assert.deepEqual(second.touchedLinks, [{ from: original.id, to: "named-task" }]);
	const persisted = findNode(second.persistedDocument.root, original.id);
	assert.deepEqual([persisted?.text, persisted?.sourceExplicitId], ["Modified link endpoint", true]);
	const cascade = applyMindmapOperations(reopened.document, [{ op: "deleteNode", id: "named-task" }]);
	assert.deepEqual(cascade.touchedLinks, [{ from: original.id, to: "named-task" }]);
	assert.throws(
		() =>
			applyMindmapOperations(reopened.document, [
				{ op: "deleteNode", id: "named-task" },
				{ op: "addNode", parentId: "root", id: "named-task", text: "Replacement" },
			]),
		/reserved/,
	);
});

it("does not materialise shorthand root for links or attribute transient links", () => {
	const raw = "title: Root\nchildren:\n  - id: leaf\n    title: Leaf\n";
	const source = parseMindmapYaml(raw);
	assert.ok(source.ok);
	const linked = applyMindmapOperations(source.document, [{ op: "upsertLink", from: "root", to: "leaf" }]);
	assert.doesNotMatch(linked.yaml, /^id: root$/m);
	assert.deepEqual(
		linked.persistedDocument.links.map((l) => [l.from, l.to]),
		[["root", "leaf"]],
	);
	const transient = applyMindmapOperations(source.document, [
		{ op: "upsertLink", from: "root", to: "leaf" },
		{ op: "removeLink", from: "root", to: "leaf" },
	]);
	assert.equal(transient.yaml, raw);
	assert.deepEqual(transient.touchedLinks, []);
});

it("retains quoted labels and omitted child IDs in mixed document maps, including history and agent edits", () => {
	const source = `version: 1
layout: horizontal-tree
root:
  id: root
  text: "Plan"
  children:
    - id: topic
      text: "Topic"
      children:
        - text: 'Task'
links:
  - from: root
    to: topic
    label: "Start here"
`;
	const parsed = parseMindmapYaml(source);
	assert.ok(parsed.ok);
	const doc = parsed.document;
	assert.equal(serializeMindmapYaml(doc), source);
	const leaf = doc.root.children[0]!.children[0]!;
	const edited = updateNodeText(doc, leaf.id, "Team's task")!.document;
	assert.equal(serializeMindmapYaml(edited), source.replace("'Task'", "'Team''s task'"));
	const undone = undoHistory(recordHistory(EMPTY_MINDMAP_HISTORY, doc, "Rename"), edited);
	assert.equal(serializeMindmapYaml(undone.restored!), source);
	const agent = applyMindmapOperations(doc, [
		{ op: "updateNode", id: "topic", text: "New topic" },
		{ op: "upsertLink", from: "root", to: "topic", label: "Next" },
	]);
	assert.equal(agent.yaml, source.replace("Topic", "New topic").replace("Start here", "Next"));
	const linked = applyMindmapOperations(doc, [{ op: "upsertLink", from: "topic", to: leaf.id }]);
	assert.equal(linked.persistedDocument.root.children[0]?.children[0]?.sourceExplicitId, true);
	assert.equal(serializeMindmapYaml(linked.persistedDocument), linked.yaml);
});
