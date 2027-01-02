import assert from "node:assert/strict";
import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { inspectGuestAccount, parseGuestAccount, pinnedGuestCommand } from "../qga-account.server.ts";
import { cancelGuestRun } from "../qga-supervisor.server.ts";

const boot = "12345678-9abc-4def-8123-456789abcdef";
const prove = (
	nonce: string,
	method = "runuser",
	user = "fixture",
	uid = "1001",
	gid = "1002",
	home = "/home/fixture",
) => `${nonce}\n${method}\n${user}\n${uid}\n${gid}\n${boot}\n${home}\n`;

it("binds nonce, non-root Linux UID/GID, account, boot identity, home and switcher", () => {
	const proof = parseGuestAccount(prove("expected"), "expected", "fixture");
	assert.deepEqual(proof, {
		account: "fixture",
		uid: 1001,
		gid: 1002,
		boot,
		home: "/home/fixture",
		switcher: "runuser",
	});
	for (const unsafe of [
		prove("other"),
		prove("expected", "none"),
		prove("expected", "runuser", "other"),
		prove("expected", "runuser", "fixture", "0"),
		prove("expected", "runuser", "fixture", "1001", "0"),
		prove("expected", "runuser", "fixture", "1e4"),
		prove("expected", "runuser", "fixture", "1001", "1002", "/"),
		prove("expected").replace(boot, "unknown"),
		prove("expected").replace("/home/fixture", "/home/fi\x00xture"),
	])
		assert.throws(() => parseGuestAccount(unsafe, "expected", "fixture"), /approved Linux guest account/);
	const argv = pinnedGuestCommand(proof, "fixed program", ["literal argument"]);
	assert.deepEqual(argv.slice(4, 6), ["fixture", "runuser"]);
	assert.deepEqual(argv.slice(7), ["1001", "1002", boot, "/home/fixture", "fixed program", "literal argument"]);
	assert.match(argv[6]!, /id -ru/);
	assert.match(argv[6]!, /id -rg/);
	assert.match(argv[6]!, /\[ "\$boot" = "\$3" \]/);
});

it("never probes an unsafe account and does not fall back after an uncertain or invalid QGA result", async () => {
	const signal = new AbortController().signal;
	const attempts: string[] = [];
	let nonce = "";
	let method = "";
	let outcome: "uncertain" | "mismatch" | "oversize" | "valid" = "uncertain";
	const transport = {
		start: async (argv: readonly string[], input: string) => {
			assert.equal(input, "");
			assert.equal(argv[4], "fixture");
			method = argv[5]!;
			attempts.push(method);
			nonce = argv.at(-1)!;
			return 123;
		},
		status: async (pid: number) => {
			assert.equal(pid, 123);
			if (outcome === "uncertain") throw new Error("fixture outcome missing");
			const stdout =
				outcome === "oversize" ? "x".repeat(4_097) : prove(nonce, outcome === "mismatch" ? "sudo" : method);
			return { exited: true as const, exitCode: 0, signal: null, stdout, stderr: "" };
		},
	};
	for (const unsafe of ["root", "0", "../../guest", "fixture;root", "-u"])
		await assert.rejects(inspectGuestAccount(transport, unsafe, signal), /approved Linux guest account/);
	assert.equal(attempts.length, 0);
	await assert.rejects(inspectGuestAccount(transport, "fixture", signal), /fixture outcome missing/);
	outcome = "mismatch";
	await assert.rejects(inspectGuestAccount(transport, "fixture", signal), /approved Linux guest account/);
	outcome = "oversize";
	await assert.rejects(inspectGuestAccount(transport, "fixture", signal), /approved Linux guest account/);
	outcome = "valid";
	assert.equal((await inspectGuestAccount(transport, "fixture", signal)).boot, boot);
	assert.deepEqual(attempts, Array(4).fill("runuser"));
});

it(
	"prefers a quiet runuser for work and cancellation and never pins sudo that exits successfully with a warning",
	{ skip: process.platform !== "linux" },
	async (t) => {
		const root = await mkdtemp(join(tmpdir(), "qga-account-fixture-"));
		t.after(() => rm(root, { recursive: true, force: true }));
		const sudo = join(root, "sudo");
		const primary = join(root, "usr", "runuser");
		const secondary = join(root, "runuser");
		const su = join(root, "su");
		await mkdir(join(root, "usr"));
		const refusal = "#!/bin/sh\nprintf '%s\\n' 'fixture switcher denied' >&2\nexit 1\n";
		const accept = `#!/bin/sh
previous=
for arg; do previous=$last; last=$arg; done
case "$previous" in
  *exact_group*) printf 'stopped\\n'; exit 0 ;;
esac
printf '%s\\n' "$last" "\${0##*/}" fixture 1001 1002 ${boot} /home/fixture
`;
		const warning = `printf '%s\\n' 'fixture sudo hostname warning' >&2\n`;
		await writeFile(sudo, accept.replace("#!/bin/sh\n", `#!/bin/sh\n${warning}`), { mode: 0o700 });
		await writeFile(secondary, accept, { mode: 0o700 });
		await writeFile(su, accept, { mode: 0o700 });
		const commands: Record<string, string> = {
			"/usr/sbin/runuser": primary,
			"/sbin/runuser": secondary,
			"/usr/bin/sudo": sudo,
			"/bin/su": su,
		};
		const paths = (wrapper: string) =>
			wrapper.replace(/\/usr\/sbin\/runuser|\/sbin\/runuser|\/usr\/bin\/sudo|\/bin\/su/g, (name) => commands[name]!);
		const signal = AbortSignal.timeout(5_000);
		const attempts: string[] = [];
		let result: SpawnSyncReturns<string>;
		const transport = {
			start: async (argv: readonly string[]) => {
				assert.equal(argv[0], "/bin/sh");
				attempts.push(argv[5]!);
				result = spawnSync(argv[0], [argv[1]!, paths(argv[2]!), ...argv.slice(3)], {
					encoding: "utf8",
					timeout: 1_000,
				});
				return 123;
			},
			status: async () => ({
				exited: true as const,
				exitCode: result.status,
				signal: null,
				stdout: result.stdout,
				stderr: result.stderr,
			}),
		};
		const pin = await inspectGuestAccount(transport, "fixture", signal);
		assert.equal(pin.switcher, "runuser", "a valid /sbin/runuser wins over sudo");
		assert.deepEqual(attempts, ["runuser"]);
		const id = "33ba3970-15ab-41a3-88af-c086893f05d0";
		assert.equal(await cancelGuestRun(transport, pin, id, signal), "stopped");
		assert.deepEqual(attempts, ["runuser", "runuser"]);
		await writeFile(primary, refusal, { mode: 0o700 });
		assert.equal((await inspectGuestAccount(transport, "fixture", signal)).switcher, "su");
		assert.deepEqual(
			attempts.slice(2),
			["runuser", "sudo", "su"],
			"sudo stdout alone is not proof if stderr is nonempty",
		);
		await assert.rejects(cancelGuestRun(transport, pin, id, signal), /did not return a verified result/);
		assert.deepEqual(
			attempts.slice(5),
			["runuser"],
			"the original pin never tries another switcher during cancellation",
		);
	},
);
