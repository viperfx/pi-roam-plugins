import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, realpath, rm, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setTimeout } from "node:timers/promises";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/server";
import {
	ambiguousPath,
	capFlatNodes,
	DEFAULT_IGNORES,
	expandRoot,
	type FlatNode,
	flatToTree,
	formatBytes,
	gitignoreIgnored,
	largestEntries,
	parseDfOutput,
	parseDuOutput,
	parseGitignore,
	parseWindowsCapacity,
	retainFlatSubtree,
	SCAN_WARNINGS,
	shouldIgnore,
	validateRoot,
	windowsDriveLetter,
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
	it("treats U+FFFD as ambiguous only on POSIX, not Windows drives or shares", () => {
		assert.ok(ambiguousPath("/folder/\uFFFD", "posix"));
		assert.ok(!ambiguousPath("C:\\folder\\\uFFFD", "windows"));
		assert.ok(!ambiguousPath("\\\\host\\share\\\uFFFD", "windows"));
	});
	it("accepts absolute paths and ~, refuses relative and control characters", () => {
		assert.equal(validateRoot("/home/rui", "posix"), undefined);
		assert.equal(validateRoot("~", "posix"), undefined);
		assert.equal(validateRoot("~/Documents", "posix"), undefined);
		assert.ok(validateRoot("relative/path", "posix"));
		assert.ok(validateRoot("/home\nrm", "posix"));
		assert.ok(validateRoot("/home\n", "posix"));
		assert.equal(validateRoot("C:\\Users\\rui", "windows"), undefined);
		assert.ok(validateRoot("/home/rui", "windows"));
		assert.equal(expandRoot("~/Documents", "/home/rui", "posix"), "/home/rui/Documents");
		assert.equal(expandRoot("  ~  ", "/home/rui", "posix"), "/home/rui");
		assert.equal(expandRoot("/home/a folder ", "/home/rui", "posix"), "/home/a folder ");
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
		assert.equal(parsed.totalBytes, 8192);
		const tree = flatToTree(parsed.nodes)!;
		assert.equal(tree.path, "/home/rui");
		assert.deepEqual(
			tree.children.map((c) => c.name),
			["Videos", "Projects", "(other)"],
		);
		// Remainder: 8192 - 4096 - 2048 = 2048 bytes not listed.
		assert.equal(tree.children[2]!.size, 2048);
		const videos = tree.children[0]!;
		assert.deepEqual(videos.children.map((c) => c.name).sort(), ["(other)", "holiday clips"]);
	});

	it("tolerates partial output and junk lines", () => {
		const parsed = parseDuOutput(`du: cannot read directory\n512\t/srv/data\n`, "/srv/data");
		assert.equal(parsed.totalBytes, 512);
		assert.equal(parsed.nodes.length, 1);
		assert.deepEqual(parseDuOutput("", "/x").nodes, []);
	});

	it("parses root '/' with children, nested children, and remainder", () => {
		const parsed = parseDuOutput("21\t/usr/bin\n24\t/usr\n8\t/var\n40\t/\n", "/");
		assertParentFirst(parsed.nodes);
		const tree = flatToTree(parsed.nodes)!;
		assert.equal(tree.size, 40);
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
	gitignore: false,
	includePiFiles: false,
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
function fixture(tree: Record<string, ScanFileInfo[]> = sample, files: Record<string, string> = {}) {
	const opened: string[] = [];
	const closed: string[] = [];
	const pages: number[] = [];
	const execArgv: (readonly string[])[] = [];
	let execs = 0;
	let readers = 0;
	let maxReaders = 0;
	const env: ScanEnv = {
		exec: async (argv) => {
			execs++;
			execArgv.push(argv);
			return { ok: false, error: { code: "spawn_error", message: "no exec" } };
		},
		canonicalPath: async (path) => ok(path),
		fileInfo: async (path) => ok(directory(path)),
		openBinaryReader: async (path) => {
			const text = files[path];
			if (text === undefined) return { ok: false, error: { code: "not_found", message: "no such file" } };
			const bytes = new TextEncoder().encode(text);
			return ok({
				info: async () => ok(file(path, bytes.length)),
				read: async (offset, length) => ok(bytes.slice(offset, offset + length)),
				close: async () => {},
			});
		},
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
	return { host, opened, closed, pages, execArgv, execs: () => execs, maxReaders: () => maxReaders };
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
	"keeps exact allocated weights, links and zero-byte names without counting hard links twice",
	{ skip: !gnuDuAvailable },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-all-")));
		t.after(() => rm(root, { recursive: true }));
		const folder = join(root, "folder");
		await mkdir(folder);
		await mkdir(join(root, "empty-folder"));
		const file = join(folder, "data\n\t.bin");
		await writeFile(file, Buffer.alloc(5001, 1));
		await link(file, join(folder, "hard-link"));
		await symlink(folder, join(root, "alias"));
		await writeFile(join(root, "(other)"), "");
		await writeFile(join(root, "omit.iso"), Buffer.alloc(32768, 1));
		await mkdir(join(root, "dist"));
		await writeFile(join(root, "dist", "ignored"), Buffer.alloc(32768, 1));
		const host: ScanHost = { env: new NodeExecutionEnv({ cwd: root }), hidden: [], home: root, platform: "posix" };
		const options = { ...opts(root), extraIgnores: ["*.iso"], oneFileSystem: true };
		const scan = await scanHost(host, options, BACKGROUND_CONTEXT);
		assert.equal(scan.method, "du");
		assert.equal(scan.truncated, false);
		assert.ok(scan.warnings.includes(SCAN_WARNINGS.duHardLinks));
		const files = scan.nodes.filter((n) => n.kind === "file");
		assert.equal(files.length, 2);
		assert.equal(files.find((n) => n.name === "(other)")?.size, 0);
		assert.equal(files.find((n) => n.depth === 2)?.size, (await lstat(file)).blocks * 512);
		assert.equal(scan.nodes.find((n) => n.name === "alias")?.kind, "link");
		assert.equal(scan.nodes.find((n) => n.name === "empty-folder")?.kind, "dir");
		assert.equal(new Set(scan.nodes.map((n) => n.path)).size, scan.nodes.length);
		assert.equal(
			scan.nodes.some((n) => n.path.startsWith(`${join(root, "alias")}/`) || n.name === "dist"),
			false,
		);
		const total = spawnSync("du", ["-B1", "-s", "-x", "--exclude=dist", "--exclude=*.iso", "--", root], {
			encoding: "utf8",
		});
		assert.equal(scan.totalBytes, Number(total.stdout.split("\t")[0]));
		for (const [i, node] of scan.nodes.entries()) {
			const children = scan.nodes.filter((n) => n.parent === i);
			if (children.length)
				assert.equal(
					children.reduce((sum, n) => sum + n.size, 0),
					node.size,
				);
		}
		const shallow = await scanHost(host, { ...options, depth: 1 }, BACKGROUND_CONTEXT);
		assert.equal(shallow.totalBytes, scan.totalBytes);
		assert.equal(shallow.nodes.find((n) => n.path === folder)?.kind, "dir");
		assert.ok(shallow.nodes.every((n) => n.depth <= 1));
	},
);

it(
	"warns when GNU du suppresses additional names even for a zero-byte hard link",
	{ skip: !gnuDuAvailable },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-empty-links-")));
		t.after(() => rm(root, { recursive: true }));
		await writeFile(join(root, "empty"), "");
		await link(join(root, "empty"), join(root, "alias"));
		const host: ScanHost = { env: new NodeExecutionEnv({ cwd: root }), home: root, hidden: [], platform: "posix" };
		const scan = await scanHost(host, opts(root), BACKGROUND_CONTEXT);
		assert.equal(scan.method, "du");
		assert.deepEqual(
			scan.nodes.filter((n) => n.kind === "file").map((n) => n.size),
			[0],
		);
		assert.ok(scan.warnings.includes(SCAN_WARNINGS.duHardLinks));
		assert.equal(scan.totalBytes, (await lstat(root)).blocks * 512);
	},
);

it(
	"does not assign a raw FF pathname's allocation to its literal U+FFFD sibling",
	{ skip: !gnuDuAvailable || process.platform !== "linux" },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-ambiguous-")));
		const invalid = Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([255])]);
		t.after(async () => {
			await unlink(invalid).catch(() => undefined);
			await rm(root, { recursive: true });
		});
		await writeFile(invalid, Buffer.alloc(8192, 1));
		await writeFile(join(root, "bad-\uFFFD"), Buffer.alloc(4096, 1));
		await writeFile(join(root, "plain"), "ok");
		const host: ScanHost = { env: new NodeExecutionEnv({ cwd: root }), home: root, hidden: [], platform: "posix" };
		const scan = await scanHost(host, opts(root), BACKGROUND_CONTEXT);
		assert.equal(scan.method, "du");
		assert.equal(scan.truncated, true);
		assert.ok(scan.warnings.includes(SCAN_WARNINGS.duAmbiguous));
		assert.deepEqual(
			scan.nodes.filter((n) => n.kind === "file").map((n) => n.name),
			["plain"],
		);
		const total = spawnSync("du", ["-B1", "-s", "--", root], { encoding: "utf8" });
		assert.equal(scan.totalBytes, Number(total.stdout.split("\t")[0]));
		assert.equal(
			scan.nodes.slice(1).reduce((sum, n) => sum + n.size, 0),
			scan.totalBytes,
		);
		const walk = await scanHost(host, { ...opts(root), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(walk.totalBytes, 2);
		assert.equal(walk.nodes[0]?.partial, true);
		assert.deepEqual(
			walk.nodes.slice(1).map((n) => n.name),
			["plain"],
		);
		assert.ok(walk.warnings.includes(SCAN_WARNINGS.walkAmbiguous));
	},
);

it(
	"refuses raw and canonical ambiguous POSIX roots before fileInfo, du or walk",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-root-encoding-")));
		const invalid = Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([255])]);
		const literal = join(root, "bad-\uFFFD");
		const alias = join(root, "alias");
		t.after(async () => {
			await rmdir(invalid).catch(() => undefined);
			await rm(root, { recursive: true });
		});
		await mkdir(invalid);
		await mkdir(literal);
		await writeFile(join(literal, "wrong-target"), "not the alias destination");
		await symlink(invalid, alias);
		const native = new NodeExecutionEnv({ cwd: root });
		assert.deepEqual(await native.canonicalPath(alias, BACKGROUND_CONTEXT), ok(literal));
		const { host, opened, execs } = fixture();
		const calls: string[] = [];
		const env: ScanEnv = {
			...host.env,
			canonicalPath: async (path, ctx) => {
				calls.push(path);
				return native.canonicalPath(path, ctx);
			},
			fileInfo: async () => {
				throw new Error("must not stat ambiguous path");
			},
		};
		for (const path of [literal, alias])
			for (const gitignore of [true, false]) {
				await assert.rejects(
					scanHost(
						{ ...host, env, hidden: [] },
						{ ...opts(path), gitignore, includePiFiles: true },
						BACKGROUND_CONTEXT,
					),
					/U\+FFFD/,
				);
			}
		assert.deepEqual(calls, [alias, alias]);
		assert.deepEqual(opened, []);
		assert.equal(execs(), 0);
	},
);

