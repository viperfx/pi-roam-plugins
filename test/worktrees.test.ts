// A thread's worktree in a real repository: its own folder and branch from the remote's default branch, and no removal
// while work in it isn't committed.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { BRANCH_PATTERN, makeWorktree, REPO_PATTERN, removeWorktree } from "../src/agents/worktrees.ts";

let base: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** An environment that runs commands here, with a home of its own. */
const env = {
	exec: async (argv: readonly string[], options: { env?: object; onOutput?: (...args: unknown[]) => void }) => {
		const [program, ...args] = argv;
		const ran = spawnSync(program!, args, { env: { ...process.env, ...options.env, HOME: join(base, "home") } });
		options.onOutput?.(String(ran.stdout), context, { stream: "stdout" });
		options.onOutput?.(String(ran.stderr), context, { stream: "stderr" });
		return { ok: true, value: { exitCode: ran.status } };
	},
} as unknown as Parameters<typeof makeWorktree>[0];

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pi-projects-git-")));
	const origin = join(base, "origin");
	execFileSync("git", ["init", "-q", "-b", "main", origin]);
	writeFileSync(join(origin, "a.txt"), "one\n");
	git(origin, "add", ".");
	git(origin, "commit", "-qm", "one");
	repo = join(base, "films");
	execFileSync("git", ["clone", "-q", origin, repo]);
	// The remote moves on, and the clone has work of its own on another branch.
	writeFileSync(join(origin, "b.txt"), "two\n");
	git(origin, "add", ".");
	git(origin, "commit", "-qm", "two");
	git(repo, "checkout", "-qb", "mine");
	writeFileSync(join(repo, "a.txt"), "changed\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

it("starts from the remote's newest default branch and leaves the repository's own work alone", async () => {
	const made = await makeWorktree(env, repo, "threads/trailer", context);
	assert.deepEqual(made, {
		folder: join(base, "home/.pi-projects/films/threads-trailer"),
		base: "origin/main",
		fresh: true,
	});
	assert.ok(existsSync(join(made.folder, "b.txt")), "the newest commit");
	assert.equal(git(made.folder, "branch", "--show-current"), "threads/trailer");
	assert.equal(git(repo, "status", "--short"), "M a.txt");
	await assert.rejects(makeWorktree(env, repo, "threads/trailer", context), /already exists/);
});

it("removes a worktree only once its work is committed, and never another folder", async () => {
	const { folder } = await makeWorktree(env, repo, "cut", context);
	writeFileSync(join(folder, "c.txt"), "three\n");
	await assert.rejects(removeWorktree(env, folder, context), /untracked|modified/);
	git(repo, "config", "status.showUntrackedFiles", "no");
	await assert.rejects(removeWorktree(env, folder, context), /untracked|modified/, "also where git doesn't show them");
	git(folder, "add", ".");
	git(folder, "commit", "-qm", "three");
	assert.equal(await removeWorktree(env, folder, context), repo, "back to the repository");
	assert.equal(existsSync(folder), false);
	assert.match(git(repo, "log", "-1", "--format=%s", "cut"), /three/, "the branch stays");
	await assert.rejects(removeWorktree(env, repo, context), /not a worktree made here/);
});

it("knows its own worktrees by where they really are", async () => {
	const { folder } = await makeWorktree(env, repo, "cut", context);
	const kept = join(base, "home/.pi-projects");
	const theirs = join(base, "theirs");
	git(repo, "worktree", "add", "-q", "-b", "theirs", theirs);
	const beside = join(kept, "films/by-hand");
	git(repo, "worktree", "add", "-q", "-b", "another", beside);
	symlinkSync(theirs, join(kept, "films/link"));
	for (const path of [
		theirs,
		join(kept, "films/link"),
		`${kept}/../../theirs`,
		`${folder}/../../../../theirs`,
		beside,
	])
		await assert.rejects(removeWorktree(env, path, context), /not a worktree made here/, path);
	assert.ok(existsSync(theirs) && existsSync(beside));
	// Its own by any path, also from a folder in it, and on another branch than it began with.
	mkdirSync(join(folder, "node_modules"));
	git(folder, "checkout", "-qb", "recut");
	assert.equal(await removeWorktree(env, `${folder}/../cut/node_modules`, context), repo);
	assert.equal(existsSync(folder), false);
});

it("removes one made before they were marked", async () => {
	const { folder } = await makeWorktree(env, repo, "threads/cut", context);
	rmSync(join(repo, ".git/worktrees/threads-cut/pi-projects"));
	assert.equal(await removeWorktree(env, folder, context), repo);
});

it("names the ignored files a removal would lose, but for what is installed or built", async () => {
	const { folder } = await makeWorktree(env, repo, "cut", context);
	writeFileSync(join(folder, ".gitignore"), "node_modules\ndist\n.env*\nnotes/\n*.pyc\n");
	git(folder, "add", ".");
	git(folder, "commit", "-qm", "ignore");
	for (const made of ["node_modules/a", "app/dist"]) mkdirSync(join(folder, made), { recursive: true });
	writeFileSync(join(folder, "node_modules/a/.env"), "");
	writeFileSync(join(folder, "app/dist/a.js"), "");
	writeFileSync(join(folder, "a.pyc"), "");
	mkdirSync(join(folder, "notes"));
	writeFileSync(join(folder, "notes/plan b.md"), "");
	writeFileSync(join(folder, ".env.local"), "");
	await assert.rejects(removeWorktree(env, folder, context), ({ message }: Error) => {
		assert.match(message, /would be lost: \.env\.local, notes\/plan b\.md\. Keep/);
		return true;
	});
	assert.ok(existsSync(join(folder, ".env.local")));
	rmSync(join(folder, ".env.local"));
	rmSync(join(folder, "notes"), { recursive: true });
	assert.equal(await removeWorktree(env, folder, context), repo);
});

it("gives branches whose names make the same folder one each", async () => {
	const made = [];
	for (const branch of ["threads/cut", "threads-cut", "threads-cut-2"])
		made.push(await makeWorktree(env, repo, branch, context));
	assert.deepEqual(
		made.map(({ folder }) => [
			folder.slice(join(base, "home/.pi-projects/films/").length),
			git(folder, "branch", "--show-current"),
		]),
		[
			["threads-cut", "threads/cut"],
			["threads-cut-2", "threads-cut"],
			["threads-cut-2-2", "threads-cut-2"],
		],
	);
	assert.equal(await removeWorktree(env, made[1]!.folder, context), repo);
	assert.ok(existsSync(made[0]!.folder), "the other stays");
});

it("clones a repository named by its address, once per machine", async () => {
	mkdirSync(join(base, "home"));
	// GitHub, for this test, is the repository next door.
	writeFileSync(
		join(base, "home/.gitconfig"),
		`[url "${join(base, "origin")}"]\n\tinsteadOf = https://github.com/acme/films.git\n`,
	);
	const first = await makeWorktree(env, "https://github.com/acme/films.git", "one", context);
	assert.equal(first.folder, join(base, "home/.pi-projects/acme-films/one"));
	assert.ok(existsSync(join(first.folder, "b.txt")));
	const second = await makeWorktree(env, "https://github.com/acme/films.git", "two", context);
	assert.equal(git(second.folder, "branch", "--show-current"), "two");
	for (const good of ["https://github.com/acme/films", "git@github.com:acme/films.git"])
		assert.match(good, new RegExp(REPO_PATTERN));
	for (const bad of ["https://evil.com/a/b", "https://github.com/a/b/../c", "ext::sh -c x"])
		assert.doesNotMatch(bad, new RegExp(REPO_PATTERN));
});

it("never takes one repository's clone for another whose address makes the same folder", async () => {
	const other = join(base, "other");
	execFileSync("git", ["init", "-q", "-b", "main", other]);
	writeFileSync(join(other, "other.txt"), "other\n");
	git(other, "add", ".");
	git(other, "commit", "-qm", "other");
	mkdirSync(join(base, "home"));
	writeFileSync(
		join(base, "home/.gitconfig"),
		`[url "${join(base, "origin")}"]\n\tinsteadOf = https://github.com/acme-films/cut\n[url "${other}"]\n\tinsteadOf = https://github.com/acme/films-cut\n`,
	);
	const clones = join(base, "home/.pi-projects/.clones");
	const first = await makeWorktree(env, "https://github.com/acme-films/cut", "one", context);
	const second = await makeWorktree(env, "https://github.com/acme/films-cut", "other", context);
	assert.ok(existsSync(join(first.folder, "b.txt")));
	assert.ok(existsSync(join(second.folder, "other.txt")), "its own code");
	assert.equal(existsSync(join(second.folder, "b.txt")), false);
	assert.deepEqual(readdirSync(clones).toSorted(), ["acme-films-cut", "acme-films-cut-2"]);

	// Each finds its own again, however the address and the clone's origin are written.
	const again = await makeWorktree(env, "git@github.com:Acme/films-cut.git", "two", context);
	assert.ok(existsSync(join(again.folder, "other.txt")));
	assert.equal(readdirSync(clones).length, 2, "none for other capitals");
	for (const [n, origin] of [
		"git@github.com:acme-films/cut.git",
		"ssh://git@github.com/acme-films/cut.git",
		"https://maya@github.com/acme-films/cut/",
	].entries()) {
		git(join(clones, "acme-films-cut"), "remote", "set-url", "origin", origin);
		git(join(clones, "acme-films-cut"), "config", `url.${join(base, "origin")}.insteadOf`, origin);
		const kept = await makeWorktree(env, "https://github.com/acme-films/cut", `again-${n}`, context);
		assert.ok(existsSync(join(kept.folder, "b.txt")), origin);
	}
	assert.equal(readdirSync(clones).length, 2, "no clone more");
	// A folder there of another host's repository, or of none, is nobody's.
	git(join(clones, "acme-films-cut"), "remote", "set-url", "origin", "https://example.com/github.com/acme-films/cut");
	git(join(clones, "acme-films-cut-2"), "remote", "remove", "origin");
	const third = await makeWorktree(env, "https://github.com/acme-films/cut", "last", context);
	assert.ok(existsSync(join(third.folder, "b.txt")));
	assert.ok(existsSync(join(clones, "acme-films-cut-3")));
});

it("takes no branch git or a shell would read as something else", () => {
	const pattern = new RegExp(BRANCH_PATTERN);
	for (const good of ["fix-login", "threads/v1.2_x"]) assert.match(good, pattern);
	for (const bad of ["-D", "a b", "a;b", "../x", "a//b", "a/"]) assert.doesNotMatch(bad, pattern);
});
