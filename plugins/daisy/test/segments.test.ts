import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { diffSnapshots, type FlatNode, listSegments, segmentDetail, sizesByPath } from "../model.ts";
import { clampPollSeconds, freshness, nextPollDelayMs, watchDecision, watchKey } from "../updates.ts";

const nodes: FlatNode[] = [
	{ path: "/home/rui", name: "/home/rui", parent: -1, size: 1000, kind: "dir", depth: 0, partial: false },
	{ path: "/home/rui/Videos", name: "Videos", parent: 0, size: 600, kind: "dir", depth: 1, partial: false },
	{ path: "/home/rui/Videos/clips", name: "clips", parent: 1, size: 450, kind: "dir", depth: 2, partial: false },
	{ path: "/home/rui/Projects", name: "Projects", parent: 0, size: 300, kind: "dir", depth: 1, partial: true },
	{ path: "/home/rui/(other)", name: "(other)", parent: 0, size: 100, kind: "other", depth: 1, partial: false },
];

describe("segment listing (pane/agent consistency)", () => {
	it("uses the path as the stable segment id with shares of root and parent", () => {
		const page = listSegments(nodes);
		assert.equal(page.total, 4);
		const videos = page.segments.find((segment) => segment.name === "Videos")!;
		assert.equal(videos.id, "/home/rui/Videos");
		assert.equal(videos.shareRootPercent, 60);
		assert.equal(videos.shareParentPercent, 60);
		assert.equal(videos.childrenCount, 1);
		const clips = page.segments.find((segment) => segment.name === "clips")!;
		assert.equal(clips.shareRootPercent, 45);
		assert.equal(clips.shareParentPercent, 75);
	});

	it("filters by parent and query, sorts and paginates with bounds", () => {
		assert.deepEqual(
			listSegments(nodes, { parentPath: "/home/rui" }).segments.map((s) => s.name),
			["Videos", "Projects", "(other)"],
		);
		assert.deepEqual(
			listSegments(nodes, { query: "CLIP" }).segments.map((s) => s.path),
			["/home/rui/Videos/clips"],
		);
		assert.deepEqual(
			listSegments(nodes, { sort: "name", offset: 1, limit: 2 }).segments.map((s) => s.name),
			["clips", "Projects"],
		);
		assert.equal(listSegments(nodes, { limit: 9999 }).segments.length, 4);
		assert.equal(listSegments(nodes, { includeRoot: true }).total, 5);
	});

	it("keeps the agent’s 200-entry page cap and lets callers continue with an offset", () => {
		const many: FlatNode[] = [
			{ path: "/root", name: "root", parent: -1, size: 225, kind: "dir", depth: 0, partial: false },
			...Array.from({ length: 225 }, (_, i) => ({
				path: `/root/${i}`,
				name: String(i),
				parent: 0,
				size: 1,
				kind: "file" as const,
				depth: 1,
				partial: false,
			})),
		];
		const first = listSegments(many, { limit: 500 });
		const rest = listSegments(many, { offset: first.segments.length });
		assert.equal(first.total, 225);
		assert.equal(first.segments.length, 200);
		assert.equal(rest.segments.length, 25);
		assert.equal(new Set([...first.segments, ...rest.segments].map(({ id }) => id)).size, 225);
	});

	it("describes one segment with parent, children and largest descendants", () => {
		const detail = segmentDetail(nodes, "/home/rui/Videos")!;
		assert.equal(detail.segment.sizeBytes, 600);
		assert.equal(detail.parent?.path, "/home/rui");
		assert.deepEqual(
			detail.children.map((s) => s.name),
			["clips"],
		);
		assert.deepEqual(
			detail.largestDescendants.map((s) => s.name),
			["clips"],
		);
		assert.equal(segmentDetail(nodes, "/nope"), undefined);
	});

	it("uses the parent graph, not a path prefix, and ignores invalid parent cycles", () => {
		const root = nodes[0]!;
		const invalid: FlatNode[] = [
			root,
			nodes[1]!,
			{ ...nodes[2]!, parent: 2 }, // Self-parent nested under Videos by spelling alone.
			{ ...nodes[2]!, path: `${root.path}/Videos/disconnected-a`, parent: 4 },
			{ ...nodes[2]!, path: `${root.path}/Videos/disconnected-b`, parent: 3 },
			{ ...nodes[2]!, path: `${root.path}/Videos/out-of-range`, parent: 400 },
		];
		assert.deepEqual(segmentDetail(invalid, nodes[1]!.path)?.largestDescendants, []);
		assert.equal(segmentDetail(invalid, invalid[5]!.path)?.parent, undefined);
	});

	it("annotates deltas against the previous snapshot and diffs by path", () => {
		const previous = sizesByPath(nodes);
		const next = nodes.map((node) =>
			node.path === "/home/rui/Videos"
				? { ...node, size: 700 }
				: node.path === "/home/rui"
					? { ...node, size: 1100 }
					: node,
		);
		const videos = listSegments(next, {}, previous).segments.find((s) => s.name === "Videos")!;
		assert.equal(videos.deltaBytes, 100);
		const diff = diffSnapshots(nodes, next);
		assert.equal(diff.totalDeltaBytes, 100);
		assert.equal(diff.changedCount, 2);
		assert.deepEqual(diff.changed[0], { path: "/home/rui", deltaBytes: 100 });
	});
});

