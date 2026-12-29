import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { PATH } from "../contract.ts";
import { AVAILABILITY_HEADER, AVAILABILITY_PATH, signedOutLink } from "../signed-out.ts";

type Link = { href: string; textContent: string; style: object; setAttribute(): void };
async function fixture({ protocol = "https:", status = 204, available = true, framed = false } = {}) {
	const links: Link[] = [];
	const requests: { path: string; settings: RequestInit }[] = [];
	let observe: (() => void) | undefined;
	let stop: (() => void) | undefined;
	let rendered = false;
	const copy = { querySelector: () => links[0], append: (link: Link) => links.push(link) };
	const window = { top: {} };
	if (!framed) window.top = window;
	runInNewContext(signedOutLink, {
		window,
		location: { protocol },
		document: {
			documentElement: {},
			querySelector: () => (rendered ? { parentElement: copy } : null),
			createElement: (): Link => ({ href: "", textContent: "", style: {}, setAttribute() {} }),
		},
		fetch: async (path: string, settings: RequestInit) => {
			requests.push({ path, settings });
			return { status, headers: new Headers(available ? { [AVAILABILITY_HEADER]: "1" } : {}) };
		},
		AbortSignal,
		setTimeout: (callback: () => void) => {
			stop = callback;
			return 1;
		},
		clearTimeout: () => {
			stop = undefined;
		},
		MutationObserver: class {
			readonly update: () => void;
			constructor(update: () => void) {
				this.update = update;
			}
			observe() {
				observe = this.update;
			}
			disconnect() {
				observe = undefined;
			}
		},
	});
	await setImmediate();
	return {
		links,
		requests,
		render() {
			rendered = true;
			observe?.();
		},
		expire() {
			stop?.();
		},
	};
}

test("Signed out waits for Pi Roam's view and adds one credential-free, same-origin link", async () => {
	const out = await fixture();
	assert.equal(out.requests.length, 1);
	const [{ path, settings }] = out.requests;
	assert.equal(path, AVAILABILITY_PATH);
	assert.equal(settings.credentials, "omit");
	assert.equal(settings.redirect, "error");
	assert.equal(settings.mode, "same-origin");
	assert.equal(settings.cache, "no-store");
	assert.equal(settings.referrerPolicy, "no-referrer");
	assert.equal(out.links.length, 0);
	out.render();
	out.render();
	assert.equal(out.links.length, 1);
	assert.equal(out.links[0].href, PATH);
	assert.equal(out.links[0].textContent, "Sign in with Turnstile");
});

test("Signed out does not advertise an unavailable provider or keep watching a missing host view", async () => {
	for (const options of [{ status: 404 }, { available: false }, { protocol: "http:" }, { framed: true }]) {
		const out = await fixture(options);
		if (options.protocol || options.framed) assert.equal(out.requests.length, 0);
		out.render();
		assert.equal(out.links.length, 0);
	}
	const oldHost = await fixture();
	oldHost.expire();
	oldHost.render();
	assert.equal(oldHost.links.length, 0);
});
