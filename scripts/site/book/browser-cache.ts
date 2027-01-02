import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchOptions } from "playwright";

// Playwright's pinned Chromium archive layouts. Use its manifest (not a hardcoded
// revision) to locate the archive, and only consider binaries launch() can use.
const executables: Record<string, [headlessShell: string, chromium: string]> = {
	"linux-x64": ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux64/chrome"],
	"linux-arm64": ["chrome-linux/headless_shell", "chrome-linux/chrome"],
	"darwin-x64": [
		"chrome-headless-shell-mac-x64/chrome-headless-shell",
		"chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
	],
	"darwin-arm64": [
		"chrome-headless-shell-mac-arm64/chrome-headless-shell",
		"chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
	],
	"win32-x64": ["chrome-headless-shell-win64/chrome-headless-shell.exe", "chrome-win64/chrome.exe"],
};

export type BookBrowserOptions = Pick<LaunchOptions, "channel" | "executablePath">;

type ChromiumCacheFiles = { shell?: string; chromium?: string };

function isExecutable(path: string) {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function findBookBrowserCache(dirs: readonly string[], files: ChromiumCacheFiles) {
	for (const dir of dirs) {
		if (files.shell && isExecutable(join(dir, files.shell))) return { dir };
		if (files.chromium && isExecutable(join(dir, files.chromium))) return { dir, channel: "chromium" as const };
	}
}

function installedChromiumFiles(): ChromiumCacheFiles {
	const { platform, arch } = process;
	const paths = executables[`${platform}-${platform === "win32" ? "x64" : arch}`];
	if (!paths) return {};
	const requireFromPlaywright = createRequire(fileURLToPath(import.meta.resolve("playwright/package.json")));
	const manifestPath = join(dirname(requireFromPlaywright.resolve("playwright-core/package.json")), "browsers.json");
	const { browsers } = JSON.parse(readFileSync(manifestPath, "utf8")) as {
		browsers: { name: string; revision: string }[];
	};
	const chromium = browsers.find(({ name }) => name === "chromium")?.revision;
	const shell = browsers.find(({ name }) => name === "chromium-headless-shell")?.revision;
	return {
		shell: shell ? join(`chromium_headless_shell-${shell}`, paths[0]) : undefined,
		chromium: chromium ? join(`chromium-${chromium}`, paths[1]) : undefined,
	};
}

function defaultCache(env: NodeJS.ProcessEnv) {
	const home = homedir();
	const parent =
		process.platform === "darwin"
			? join(home, "Library", "Caches")
			: process.platform === "win32"
				? env.LOCALAPPDATA || join(home, "AppData", "Local")
				: env.XDG_CACHE_HOME || join(home, ".cache");
	return resolve(env.INIT_CWD || process.cwd(), parent, "ms-playwright");
}

const browserNames = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];

function installedBrowser(env: NodeJS.ProcessEnv) {
	const suffix = process.platform === "win32" ? ".exe" : "";
	for (const folder of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		for (const name of browserNames) {
			const candidate = resolve(folder, `${name}${suffix}`);
			if (isExecutable(candidate)) return candidate;
		}
	}
	if (process.platform === "darwin") {
		return [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		].find(isExecutable);
	}
	if (process.platform === "win32") {
		return [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
			.filter((folder): folder is string => !!folder)
			.map((folder) => join(folder, "Google", "Chrome", "Application", "chrome.exe"))
			.find(isExecutable);
	}
}

/** Choose a browser before importing Playwright, which configures its registry on import. */
export function configureBookBrowserCache(
	env: NodeJS.ProcessEnv = process.env,
	cacheDirs = [
		defaultCache(env),
		"/tmp/technical-manual/cache/ms-playwright",
		"/workspace/bin/pw-browsers",
		"/workspace/tmp/technical-manual/cache/ms-playwright",
	],
): BookBrowserOptions {
	if (env.CHROMIUM_BIN && isExecutable(env.CHROMIUM_BIN)) return { executablePath: env.CHROMIUM_BIN };

	const explicit = env.PLAYWRIGHT_BROWSERS_PATH;
	const explicitDir = explicit && explicit !== "0" ? resolve(env.INIT_CWD || process.cwd(), explicit) : undefined;
	const dirs = explicitDir ? [explicitDir, ...cacheDirs] : cacheDirs;
	const match = findBookBrowserCache(dirs, installedChromiumFiles());
	if (match) {
		if (match.dir !== explicitDir && (explicit || match.dir !== cacheDirs[0])) {
			env.PLAYWRIGHT_BROWSERS_PATH = match.dir;
		}
		return match.channel ? { channel: match.channel } : {};
	}

	// GitHub's Ubuntu runners already ship Chrome, even when Playwright has no
	// browser download for that runner's Ubuntu version.
	const executablePath = installedBrowser(env);
	return executablePath ? { executablePath } : {};
}
