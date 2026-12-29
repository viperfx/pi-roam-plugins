import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { generateSync } from "otplib";
import { chromium, type Page } from "playwright";
import { PATH, PREFERENCES_PATH } from "../contract.ts";
import { AVAILABILITY_PATH } from "../signed-out.ts";
import { httpsPi } from "./https-pi.fixture.ts";

const exec = promisify(execFile);
const plugin = "rcarmo.turnstile";
const pluginDir = fileURLToPath(new URL("../", import.meta.url));
const ownerPath = "/_pi-roam/sign-in/owner/";

async function freePort() {
	const socket = createServer().listen(0, "127.0.0.1");
	await once(socket, "listening");
	const address = socket.address();
	assert(address && typeof address === "object");
	await new Promise<void>((ok) => socket.close(() => ok()));
	return address.port;
}

async function waitForStatus(get: () => Promise<number>, wanted: number, running: () => boolean) {
	for (let retry = 0; retry < 120; retry++) {
		assert(running(), "Disposable Pi stopped unexpectedly");
		if ((await get().catch(() => 0)) === wanted) return;
		await sleep(250);
	}
	assert.fail(`Disposable Pi did not return ${wanted}`);
}

async function attachVirtualAuthenticator(page: Page) {
	const devtools = await page.context().newCDPSession(page);
	await devtools.send("WebAuthn.enable");
	const { authenticatorId } = await devtools.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			transport: "internal",
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});
	return async () => (await devtools.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
}

const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).first().waitFor();
const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).first().click();
const hasSignIn = (page: Page) => page.waitForFunction((key) => !!localStorage.getItem(key), SIGN_IN_STORAGE);
async function settings(page: Page, origin: string) {
	await page.goto(origin + PREFERENCES_PATH);
	await visible(page, "Signed in as");
}

async function addPasskey(page: Page, name: string) {
	await click(page, "Add passkey");
	await page.getByLabel("Passkey name").fill(name);
	await click(page, "Continue");
	await visible(page, name);
}

async function signWithPasskey(page: Page, origin: string) {
	await page.evaluate((key) => localStorage.removeItem(key), SIGN_IN_STORAGE);
	await page.goto(origin + PATH);
	const home = (url: URL) => url.origin === origin && url.pathname === "/";
	const automatic = await page.waitForURL(home, { timeout: 2400, waitUntil: "commit" }).then(
		() => true,
		() => false,
	);
	if (!automatic && !home(new URL(page.url())))
		await click(page, "Use a passkey").catch((error) => {
			if (!home(new URL(page.url()))) throw error;
		});
	await page.waitForURL(home, { waitUntil: "commit" });
	await hasSignIn(page);
}

