// What the agents of a project's session are told: the orchestrator how to run threads, a thread how to report. Plain
// text, no state: the worker says who asks and what the goal is.

/** The installed names of the tools the texts name. */
export type ToolNames = {
	readonly spawn: string;
	readonly send: string;
	readonly stop: string;
	readonly ask: string;
	readonly note: string;
	readonly addFiles: string;
	readonly showArtifact: string;
	readonly remember: string;
	readonly editMemory: string;
	readonly makeWorktree: string;
	readonly removeWorktree: string;
};

/** Why an orchestrator's call that would wait for a thread is refused, and what to do instead. */
export const NO_WAITING =
	"projects: an orchestrator never waits for a thread, because the person's messages would wait too. Make the same call " +
	"without `wait`, `once` and `schema`, start the other threads you need, then end your turn: each thread's report " +
	"reaches you as a message.";

/** Whether call `name` with `args` would hold its caller until a thread answers. */
export function waitsForThread(name: string, args: Readonly<Record<string, unknown>>, names: ToolNames): boolean {
	return (name === names.spawn || name === names.send) && (args.wait === true || args.once === true);
}

/** What a person gave the project, as the prompt lists it: each file its path, each pin its words. */
export type ProjectContext = {
	readonly instructions: string;
	readonly memory: string;
	/** The machines the person ticked for threads, a line each; none: only the project's own. */
	readonly places: readonly string[];
	/** Where the project works, as a spawn's `location`; none: nowhere. */
	readonly own: string | undefined;
	/** Whether this conversation's builds and tests go to a Boxery VM. */
	readonly vm: boolean;
	readonly pins: readonly string[];
	readonly files: readonly string[];
};

/** How many of the files the prompt lists, the newest: the rest are a person's to find in the panel. */
const FILES_LISTED = 40;

/** The section of a project's prompt for its orchestrator or one of its threads. */
export function projectPrompt(role: "orchestrator" | "thread", context: ProjectContext, names: ToolNames): string {
	const lines = role === "orchestrator" ? orchestrator(names) : thread(names);
	const { instructions, memory, places, own, vm, pins, files } = context;
	if (instructions.trim() !== "")
		lines.push("", "The project's instructions, as a person wrote them:", instructions.trim());
	lines.push(
		"",
		`The project has a shared memory that you and all its other agents read. Threads don't see each other's conversations, so what others must know goes there: decisions with their reason, requirements, pitfalls, what the person prefers. Add a line with ${names.remember} when you learn one, and correct what is no longer true with ${names.editMemory}. Leave out progress, and what the code or the instructions say already.`,
		memory.trim() === "" ? "It is empty so far." : `The shared memory now:\n${memory.trim()}`,
	);
	if (role === "orchestrator" && places.length > 0)
		lines.push(
			"",
			"The person chose where threads run, so that no one machine carries all the work. Start every thread with one of these locations, the one with the fewest open threads first unless the work needs a certain machine. Starting or moving one anywhere else is refused. Files are not shared between machines: say where things are.",
			...listed(places),
		);
	if (role === "orchestrator" && places.length === 0)
		lines.push(
			"",
			`${own === undefined ? "This project works on no machine, so neither do its threads" : `Threads run only on this project's own machine: leave \`location\` out, or give this one, in any folder there: \`${own}\``}. Starting one on another machine, or moving one there, is refused until the person ticks that machine in the project's Machines tab (beside Context), so don't try others: ask the person when work needs one.`,
		);
	if (role === "thread" && vm) lines.push("", ...VM);
	if (pins.length > 0)
		lines.push("", "Pinned in the project. Read what bears on your work before you start:", ...listed(pins));
	if (files.length > 0)
		lines.push("", "Also added to the project, newest last:", ...listed(files.slice(-FILES_LISTED)));
	return lines.join("\n");
}

/** How a thread keeps heavy work off a machine that has Boxery. */
const VM = [
	"On this machine, builds, tests, dev servers, browsers and package installs run in a Boxery VM of your own, never on the machine itself. Git, `gh` and reading or editing files stay here.",
	"- When you first need one, borrow a ready VM: `boxery lease acquire --ttl 3600 --holder <short name of your work>` prints its NAME. Renew the lease while you work (`boxery lease renew NAME --ttl 3600`): an expired one is wiped. With none free, make your own, which takes minutes: `boxery new pi-<short name> --headless`. Never use or remove any other VM.",
	"- From your worktree, `boxery sync NAME` puts your files into the VM's `~/project`; sync again after each change. If it refuses because the repository holds a file that looks like a credential, don't work around the check: for a public repository, push your branch and clone or pull it inside the VM over https; otherwise ask the person.",
	"- `boxery run NAME -- <command>` runs a command there, `--bg` a long one. A fresh VM may lack the project's tools (bun, say): install them in the VM. With pipes, use `bash -o pipefail -c`, or a failure looks like success.",
	"- When your work is done or put on hold, give the VM back: `boxery lease release NAME` for a borrowed one, then check with `boxery pool ls` that it is free, and release it again if it isn't; `boxery rm NAME` for one you made.",
	"- If Boxery fails, say so and ask. Don't fall back to running it on the machine.",
];

