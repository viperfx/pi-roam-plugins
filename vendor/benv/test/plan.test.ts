// A thread's steps, and which thread a call of the subagent tools was about.
import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { isScripts, threadNamed, threadStarted, threadsOf } from "../src/chat/thread-calls.ts";
import { planned, saysLine, standing } from "../src/shared/plan.ts";

it("starts new steps with none done, and never counts past the last", () => {
	assert.equal(planned(undefined, undefined, 1), undefined, "nothing to be done with");
	const plan = planned(undefined, ["Cut", "Share"], undefined)!;
	assert.deepEqual(plan, { steps: ["Cut", "Share"], done: 0 });
	assert.deepEqual(planned(plan, undefined, 9), { steps: ["Cut", "Share"], done: 2 });
	assert.deepEqual(planned({ ...plan, done: 2 }, ["Again"], undefined), { steps: ["Again"], done: 0 });
	assert.deepEqual(
		standing({ steps: ["a", "b", "c"], done: 1 }).map(({ stand }) => stand),
		["done", "now", "next"],
	);
});

it("says a thread's line where its steps don't tell what goes on", () => {
	const plan = { steps: ["a", "b"], done: 1 };
	assert.equal(saysLine(plan, "working"), false);
	assert.equal(saysLine(undefined, "working"), true);
	assert.equal(saysLine({ ...plan, done: 2 }, "working"), true, "at work on something else by now");
	assert.equal(saysLine(plan, "needs"), true);
});

it("finds the thread of a call, also in one kept cut", () => {
	const whole = (value: Record<string, string>) => ({ args: { kind: "object" as const, value } });
	const cut = (text: string) => ({ args: { kind: "cut" as const, text } });
	assert.equal(threadNamed(whole({ to: "Docs", message: "Go on" }), "to"), "Docs");
	assert.equal(threadNamed(whole({ to: "main", message: "Done" }), "to"), undefined, "the main agent is no thread");
	assert.equal(threadNamed(cut('{"name":"Say \\"hi\\" twice","task":"A long'), "name"), 'Say "hi" twice');
	assert.equal(threadNamed(cut('{"task":"A long'), "name"), undefined);
	const call = { name: "spawn", session: "s" as SessionId };
	assert.equal(threadStarted({ ...call, subject: { conversation: "24" } }), "24");
	assert.equal(threadStarted({ ...call, details: { conversation: "24" } }), "24");
	assert.equal(threadStarted({ ...call, subject: null }), undefined);
});

it("lists the threads a script gave work to, each once and in order", () => {
	const tools = { spawn: "spawn", send: "send" };
	const call = (name: string, value: Record<string, string>, more = {}) => ({
		name,
		args: { kind: "object" as const, value },
		status: "done" as const,
		subject: null,
		...more,
	});
	assert.deepEqual(threadsOf(undefined, tools), [], "a script that runs, or called nothing");
	assert.deepEqual(
		threadsOf(
			[
				call("read", { path: "a" }),
				call("spawn", { name: "Docs", task: "Write" }, { subject: { conversation: "24" } }),
				call("send", { to: "Site", message: "Go on" }),
				call("send", { to: "Docs", message: "And the index" }),
				call("spawn", { name: "Tests", task: "Run" }, { status: "error" }),
				call("send", { to: "main", message: "Done" }),
			],
			tools,
		),
		[
			{ name: "Docs", conversation: "24" },
			{ name: "Site", conversation: undefined },
		],
	);
	const own = { ...call("send", { to: "Docs" }), session: "s" as SessionId };
	assert.equal(isScripts(own), true, "over: its list says what it acted on, or that it kept nothing");
	const { subject: _, ...direct } = own;
	assert.equal(isScripts(direct), false);
	assert.equal(isScripts({ ...direct, depth: 1 } as typeof direct), true, "running");
});