it(
	"warns about silent POSIX walk omissions when the native reader drops an invalid name",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-omitted-name-")));
		const invalid = Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([255])]);
		t.after(async () => {
			await unlink(invalid).catch(() => undefined);
			await rm(root, { recursive: true });
		});
		await writeFile(invalid, "missing from NodeDirReader");
		await writeFile(join(root, "visible"), "ok");
		const host: ScanHost = { env: new NodeExecutionEnv({ cwd: root }), home: root, hidden: [], platform: "posix" };
		const walk = await scanHost(host, { ...opts(root), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(walk.totalBytes, 2);
		assert.deepEqual(
			walk.nodes.slice(1).map((n) => n.name),
			["visible"],
		);
		// This SDK drops the entry at lstat(ENOENT), before Daisy can count it.
		assert.equal(walk.skipped, 0);
		assert.ok(walk.warnings.includes(SCAN_WARNINGS.walkEncoding));
	},
);

it(
	"keeps the original GNU du allocation and folder weights after a nonzero directory-only retry",
	{ skip: !gnuDuAvailable || process.getuid?.() === 0 },
	async (t) => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "daisy-retry-permission-")));
		const folder = join(root, "private");
		await mkdir(folder);
		t.after(async () => {
			await chmod(folder, 0o700);
			await rm(root, { recursive: true });
		});
		await writeFile(join(folder, "data"), Buffer.alloc(32768, 1));
		const allocated = (path: string) =>
			Number(spawnSync("du", ["-B1", "-s", "--", path], { encoding: "utf8" }).stdout.split("\t")[0]);
		const total = allocated(root);
		const original = allocated(folder);
		const env: ScanEnv = new NodeExecutionEnv({ cwd: root });
		const exec = env.exec.bind(env);
		const exits: number[] = [];
		env.exec = async (argv, options, ctx) => {
			if (argv[0] === "stat") {
				await chmod(folder, 0);
				return { ok: false, error: { code: "spawn_error", message: "unavailable" } };
			}
			const answer = await exec(argv, options, ctx);
			if (answer.ok && argv[0] === "du" && !argv.includes("--version")) exits.push(answer.value.exitCode);
			return answer;
		};
		const scan = await scanHost({ env, home: root, hidden: [], platform: "posix" }, opts(root), BACKGROUND_CONTEXT);
		assert.deepEqual(exits, [0, 1]);
		assert.equal(scan.totalBytes, total);
		assert.equal(scan.nodes[0]?.size, total);
		assert.equal(scan.nodes.find((n) => n.path === folder)?.size, original);
		assert.ok(scan.warnings.includes(SCAN_WARNINGS.duRetryIncomplete));
		assert.ok(!scan.warnings.includes(SCAN_WARNINGS.duPartial));
		assert.ok(scan.nodes.every((n) => n.kind === "dir" || n.kind === "other"));
	},
);

