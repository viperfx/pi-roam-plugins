import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import {
	capFlatNodes,
	DEFAULT_IGNORES,
	expandRoot,
	type FlatNode,
	flatToTree,
	formatBytes,
	largestEntries,
	parseDfOutput,
	parseDuOutput,
	retainFlatSubtree,
	shouldIgnore,
	validateRoot,
	withRemainders,
} from "../model.ts";
import { admitScanRoot, type ScanEnv, type ScanFileInfo, type ScanHost, scanHost } from "../scan.ts";

describe("ignore matching", () => {
	it("matches daisy's defaults and glob-lite patterns", () => {
		for (const name of ["node_modules", ".git", ".svn", "dist", "x.swp", "__pycache__"]) {
			assert.ok(shouldIgnore(name, DEFAULT_IGNORES), name);
		}
		assert.ok(!shouldIgnore("src", DEFAULT_IGNORES));
		assert.ok(shouldIgnore("backup.iso", ["*.iso"]));
		assert.ok(shouldIgnore("tmpfile", ["tmp*"]));
		assert.ok(shouldIgnore("my-cache-dir", ["*cache*"]));
	});
});

describe("root validation", () => {
	it("accepts absolute paths and ~, refuses relative and control characters", () => {
		assert.equal(validateRoot("/home/rui", "posix"), undefined);
		assert.equal(validateRoot("~", "posix"), undefined);
		assert.equal(validateRoot("~/Documents", "posix"), undefined);
		assert.ok(validateRoot("relative/path", "posix"));
		assert.ok(validateRoot("/home\nrm", "posix"));
		assert.equal(validateRoot("C:\\Users\\rui", "windows"), undefined);
		assert.ok(validateRoot("/home/rui", "windows"));
		assert.equal(expandRoot("~/Documents", "/home/rui", "posix"), "/home/rui/Documents");
		assert.equal(expandRoot("~", "C:\\Users\\rui", "windows"), "C:\\Users\\rui");
	});
});

describe("du parsing", () => {
	const gnu = [
		"1024\t/home/rui/Videos/holiday clips",
		"4096\t/home/rui/Videos",
		"2048\t/home/rui/Projects",
		"8192\t/home/rui",
	].join("\n");

	it("parses GNU du output with spaces in paths, root last", () => {
		const parsed = parseDuOutput(gnu, "/home/rui");
		assert.equal(parsed.totalBytes, 8192 * 1024);
		const tree = flatToTree(parsed.nodes)!;
		assert.equal(tree.path, "/home/rui");
		assert.deepEqual(
			tree.children.map((c) => c.name),
			["Videos", "Projects", "(other)"],
		);
		// Remainder: 8192 - 4096 - 2048 = 2048 KiB of the root's own files.
		assert.equal(tree.children[2]!.size, 2048 * 1024);
		const videos = tree.children[0]!;
		assert.deepEqual(videos.children.map((c) => c.name).sort(), ["(other)", "holiday clips"]);
	});

	it("tolerates partial output and junk lines", () => {
		const parsed = parseDuOutput(`du: cannot read directory\n512\t/srv/data\n`, "/srv/data");
		assert.equal(parsed.totalBytes, 512 * 1024);
		assert.equal(parsed.nodes.length, 1);
		assert.deepEqual(parseDuOutput("", "/x").nodes, []);
	});

	it("parses root '/' with children, nested children, and remainder", () => {
		const parsed = parseDuOutput("21\t/usr/bin\n24\t/usr\n8\t/var\n40\t/\n", "/");
		assertParentFirst(parsed.nodes);
		const tree = flatToTree(parsed.nodes)!;
		assert.equal(tree.size, 40 * 1024);
		assert.deepEqual(
			tree.children.map((child) => child.path),
			["/usr", "/var", "/(other)"],
		);
		assert.equal(tree.children[0]!.children[0]!.path, "/usr/bin");
	});

	it("requires the requested root and drops orphan rows, with or without a trailing slash", () => {
		assert.deepEqual(parseDuOutput("1\t/r/sub\n", "/r").nodes, []);
		assert.deepEqual(parseDuOutput("1\t/unrelated\n", "/r").nodes, []);
		assert.deepEqual(parseDuOutput("10\t/r", "/r", { nulTerminated: true }).nodes, []);
		const parsed = parseDuOutput("1\t/r/missing/orphan\n2\t/r/valid\n10\t/r/\n", "/r/");
		assert.equal(parsed.truncated, true);
		assert.deepEqual(
			parsed.nodes.map((node) => node.path),
			["/r", "/r/valid", "/r/(other)"],
		);
		assertParentFirst(parsed.nodes);
	});

	it("bounds retained nodes and flags truncation", () => {
		const lines = Array.from({ length: 50 }, (_, i) => `${i + 1}\t/r/d${i}`).join("\n");
		const parsed = parseDuOutput(`${lines}\n9999\t/r`, "/r", { maxNodes: 10 });
		assert.equal(parsed.truncated, true);
		assert.ok(parsed.nodes.length <= 11);
	});
});

