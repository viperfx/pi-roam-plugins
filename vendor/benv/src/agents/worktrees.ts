// A git worktree per thread, on whichever machine the calling agent works on: a folder and a branch of its own, so
// threads in one repository never write over each other. Kept in the machine's home, outside every repository.

import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { type Context, invalid } from "@earendil-works/pi-roam/v1";

/** What a branch may be called: nothing git, a shell or a path would read as something else. */
export const BRANCH_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]*(/[A-Za-z0-9][A-Za-z0-9._-]*)*$";

/** Long enough for a first clone. */
const TIMEOUT_SECONDS = 600;
const OUTPUT_MAX = 8_000;

/** A repository's address, for one that isn't on the machine yet: GitHub's, by https or ssh. */
export const REPO_PATTERN = "^(https://github\\.com/|git@github\\.com:)[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$";

/** `$1` a folder in the repository, or its address (cloned once per machine), `$2` the branch. Prints the worktree's folder, what it starts from, and whether that is fresh. */
const MAKE = `set -e
repo=$1
case "$1" in https://github.com/*|git@github.com:*)
	slug=\${1#*github.com?}; slug=\${slug%.git}
	repo="$HOME/.pi-projects/.clones/$(printf %s "$slug" | tr / -)"
	if [ ! -d "$repo/.git" ]; then
		mkdir -p "$HOME/.pi-projects/.clones"
		git clone --quiet -- "$1" "$repo" >&2 || gh repo clone "$slug" "$repo" -- --quiet >&2
	fi ;;
esac
cd "$repo"
common=$(git rev-parse --path-format=absolute --git-common-dir)
fresh=no
if git fetch --quiet origin 2>/dev/null; then fresh=yes; fi
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || git rev-parse --abbrev-ref HEAD)
folder="$HOME/.pi-projects/$(basename "$(dirname "$common")")/$(printf %s "$2" | tr / -)"
git worktree add --quiet --no-track -b "$2" "$folder" "$base" >&2
printf '%s\\n%s\\n%s\\n' "$folder" "$base" "$fresh"`;

/** \`$1\` a worktree's folder. git refuses one with uncommitted work, and keeps its branch. */
const REMOVE = `set -e
case "$1" in "$HOME"/.pi-projects/*) ;; *) echo "not a worktree made here" >&2; exit 1 ;; esac
cd "$1"
common=$(git rev-parse --path-format=absolute --git-common-dir)
folder=$(git rev-parse --show-toplevel)
cd "$common"
git worktree remove "$folder" >&2
rmdir "$(dirname "$folder")" 2>/dev/null || true
dirname "$common"`;

export type Worktree = { readonly folder: string; readonly base: string; readonly fresh: boolean };

/** Makes branch `branch` in a worktree of the repository at `repo`, from its remote's default branch as it is now. */
export async function makeWorktree(
	env: ExecutionEnv,
	repo: string,
	branch: string,
	context: Context,
): Promise<Worktree> {
	const [folder, base, fresh] = (await run(env, MAKE, [repo, branch], context)).trim().split("\n");
	if (folder === undefined || base === undefined) throw invalid("args", "projects: git answered no folder");
	return { folder, base, fresh: fresh === "yes" };
}

/** Removes the worktree at `folder`; its branch stays. Answers the repository's own folder. */
export async function removeWorktree(env: ExecutionEnv, folder: string, context: Context): Promise<string> {
	return (await run(env, REMOVE, [folder], context)).trim();
}

/** What `script` printed, run with `args`; its error's words when it fails. */
async function run(env: ExecutionEnv, script: string, args: readonly string[], context: Context): Promise<string> {
	let stdout = "";
	let stderr = "";
	const result = await env.exec(
		["sh", "-c", script, "sh", ...args],
		{
			timeout: TIMEOUT_SECONDS,
			// Never a question nobody can answer: a password, an editor.
			env: { GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -oBatchMode=yes" },
			onOutput: (text, _context, { stream }) => {
				if (stream === "stderr") stderr = (stderr + text).slice(-OUTPUT_MAX);
				else stdout = (stdout + text).slice(-OUTPUT_MAX);
			},
		},
		context,
	);
	if (!result.ok) throw invalid("args", `projects: git didn't run: ${result.error.message}`);
	if (result.value.exitCode !== 0) throw invalid("args", `projects: ${stderr.trim() || "git failed"}`);
	return stdout;
}