for (const reason of ["nonzero with identical total", "changed total", "changed entries"])
	it(`never substitutes a second directory snapshot for completed du data: ${reason}`, async () => {
		const { host } = fixture();
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				if (argv[0] !== "du") return { ok: false, error: { code: "spawn_error", message: "unavailable" } };
				const retry = !argv.includes("--version") && !argv.includes("--all");
				const total = reason === "changed total" ? 3072 : 4096;
				const output = argv.includes("--version")
					? "du (GNU coreutils)"
					: (retry
							? ["512\t/root/a", "1024\t/root/b", "512\t/root/new", `${total}\t/root`, ""]
							: ["512\t/root/a/data", "1024\t/root/a", "1024\t/root/b", "4096\t/root", ""]
						).join("\0");
				options.onOutput?.(output, ctx, { stream: "stdout" });
				return ok({ exitCode: retry && reason.startsWith("nonzero") ? 1 : 0 });
			},
		};
		const scan = await scanHost({ ...host, env, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.equal(scan.totalBytes, 4096);
		assert.equal(scan.nodes.find((n) => n.name === "a")?.size, 1024);
		assert.ok(!scan.nodes.some((n) => n.name === "new"));
		assert.equal(
			scan.nodes.some((n) => n.name === "b"),
			reason === "changed entries",
		);
		assert.equal(scan.warnings.includes(SCAN_WARNINGS.duRetryIncomplete), reason !== "changed entries");
	});

for (const deadline of ["stat", "scan", "retry", "cancel"])
	it(`bounds an unresponsive stat transport: ${deadline}`, async () => {
		const { host } = fixture();
		const pending = Promise.withResolvers<void>();
		const controller = new AbortController();
		const calls: string[] = [];
		let probe: AbortSignal | undefined;
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				const phase = argv.includes("--version") ? "version" : argv.includes("--all") ? "all" : argv[0]!;
				calls.push(phase);
				if (phase === "stat") {
					probe = ctx.abortSignal;
					if (deadline === "cancel") controller.abort();
					await pending.promise;
				} else if (phase === "du" && deadline === "retry") await pending.promise;
				const output =
					phase === "version"
						? "du (GNU coreutils)"
						: phase === "all"
							? "4096\t/root/a/data\0" + "8192\t/root/a\0" + "4096\t/root/b\0" + "16384\t/root\0"
							: phase === "du"
								? "8192\t/root/a\0" + "4096\t/root/b\0" + "16384\t/root\0"
								: "";
				options.onOutput?.(output, ctx, { stream: "stdout" });
				return ok({ exitCode: 0 });
			},
		};
		const timer = globalThis.setTimeout(() => pending.resolve(), 5000);
		try {
			const scan = scanHost(
				{ ...host, env, hidden: [] },
				{ ...opts("/root", controller.signal), oneFileSystem: true },
				BACKGROUND_CONTEXT,
				{
					...limits,
					timeoutMs: deadline === "stat" ? 2000 : 150,
					statTimeoutMs: deadline === "scan" ? 1000 : 30,
				},
			);
			if (deadline === "cancel") await assert.rejects(scan, { name: "AbortError" });
			else {
				const result = await scan;
				assert.equal(result.method, "du");
				assert.equal(result.totalBytes, 16384);
				assert.ok(result.warnings.includes(SCAN_WARNINGS.duFoldersOnly));
				assert.equal(result.truncated, true);
				assert.ok(result.nodes.every((n) => n.kind === "dir" || n.kind === "other"));
				assert.deepEqual(
					result.nodes.filter((n) => n.kind === "dir").map((n) => n.name),
					deadline === "stat" ? ["/root", "a", "b"] : ["/root", "a"],
				);
			}
			assert.equal(probe?.aborted, true);
		} finally {
			clearTimeout(timer);
			pending.resolve();
		}
		await setTimeout(0);
		assert.deepEqual(calls, [
			"version",
			"all",
			"stat",
			...(deadline === "stat" ? ["du", "df"] : deadline === "retry" ? ["du"] : []),
		]);
	});

it("classifies du leaves by exact path in bounded batches and omits vanished leaves without changing totals", async () => {
	const { host } = fixture();
	const names = Array.from({ length: 600 }, (_, i) => `/root/entry-${i}`);
	const calls: number[] = [];
	const env: ScanEnv = {
		...host.env,
		exec: async (argv, options, ctx) => {
			let output = "";
			if (argv.includes("--version")) output = "du (GNU coreutils)";
			else if (argv[0] === "du")
				output = `${names.map((name) => `512\t${name}\0`).join("")}${512 * names.length}\t/root\0`;
			else if (argv[0] === "stat") {
				assert.equal(argv[2], "--");
				const batch = argv.slice(3);
				calls.push(batch.length);
				output = batch
					.reverse()
					.filter((path) => path !== names[1])
					.map((path) => `${path === names[3] ? "a1ff:1" : "81a4:1"}\t${path}\0`)
					.join("");
			}
			options.onOutput?.(output, ctx, { stream: "stdout" });
			return ok({ exitCode: argv[0] === "stat" ? 1 : 0 });
		},
	};
	const scan = await scanHost({ ...host, env, hidden: [] }, opts(), BACKGROUND_CONTEXT);
	assert.deepEqual(calls, [512, 88]);
	assert.equal(scan.nodes.find((n) => n.path === names[3])?.kind, "link");
	assert.equal(
		scan.nodes.find((n) => n.path === names[1]),
		undefined,
	);
	assert.equal(scan.nodes.find((n) => n.kind === "other")?.size, 512);
	assert.equal(scan.totalBytes, 512 * names.length);
	assert.equal(scan.truncated, true);
	assert.ok(scan.warnings.includes(SCAN_WARNINGS.duUntyped));
});