describe("df parsing", () => {
	it("reads capacity and free space defensively", () => {
		const capacity = parseDfOutput(
			"Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 1000000 400000 600000 40% /\n",
		);
		assert.deepEqual(capacity, {
			totalBytes: 1000000 * 1024,
			usedBytes: 400000 * 1024,
			freeBytes: 600000 * 1024,
		});
		assert.equal(parseDfOutput("nonsense"), undefined);
	});
});

describe("flat nodes", () => {
	it("filters hidden and synthetic nodes without reparenting surviving descendants", () => {
		const parsed = parseDuOutput(
			["100\t/r/secret/child", "120\t/r/secret", "30\t/r/visible/sub", "50\t/r/visible", "200\t/r"].join("\n"),
			"/r",
		);
		const filtered = retainFlatSubtree(parsed.nodes, (node) => node.kind !== "other" && node.path !== "/r/secret");
		assert.deepEqual(
			filtered.map((n) => n.path),
			["/r", "/r/visible", "/r/visible/sub"],
		);
		assert.deepEqual(
			filtered.map((n) => n.parent),
			[-1, 0, 1],
		);
		assertParentFirst(filtered);
	});

	it("adds remainders only where children are listed", () => {
		const nodes = withRemainders([
			{ path: "/r", name: "/r", parent: -1, size: 100, kind: "dir", depth: 0, partial: false },
			{ path: "/r/a", name: "a", parent: 0, size: 30, kind: "dir", depth: 1, partial: false },
		]);
		assert.equal(nodes.length, 3);
		assert.equal(nodes[2]!.size, 70);
		assert.equal(largestEntries(nodes)[0]!.name, "a");
	});

	it("caps nodes keeping ancestors of the largest", () => {
		const nodes = [
			{ path: "/r", name: "/r", parent: -1, size: 1000, kind: "dir" as const, depth: 0, partial: false },
			...Array.from({ length: 20 }, (_, i) => ({
				path: `/r/d${i}`,
				name: `d${i}`,
				parent: 0,
				size: 100 - i,
				kind: "dir" as const,
				depth: 1,
				partial: false,
			})),
		];
		const capped = capFlatNodes(nodes, 5);
		assert.equal(capped.length, 5);
		assert.equal(capped[0]!.path, "/r");
		assert.ok(capped.every((n) => n.parent < capped.length));
	});

	it("formats bytes", () => {
		assert.equal(formatBytes(0), "0 B");
		assert.equal(formatBytes(1536), "1.5 KiB");
		assert.equal(formatBytes(5 * 1024 ** 3), "5.0 GiB");
	});
});

function assertParentFirst(nodes: readonly FlatNode[]) {
	assert.equal(nodes[0]?.parent, -1);
	for (let i = 1; i < nodes.length; i++) {
		const node = nodes[i]!;
		assert.ok(node.parent >= 0 && node.parent < i, `${node.path} has invalid parent ${node.parent}`);
		assert.equal(node.depth, nodes[node.parent]!.depth + 1);
	}
}