describe("update scheduling", () => {
	it("shares one watch key per machine, root and options", () => {
		const base = {
			depth: 6,
			ignoreDefaults: true,
			extraIgnores: ["b", "a"],
			oneFileSystem: false,
			gitignore: false,
			includePiFiles: false,
		};
		assert.equal(watchKey("m1", "/home", base), watchKey("m1", "/home", { ...base, extraIgnores: ["a", "b"] }));
		assert.notEqual(watchKey("m1", "/home", base), watchKey("m1", "/var", base));
		assert.notEqual(watchKey("m1", "/home", base), watchKey("m2", "/home", base));
		assert.notEqual(watchKey("m1", "/home", base), watchKey("m1", "/home", { ...base, gitignore: true }));
		assert.notEqual(watchKey("m1", "/home", base), watchKey("m1", "/home", { ...base, includePiFiles: true }));
	});

	it("polls at the shortest requested interval and backs off on failure", () => {
		assert.equal(nextPollDelayMs({ requestedSeconds: [120, 30], consecutiveFailures: 0, liveLeases: 2 }), 30_000);
		assert.equal(nextPollDelayMs({ requestedSeconds: [30], consecutiveFailures: 2, liveLeases: 1 }), 120_000);
		assert.equal(nextPollDelayMs({ requestedSeconds: [30], consecutiveFailures: 99, liveLeases: 1 }), 900_000);
		assert.equal(nextPollDelayMs({ requestedSeconds: [30], consecutiveFailures: 0, liveLeases: 0 }), undefined);
		assert.equal(nextPollDelayMs({ requestedSeconds: [0], consecutiveFailures: 0, liveLeases: 1 }), undefined);
		assert.equal(clampPollSeconds(45), 30);
		assert.equal(clampPollSeconds(0), 0);
	});

	it("debounces watch events and skips while scanning or unwatched", () => {
		assert.equal(watchDecision({ nowMs: 10_000, lastEventMs: 0, scanRunning: false, liveLeases: 1 }), "rescan");
		assert.equal(watchDecision({ nowMs: 1_000, lastEventMs: 0, scanRunning: false, liveLeases: 1 }), "debounce");
		assert.equal(watchDecision({ nowMs: 10_000, lastEventMs: 0, scanRunning: true, liveLeases: 1 }), "skip");
		assert.equal(watchDecision({ nowMs: 10_000, lastEventMs: 0, scanRunning: false, liveLeases: 0 }), "skip");
	});

	it("classifies freshness for badges", () => {
		assert.equal(freshness({ scannedAtMs: 0, nowMs: 60_000, watching: true, pollSeconds: 0 }), "live");
		assert.equal(freshness({ scannedAtMs: 0, nowMs: 60_000, watching: false, pollSeconds: 30 }), "polling");
		assert.equal(freshness({ scannedAtMs: 0, nowMs: 600_000, watching: false, pollSeconds: 30 }), "stale");
		assert.equal(
			freshness({ scannedAtMs: 0, nowMs: 1_000, watching: true, pollSeconds: 0, lastErrorAtMs: 500 }),
			"stale",
		);
		assert.equal(freshness({ scannedAtMs: 0, nowMs: 600_000, watching: false, pollSeconds: 0 }), "manual");
	});
});