for (const reason of ["output limit", "missing stat", "stat transport failure"])
	it(`retains guarded directory totals on ${reason}`, async () => {
		const { host } = fixture();
		const passes: (readonly string[])[] = [];
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				if (argv[0] === "stat" && reason === "stat transport failure") throw new Error("unavailable");
				if (argv[0] !== "du") return { ok: false, error: { code: "spawn_error", message: "unavailable" } };
				let output = "du (GNU coreutils)";
				if (!argv.includes("--version")) {
					passes.push(argv);
					output = argv.includes("--all")
						? reason === "output limit"
							? "x".repeat(8 * 1024 * 1024 + 1)
							: "512\t/root/data\0"
						: "";
					output += "4096\t/root/folder\0" + "8192\t/root\0";
				}
				options.onOutput?.(output, ctx, { stream: "stdout" });
				return ok({ exitCode: 0 });
			},
		};
		const scan = await scanHost({ ...host, env, hidden: [] }, { ...opts(), oneFileSystem: true }, BACKGROUND_CONTEXT);
		assert.equal(scan.totalBytes, 8192);
		assert.equal(scan.truncated, true);
		assert.ok(scan.warnings.includes(SCAN_WARNINGS.duFoldersOnly));
		assert.equal(scan.nodes.find((n) => n.name === "folder")?.kind, "dir");
		assert.ok(!scan.nodes.some((n) => n.name === "data"));
		assert.equal(passes.length, 2);
		assert.ok(passes[0]?.includes("--all"));
		assert.ok(passes[1]?.includes("-x") && passes[1]?.includes("--exclude=dist"));
		assert.deepEqual(
			passes[0]?.filter((flag) => flag !== "--all"),
			passes[1],
		);
	});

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
			const included = await scanHost(host, { ...opts(alias), includePiFiles: true }, BACKGROUND_CONTEXT);
			assert.equal(included.nodes[0]?.path, hidden);
		} finally {
			await rm(scratch, { recursive: true });
		}
	},
);