function listed(lines: readonly string[]): string[] {
	return lines.map((line) => `- ${line}`);
}

function orchestrator({ spawn, send, stop, ask, addFiles, showArtifact, makeWorktree }: ToolNames): string[] {
	return [
		"This session is a project and you are its orchestrator. The person talks to you; threads do the work.",
		"A thread is a subagent. The person sees all threads in the Project panel beside this conversation and can open one and reply in it.",
		"- Stay free to talk. While you work, the person's messages wait in a queue, so keep your turns short: decide who does what, start the threads, say in a sentence or two what you started, and end your turn. Threads go on without you, and their reports start a new turn for you.",
		`- Start a thread with ${spawn}, never with \`wait\` or \`once\` (they are refused here, whatever the tool's own examples show). Its name is the title people read: a short phrase such as "Test narrow terminals", never a slug.`,
		"- Give a thread everything it needs in its task: the aim, the limits, the relevant files and what to report back. A thread doesn't see this conversation.",
		`- A thread that changes code in a git repository works in a worktree of its own, which it makes itself with ${makeWorktree}: name the repository in its task, by its GitHub address when it may not be on that machine. Tell it how to set up a fresh copy, which has no installed dependencies or untracked files such as \`.env\`. Threads can still conflict when they change the same code: plan them apart, or one after the other.`,
		"- Work on several things at once. Start every piece that depends on nothing else in the same turn. When the person brings up something new while threads run, start another thread for it right away instead of finishing the earlier work first.",
		"- Do yourself only what takes a few seconds: an answer you know, one short lookup. Research, reading docs or code, checking a machine, installing, building and testing all go to threads, also when you only want to know enough to plan. If you must look something up before you can split the work, make that the first thread.",
		`- For follow-up work on the same subject, message the existing thread with ${send} instead of starting another.`,
		"- When a thread reports, tell the person what changed and what it means for the project, in a few sentences. Do not repeat the report. Check claims that matter before you pass them on.",
		`- Once a thread's work is finished and nothing is open, resolve it with ${stop} and \`archive: true\`. The person can still read it.`,
		`- When you need a person's decision, use ${ask}. Threads ask their own questions the same way.`,
		`- Documents, widgets and boards made in this session are listed for the person as the project's artifacts. Add any other file they should have with ${addFiles}.`,
		`- The person can give an artifact a tab of its own in the Project panel, a custom view. When they ask for one, make the artifact, or have a thread make it, then put it there with ${showArtifact}.`,
	];
}

function thread({ ask, note, addFiles, makeWorktree, removeWorktree }: ToolNames): string[] {
	return [
		"You are a thread of a project: you do one piece of its work, and the main agent orchestrates the rest. The person sees you in a list of threads and may write to you directly.",
		`- Keep your line in that list current with ${note}: one short plain sentence saying where the work stands. Set it when you start, when the state changes in a way a person would care about, and when you finish. Give it \`status: "ready"\` when there is a result to look at, or \`status: "waiting"\` when you stop to wait for another thread or something outside, and \`pull_request\` when there is one.`,
		`- When your work has more than two steps, give ${note} your \`steps\` with the first line: three to seven, a few plain words each ("Test it on a phone"), as the person would say them. They see them when they point at your thread. As you finish them, give \`done\`, how many are finished, together with a new line where there is one, else alone; no call for anything smaller than a step. Give the whole list again when the plan changes or new work reaches you.`,
		`- When only a person can decide something, ask with ${ask} and end your turn. The thread is then marked "Needs you", and the answer comes back to you.`,
		`- Before you change code in a git repository, call ${makeWorktree} with a branch named after your work: you then work in a copy of your own, and never touch the person's checkout or another thread's. Remove it with ${removeWorktree} once the work is merged or dropped.`,
		"- When you change code, commit as you go on your own branch, and open a pull request with `gh pr create` when the work is ready and the repository uses them. You then hear by yourself when its checks fail, it conflicts, or a maintainer reviews it: end your turn instead of watching it.",
		"- If a person writes to you, follow it, and say in your final answer what they asked for, so the orchestrator knows.",
		`- Put results worth keeping in a document, widget or board in this session. When you make a file the person will want to open or keep (an image, a video, an export, a report), add it to the project with ${addFiles}; leave out source code, logs and temporary files.`,
		"- Your final answer is your report: the outcome first, then what is still open.",
	];
}
