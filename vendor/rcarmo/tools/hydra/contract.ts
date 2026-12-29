import assert from "node:assert/strict";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { machineConnectorCases } from "@earendil-works/pi-roam/v1/testing";
import { connector } from "../../plugins/hydra/connector.ts";
import { directory } from "../../plugins/hydra/invite.ts";

machineConnectorCases("Hydra over Iroh", async () => ({
	connector: connector(directory),
	machine: "fixture" as MachineId,
}));

it("uses the execution account's home and login shell through Hydra", { timeout: 8000 }, async (t) => {
	const home = process.env.HYDRA_FIXTURE_HOME;
	const shell = process.env.HYDRA_FIXTURE_SHELL;
	assert.ok(home && shell);
	const session = await connector(directory).connect("fixture" as MachineId, ctx);
	t.after(() => session.close());
	const { host } = session;
	assert.equal(host.home, home);
	const output: string[] = [];
	const command = await host.env.exec(
		["sh", "-c", 'printf "%s\\n" "$HOME" "$SHELL" "$PWD"'],
		{ cwd: host.home, onOutput: (text) => void output.push(text) },
		ctx,
	);
	assert.ok(command.ok);
	assert.equal(command.value.exitCode, 0);
	assert.equal(output.join(""), `${home}\n${shell}\n${home}\n`);

	assert.ok(host.terminals);
	const scope = "hydra-fixture-login";
	let text = "";
	const terminal = await host.terminals.open({
		cwd: host.home,
		cols: 80,
		rows: 24,
		keep: { scope },
		onData: (bytes) => {
			text += Buffer.from(bytes).toString();
		},
	});
	const id = terminal.kept;
	assert.ok(id);
	try {
		// No explicit argv: exercise pi-env's default login shell. The marker cannot
		// be matched by the terminal echoing the command itself.
		terminal.write(
			'if test -n "$BASH_VERSION" && shopt -q login_shell && test "$PWD" = "$HOME"; then printf "HYDRA_%s\\n" "LOGIN_OK"; exit 0; fi; exit 1\r',
		);
		assert.equal(await terminal.exited, 0, text);
		assert.match(text, /HYDRA_LOGIN_OK\r?\n/);
	} finally {
		await host.terminals.close(scope, id);
	}
});

it("reattaches a kept terminal after closing its pi-env channel", { timeout: 10000 }, async (t) => {
	const open = () => connector(directory).connect("fixture" as MachineId, ctx);
	const first = await open();
	t.after(() => first.close());
	const scope = "hydra-fixture";
	const output = Promise.withResolvers<void>();
	assert.ok(first.host.terminals);
	const terminal = await first.host.terminals.open({
		cwd: first.host.home,
		cols: 80,
		rows: 24,
		argv: ["sh", "-c", "echo ready; sleep 20"],
		keep: { scope },
		onData: () => output.resolve(),
	});
	terminal.exited.catch(() => {});
	const id = terminal.kept;
	assert.ok(id);
	await output.promise;
	first.close();
	await delay(600);
	const next = await open();
	t.after(() => next.close());
	const terminals = next.host.terminals;
	assert.ok(terminals);
	const replay = Promise.withResolvers<void>();
	let text = "";
	const attached = await terminals.attach({
		scope,
		id,
		onData: (bytes) => {
			text += Buffer.from(bytes).toString();
			if (text.includes("ready")) replay.resolve();
		},
	});
	attached.exited.catch(() => {});
	try {
		await replay.promise;
	} finally {
		await terminals.close(scope, id);
	}
});