describe("walk scanning", () => {
	it("keeps zero-byte files, link metadata and apparent sizes after managed and ignore exclusions", async () => {
		const { host, opened } = fixture(
			{
				"/root": [
					file("empty", 0),
					file("tiny", 1),
					file("skip.tmp", 70),
					directory("secret"),
					{ name: "alias", kind: "symlink", size: 9 },
				],
			},
			{ "/root/.gitignore": "*.tmp" },
		);
		const result = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(result.method, "walk");
		assert.deepEqual(
			result.nodes.slice(1).map((n) => [n.name, n.kind, n.size]),
			[
				["empty", "file", 0],
				["tiny", "file", 1],
				["alias", "link", 9],
			],
		);
		assert.equal(result.totalBytes, 10);
		assert.equal(result.skipped, 2);
		assert.deepEqual(opened, ["/root"]);
	});

	it("does not invoke du or open hidden descendants, with visible sizes and links retained", async () => {
		const { host, opened, execArgv } = fixture();
		const outcome = await scanHost(host, { ...opts(), depth: 1 }, BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "walk");
		// No du; only the df capacity probe, which this fixture refuses.
		assert.deepEqual(
			execArgv.map((argv) => argv[0]),
			["df"],
		);
		assert.equal(outcome.capacity, undefined);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.walkAccounting));
		assert.deepEqual(opened, ["/root", "/root/a", "/root/a/sub"]);
		assert.equal(outcome.totalBytes, 1500 + 250 + 500 + 12);
		assert.equal(outcome.nodes.find((n) => n.name === "a")?.size, 1750);
		assert.equal(outcome.nodes.find((n) => n.name === "link")?.kind, "link");
		assert.equal(outcome.skipped, 2);
		assertParentFirst(outcome.nodes);
	});

	it("includes Pi-managed folders when asked, nested and as the root, without the exclusion warning", async () => {
		const { host, opened, execArgv } = fixture();
		const outcome = await scanHost(host, { ...opts(), depth: 1, includePiFiles: true }, BACKGROUND_CONTEXT);
		assert.ok(opened.includes("/root/secret"));
		assert.equal(outcome.totalBytes, 1500 + 250 + 500 + 12 + 777);
		assert.equal(outcome.nodes.find((n) => n.name === "secret")?.size, 777);
		assert.ok(!outcome.warnings.some((warning) => warning.includes("excluded them")));
		// du may be probed again once nothing needs excluding (fixture refuses it).
		assert.equal(execArgv[0]?.[0], "du");
		const direct = await scanHost(host, { ...opts("/root/secret"), includePiFiles: true }, BACKGROUND_CONTEXT);
		assert.equal(direct.totalBytes, 777);
		await assert.rejects(scanHost(host, opts("/root/secret"), BACKGROUND_CONTEXT), /Pi-managed folders/);
	});

	it("falls back to the walk when POSIX exec fails, with a warning", async () => {
		const { host, execArgv } = fixture({ "/root": [file("data", 20)] });
		const outcome = await scanHost({ ...host, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.deepEqual(
			execArgv.map((argv) => argv[0]),
			["du", "df"],
		);
		assert.equal(outcome.method, "walk");
		assert.match(outcome.warnings[0]!, /du was unavailable/);
	});

	it("does not publish an empty success if opening the root failed", async () => {
		const { host } = fixture({});
		await assert.rejects(scanHost(host, opts(), BACKGROUND_CONTEXT), /denied/);
	});

	it("passes command timeouts in seconds to both du commands and df", async () => {
		const { host } = fixture();
		const calls: [string, number | undefined][] = [];
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				const command = argv.slice(0, 2).join(" ");
				calls.push([command, options.timeout]);
				const output = command === "du --version" ? "du (GNU coreutils)" : command === "du -0" ? "10\t/root\0" : "";
				options.onOutput?.(output, ctx, { stream: "stdout" });
				return ok({ exitCode: 0 });
			},
		};
		const outcome = await scanHost({ ...host, env, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "du");
		assert.deepEqual(calls, [
			["du --version", 10],
			["du -0", 600],
			["df -kP", 15],
		]);
	});

	it("keeps completed du and walk totals when df never settles", async () => {
		const { host } = fixture({ "/root": [file("data", 12)] });
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				if (argv[0] === "df") return new Promise<never>(() => {});
				options.onOutput?.(argv.includes("--version") ? "du (GNU coreutils)" : "10\t/root\0", ctx, {
					stream: "stdout",
				});
				return ok({ exitCode: 0 });
			},
		};
		const keepalive = globalThis.setTimeout(() => {}, 3000);
		try {
			for (const gitignore of [false, true]) {
				const outcome = await scanHost({ ...host, env, hidden: [] }, { ...opts(), gitignore }, BACKGROUND_CONTEXT, {
					...limits,
					capacityTimeoutMs: 25,
				});
				assert.equal(outcome.method, gitignore ? "walk" : "du");
				assert.equal(outcome.totalBytes, gitignore ? 12 : 10);
				assert.equal(outcome.capacity, undefined);
			}
		} finally {
			clearTimeout(keepalive);
		}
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
		assert.equal(calls.length, 3);
		assert.ok(calls[1]?.includes("-0"));
		assert.equal(calls[2]?.[0], "df");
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
		const child = "\\\\?\\c:\\PI\\private\\child";
		assert.equal((await admitScanRoot(windows, child, BACKGROUND_CONTEXT, true)).containsHidden, true);
		assert.deepEqual(await admitScanRoot(windows, "C:\\Pi\\Private-copy", BACKGROUND_CONTEXT, true), {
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

describe("gitignore matching", () => {
	const ignored = (text: string, rel: string, isDir = false, base: string[] = []) =>
		gitignoreIgnored(parseGitignore(text, base), rel.split("/"), isDir);

	it("matches unanchored, anchored and directory-only patterns", () => {
		assert.ok(ignored("*.log\n", "a/b/c.log"));
		assert.ok(!ignored("*.log\n", "a/b/c.txt"));
		assert.ok(ignored("/build\n", "build", true));
		assert.ok(!ignored("/build\n", "src/build", true));
		assert.ok(ignored("doc/frotz\n", "doc/frotz", true));
		assert.ok(!ignored("doc/frotz\n", "a/doc/frotz", true));
		assert.ok(ignored("build/\n", "src/build", true));
		assert.ok(!ignored("build/\n", "src/build"));
		assert.ok(ignored("build/\n", "src/build/output.o"));
	});

	it("honours negation, comments, escapes and trailing spaces", () => {
		assert.ok(!ignored("*.log\n!important.log\n", "important.log"));
		assert.ok(ignored("*.log\n!important.log\n", "other.log"));
		assert.ok(!ignored("# comment\n\n*.log\n", "notes.txt"));
		assert.ok(ignored("\\#hash\n", "#hash"));
		assert.ok(ignored("\\!bang\n", "!bang"));
		assert.ok(ignored("spaced   \n", "spaced"));
		assert.ok(ignored("kept\\ \n", "kept "));
	});

	it("matches **, ? and character classes within segments", () => {
		assert.ok(ignored("**/temp\n", "a/b/temp", true));
		assert.ok(ignored("**/temp\n", "temp", true));
		assert.ok(ignored("a/**/b\n", "a/b"));
		assert.ok(ignored("a/**/b\n", "a/x/y/b"));
		assert.ok(!ignored("a/**/b\n", "a/x/y/c"));
		assert.ok(ignored("abc/**\n", "abc/x/y"));
		assert.ok(!ignored("abc/**\n", "abc", true));
		assert.ok(ignored("file?.txt\n", "file1.txt"));
		assert.ok(!ignored("file?.txt\n", "file12.txt"));
		assert.ok(ignored("*.[oa]\n", "main.o"));
		assert.ok(!ignored("*.[oa]\n", "main.c"));
		assert.ok(ignored("[!a-z].txt\n", "1.txt"));
		assert.ok(!ignored("[!a-z].txt\n", "a.txt"));
		assert.ok(ignored("*.log\n", "a/b.log", true));
	});

	it("treats a double star inside a directory name as an ordinary wildcard", () => {
		// Git 2.52 fixed a literal-prefix bug (git/git 1940a02dc1). Older
		// check-ignore can treat a**/b as a followed by a leading **/b.
		// Pin the documented behaviour independently of the installed Git.
		for (const prefix of ["", "src/"]) {
			const pattern = `${prefix}a**/b`;
			for (const path of ["a/b", "alpha/b", "a/b/c"]) assert.ok(ignored(pattern, prefix + path));
			for (const path of ["ab", "a/x/b", "a/x/y/b", "alpha/x/b"]) assert.ok(!ignored(pattern, prefix + path));
			assert.ok(ignored(`${prefix}a/**/b`, `${prefix}a/x/y/b`));
		}
	});

	it("uses Git byte widths, POSIX classes and escaped characters without collapsing separators", () => {
		assert.ok(ignored("[[:digit:]].txt", "7.txt"));
		assert.ok(!ignored("[[:digit:]].txt", "x.txt"));
		assert.ok(ignored("[a\\-z].txt", "-.txt"));
		assert.ok(!ignored("[a\\-z].txt", "m.txt"));
		assert.ok(ignored("[]]", "]"));
		assert.ok(!ignored("a//b", "a/b"));
		assert.ok(ignored("a\\/b", "a/b"));
		assert.ok(ignored("end\\\\  ", "end\\"));
		assert.ok(ignored("end\\\\\\  ", "end\\ "));
		assert.ok(!ignored("?.txt", "é.txt"));
		assert.ok(ignored("??.txt", "é.txt"));
	});

	it("handles ambiguous wildcard runs and many recursive components without enumerating splits", () => {
		const name = "a".repeat(240);
		assert.ok(!ignored(`${"*a".repeat(100)}*z*`, name));
		assert.ok(ignored(`${"*a".repeat(100)}*z*`, `${name}z`));
		const deep = "a/".repeat(30);
		const pattern = `${"**/".repeat(80)}z/*`;
		assert.ok(!ignored(pattern, `${deep}file`));
		assert.ok(ignored(pattern, `${deep}z/file`));
	});

	it(
		"agrees with git check-ignore for escaped, bracketed, anchored and recursive patterns",
		{
			skip: spawnSync("git", ["--version"]).status !== 0,
		},
		async () => {
			const cwd = await mkdtemp(join(tmpdir(), "daisy-git-patterns-"));
			try {
				assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
				const names = [
					"a/b",
					"ab",
					"a/b/c",
					"a/x/b",
					"a/x/y/b",
					"x/a/b",
					"a/z/b",
					"a.txt",
					"m.txt",
					"z.txt",
					"-.txt",
					"7.txt",
					"é.txt",
					"A.txt",
					"1.log",
					"end\\",
					"end\\ ",
					"end ",
					"end",
					"build/keep",
					"build/out",
					"[abc",
					"#file",
					"!file",
				];
				const patterns = [
					"a//b",
					"a\\/b",
					"//a",
					"a//",
					"a*/b", // Portable equivalent of a**/b; see the literal-prefix regression above.
					"a/**/b",
					"**/a/**/b",
					"*/a/**",
					"a/*/b",
					"a/**/",
					"a/**/b/**/c",
					"end\\\\  ",
					"end\\\\\\  ",
					"end\\ ",
					"end\\",
					"\\#file",
					"\\!file",
					"?.txt",
					"??.txt",
					"[a\\-z].txt",
					"[!a-z].txt",
					"[z-a].txt\n*.log",
					"*.log\0*.txt\n7.txt",
					"a/\0b\nend \0x",
					"[abc",
					"build/\n!build/keep",
					"build/*\n!build/keep",
					...[
						"alnum",
						"alpha",
						"blank",
						"cntrl",
						"digit",
						"graph",
						"lower",
						"print",
						"punct",
						"space",
						"upper",
						"xdigit",
					].map((name) => `[[:${name}:]].txt`),
				];
				for (const pattern of patterns) {
					await writeFile(join(cwd, ".gitignore"), `${pattern}\n`);
					const git = spawnSync(
						"git",
						[
							"-c",
							"core.ignoreCase=false",
							"-c",
							"core.excludesFile=/dev/null",
							"check-ignore",
							"--no-index",
							"--stdin",
							"-z",
						],
						{
							cwd,
							input: `${names.join("\0")}\0`,
							encoding: "utf8",
							timeout: 5000,
						},
					);
					assert.ok(git.status === 0 || git.status === 1, git.stderr);
					const rules = parseGitignore(pattern, []);
					assert.deepEqual(
						names.filter((name) => gitignoreIgnored(rules, name.split("/"), false)),
						git.stdout.split("\0").filter(Boolean),
						pattern,
					);
				}
			} finally {
				await rm(cwd, { recursive: true });
			}
		},
	);

	it("cannot re-include below an excluded directory, but can below a glob", () => {
		assert.ok(ignored("build/\n!build/keep.txt\n", "build/keep.txt"));
		assert.ok(!ignored("build/*\n!build/keep.txt\n", "build/keep.txt"));
		assert.ok(ignored("build/*\n!build/keep.txt\n", "build/drop.txt"));
	});

	it("scopes nested rules to their folder and lets deeper files win", () => {
		const rules = [...parseGitignore("*.tmp\n", []), ...parseGitignore("!keep.tmp\n", ["src"])];
		assert.ok(gitignoreIgnored(rules, ["src", "drop.tmp"], false));
		assert.ok(!gitignoreIgnored(rules, ["src", "keep.tmp"], false));
		assert.ok(gitignoreIgnored(rules, ["keep.tmp"], false));
		assert.ok(!ignored("*.tmp\n", "other/keep.tmp", false, ["src"]));
	});

	it("matches case-insensitively only when asked (Windows)", () => {
		const rules = parseGitignore("Build/\n", [], { caseInsensitive: true });
		assert.ok(gitignoreIgnored(rules, ["build"], true));
		assert.ok(!ignored("Build/\n", "build", true));
	});
});

describe("gitignore scanning", () => {
	const tree = {
		"/root": [directory("src"), directory("build"), file(".gitignore", 40), file("top.log", 10)],
		"/root/src": [file("main.ts", 100), file("debug.log", 50), directory("gen")],
		"/root/src/gen": [file("out.ts", 25)],
		"/root/build": [file("big.bin", 9999)],
	};

	it("excludes ignored entries from the total and never descends into them", async () => {
		const { host, opened, execArgv } = fixture(tree, {
			"/root/.gitignore": "build/\n*.log\n!top.log\n",
			"/root/src/.gitignore": "gen/\n",
		});
		const outcome = await scanHost({ ...host, hidden: [] }, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "walk");
		// .gitignore itself + top.log (negated back in) + src/main.ts; build,
		// debug.log and src/gen are excluded from the total entirely.
		assert.equal(outcome.totalBytes, 40 + 10 + 100);
		assert.deepEqual(opened, ["/root", "/root/src"]);
		// du is never probed in gitignore mode; only the df capacity probe runs.
		assert.deepEqual(
			execArgv.map((argv) => argv[0]),
			["df"],
		);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.gitignoreWalk));
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.walkAccounting));
		assertParentFirst(outcome.nodes);
	});

	it("without the option, .gitignore files have no effect", async () => {
		const { host } = fixture(tree, { "/root/.gitignore": "build/\n*.log\n" });
		const outcome = await scanHost({ ...host, hidden: [] }, opts(), BACKGROUND_CONTEXT);
		assert.equal(outcome.totalBytes, 40 + 10 + 100 + 50 + 25 + 9999);
		assert.ok(!outcome.warnings.includes(SCAN_WARNINGS.gitignoreWalk));
	});

	it("refuses to combine gitignore with one-filesystem", async () => {
		const { host, opened } = fixture(tree, { "/root/.gitignore": "build/\n" });
		await assert.rejects(
			scanHost({ ...host, hidden: [] }, { ...opts(), gitignore: true, oneFileSystem: true }, BACKGROUND_CONTEXT),
			/cannot stay on one filesystem while respecting \.gitignore/,
		);
		assert.deepEqual(opened, []);
	});

	it("ends a pattern at NUL and still reads subsequent rules", async () => {
		const { host } = fixture(tree, { "/root/.gitignore": "build/\0src/\n*.log\n" });
		const result = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(result.totalBytes, 40 + 100 + 25);
		assert.equal(result.skipped, 3);
	});

	it("closes a .gitignore reader returned after cancellation without using it", async () => {
		const { host, opened } = fixture(tree);
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const cleanupSignals: boolean[] = [];
		let inspected = false;
		const env: ScanEnv = {
			...host.env,
			openBinaryReader: async () => {
				started.resolve();
				await release.promise;
				return ok({
					info: async () => {
						inspected = true;
						return ok(file(".gitignore", 0));
					},
					read: async () => ok(new Uint8Array()),
					close: async (ctx) => {
						cleanupSignals.push(ctx.abortSignal?.aborted ?? true);
					},
				});
			},
		};
		const result = scanHost(
			{ ...host, env },
			{ ...opts("/root", controller.signal), gitignore: true },
			BACKGROUND_CONTEXT,
		);
		await started.promise;
		controller.abort();
		await assert.rejects(result, { name: "AbortError" });
		release.resolve();
		await setTimeout(0);
		assert.deepEqual(cleanupSignals, [false]);
		assert.equal(inspected, false);
		assert.deepEqual(opened, []);
	});

	it("keeps valid rules beside a reversed range and an unterminated bracket", async () => {
		const { host } = fixture(
			{ "/root": [file("sample.log", 100), file("z.txt", 30), file("a.txt", 2)] },
			{
				"/root/.gitignore": "*.log\n[z-a].txt\n[abc\n",
			},
		);
		const result = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(result.totalBytes, 2);
		assert.equal(result.skipped, 2);
	});

	it("stops instead of publishing an approximate total when a match exceeds the work limit", async () => {
		const { host, closed } = fixture(
			{ "/root": [file("a".repeat(250), 3)] },
			{
				"/root/.gitignore": `${"*a".repeat(120)}*z*\n`.repeat(40),
			},
		);
		await assert.rejects(scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT), /matching exceeded/);
		assert.deepEqual(closed, ["/root"]);
	});

	it("warns and omits the entire next file when the scan-wide byte limit is full", async () => {
		const dirs = Array.from({ length: 9 }, (_, i) => directory(String(i)));
		const folders: Record<string, ScanFileInfo[]> = { "/root": dirs };
		const files: Record<string, string> = {};
		for (const dir of dirs) {
			const path = `/root/${dir.name}`;
			folders[path] = [file("ignored", 3)];
			files[`${path}/.gitignore`] = "ignored\n#".padEnd(128 * 1024, "x");
		}
		const { host } = fixture(folders, files);
		const outcome = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.equal(outcome.totalBytes, 3);
		assert.equal(outcome.skipped, 8);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.gitignoreUnreadable));
	});

	it("applies exactly 4,096 rules but skips a whole file that exceeds the limit", async () => {
		const rules = `# comment\n\n${"unused\n".repeat(4095)}*.log\n`;
		for (const overflow of [false, true]) {
			const { host } = fixture(tree, { "/root/.gitignore": overflow ? `${rules}!top.log\n` : rules });
			const outcome = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
			assert.equal(outcome.warnings.includes(SCAN_WARNINGS.gitignoreUnreadable), overflow);
			assert.equal(outcome.totalBytes, 40 + 100 + 25 + 9999 + (overflow ? 10 + 50 : 0));
		}
	});

	it("keeps inherited rules and leaves room for a later file when a nested file cannot fit", async () => {
		const { host } = fixture(tree, {
			"/root/.gitignore": `${"unused\n".repeat(4094)}*.log\n`,
			"/root/src/.gitignore": "*.ts\n!main.ts\n",
			"/root/build/.gitignore": "*.bin\n",
		});
		const outcome = await scanHost(host, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.gitignoreUnreadable));
		assert.equal(outcome.totalBytes, 40 + 100 + 25);
		assert.equal(outcome.skipped, 3); // Both logs and the sibling's binary.
	});

	it("reports an unreadable or oversized .gitignore instead of applying partial rules", async () => {
		const { host } = fixture(tree, { "/root/.gitignore": `#${"x".repeat(200_000)}\nbuild/\n` });
		const outcome = await scanHost({ ...host, hidden: [] }, { ...opts(), gitignore: true }, BACKGROUND_CONTEXT);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.gitignoreUnreadable));
		assert.equal(outcome.totalBytes, 40 + 10 + 100 + 50 + 25 + 9999);
	});
});

