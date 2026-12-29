import { randomUUID } from "node:crypto";
import {
	BACKGROUND_CONTEXT,
	type Context,
	lastName,
	parentPath,
	pathBelow,
	pathParts,
	reportError,
} from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { resolveWriteTarget } from "../../shared/write-target/worker.ts";
import { FONT_ERRORS } from "./codec/font-types.ts";
import { MAX_INPUT } from "./codec/limits.ts";

function same(a: string, b: string): boolean {
	return pathBelow(a, b)?.length === 0;
}
export function relativeNames(raw: string): string[] {
	const path = raw.startsWith("./") || raw.startsWith(".\\") ? raw.slice(2) : raw;
	const parts = path.split(/[/\\]/);
	if (
		path.startsWith("~") ||
		parts.some(
			(name) =>
				!name ||
				name === "." ||
				name === ".." ||
				/[:<>"|?*]|[. ]$/.test(name) ||
				Array.from(name).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
				/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name),
		)
	) {
		throw Error("Use a regular workspace-relative path with no traversal, device name or stream");
	}
	return parts;
}

export class SessionFiles {
	readonly env: ExecutionEnv;
	readonly root: string;
	readonly ctx: Context;
	readonly assertCurrent: () => Promise<void>;

	constructor(env: ExecutionEnv, root: string, ctx: Context, assertCurrent: () => Promise<void>) {
		this.env = env;
		this.root = root;
		this.ctx = ctx;
		this.assertCurrent = assertCurrent;
	}

	static async open(env: ExecutionEnv, ctx: Context, assertCurrent: () => Promise<void>) {
		const root = await env.canonicalPath(env.cwd, ctx);
		if (!root.ok || !pathParts(root.value)) throw Error("Cannot resolve the session working folder");
		return new SessionFiles(env, root.value, ctx, assertCurrent);
	}

