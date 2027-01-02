import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { outboundLifetime, untilAborted } from "../../shared/outbound-http/lifetime.server.ts";
import { type GuestAccountPin, pinnedGuestCommand } from "./qga-account.server.ts";
import { QGA_CANCEL_UNCONFIRMED, QGA_COMMAND_TIMEOUT } from "./qga-limits.ts";
import { decodeQgaFrame, type qgaTransport } from "./qga-transport.server.ts";

type Transport = ReturnType<typeof qgaTransport>;
const MAX_STDOUT = 384 * 1024;
const MAX_STDERR = 48 * 1024;
const invalid = () => new Error("The supervised guest command did not return a verified result.");

// The unprivileged wrapper and cancellation command agree on a private directory. A tombstone
// can precede the marker, and the marker pins the Linux session leader rather than a QGA PID.
const RUN_DIRECTORY = `set -eu
umask 077
run_id=$1
uid=$(id -u)
[ "$uid" != 0 ]
root=/tmp/pi-proxmox-run.$run_id
mkdir -m 700 -- "$root" 2>/dev/null || true
[ -d "$root" ] && [ ! -L "$root" ] && [ "$(stat -c '%u:%a' -- "$root")" = "$uid:700" ]
read_stat() {
  data=$(cat -- "/proc/$1/stat") || return 1
  set -f
  set -- \${data##*) }
  [ "$#" -ge 20 ] || return 1
  state=$1
  pgid=$3
  session=$4
  shift 19
  start=$1
}
`;

const SUPERVISOR = `${RUN_DIRECTORY}
leader=$$
limit=$2
trap 'interrupted=1' TERM HUP INT
interrupted=0
[ ! -e "$root/cancelled" ] && [ ! -e "$root/marker" ] || exit 125
read_stat "$leader"
[ "$pgid" = "$leader" ] && [ "$session" = "$leader" ]
marker=$(mktemp -- "$root/.marker.XXXXXX")
printf '%s %s %s %s\\n' "$run_id" "$leader" "$start" "$uid" > "$marker"
ln -- "$marker" "$root/marker"
rm -- "$marker"
[ ! -e "$root/cancelled" ] || exit 125
base64 -d > "$root/command"
[ ! -e "$root/cancelled" ] && [ "$interrupted" = 0 ] || exit 125
mkfifo -m 600 -- "$root/stdout.pipe" "$root/stderr.pipe"
head -c ${MAX_STDOUT + 1} < "$root/stdout.pipe" > "$root/stdout" & output=$!
head -c ${MAX_STDERR + 1} < "$root/stderr.pipe" > "$root/stderr" & errors=$!
(
  trap '' TERM HUP INT
  timer=
  trap 'if [ -n "$timer" ]; then kill -KILL "$timer" 2>/dev/null || true; wait "$timer" || true; fi; exit 0' USR1
  sleep "$limit" & timer=$!
  : > "$root/watchdog"
  wait "$timer" || exit 0
  /bin/kill -TERM -- "-$leader" 2>/dev/null || exit 0
  sleep 1
  /bin/kill -KILL -- "-$leader" 2>/dev/null || true
) </dev/null >/dev/null 2>&1 & watchdog=$!
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  [ ! -e "$root/watchdog" ] || break
  sleep .02
done
if [ ! -e "$root/watchdog" ] || [ -e "$root/cancelled" ] || [ "$interrupted" != 0 ]; then exit 125; fi
/bin/sh "$root/command" > "$root/stdout.pipe" 2> "$root/stderr.pipe" & child=$!
status=0
wait "$child" || status=$?
# Keep the marker's leader alive until the verified group cancellation or watchdog completes.
if [ "$interrupted" != 0 ]; then sleep 3; exit 125; fi
wait "$output"
wait "$errors"
if [ "$interrupted" != 0 ]; then sleep 3; exit 125; fi
kill -USR1 "$watchdog" 2>/dev/null || true
wait "$watchdog" || true
if [ "$(wc -c < "$root/stdout")" -gt ${MAX_STDOUT} ] || [ "$(wc -c < "$root/stderr")" -gt ${MAX_STDERR} ]; then
  rm -rf -- "$root"
  exit 126
fi
printf 'pi-qga:%s:%s\\n' "$run_id" "$status"
base64 -w0 -- "$root/stdout"
printf '\\n'
base64 -w0 -- "$root/stderr"
printf '\\n'
rm -rf -- "$root"`;