describe("windows capacity", () => {
	it("parses the probe reply and drive letters defensively", () => {
		assert.deepEqual(parseWindowsCapacity("400 600"), {
			totalBytes: 1000,
			usedBytes: 400,
			freeBytes: 600,
		});
		assert.equal(parseWindowsCapacity(""), undefined);
		assert.equal(parseWindowsCapacity("0 0"), undefined);
		assert.equal(parseWindowsCapacity("-1 5"), undefined);
		assert.equal(parseWindowsCapacity("1.5 5"), undefined);
		assert.equal(windowsDriveLetter("C:\\Users\\rui"), "C");
		assert.equal(windowsDriveLetter("d:/data"), "D");
		assert.equal(windowsDriveLetter("\\\\?\\E:\\data"), "E");
		assert.equal(windowsDriveLetter("\\\\server\\share\\data"), undefined);
		assert.equal(windowsDriveLetter("relative"), undefined);
	});

	const windowsTree = {
		"C:\\root": [directory("a"), file("b.txt", 500)],
		"C:\\root\\a": [file("deep.bin", 1500)],
	};

	it("probes Get-PSDrive for the root's drive and reports capacity", async () => {
		const { host } = fixture(windowsTree);
		const calls: (readonly string[])[] = [];
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				calls.push(argv);
				options.onOutput?.("400000 600000", ctx, { stream: "stdout" });
				return ok({ exitCode: 0 });
			},
		};
		const windows: ScanHost = { ...host, env, platform: "windows", hidden: [], home: "C:\\root" };
		const outcome = await scanHost(windows, opts("C:\\root"), BACKGROUND_CONTEXT);
		assert.equal(outcome.method, "walk");
		assert.equal(outcome.totalBytes, 2000);
		assert.deepEqual(outcome.capacity, { totalBytes: 1_000_000, usedBytes: 400_000, freeBytes: 600_000 });
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.[0], "powershell.exe");
		assert.ok(calls[0]?.at(-1)?.includes("Get-PSDrive -Name 'C'"));
		assert.ok(!outcome.warnings.includes(SCAN_WARNINGS.walkEncoding));
		assert.ok(!outcome.warnings.includes(SCAN_WARNINGS.windowsCapacity));
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.walkAccounting));
	});

	it("falls back to pwsh when powershell.exe cannot start, and warns when neither answers", async () => {
		const { host } = fixture(windowsTree);
		const shells: [string, number | undefined][] = [];
		const env: ScanEnv = {
			...host.env,
			exec: async (argv, options, ctx) => {
				shells.push([argv[0]!, options.timeout]);
				if (argv[0] === "powershell.exe")
					return { ok: false, error: { code: "spawn_error", message: "not found" } };
				options.onOutput?.("10 90", ctx, { stream: "stdout" });
				return ok({ exitCode: 0 });
			},
		};
		const windows: ScanHost = { ...host, env, platform: "windows", hidden: [], home: "C:\\root" };
		const outcome = await scanHost(windows, opts("C:\\root"), BACKGROUND_CONTEXT);
		assert.deepEqual(shells, [
			["powershell.exe", 15],
			["pwsh.exe", 15],
		]);
		assert.deepEqual(outcome.capacity, { totalBytes: 100, usedBytes: 10, freeBytes: 90 });

		const refused = await scanHost({ ...windows, env: host.env }, opts("C:\\root"), BACKGROUND_CONTEXT);
		assert.equal(refused.capacity, undefined);
		assert.ok(refused.warnings.includes(SCAN_WARNINGS.windowsCapacity));
	});

	for (const failure of ["timeout", "aborted", "throw", "nonzero", "malformed"]) {
		it(`keeps the walk and warns without retrying on PowerShell failure: ${failure}`, async () => {
			const { host } = fixture(windowsTree);
			const shells: string[] = [];
			const env: ScanEnv = {
				...host.env,
				exec: async (argv, options, ctx) => {
					shells.push(argv[0]!);
					if (failure === "throw") throw new Error("connection lost");
					if (failure === "malformed" || failure === "nonzero") {
						options.onOutput?.(failure === "malformed" ? "invalid" : "10 90", ctx, { stream: "stdout" });
						return ok({ exitCode: failure === "malformed" ? 0 : 1 });
					}
					return { ok: false, error: { code: failure, message: "probe failed" } };
				},
			};
			const outcome = await scanHost({ ...host, env, platform: "windows" }, opts("C:\\root"), BACKGROUND_CONTEXT);
			assert.deepEqual(shells, ["powershell.exe"]);
			assert.equal(outcome.totalBytes, 2000);
			assert.equal(outcome.capacity, undefined);
			assert.ok(outcome.warnings.includes(SCAN_WARNINGS.windowsCapacity));
		});
	}

	for (const deadline of ["probe", "scan"] as const) {
		it(`keeps the walk if a stalled PowerShell transport ignores the ${deadline} deadline`, async () => {
			const { host } = fixture(windowsTree);
			const pending = Promise.withResolvers<void>();
			const shells: string[] = [];
			let scanSignal: AbortSignal | undefined;
			let probeSignal: AbortSignal | undefined;
			const env: ScanEnv = {
				...host.env,
				canonicalPath: async (root, ctx) => {
					scanSignal = ctx.abortSignal;
					return ok(root);
				},
				exec: async (argv, _options, ctx) => {
					shells.push(argv[0]!);
					probeSignal = ctx.abortSignal;
					await pending.promise;
					return { ok: false, error: { code: "spawn_error", message: "late refusal" } };
				},
			};
			const keepalive = globalThis.setTimeout(() => pending.resolve(), 3000);
			try {
				const outcome = await scanHost(
					{ ...host, env, platform: "windows" },
					opts("C:\\root"),
					BACKGROUND_CONTEXT,
					{
						...limits,
						timeoutMs: deadline === "scan" ? 100 : limits.timeoutMs,
						capacityTimeoutMs: deadline === "probe" ? 50 : 1000,
					},
				);
				assert.equal(scanSignal?.aborted, deadline === "scan");
				assert.equal(probeSignal?.aborted, true);
				assert.equal(outcome.totalBytes, 2000);
				assert.equal(outcome.capacity, undefined);
				assert.ok(outcome.warnings.includes(SCAN_WARNINGS.windowsCapacity));
			} finally {
				clearTimeout(keepalive);
				pending.resolve();
			}
			await setTimeout(0);
			assert.deepEqual(shells, ["powershell.exe"]);
		});
	}

	it("honours caller cancellation even when the probe never settles", async () => {
		const { host } = fixture(windowsTree);
		const caller = new AbortController();
		const env: ScanEnv = {
			...host.env,
			exec: async () => {
				caller.abort();
				return new Promise<never>(() => {});
			},
		};
		await assert.rejects(
			scanHost(
				{ ...host, env, platform: "windows" },
				opts("C:\\root"),
				withAbortSignal(caller.signal, BACKGROUND_CONTEXT),
			),
			{ name: "AbortError" },
		);
	});

	it("propagates scan cancellation during the optional capacity probe", async () => {
		const { host } = fixture(windowsTree);
		const controller = new AbortController();
		const env: ScanEnv = {
			...host.env,
			exec: async () => {
				controller.abort();
				throw new Error("probe interrupted");
			},
		};
		await assert.rejects(
			scanHost({ ...host, env, platform: "windows" }, opts("C:\\root", controller.signal), BACKGROUND_CONTEXT),
			{ name: "AbortError" },
		);
	});

	it("does not probe for UNC roots and says capacity is not reported", async () => {
		const { host, execs } = fixture({ "\\\\server\\share": [file("b.txt", 5)] });
		const windows: ScanHost = { ...host, platform: "windows", hidden: [], home: "C:\\root" };
		const outcome = await scanHost(windows, opts("\\\\server\\share"), BACKGROUND_CONTEXT);
		assert.equal(outcome.totalBytes, 5);
		assert.equal(outcome.capacity, undefined);
		assert.equal(execs(), 0);
		assert.ok(outcome.warnings.includes(SCAN_WARNINGS.windowsUncCapacity));
	});
});
