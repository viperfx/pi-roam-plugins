// Worktrees run git, which runs what a repository's settings name: only agents that have Bash may have them made.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { idOf, PI_WORKSPACE, ThingsList, until, withTicks } from "@earendil-works/pi-roam/v1";
import { CodingToolsKind } from "@earendil-works/pi-roam/v1/tools";
import { finals, isBusy, openWorld, type World } from "./session-world.ts";

let world: World;
beforeEach(async () => {
	world = await openWorld();
});
afterEach(() => world.close());

/** Makes a worktree of `repo`, takes it away again and says how both went. */
const tries = (branch: string) => `const project = (name, args) => tools["benv__projects__project__" + name](args);
const made = await project("make_worktree", { repo: "${join(world.base, "films")}", branch: "${branch}" }).catch(String);
const removed = await project("remove_worktree", { folder: made.folder ?? "/nowhere" }).then(() => "removed", String);
return await tools.benv__projects__project__remember({ line: "${branch}: " + (made.folder ? "made" : made) + " / " + removed });`;

it("makes and removes worktrees only for agents that have Bash", async () => {
	const repo = join(world.base, "films");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-qm", "one", "--allow-empty"], {
		cwd: repo,
	});
	await world.start({
		main: [
			world.code(tries("with")),
			"One.",
			world.code(
				`return await tools.pi__subagents__tools__spawn({ name: "Notes", task: "notes: go", tools: ["benv__projects__project"] });`,
			),
			"Two.",
			"Three.",
			world.code(tries("off")),
			"Four.",
		],
		notes: [world.code(tries("few")), "Tried."],
	});
	const memory = async (branch: string) =>
		world.as(async (ctx) => {
			const project = await world.project(ctx);
			const text = await until(project.memory!, (now) => now.includes(`${branch}: `), ctx);
			return text.split("\n").find((line) => line.includes(`${branch}: `)) ?? "";
		});
	const branches = () => execFileSync("git", ["branch", "--format=%(refname:short)"], { cwd: repo, encoding: "utf8" });

	await world.write("Go.");
	assert.match(await memory("with"), /made \/ removed$/);
	await world.view(undefined, (view) => !isBusy(view) && finals(view).length >= 1, "the first answer");
	// A thread given only some tools, Bash not among them.
	await world.write("Go on.");
	assert.match(await memory("few"), /worktrees need Bash.*\/.*worktrees need Bash/);
	await world.reports(1);

	await world.as(async (ctx) => {
		const list = await ctx.get(ThingsList, { workspace: PI_WORKSPACE, kind: CodingToolsKind.name, from: "" });
		const { rows } = await until(list.list, (now) => now.rows.length > 0, ctx);
		const coding = await ctx.get(CodingToolsKind.contract, {
			workspace: PI_WORKSPACE,
			thing: idOf(CodingToolsKind, rows[0]!)!,
		});
		await withTicks(coding, "edit")!.switchTool({ tool: "bash", on: false }, ctx);
	});
	await world.write("And now?");
	assert.match(await memory("off"), /worktrees need Bash.*\/.*worktrees need Bash/);
	assert.equal(branches(), "main\nwith\n");
	assert.equal(existsSync(join(repo, ".git/worktrees/off")), false);
	assert.deepEqual(world.errors, []);
});