const CANCEL = `${RUN_DIRECTORY}
# The supervisor has not necessarily started. Nothing else can recover or reuse a run ID.
: > "$root/cancelled"
if [ ! -f "$root/marker" ]; then printf 'pending\\n'; exit 0; fi
[ ! -L "$root/marker" ]
IFS=' ' read -r mark pid saved_start owner < "$root/marker"
case "$pid:$saved_start" in *[!0-9:]*|:*|*:) exit 125;; esac
[ "$mark" = "$run_id" ] && [ "$owner" = "$uid" ] && [ "$pid" -gt 1 ]
exact_group() {
  [ "$(stat -c %u -- "/proc/$pid" 2>/dev/null)" = "$uid" ] || return 1
  read_stat "$pid" 2>/dev/null || return 1
  [ "$state" != Z ] && [ "$pgid" = "$pid" ] && [ "$session" = "$pid" ] && [ "$start" = "$saved_start" ] || return 1
  tr '\\000' '\\n' 2>/dev/null < "/proc/$pid/cmdline" | grep -Fxq -- "$run_id"
}
group_gone() {
  listing=$(ps -eo pgid=,stat=) || return 1
  printf '%s\\n' "$listing" | awk -v id="$pid" '$1 == id && $2 !~ /^Z/ { alive=1 } END { exit alive ? 1 : 0 }'
}
if ! exact_group; then
  if group_gone; then printf 'gone\\n'; exit 0; fi
  exit 125
fi
/bin/kill -TERM -- "-$pid" || exit 125
sleep 1
if exact_group; then /bin/kill -KILL -- "-$pid" || exit 125; fi
for attempt in 1 2 3 4 5; do
  if group_gone; then
    rm -rf -- "$root"
    printf 'stopped\\n'
    exit 0
  fi
  sleep .2
done
exit 125`;

const MARK = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** Fixed, unprivileged commands; exported here so the process-group tests can exercise the same Linux program. */
export function guestRunCommands(runId: string, seconds: number) {
	if (!MARK.test(runId) || !Number.isInteger(seconds) || seconds < 1 || seconds > 120) throw invalid();
	return {
		start: {
			program: 'exec setsid --wait /bin/sh -c "$1" pi-proxmox-run "$2" "$3"',
			args: [SUPERVISOR, runId, String(seconds)],
		},
		cancel: { program: CANCEL, args: [runId] },
	};
}

async function exit(transport: Transport, pid: number, signal: AbortSignal) {
	while (true) {
		signal.throwIfAborted();
		const state = await transport.status(pid, signal);
		if (state.exited) return state;
		await delay(200, undefined, { signal });
	}
}

export function parseGuestRun(output: string, runId: string) {
	const parts = output.split("\n");
	const match = /^pi-qga:([a-f0-9-]+):([0-9]{1,3})$/.exec(parts[0] ?? "");
	if (parts.length !== 4 || parts[3] !== "" || match?.[1] !== runId || Number(match[2]) > 255) throw invalid();
	return {
		exitCode: Number(match[2]),
		stdout: decodeQgaFrame(parts[1]!, MAX_STDOUT),
		stderr: decodeQgaFrame(parts[2]!, MAX_STDERR),
	};
}

/** A cancelled caller still needs an independently admitted cleanup call on the same saved source. */
export async function supervisedGuestRun({
	transport,
	pin,
	script,
	seconds,
	signal,
	cancel,
	started,
}: {
	readonly transport: Transport;
	readonly pin: GuestAccountPin;
	readonly script: string;
	readonly seconds: number;
	readonly signal: AbortSignal;
	readonly cancel: (runId: string, signal: AbortSignal) => Promise<"pending" | "stopped" | "gone">;
	readonly started?: () => void;
}) {
	const runId = randomUUID();
	const command = guestRunCommands(runId, seconds).start;
	const budget = outboundLifetime(signal, { ms: (seconds + 8) * 1_000, message: QGA_COMMAND_TIMEOUT });
	let sent = false;
	let finished = false;
	try {
		const pid = await transport.start(
			pinnedGuestCommand(pin, command.program, command.args),
			Buffer.from(script).toString("base64"),
			budget.signal,
			() => {
				sent = true;
			},
		);
		started?.();
		const result = await exit(transport, pid, budget.signal);
		budget.check();
		finished = true;
		if (result.exitCode !== 0 || result.stderr !== "") throw invalid();
		return parseGuestRun(result.stdout, runId);
	} catch (error) {
		if (sent && !finished) {
			const cleanup = outboundLifetime(undefined, { ms: 8_000, message: "Guest cancellation took too long." });
			try {
				const result = await untilAborted(cleanup.signal, () => cancel(runId, cleanup.signal));
				cleanup.check();
				if (result === "pending") throw invalid();
			} catch {
				throw new Error(QGA_CANCEL_UNCONFIRMED);
			} finally {
				cleanup.close();
			}
		}
		budget.signal.throwIfAborted();
		throw error;
	} finally {
		budget.close();
	}
}

export async function cancelGuestRun(transport: Transport, pin: GuestAccountPin, runId: string, signal: AbortSignal) {
	const command = guestRunCommands(runId, 1).cancel;
	const request = outboundLifetime(signal, {
		ms: 8_000,
		message: "Guest process cancellation could not be verified.",
	});
	try {
		const pid = await transport.start(
			pinnedGuestCommand(pin, command.program, command.args),
			"",
			request.signal,
			() => {},
		);
		const result = await exit(transport, pid, request.signal);
		request.check();
		if (result.exitCode !== 0 || result.stderr !== "") throw invalid();
		switch (result.stdout) {
			case "pending\n":
				return "pending";
			case "stopped\n":
				return "stopped";
			case "gone\n":
				return "gone";
			default:
				throw invalid();
		}
	} finally {
		request.close();
	}
}
