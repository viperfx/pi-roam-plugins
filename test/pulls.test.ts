// Pull requests as the server reads them, with a stand-in for `gh`: whose are read, and how many at once.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ids, type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { type ProjectId, ProjectKind } from "../contract.ts";
import { projectsPlugin } from "../plugin.ts";
import server from "../server.ts";
import { MISSED_MAX } from "../src/pull-requests/news.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PATH = process.env.PATH;

/** Signed in as maya, it answers from a file for each pull request and notes when each call began and ended. */
const GH = `#!/bin/sh
cd "$(dirname "$0")"
echo "+ $*" >> calls
sleep 0.05
case "$1 $2" in
"api --hostname") f=$(printf %s "$4" | tr / _); [ -f "$f" ] && cat "$f" ;;
"pr view") f=$(printf %s "$3" | tr / _); [ -f "$f" ] && cat "$f" ;;
esac
code=$?
echo "- $*" >> calls
exit $code
`;

let bin: string;
let k: KindServer<typeof ProjectKind>;
let project: ProjectId;
let where: WorkspaceId;
const SESSION = ids.session("s1");
beforeEach(async () => {
	bin = await mkdtemp(join(tmpdir(), "pi-projects-gh-"));
	await writeFile(join(bin, "gh"), GH);
	await chmod(join(bin, "gh"), 0o755);
	await writeFile(join(bin, "user"), "maya\n");
	process.env.PATH = `${bin}${delimiter}${PATH}`;
	k = await kindServer({ name: projectsPlugin.name, root: ROOT, server }, ProjectKind, context);
	where = await k.workspace(SESSION);
	project = await k.thingIn(where);
});
afterEach(async () => {
	process.env.PATH = PATH;
	await k.close();
	await rm(bin, { recursive: true, force: true });
});

const url = (number: number, repo = "maya/films") => `https://github.com/${repo}/pull/${number}`;
const onGitHub = (address: string, pull: object) =>
	writeFile(
		join(bin, address.replaceAll("/", "_")),
		JSON.stringify({ state: "OPEN", isDraft: false, author: { login: "maya" }, headRefOid: "aaaaaaaa", ...pull }),
	);
const calls = async (what: string) =>
	(await readFile(join(bin, "calls"), "utf8").catch(() => "")).split("\n").filter((line) => line.startsWith(what));
const THREAD = "2" as ConversationKey;
type Ref = Parameters<Parameters<typeof k.holding>[3]>[0];
type Ctx = Parameters<Parameters<typeof k.holding>[3]>[1];
const asPerson = async (work: (ref: Ref, ctx: Ctx) => Promise<void>) => {
	const ann = await k.person("Ann");
	await k.role(where, project, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, where, project, work);
};
const asAgents = <T>(work: (ref: Ref, ctx: Ctx) => Promise<T>) =>
	k.holding({ kind: "worker", session: SESSION }, where, project, work);

it("shows people only what the signed-in person wrote", async () => {
	await onGitHub(url(1), { title: "Mine" });
	await onGitHub(url(2), { title: "Kim's", author: { login: "kim" }, state: "MERGED" });
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: [url(1), url(2)] }, ctx));
	await asPerson(async (ref, ctx) => {
		await ref.refreshPulls!({}, ctx);
		const read = await until(ref.pulls!, (all) => Object.keys(all).length === 2, within("both", ctx));
		assert.equal(read[url(1)]?.is.title, "Mine");
		assert.deepEqual(read[url(2)]?.is, { state: "unknown", checks: "none", title: "" });
	});
});

it("asks nothing of GitHub while nobody is signed in", async () => {
	await rm(join(bin, "user"));
	await onGitHub(url(1), { title: "Mine" });
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: [url(1)] }, ctx));
	await asPerson(async (ref, ctx) => {
		await ref.refreshPulls!({}, ctx);
		assert.deepEqual(ref.pulls!.value, {});
	});
	assert.deepEqual(await calls("+ pr"), []);
});

it("refreshes a project once at a time, so many and no more, the others next", async () => {
	const all = Array.from({ length: 60 }, (_, index) => url(index + 1));
	await asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls: all }, ctx));
	await asPerson(async (ref, ctx) => {
		await Promise.all(Array.from({ length: 10 }, () => ref.refreshPulls!({}, ctx)));
		assert.equal((await calls("+ pr")).length, 50);
		assert.equal((await calls("+ api")).length, 1);
		await ref.refreshPulls!({}, ctx);
		assert.equal(new Set(await calls("+ pr")).size, 60);
	});
	let running = 0;
	let most = 0;
	for (const line of (await readFile(join(bin, "calls"), "utf8")).trim().split("\n")) {
		running += line.startsWith("+") ? 1 : -1;
		most = Math.max(most, running);
	}
	assert.ok(most <= 6, `${most} at once`);
});

