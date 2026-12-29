import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, type KindName, until } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { Preferences } from "@earendil-works/pi-roam/v1/server/preferences";
import { owner, person, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { stagePlugin } from "../../../scripts/lib/stage-plugin.ts";
import {
	GiteaCommitsPreference,
	GiteaIssuesPreference,
	GiteaPullsPreference,
	GiteaStarsPreference,
	Tracker,
} from "../contract.ts";

it("exercises the native tracker RPC, redacts the sealed token, and checks anonymous sharing", async (test) => {
	const dir = await mkdtemp(join(tmpdir(), "gitea-server-"));
	test.after(() => rm(dir, { recursive: true, force: true }));
	await stagePlugin(dir, "gitea");
	const server = await testServer({ plugins: [dir] }, context);
	test.after(() => server.close(context));
	const preferences = (await server.host.registry(Preferences, context)).value;
	for (const { name } of [GiteaStarsPreference, GiteaIssuesPreference, GiteaPullsPreference, GiteaCommitsPreference]) {
		assert.equal(preferences.get(name)?.value.default, true);
	}
	const origin = "https://gitea.local";
	const token = "fixture-not-a-real-token";
	const stamp = new Date().toISOString();
	const repo = {
		full_name: "team/demo",
		private: false,
		internal: false,
		description: "Fixture",
		website: "",
		stars_count: 7,
	};
	const issue = {
		number: 7,
		title: "Issue fixture",
		state: "open",
		comments: 1,
		body: "Fixture private body",
		pull_request: { draft: true },
		updated_at: stamp,
		created_at: stamp,
		repository: { full_name: "team/demo" },
	};
	const requests: { path: string; auth: string | null; method: string }[] = [];
	const original = globalThis.fetch;
	test.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
		if (!url.startsWith(`${origin}/`)) return original(url, init);
		const path = new URL(url).pathname;
		const auth = new Headers(init?.headers).get("authorization");
		const method = init?.method ?? "GET";
		requests.push({ path, auth, method });
		if (path === "/api/v1/user") return Promise.resolve(Response.json({ login: "alice" }));
		if (path === "/api/v1/user/repos")
			return Promise.resolve(Response.json([repo], { headers: { "x-total-count": "1" } }));
		if (path === "/api/v1/repos/team/demo") return Promise.resolve(Response.json(repo));
		if (path === "/api/v1/repos/team/demo/issues")
			return Promise.resolve(Response.json([issue], { headers: { "x-total-count": "1" } }));
		if (path === "/api/v1/repos/team/demo/activities/feeds") {
			const row = {
				id: 15,
				created: stamp,
				op_type: "commit_repo",
				ref_name: "refs/heads/feature/fixture",
				repo,
				act_user: { login: "fixture-bot", email: "private@example.test" },
				content: JSON.stringify({ Len: 2, Commits: [{ Message: "never expose fixture content" }] }),
			};
			return Promise.resolve(Response.json([row], { headers: { "x-total-count": "1" } }));
		}
		if (path === "/api/v1/repos/team/demo/issues/7") return Promise.resolve(Response.json(issue));
		if (path === "/api/v1/repos/team/demo/issues/7/comments") {
			return Promise.resolve(Response.json([{ id: 1, body: "Fixture private comment", created_at: stamp }]));
		}
		if (path === "/api/v1/repos/team/demo/pulls/7.diff") {
			return Promise.resolve(
				new Response("diff --git a/a b/a\n--- a/a\n+++ b/a\n", { headers: { "content-type": "text/plain" } }),
			);
		}
		return Promise.resolve(new Response(null, { status: 404 }));
	});
	await server.host.root(async (call) => {
		const vault = await call.get(OneThing, { kind: "pi.secrets.file" as KindName });
		await until(vault.thing, Boolean, within("test vault", call));
	}, context);
	const client = await server.client(await owner(server, context), context);
	await client.root(async (call) => {
		const tracker = await call.get(Tracker, {});
		assert.equal(await tracker.connect({ origin, token, binding: "", allowInsecureTls: false }, call), true);
		const { binding } = await until(tracker.snapshot, (value) => value.origin === origin, call);
		assert.deepEqual(await tracker.discover({ force: true }, call), ["team/demo"]);
		assert.equal(
			await tracker.configure(
				{ repos: ["team/demo"], enabled: false, start: 0, end: 0, binding, revision: 0 },
				call,
			),
			true,
		);
		assert.equal(await tracker.refresh({}, call), true);
		const state = await until(tracker.snapshot, (value) => value.rows.length === 1 && !value.busy, call);
		assert.equal(state.rows[0]?.items[0]?.title, "Issue fixture");
		assert.equal(state.rows[0]?.items[0]?.state, "draft");
		assert.equal(state.rows[0]?.items[0]?.comments, 1);
		assert.deepEqual(state.rows[0]?.pushes, {
			rows: [{ id: 15, branch: "feature/fixture", at: Date.parse(stamp), author: "fixture-bot", count: 2 }],
			limited: false,
		});
		assert.deepEqual(
			requests.filter(({ path }) => path.endsWith("/activities/feeds")),
			[{ path: "/api/v1/repos/team/demo/activities/feeds", auth: `token ${token}`, method: "GET" }],
		);
		assert.doesNotMatch(
			JSON.stringify(state),
			/fixture-not-a-real-token|Fixture private body|private@example.test|never expose fixture content/,
		);
		assert.doesNotMatch(
			await readFile(join(server.dataDir, "gitea", "tracker.json"), "utf8"),
			/fixture-not-a-real-token|private@example.test|never expose fixture content/,
		);
		assert.equal(
			await tracker.checkPublic({ binding: state.binding, repo: "team/demo", number: 7, pr: true }, call),
			true,
		);
		assert.equal(requests.find(({ path }) => path.endsWith("/issues/7"))?.auth, null);
		assert.ok(requests.filter(({ path }) => path === "/api/v1/user").every(({ auth }) => auth?.includes(token)));
		const requestCount = requests.length;
		await assert.rejects(tracker.details({ binding, repo: "other/demo", number: 7, pr: true }, call));
		await assert.rejects(tracker.diff({ binding, repo: "team/demo", pull: 8 }, call));
		assert.equal(requests.length, requestCount);
		const details = await tracker.details({ binding, repo: "team/demo", number: 7, pr: true }, call);
		assert.equal(details.description, "Fixture private body");
		assert.equal(details.comments?.rows[0]?.body, "Fixture private comment");
		assert.equal(
			requests.some(({ path }) => path.endsWith(".diff")),
			false,
		);
		assert.match(await tracker.diff({ binding, repo: "team/demo", pull: 7 }, call), /^diff --git/);
		assert.ok(
			requests.slice(requestCount).every(({ auth, method }) => auth === `token ${token}` && method === "GET"),
		);
		assert.doesNotMatch(
			await readFile(join(server.dataDir, "gitea", "tracker.json"), "utf8"),
			/Fixture private|diff --git/,
		);
		assert.equal(await tracker.disconnect({ binding }, call), true);
		const disconnected = await until(tracker.snapshot, (value) => value.origin === "", call);
		assert.deepEqual(disconnected.rows, []);
	}, context);
	const nonowner = await server.client(await person(server, { name: "Fixture viewer", in: [] }, context), context);
	await assert.rejects(
		nonowner.root((call) => call.get(Tracker, {}), context),
		/owner/i,
	);
});