// Full flow through Pi Roam and a disposable HTTPS terminator. Browser TLS trust is not under test here.
test(
	"packed Turnstile: Signed out link, native setup, registered HTTPS, code, passkey and revocation",
	{ timeout: 180_000 },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "turnstile-browser-"));
		t.after(() => rm(root, { force: true, recursive: true }));
		const dir = join(root, "pi");
		const home = join(root, "home");
		const modules = join(root, "node_modules");
		const piPackage = findPackageJSON("@earendil-works/pi-roam", import.meta.url);
		assert(piPackage, "Pi Roam is not installed");
		const installed = resolve(piPackage, "../../..");
		try {
			await exec("cp", ["-al", installed, modules]);
		} catch {
			await rm(modules, { force: true, recursive: true });
			await cp(installed, modules, { recursive: true });
		}
		const cli = join(modules, "@earendil-works/pi-roam/dist/pi-roam.js");
		const source = join(root, "package");
		const packed = await exec("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root], {
			cwd: pluginDir,
			timeout: 30_000,
		});
		const [{ filename }] = JSON.parse(packed.stdout) as { filename: string }[];
		await exec("tar", ["-xzf", join(root, filename), "-C", root]);
		await exec(
			"npm",
			["install", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"],
			{
				cwd: source,
				timeout: 45_000,
			},
		);
		await mkdir(dir);
		await mkdir(home);
		const listen = await freePort();
		const loopback = `http://localhost:${listen}`;
		const env = {
			...process.env,
			HOME: home,
			XDG_CONFIG_HOME: join(home, "config"),
			XDG_DATA_HOME: join(home, "data"),
			XDG_STATE_HOME: join(home, "state"),
			XDG_CACHE_HOME: join(home, "cache"),
			PI_TURNSTILE_SINGLE_OWNER: "0",
		};
		const run = (...args: string[]) => exec(process.execPath, [cli, ...args, "--dir", dir], { env, timeout: 40_000 });
		const child = spawn(
			process.execPath,
			[cli, "server", "--dir", dir, "--port", String(listen), "--host", "127.0.0.1"],
			{
				env,
				stdio: "ignore",
			},
		);
		let front: Awaited<ReturnType<typeof httpsPi>> | undefined;
		let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
		try {
			const running = () => child.exitCode === null;
			await waitForStatus(async () => (await fetch(loopback + ownerPath)).status, 200, running);
			front = await httpsPi(root, listen);
			const status = (path: string) => front?.status(front.firstRp, path) ?? Promise.resolve(0);
			await run("plugin", "install", front.fixture, "--yes");
			await run("plugin", "install", source, "--yes");
			await waitForStatus(() => status(ownerPath), 200, running);
			assert.equal(await status(PATH), 404, "A new install must leave Turnstile off");
			assert.equal(await status(AVAILABILITY_PATH), 404);
			await run("plugin", "on", plugin, "--only");
			await waitForStatus(() => status(PATH), 200, running);
			const get = (path: string) => fetch(loopback + path);
			assert.equal((await get(PATH)).status, 404, "Clear-text loopback must not serve Turnstile");
			assert.equal(await front.status(front.unlisted, PATH), 403);
			assert.equal((await get(AVAILABILITY_PATH)).status, 404);
			assert.equal(await front.status(front.unlisted, AVAILABILITY_PATH), 403);
			const availability = await front.exchange(front.firstRp, AVAILABILITY_PATH);
			assert.equal(availability.status, 204);
			assert.equal(availability.headers["cache-control"], "no-store");
			assert.equal(availability.headers["set-cookie"], undefined);
			assert.equal(availability.text, "");
			const unusedPath = await front.exchange(front.firstRp, "/local-login");
			assert.equal(unusedPath.headers.location, undefined, "The public plugin must not redirect to an owner link");

			browser = await chromium.launch({
				executablePath: process.env.PI_TURNSTILE_TEST_CHROMIUM,
				args: ["--no-sandbox", front.chromiumResolver],
			});
			const first = front.first;
			const second = front.second;
			const signIn = await front.exchange(front.firstRp, PATH);
			assert.match(signIn.text, /<title>Turnstile · Sign in to Pi Roam<\/title>/);
			assert.equal(signIn.headers["referrer-policy"], "no-referrer");
			const cookie = signIn.headers["set-cookie"]?.[0]?.split(";", 1)[0];
			assert(cookie, "No disposable ceremony cookie");
			for (const claimedOrigin of [undefined, "null", "https://different.test", first]) {
				const answer = await front.exchange(front.firstRp, `${PATH}code/start`, {
					headers: { Cookie: cookie, "X-Pi-Turnstile": "1", ...(claimedOrigin ? { Origin: claimedOrigin } : {}) },
					json: {},
				});
				assert.equal(answer.status, claimedOrigin === first ? 200 : 403);
			}
			const page = (width: number, colorScheme: "light" | "dark") => {
				assert(browser);
				return browser.newPage({ viewport: { width, height: 820 }, colorScheme, ignoreHTTPSErrors: true });
			};
			const signInLink = (page: Page) => page.getByRole("link", { name: "Sign in with Turnstile", exact: true });
			const signedOut = (page: Page) => page.getByRole("heading", { name: "Signed out", exact: true });
			const out = await page(390, "light");
			for (const width of [390, 1440]) {
				await out.setViewportSize({ width, height: 820 });
				await out.emulateMedia({ colorScheme: "light" });
				await out.goto(first);
				await signedOut(out).waitFor();
				await signInLink(out).waitFor();
				assert.equal(await signInLink(out).count(), 1);
				assert.equal(await signInLink(out).getAttribute("href"), PATH);
				assert(await out.getByText(/the command pi-roam login makes a new sign-in link/).isVisible());
				await out.keyboard.press("Tab");
				assert(await signInLink(out).evaluate((link) => link === document.activeElement));
				assert(await signInLink(out).evaluate((link) => getComputedStyle(link).outlineStyle !== "none"));
				await out.emulateMedia({ colorScheme: "dark" });
				assert(await signInLink(out).evaluate((link) => link === document.activeElement));
				assert(await out.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
				await out.keyboard.press("Enter");
				await out.getByRole("button", { name: "Use a code instead", exact: true }).waitFor();
			}
			await out.goto(loopback);
			await signedOut(out).waitFor();
			assert.equal(await signInLink(out).count(), 0);
			await out.close();
			async function signInAsOwner(owner: Page, address: string) {
				const result = await run("login", "--link");
				const link = result.stdout.match(/https?:\/\/[^\s]+\/(?:_pi-roam|_p4)\/sign-in\/owner\/#[^\s]+/)?.[0];
				assert(link, "No disposable owner link");
				const { pathname, hash } = new URL(link);
				await owner
					.goto(address + pathname + hash)
					.catch(() => assert.fail("Could not load disposable owner sign-in"));
				await hasSignIn(owner);
				await settings(owner, address);
			}

			const captures = process.env.PI_TURNSTILE_SCREENSHOTS;
			if (captures) {
				// Blank sign-in UI only. Capture before generating any test credentials or signing anyone in.
				const blank = await page(720, "light");
				await blank.setViewportSize({ width: 720, height: 440 });
				await blank.goto(first + PATH);
				await blank.getByRole("button", { name: "Use a code instead" }).waitFor();
				await blank.screenshot({ path: join(captures, "turnstile-sign-in.png") });
				await blank.emulateMedia({ colorScheme: "dark" });
				await blank.screenshot({ path: join(captures, "turnstile-sign-in-dark.png") });
				await blank.close();
			}
			const owner = await page(390, "light");
			await signInAsOwner(owner, first);
			assert.equal(await owner.getByText("Link account", { exact: true }).count(), 0);
			await click(owner, "Set up authenticator");
			await owner.getByLabel("Authenticator setup QR code").waitFor();
			const code = owner.getByLabel("Six-digit code");
			await code.fill("12");
			for (const colorScheme of ["dark", "light"] as const) {
				await owner.emulateMedia({ colorScheme });
				assert.equal(await code.inputValue(), "12");
				assert(await code.evaluate((element) => element === document.activeElement));
				await owner.getByLabel("Authenticator setup QR code").waitFor();
			}
			await visible(owner, "Enter setup key instead");
			await owner.getByText("Enter setup key instead", { exact: true }).click();
			const secret = (await owner.locator("details code").textContent())?.trim();
			assert(secret, "No disposable authenticator seed");
			const remaining = 30_000 - (Date.now() % 30_000);
			if (remaining < 3_000) await sleep(remaining + 100);
			await code.fill(generateSync({ secret, epoch: Math.floor(Date.now() / 1000) - 30 }));
			await click(owner, "Verify");
			await visible(owner, "Replace authenticator");
			await visible(owner, "Code sign-in name");
			const label = (
				await owner
					.getByRole("listitem")
					.filter({ has: owner.getByText("Code sign-in name", { exact: true }) })
					.locator("code")
					.textContent()
			)?.trim();
			assert(label, "No sign-in name in authenticated Preferences");
			assert.match(label, /^[a-z0-9][a-z0-9._+@-]{0,63}$/);

			async function signWithCode(address: string, context: Page, label: string, secret: string) {
				await context.goto(address);
				await signInLink(context).click();
				await click(context, "Use a code instead");
				const selector = context.getByLabel("Account", { exact: true });
				assert.equal(await selector.inputValue(), "");
				assert.equal(await context.getByLabel("Six-digit code").isVisible(), false);
				await selector.fill(label);
				await click(context, "Continue");
				await context.getByLabel("Six-digit code").waitFor();
				assert.equal(await selector.isVisible(), false);
				assert.equal(await context.getByText(label, { exact: true }).count(), 0);
				const epoch = Math.floor(Date.now() / 1000);
				await context.getByLabel("Six-digit code").fill(generateSync({ secret, epoch }));
				await click(context, "Verify");
				await hasSignIn(context);
				return epoch;
			}
			const firstBrowser = await page(390, "dark");
			const firstCredentials = await attachVirtualAuthenticator(firstBrowser);
			const codeEpoch = await signWithCode(first, firstBrowser, label, secret);
			await addPasskey(firstBrowser, "First device");
			assert.equal((await firstCredentials())[0]?.rpId, front.firstRp);
			await settings(firstBrowser, first);
			await visible(firstBrowser, "Sign in again to set up Turnstile");
			assert.equal(await firstBrowser.getByText("Add passkey", { exact: true }).count(), 0);
			assert.equal(await firstBrowser.getByText("Replace authenticator", { exact: true }).count(), 0);
			// Reload the facet the same way a source update would. The current public provider must retain its own data.
			await run("plugin", "off", plugin, "--only");
			await waitForStatus(() => status(PATH), 404, running);
			await run("plugin", "on", plugin, "--only");
			await waitForStatus(() => status(PATH), 200, running);
			await settings(owner, first);
			await visible(owner, "First device");
			await visible(owner, "Replace authenticator");
			await signWithPasskey(firstBrowser, first);
			await settings(firstBrowser, first);
			assert.equal(await signInLink(firstBrowser).count(), 0);
			await visible(firstBrowser, "Replace authenticator");

			await sleep(Math.max(0, (Math.floor(codeEpoch / 30) + 1) * 30_000 - Date.now() + 100));
			const secondBrowser = await page(1440, "dark");
			const secondCredentials = await attachVirtualAuthenticator(secondBrowser);
			await signWithCode(second, secondBrowser, label, secret);
			await visible(secondBrowser, "Sign in again to set up Turnstile");
			assert.equal(await secondBrowser.getByText("Add passkey", { exact: true }).count(), 0);
			await signInAsOwner(secondBrowser, second);
			await addPasskey(secondBrowser, "Second device");
			assert.equal((await secondCredentials())[0]?.rpId, front.secondRp);
			await signWithPasskey(secondBrowser, second);
			assert.equal(await front.dropSecond(), 200);
			assert.equal(await front.status(front.secondRp, PATH), 403);
			assert.equal(await status(PATH), 200);

			const bearer = await firstBrowser.evaluate((key) => localStorage.getItem(key), SIGN_IN_STORAGE);
			assert(bearer, "No disposable passkey session");
			const gateway = front;
			const bearerStatus = async () =>
				(
					await gateway.exchange(gateway.firstRp, "/_pi-roam/signed-in", {
						headers: { Authorization: `Bearer ${bearer}` },
					})
				).status;
			assert.equal(await bearerStatus(), 200);
			await signInAsOwner(owner, first);
			await owner.getByText("First device", { exact: true }).click();
			await owner.getByLabel("Passkey name").fill("Renamed device");
			await click(owner, "Save name");
			await owner.getByText("Renamed device", { exact: true }).click();
			await click(owner, "Remove passkey");
			await click(owner, "Remove passkey");
			assert.notEqual(await bearerStatus(), 200);
			await signedOut(firstBrowser).waitFor();
			await signInLink(firstBrowser).waitFor();
			await click(owner, "Pause and end local sign-ins");
			await click(owner, "Pause and sign out");
			await visible(owner, "Turnstile is paused for everyone. Native Pi Roam sign-in still works.");
			const paused = await page(390, "dark");
			const notAvailable = paused.waitForResponse((response) => response.url() === first + AVAILABILITY_PATH);
			await paused.goto(first);
			assert.equal((await notAvailable).status(), 404);
			await signedOut(paused).waitFor();
			assert.equal(await signInLink(paused).count(), 0);
			// Re-enter independently as native owner while Turnstile is unavailable.
			await signInAsOwner(owner, first);
			await click(owner, "Resume local sign-in");
			await click(owner, "Resume");
			await visible(owner, "Pause and end local sign-ins");
			await paused.reload();
			await signInLink(paused).waitFor();
		} finally {
			await browser?.close();
			await front?.close();
			if (child.exitCode === null) {
				const exited = once(child, "exit");
				child.kill("SIGTERM");
				const force = setTimeout(() => child.kill("SIGKILL"), 2500);
				try {
					await exited;
				} finally {
					clearTimeout(force);
				}
			}
		}
	},
);
