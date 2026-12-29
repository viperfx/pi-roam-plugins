import assert from "node:assert/strict";
import { win32 } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { FileError } from "@earendil-works/pi-roam/v1/server";
import type { WebtermUploadFile } from "../contract.ts";
import { saveWebtermUploads } from "../upload.server.ts";
import { quoteWebtermUploadPaths, sanitizeWebtermUploadName, WEBTERM_UPLOAD_MAX_BYTES } from "../vt-parser.ts";

const session = "demo-session";
const uploads = "C:\\Demo files\\uploads";
const dir = win32.join(uploads, session);
const file = (name = "notes.txt", base64 = "aGk=", mime = "text/plain"): WebtermUploadFile => ({ name, base64, mime });

function machine({ denySecondProbe = false, failSecondWrite = false, redirected = false } = {}) {
	type Env = Parameters<typeof saveWebtermUploads>[0]["env"];
	const events: string[] = [];
	const saved = new Map<string, Uint8Array>();
	let exists = redirected;
	let probes = 0;
	const err = (code: "not_found" | "permission_denied") => ({ ok: false as const, error: new FileError(code, code) });
	const ok = <T>(value: T) => ({ ok: true as const, value });
	const env: Env = {
		fileInfo: async (target) => {
			events.push(target === dir ? "directory?" : "destination?");
			if (target === dir && exists) return ok({ kind: "directory", path: dir, name: session, size: 0, mtimeMs: 0 });
			if (target !== dir && ++probes === 2 && denySecondProbe) return err("permission_denied");
			return err("not_found");
		},
		canonicalPath: async (target) => ok(target === dir && redirected ? "C:\\Demo files\\another-session" : target),
		createDir: async (target) => {
			assert.equal(target, dir);
			events.push("mkdir");
			exists = true;
			return ok(undefined);
		},
		writeFile: async (target, bytes) => {
			assert.equal(win32.dirname(target), dir);
			assert.ok(bytes instanceof Uint8Array);
			events.push("write");
			if (saved.size === 1 && failSecondWrite) return err("permission_denied");
			saved.set(target, bytes);
			return ok(undefined);
		},
		remove: async (target) => {
			events.push("remove");
			assert.equal(saved.delete(target), true);
			return ok(undefined);
		},
	};
	return { env, platform: "windows" as const, uploads, events, saved };
}

it("validates every payload and the decoded limits before any filesystem call", async () => {
	const at = machine();
	await assert.rejects(
		saveWebtermUploads(at, session, [file(), file("second.txt", "not base64!")], context),
		/Invalid base64/,
	);
	const max = Buffer.alloc(WEBTERM_UPLOAD_MAX_BYTES).toString("base64");
	const oneOver = Buffer.alloc(WEBTERM_UPLOAD_MAX_BYTES + 1).toString("base64");
	assert.equal(max.length, oneOver.length, "decoded size matters even at the same encoded length");
	await assert.rejects(saveWebtermUploads(at, session, [file("large.txt", oneOver)], context), /16 MiB per file/);
	await assert.rejects(
		saveWebtermUploads(at, session, [file("one.txt", max), file("two.txt", max), file()], context),
		/32 MiB per batch/,
	);
	assert.deepEqual(at.events, []);
});

it("allocates every destination before mutation and saves distinct names directly under the session", async () => {
	const at = machine();
	const paths = await saveWebtermUploads(
		at,
		session,
		[file("Pat’s notes.txt"), file("Pat’s notes.txt"), file(".", "", "image/PNG")],
		context,
	);
	assert.deepEqual(at.events, [
		"directory?",
		"destination?",
		"destination?",
		"destination?",
		"mkdir",
		"directory?",
		"write",
		"write",
		"write",
	]);
	assert.equal(new Set(paths).size, 3);
	assert.deepEqual(paths.map(win32.dirname), [dir, dir, dir]);
	assert.match(win32.basename(paths[0]!), /^[0-9a-f]{32}-Pat’s notes\.txt$/);
	assert.match(win32.basename(paths[2]!), /^[0-9a-f]{32}-clipboard\.png$/);
	assert.deepEqual(
		[...at.saved.values()].map((bytes) => Buffer.from(bytes).toString()),
		["hi", "hi", ""],
	);
});

it("refuses unavailable destinations and redirected directories before mkdir or write", async () => {
	const contents = [file(), file("second.txt")];
	const denied = machine({ denySecondProbe: true });
	await assert.rejects(saveWebtermUploads(denied, session, contents, context), /Could not check upload path/);
	assert.deepEqual(denied.events, ["directory?", "destination?", "destination?"]);
	const redirected = machine({ redirected: true });
	await assert.rejects(saveWebtermUploads(redirected, session, contents, context), /outside its expected location/);
	assert.deepEqual(redirected.events, ["directory?"]);
});

it("removes previously saved files when a later write fails", async () => {
	const at = machine({ failSecondWrite: true });
	await assert.rejects(saveWebtermUploads(at, session, [file(), file("second.txt")], context), /Failed saving/);
	assert.deepEqual(at.events.slice(-4), ["write", "write", "directory?", "remove"]);
	assert.equal(at.saved.size, 0);
});

it("uses portable basenames and PowerShell literals for ordinary punctuation", () => {
	assert.equal(sanitizeWebtermUploadName("AUX.txt", "txt", "windows"), "_AUX.txt");
	assert.equal(sanitizeWebtermUploadName('review "draft".txt. ', "txt", "windows"), "review _draft_.txt");
	assert.equal(sanitizeWebtermUploadName(".", "text draft", "windows"), "clipboard.bin");
	const long = sanitizeWebtermUploadName(`${"界".repeat(60)}.txt`);
	assert.ok(Buffer.byteLength(long) <= 120);
	assert.ok(long.endsWith(".txt"));
	assert.equal(
		quoteWebtermUploadPaths(["C:\\Demo files\\Pat's $budget.txt", "C:\\Demo files\\Pat’s notes.txt"], "windows"),
		"'C:\\Demo files\\Pat''s $budget.txt' 'C:\\Demo files\\Pat’’s notes.txt'",
	);
});

it("removes a confirmed write if cancellation arrives before the upload returns", async () => {
	const at = machine();
	const controller = new AbortController();
	const write = at.env.writeFile;
	at.env.writeFile = async (...args) => {
		const outcome = await write(...args);
		controller.abort();
		return outcome;
	};
	await assert.rejects(saveWebtermUploads(at, session, [file()], withAbortSignal(controller.signal, context)), {
		name: "AbortError",
	});
	assert.equal(at.saved.size, 0);
	assert.deepEqual(at.events.slice(-3), ["write", "directory?", "remove"]);
});