const opts = (root = "/root", signal = new AbortController().signal) => ({
	root,
	depth: 6,
	ignoreDefaults: true,
	extraIgnores: [],
	oneFileSystem: false,
	signal,
});
const limits = { timeoutMs: 2_000, walkEntries: 100, walkPages: 100, walkNodes: 100 };
const ok = <T>(value: T) => ({ ok: true as const, value });
const directory = (name: string): ScanFileInfo => ({ name, kind: "directory", size: 0 });
const file = (name: string, size: number): ScanFileInfo => ({ name, kind: "file", size });

const sample = {
	"/root": [
		directory("a"),
		file("b.txt", 500),
		{ name: "link", kind: "symlink", size: 12 },
		directory("node_modules"),
		directory("secret"),
	],
	"/root/a": [file("deep.bin", 1500), directory("sub")],
	"/root/a/sub": [file("x", 250)],
	"/root/node_modules": [file("big", 99_999)],
	"/root/secret": [file("hidden", 777)],
} satisfies Record<string, ScanFileInfo[]>;

/** Synthetic, paged machine, with each host call observable. */
function fixture(tree: Record<string, ScanFileInfo[]> = sample) {
	const opened: string[] = [];
	const closed: string[] = [];
	const pages: number[] = [];
	let execs = 0;
	let readers = 0;
	let maxReaders = 0;
	const env: ScanEnv = {
		exec: async () => {
			execs++;
			return { ok: false, error: { code: "spawn_error", message: "no exec" } };
		},
		canonicalPath: async (path) => ok(path),
		fileInfo: async (path) => ok(directory(path)),
		openDirReader: async (path) => {
			opened.push(path);
			const entries = tree[path];
			if (!entries) return { ok: false, error: { code: "permission_denied", message: "denied" } };
			maxReaders = Math.max(maxReaders, ++readers);
			let cursor = 0;
			return ok({
				next: async (max) => {
					pages.push(max);
					const page = entries.slice(cursor, cursor + max);
					cursor += page.length;
					return ok({ entries: page, done: cursor === entries.length });
				},
				close: async () => {
					closed.push(path);
					readers--;
				},
			});
		},
	};
	const host: ScanHost = { env, home: "/root", hidden: ["/root/secret"], platform: "posix" };
	return { host, opened, closed, pages, execs: () => execs, maxReaders: () => maxReaders };
}

const gnuDuAvailable = /^du \(GNU coreutils\)/.test(
	spawnSync("du", ["--version"], { encoding: "utf8", timeout: 2000 }).stdout ?? "",
);

it(
	"reads real GNU du on an isolated folder with tabs and newlines in its children",
	{ skip: !gnuDuAvailable },
	async () => {
		const scratch = await mkdtemp(join(tmpdir(), "daisy-scan-test-"));
		try {
			const root = await realpath(scratch);
			const folder = join(root, "dir\nwith\ttab");
			await mkdir(folder);
			await mkdir(join(folder, "nested"));
			await writeFile(join(folder, "nested", "data"), Buffer.alloc(6144, 1));
			const env = new NodeExecutionEnv({ cwd: root });
			const host: ScanHost = { env, hidden: [], home: root, platform: "posix" };
			const scan = await scanHost(host, opts(`${root}/`), BACKGROUND_CONTEXT);
			assert.equal(scan.method, "du");
			assert.equal(scan.nodes[0]?.path, root);
			assert.ok(scan.totalBytes >= 6144);
			assert.equal(scan.nodes.find((node) => node.path === folder)?.name, "dir\nwith\ttab");
			assertParentFirst(scan.nodes);
		} finally {
			await rm(scratch, { recursive: true });
		}
	},
);

it(
	"refuses an actual symlink alias of the hidden directory before scanning",
	{ skip: process.platform === "win32" },
	async () => {
		const scratch = await mkdtemp(join(tmpdir(), "daisy-admission-test-"));
		try {
			const root = await realpath(scratch);
			const hidden = join(root, "hidden");
			const alias = join(root, "alias");
			await mkdir(hidden);
			await symlink(hidden, alias);
			const env = new NodeExecutionEnv({ cwd: root });
			const host: ScanHost = { env, hidden: [hidden], home: root, platform: "posix" };
			await assert.rejects(scanHost(host, opts(alias), BACKGROUND_CONTEXT), /Pi-managed folders/);
			assert.deepEqual(await admitScanRoot(host, root, BACKGROUND_CONTEXT), { root, containsHidden: true });
		} finally {
			await rm(scratch, { recursive: true });
		}
	},
);