	async #join(parts: string[], ctx = this.ctx) {
		const joined = await this.env.joinPath(parts, ctx);
		if (!joined.ok || pathBelow(this.root, joined.value) === undefined)
			throw Error("Image path is outside the working folder");
		return joined.value;
	}

	async path(logical: string) {
		return this.#join([this.root, ...relativeNames(logical)]);
	}

	async #canonical(path: string, ctx = this.ctx) {
		const result = await this.env.canonicalPath(path, ctx);
		if (!result.ok || !same(result.value, path) || pathBelow(this.root, result.value) === undefined) {
			throw Error("Image path contains a symbolic link or is outside the working folder");
		}
	}

	async read(path: string, maximum = MAX_INPUT, kind: "image" | "font" = "image"): Promise<Buffer> {
		await this.#canonical(path);
		const opened = await this.env.openBinaryReader(path, { noFollow: true }, this.ctx);
		if (!opened.ok)
			throw Error(
				kind === "font" ? "Could not open a regular workspace font" : "Could not open a regular workspace image",
			);
		const reader = opened.value;
		try {
			const before = await reader.info(this.ctx);
			if (!before.ok || before.value.kind !== "file" || before.value.size < 1 || before.value.size > maximum) {
				throw Error(
					kind === "font"
						? FONT_ERRORS.budget
						: "Image input must be a non-empty regular file no larger than 16 MiB",
				);
			}
			const data = await reader.read(0, before.value.size + 1, this.ctx);
			const after = await reader.info(this.ctx);
			if (
				!data.ok ||
				!after.ok ||
				before.value.size !== data.value.byteLength ||
				before.value.size !== after.value.size ||
				before.value.mtimeMs !== after.value.mtimeMs
			)
				throw Error(
					kind === "font"
						? "Font input changed during read or could not be read completely"
						: "Image input changed during read or could not be read completely",
				);
			return Buffer.from(data.value.buffer, data.value.byteOffset, data.value.byteLength);
		} finally {
			await reader.close(BACKGROUND_CONTEXT);
		}
	}

	async checkTarget(path: string, overwrite: boolean, directory = false) {
		if (!pathBelow(this.root, path)?.length) throw Error("Output is outside the session working folder");
		let parent = parentPath(path);
		if (!parent) throw Error("Invalid image output path");
		for (;;) {
			const info = await this.env.fileInfo(parent, this.ctx);
			if (info.ok) {
				if (info.value.kind !== "directory") throw Error("Image output ancestor is not a regular directory");
				await this.#canonical(parent);
				break;
			}
			if (info.error.code !== "not_found" || same(parent, this.root))
				throw Error("Could not inspect the output directory");
			const next = parentPath(parent);
			if (!next) throw Error("Could not inspect the output directory");
			parent = next;
		}
		const target = await this.env.fileInfo(path, this.ctx);
		if (!target.ok) {
			if (target.error.code !== "not_found") throw Error("Could not inspect the output path");
			return;
		}
		if (directory) throw Error("Choose a new directory for the extracted frames");
		if (!overwrite || target.value.kind !== "file")
			throw Error("Output exists; choose a different name or pass overwrite: true for a regular file");
		await this.#canonical(path);
	}

	async publish(
		path: string,
		images: readonly Uint8Array[],
		directory: boolean,
		overwrite: boolean,
		original?: Buffer,
	) {
		await this.assertCurrent();
		await this.checkTarget(path, overwrite, directory);
		const resolved = await resolveWriteTarget(this.env, path, overwrite, this.ctx);
		if (!same(resolved, path)) throw Error("Image output path changed during processing");
		const parent = parentPath(resolved)!;
		await this.#canonical(parent);
		const scratch = await this.#join([parent, `.pi-images-${randomUUID()}`]);
		const scratchInfo = await this.env.fileInfo(scratch, this.ctx);
		if (scratchInfo.ok || scratchInfo.error.code !== "not_found") throw Error("Image staging path is unavailable");
		const made = await this.env.createDir(scratch, { recursive: false }, this.ctx);
		if (!made.ok) throw Error("Could not create an image staging directory");
		const names: string[] = [];
		let movedDirectory = false;
		try {
			await this.#canonical(scratch);
			for (const [i, image] of images.entries()) {
				const name = directory ? `frame-${String(i).padStart(4, "0")}.png` : "image";
				const file = await this.#join([scratch, name]);
				names.push(file);
				const write = await this.env.writeFile(file, image, this.ctx);
				if (!write.ok) throw Error("Could not stage image output");
			}
			if (original && !original.equals(await this.read(path)))
				throw Error("Source changed during processing; no replacement was written");
			await this.assertCurrent();
			await this.#canonical(scratch);
			await this.checkTarget(path, overwrite, directory);
			this.ctx.abortSignal?.throwIfAborted();
			const moved = await this.env.renameFile(directory ? scratch : names[0]!, path, this.ctx);
			if (!moved.ok) throw Error("Could not publish image output");
			movedDirectory = directory;
		} finally {
			if (!movedDirectory) await this.#cleanup(scratch, names);
		}
	}

	async #cleanup(dir: string, files: readonly string[]) {
		try {
			await this.#canonical(dir, BACKGROUND_CONTEXT);
			for (const file of files) {
				const removed = await this.env.remove(file, { recursive: false, force: true }, BACKGROUND_CONTEXT);
				if (!removed.ok && removed.error.code !== "not_found") throw Error("Could not remove a staged image file");
			}
			// Node's portable remove operation requires recursive for any directory.
			// Check this invocation's unguessable directory is empty first; never
			// use recursive removal for an output path or for a directory with unknown entries.
			const contents = await this.env.listDir(dir, BACKGROUND_CONTEXT);
			if (!contents.ok || contents.value.length) throw Error("Image staging directory is no longer empty");
			const removed = await this.env.remove(dir, { recursive: true, force: true }, BACKGROUND_CONTEXT);
			if (!removed.ok && removed.error.code !== "not_found")
				throw Error("Could not remove the image staging directory");
		} catch (error) {
			reportError("Images staging cleanup", error, this.ctx);
		}
	}
}

export function defaultOutput(names: readonly string[], action: string, extension?: string) {
	const basename = lastName(names[names.length - 1]!);
	const dot = basename.lastIndexOf(".");
	const stem = dot > 0 ? basename.slice(0, dot) : basename;
	const suffix =
		action === "optimize"
			? "optimized"
			: action === "trim"
				? "trimmed"
				: action === "spritesheet_to_gif"
					? "animated"
					: action;
	return [...names.slice(0, -1), `${stem}-${suffix}${extension ? `.${extension}` : ""}`].join("/");
}