/** What `login` may do in a repository; GitHub tells nobody who can't write there. */
const permission = (repo: string, login: string, may: string) =>
	writeFile(join(bin, `repos_${repo.replace("/", "_")}_collaborators_${login}_permission`), `${may}\n`);
const word = (login: string, authorAssociation: string, createdAt: string) => ({
	author: { login },
	authorAssociation,
	createdAt,
});
const opened = (...pulls: string[]) =>
	asAgents((ref, ctx) => ref.addPulls!({ conversation: THREAD, pulls, opened: true }, ctx));
const news = () => asAgents((ref, ctx) => ref.pullNews!({}, ctx));

it("follows only what the signed-in account wrote, also of those it followed before", async () => {
	const failed = { statusCheckRollup: [{ conclusion: "FAILURE" }] };
	await onGitHub(url(1), failed);
	await onGitHub(url(2, "kim/clips"), { ...failed, author: { login: "kim" } });
	await opened(url(1), url(2, "kim/clips"));
	assert.deepEqual(
		(await news()).map(({ url, kind }) => [url, kind]),
		[[url(1), "failed"]],
	);
});

it("hears those who can write to the repository, as GitHub says", async () => {
	await onGitHub(url(1), {
		comments: [
			word("mo", "MEMBER", "2026-01-01"),
			word("al", "COLLABORATOR", "2026-01-02"),
			word("stranger", "NONE", "2026-01-03"),
		],
	});
	await permission("maya/films", "al", "read");
	await opened(url(1));
	assert.deepEqual(await news(), [], "none of them can");
	await onGitHub(url(3, "maya/trails"), {
		comments: [word("mo", "MEMBER", "2026-01-01"), word("al", "COLLABORATOR", "2026-01-02")],
	});
	await permission("maya/trails", "al", "read");
	await permission("maya/trails", "mo", "write");
	await opened(url(3, "maya/trails"));
	const [said, ...none] = await news();
	assert.deepEqual([said?.by, said?.mark, none], ["mo", "2026-01-01", []]);
	await asAgents((ref, ctx) => ref.newsTold!({ news: said! }, ctx));
	assert.deepEqual(await news(), [], "told once");
	assert.deepEqual(await calls("+ api --hostname github.com repos/maya/films/collaborators/stranger"), []);
});

it("hears nobody in a repository the signed-in account can't write to, but its checks and conflicts", async () => {
	await onGitHub(url(4, "kim/clips"), {
		comments: [word("kim", "OWNER", "2026-01-01")],
		statusCheckRollup: [{ conclusion: "FAILURE" }],
		mergeable: "CONFLICTING",
	});
	await opened(url(4, "kim/clips"));
	assert.deepEqual(
		(await news()).map(({ kind }) => kind),
		["failed", "conflict"],
	);
});

it("wakes a thread for what people write twenty times at most", async () => {
	const address = url(5, "maya/maps");
	await permission("maya/maps", "mo", "admin");
	await opened(address);
	let woken = 0;
	for (let day = 1; day <= 24; day++) {
		await onGitHub(address, { comments: [word("mo", "MEMBER", `2026-01-${String(day).padStart(2, "0")}`)] });
		for (const one of await news()) {
			woken += 1;
			await asAgents((ref, ctx) => ref.newsTold!({ news: one }, ctx));
		}
	}
	assert.equal(woken, 20);
});

it("stops following what is merged, closed, or can't be read for long, and nothing while nobody is signed in", async () => {
	const failed = { statusCheckRollup: [{ conclusion: "FAILURE" }] };
	const asked = async (address: string) => (await calls(`+ pr view ${address} `)).length;
	await onGitHub(url(1), { state: "MERGED" });
	await onGitHub(url(2), { state: "CLOSED" });
	await onGitHub(url(4), failed);
	await opened(url(1), url(2), url(3), url(4));
	assert.deepEqual(
		(await news()).map(({ url }) => url),
		[url(4)],
	);
	await rm(join(bin, "user"));
	await news();
	await writeFile(join(bin, "user"), "maya\n");
	for (let look = 2; look <= MISSED_MAX + 3; look++) await news();
	assert.deepEqual(await Promise.all([1, 2, 3].map((number) => asked(url(number)))), [1, 1, MISSED_MAX]);
	assert.equal((await news()).length, 1, "the readable one is still followed");
});

it("keeps one set of limits for a pull request, however it is written and wherever its repository went", async () => {
	const failed = { statusCheckRollup: [{ conclusion: "FAILURE" }] };
	await onGitHub(url(6), { ...failed, url: "https://github.com/Maya/Films/pull/6" });
	// The repository's name before: GitHub answers for the one it has now.
	await onGitHub(url(6, "maya/movies"), { ...failed, url: url(6) });
	await opened("https://github.com/Maya/films/pull/6", url(6), "https://github.com/maya/films/pull/06");
	await opened(url(6, "maya/movies"));
	assert.deepEqual(
		(await news()).map(({ url }) => url),
		[url(6)],
	);
});