describe("walk scanning", () => {
	it("does not invoke du or open hidden descendants, with visible sizes and links retained", async () => {
		const { host, opened, execs } = fixture();
		const outcome = await scanHost(host, { ...opts(), depth: 1 }, BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "walk");
		assert.equal(execs(), 0);
		assert.deepEqual(opened, ["/root", "/root/a", "/root/a/sub"]);
		assert.equal(outcome.totalBytes, 1500 + 250 + 500 + 12);
		assert.equal(outcome.nodes.find((n) => n.name === "a")?.size, 1750);
		assert.equal(outcome.nodes.find((n) => n.name === "link")?.kind, "link");
		assert.equal(outcome.skipped, 2);
		assertParentFirst(outcome.nodes);
	});

	it("falls back to the walk when POSIX exec fails, with a warning", async () => {
		const { host, execs } = fixture({ "/root": [file("data", 20)] });
		const outcome = await scanHost({ ...host, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.equal(execs(), 1);
		assert.equal(outcome.method, "walk");
		assert.match(outcome.warnings[0]!, /du was unavailable/);
	});

	it("does not publish an empty success if opening the root failed", async () => {
		const { host } = fixture({});
		await assert.rejects(scanHost(host, opts(), BACKGROUND_CONTEXT), /denied/);
	});

	it("does not retry du with weaker flags when NUL output is unsupported", async () => {
		const { host } = fixture({ "/root": [file("data", 20)] });
		const calls: (readonly string[])[] = [];
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				calls.push(argv);
				if (argv.includes("--version")) {
					options.onOutput?.("du (GNU coreutils)", ctx, { stream: "stdout" });
					return ok({ exitCode: 0 });
				}
				return ok({ exitCode: 1 });
			},
		};
		const outcome = await scanHost({ ...host, env, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "walk");
		assert.equal(outcome.totalBytes, 20);
		assert.equal(calls.length, 2);
		assert.ok(calls[1]?.includes("-0"));
	});

	it("does not publish an empty success if reading the root failed and closes the reader", async () => {
		const { host } = fixture();
		let closed = 0;
		const env: ScanEnv = {
			...host.env,
			openDirReader: async () =>
				ok({
					next: async () => ({ ok: false, error: { code: "not_supported", message: "cannot read pages" } }),
					close: async () => {
						closed++;
					},
				}),
		};
		await assert.rejects(scanHost({ ...host, env }, opts(), BACKGROUND_CONTEXT), /cannot read pages/);
		assert.equal(closed, 1);
	});

	it("refuses a Windows, incompatible du, or hidden-directory fallback before opening a reader with one-filesystem enabled", async () => {
		const { host, opened, execs } = fixture();
		for (const alternative of [host, { ...host, hidden: [] }, { ...host, platform: "windows" as const }]) {
			await assert.rejects(
				scanHost(alternative, { ...opts(), oneFileSystem: true }, BACKGROUND_CONTEXT),
				/Turn off.+Stay on one filesystem/,
			);
		}
		assert.equal(execs(), 1); // Probe the option only when du may measure safely.
		assert.deepEqual(opened, []);
	});

	it("checks Windows case and path boundaries before I/O", async () => {
		const { host, opened, execs } = fixture();
		const windows: ScanHost = { ...host, platform: "windows", hidden: ["C:\\Pi\\Private"] };
		await assert.rejects(scanHost(windows, opts("c:/pi/private/child"), BACKGROUND_CONTEXT), /Pi-managed folders/);
		assert.deepEqual(await admitScanRoot(windows, "C:\\Pi\\Private-copy", BACKGROUND_CONTEXT), {
			root: "C:\\Pi\\Private-copy",
			containsHidden: false,
		});
		assert.deepEqual(opened, []);
		assert.equal(execs(), 0);
	});

	it("bounds visits and concurrent readers globally, including below reporting depth", async () => {
		const branch = Array.from({ length: 12 }, (_, i) => directory(`branch-${i}`));
		const { host, opened, closed, pages, maxReaders } = fixture({
			"/root": branch,
			"/root/branch-0": Array.from({ length: 30 }, (_, i) => file(`file-${i}`, 2)),
		});
		const outcome = await scanHost(host, { ...opts(), depth: 1 }, BACKGROUND_CONTEXT, {
			...limits,
			walkEntries: 15,
			walkNodes: 3,
		});
		assert.equal(outcome.truncated, true);
		assert.equal(outcome.totalBytes, 6);
		assert.equal(outcome.nodes[0]?.partial, true);
		assert.deepEqual(pages, [15, 3]);
		assert.deepEqual(opened, ["/root", "/root/branch-0"]);
		assert.deepEqual(closed, opened);
		assert.equal(maxReaders(), 1);
		assert.ok(outcome.nodes.filter((node) => node.kind !== "other").length <= 3);
		assertParentFirst(outcome.nodes);
	});

	it("keeps a remainder when the report cap folds all children out of the tree", async () => {
		const { host } = fixture({ "/root": [file("a", 4), file("b", 8)] });
		const outcome = await scanHost(host, opts(), BACKGROUND_CONTEXT, { ...limits, walkNodes: 1 });
		assert.equal(outcome.truncated, true);
		assert.deepEqual(
			outcome.nodes.map((node) => [node.kind, node.size]),
			[
				["dir", 12],
				["other", 12],
			],
		);
		assertParentFirst(outcome.nodes);
	});

	it("limits total pages even for readers reporting no entries and not done", async () => {
		const { host } = fixture();
		let pages = 0;
		let closed = 0;
		const env: ScanEnv = {
			...host.env,
			openDirReader: async () =>
				ok({
					next: async () => {
						pages++;
						return ok({ entries: [], done: false });
					},
					close: async () => {
						closed++;
					},
				}),
		};
		const outcome = await scanHost({ ...host, env }, opts(), BACKGROUND_CONTEXT, { ...limits, walkPages: 4 });
		assert.equal(outcome.truncated, true);
		assert.equal(outcome.nodes[0]?.partial, true);
		assert.equal(pages, 4);
		assert.equal(closed, 1);
	});

	for (const source of ["scan cancellation", "caller cancellation", "timeout"] as const) {
		it(`stops in-flight walking and closes the reader on ${source}`, async () => {
			const { host } = fixture();
			const reading = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<boolean>();
			const controller = new AbortController();
			const caller = new AbortController();
			let pages = 0;
			const env: ScanEnv = {
				...host.env,
				openDirReader: async () =>
					ok({
						next: async (_max, ctx) => {
							pages++;
							const signal = ctx.abortSignal!;
							const aborted = new Promise<void>((done) =>
								signal.addEventListener("abort", () => done(), { once: true }),
							);
							reading.resolve();
							await aborted;
							assert.ok(signal.aborted);
							return ok({ entries: [directory("must-not-open")], done: false });
						},
						close: async (ctx) => {
							closed.resolve(ctx.abortSignal?.aborted ?? true);
						},
					}),
			};
			// A test timeout signal is unref'ed; hold the loop until the scan settles.
			const keepalive = source === "timeout" ? new AbortController() : undefined;
			const testTimer = keepalive
				? setTimeout(2000, undefined, { signal: keepalive.signal }).catch(() => undefined)
				: undefined;
			const result = assert.rejects(
				scanHost(
					{ ...host, env },
					opts("/root", controller.signal),
					withAbortSignal(caller.signal, BACKGROUND_CONTEXT),
					{
						...limits,
						timeoutMs: source === "timeout" ? 100 : limits.timeoutMs,
					},
				),
				{ name: source === "timeout" ? "TimeoutError" : "AbortError" },
			);
			try {
				await reading.promise;
				if (source === "scan cancellation") controller.abort();
				if (source === "caller cancellation") caller.abort();
				await result;
				assert.equal(await closed.promise, false);
				assert.equal(pages, 1);
			} finally {
				keepalive?.abort();
				await testTimer;
			}
		});
	}
});
