import { randomBytes } from "node:crypto";
import { posix, win32 } from "node:path";
import { BACKGROUND_CONTEXT, type Context, invalid } from "@earendil-works/pi-roam/v1";
import type { MachineHost, MachinePlatform } from "@earendil-works/pi-roam/v1/server/environments";
import type { WebtermUploadFile } from "./contract.ts";
import {
	hasUnsafeUploadText,
	isWindowsUploadDeviceName,
	sanitizeWebtermUploadName,
	WEBTERM_UPLOAD_MAX_BASE64_LENGTH,
	WEBTERM_UPLOAD_MAX_BATCH_BYTES,
	WEBTERM_UPLOAD_MAX_BYTES,
	WEBTERM_UPLOAD_MAX_FILES,
	webtermUploadExtensionForMime,
} from "./vt-parser.ts";

type UploadMachine = Pick<MachineHost, "platform" | "uploads"> & {
	readonly env: Pick<MachineHost["env"], "canonicalPath" | "createDir" | "fileInfo" | "remove" | "writeFile">;
};

function checkUploadBatch(files: readonly WebtermUploadFile[]): void {
	if (files.length === 0 || files.length > WEBTERM_UPLOAD_MAX_FILES) {
		throw invalid("args", `Upload between 1 and ${WEBTERM_UPLOAD_MAX_FILES} files at once.`);
	}
	let total = 0;
	for (const { base64 } of files) {
		if (base64.length > WEBTERM_UPLOAD_MAX_BASE64_LENGTH) {
			throw invalid("args", "Webterm uploads are limited to 16 MiB per file.");
		}
		// Check before decoding; Node's decoder accepts several forms we don't send on the wire.
		const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
		if (base64.length % 4 !== 0 || /[^a-zA-Z0-9+/]/.test(base64.slice(0, base64.length - padding))) {
			throw invalid("args", "Invalid base64 in Webterm upload.");
		}
		const bytes = (base64.length / 4) * 3 - padding;
		if (bytes > WEBTERM_UPLOAD_MAX_BYTES) throw invalid("args", "Webterm uploads are limited to 16 MiB per file.");
		total += bytes;
		if (total > WEBTERM_UPLOAD_MAX_BATCH_BYTES)
			throw invalid("args", "Webterm uploads are limited to 32 MiB per batch.");
	}
}

function checkUploadRoot(root: string, platform: MachinePlatform): void {
	const absolute =
		platform === "windows"
			? /^(?:[a-z]:[/\\]|[/\\]{2}[^./\\?][^/\\]*[/\\][^/\\]+)/i.test(root)
			: posix.isAbsolute(root);
	if (!absolute || hasUnsafeUploadText(root)) throw invalid("args", "Invalid machine uploads folder.");
}

/** The caller must check the intended terminal's session and machine access first. */
export async function saveWebtermUploads(
	{ env, platform, uploads }: UploadMachine,
	session: string,
	files: readonly WebtermUploadFile[],
	ctx: Context,
): Promise<string[]> {
	checkUploadBatch(files);
	if (
		!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(session) ||
		session.endsWith(".") ||
		hasUnsafeUploadText(session) ||
		(platform === "windows" && isWindowsUploadDeviceName(session))
	) {
		throw invalid("args", "Invalid session for Webterm upload.");
	}
	checkUploadRoot(uploads, platform);
	const path = platform === "windows" ? win32 : posix;
	const dir = path.join(uploads, session);

	const checkedDirectory = async (checkCtx: Context) => {
		const info = await env.fileInfo(dir, checkCtx);
		if (!info.ok && info.error.code === "not_found") return undefined;
		if (!info.ok || info.value.kind !== "directory") throw invalid("args", "Invalid session uploads directory.");
		const root = await env.canonicalPath(uploads, checkCtx);
		const resolved = await env.canonicalPath(dir, checkCtx);
		if (!root.ok || !resolved.ok) throw invalid("args", "Could not resolve session uploads directory.");
		checkUploadRoot(root.value, platform);
		checkUploadRoot(resolved.value, platform);
		if (path.relative(path.join(root.value, session), resolved.value) !== "") {
			throw invalid("args", "Session uploads directory is outside its expected location.");
		}
		return resolved.value;
	};

	const existingDir = await checkedDirectory(ctx);
	// Check every destination before the first mkdir/write. The machine API does not reserve names.
	const targets = new Set<string>();
	for (const { name, mime } of files) {
		const safeBase = sanitizeWebtermUploadName(name, webtermUploadExtensionForMime(mime), platform);
		let target: string | undefined;
		for (let attempt = 0; attempt < 16; attempt += 1) {
			const basename = `${randomBytes(16).toString("hex")}-${safeBase}`;
			const candidate = path.join(dir, basename);
			if (path.basename(candidate) !== basename || path.relative(dir, path.dirname(candidate)) !== "") {
				throw invalid("args", "Invalid Webterm upload filename.");
			}
			if (targets.has(candidate)) continue;
			const info = await env.fileInfo(candidate, ctx);
			if (info.ok) continue;
			if (info.error.code !== "not_found")
				throw invalid("args", `Could not check upload path: ${info.error.message}`);
			target = candidate;
			break;
		}
		if (!target) throw invalid("args", "Could not allocate a unique upload path.");
		targets.add(target);
	}

	if (!existingDir) {
		const created = await env.createDir(dir, { recursive: true }, ctx);
		if (!created.ok) throw invalid("args", `Failed creating session uploads directory: ${created.error.message}`);
	}
	const resolvedDir = await checkedDirectory(ctx);
	if (!resolvedDir || (existingDir && path.relative(existingDir, resolvedDir) !== "")) {
		throw invalid("args", "Session uploads directory changed during upload.");
	}
	const paths = [...targets].map((target) => path.join(resolvedDir, path.basename(target)));
	const saved: string[] = [];
	try {
		for (const [i, file] of files.entries()) {
			ctx.abortSignal?.throwIfAborted();
			const target = paths[i]!;
			const result = await env.writeFile(target, Buffer.from(file.base64, "base64"), ctx);
			if (!result.ok) throw invalid("args", `Failed saving Webterm upload: ${result.error.message}`);
			saved.push(target);
		}
		ctx.abortSignal?.throwIfAborted();
		return paths;
	} catch (error) {
		// Roll back only writes reported successful and only if the directory still resolves as before.
		const current = saved.length ? await checkedDirectory(BACKGROUND_CONTEXT).catch(() => undefined) : undefined;
		if (current && path.relative(current, resolvedDir) === "") {
			await Promise.allSettled(saved.map((target) => env.remove(target, { force: true }, BACKGROUND_CONTEXT)));
		}
		throw error;
	}
}
