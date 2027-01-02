import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { outboundLifetime } from "../../shared/outbound-http/lifetime.server.ts";
import type { qgaTransport } from "./qga-transport.server.ts";

type Transport = ReturnType<typeof qgaTransport>;
const SWITCHERS = ["runuser", "sudo", "su"] as const;
type Switcher = (typeof SWITCHERS)[number];
export type GuestAccountPin = {
	readonly account: string;
	readonly uid: number;
	readonly gid: number;
	readonly boot: string;
	readonly home: string;
	readonly switcher: Switcher;
};

const invalidAccount = () => new Error("The approved Linux guest account could not be verified.");
const accountName = /^[a-z_][a-z0-9_-]{0,30}$/;
const bootId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

// Fixed argv only. A guest command or pathname never enters the privileged command line.
// Each invocation uses only the requested switcher, including for pinned work and cleanup.
const SWITCH_ACCOUNT = `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
account=$1
method=$2
program=$3
shift 3
case "$method" in
  runuser)
    exe=/usr/sbin/runuser
    if [ ! -x "$exe" ]; then exe=/sbin/runuser; fi
    exec "$exe" -u "$account" -- /bin/sh -c "$program" pi-proxmox "$method" "$account" "$@" ;;
  sudo) exec /usr/bin/sudo -n -H -u "$account" -- /bin/sh -c "$program" pi-proxmox "$method" "$account" "$@" ;;
  su) exec /bin/su -s /bin/sh -c 'exec "$@"' -- "$account" pi-proxmox /bin/sh -c "$program" pi-proxmox "$method" "$account" "$@" ;;
  *) exit 126 ;;
esac`;

// Check the actual execution identity after switching, including real IDs and effective IDs.
// A second method is never invoked after an uncertain QGA reply.
const READ_IDENTITY = `set -eu
export PATH=/usr/bin:/bin
umask 077
method=$1
account=$2
shift 2
uid=$(id -u)
gid=$(id -g)
[ "$uid" != 0 ] && [ "$gid" != 0 ]
[ "$(id -ru)" = "$uid" ] && [ "$(id -rg)" = "$gid" ] && [ "$(id -un)" = "$account" ]
case " $(id -G) " in *' 0 '*) exit 126;; esac
passwd=$(getent passwd "$account")
old=$IFS
IFS=:
set -f
read_home() { [ "$#" = 7 ] && [ "$1" = "$account" ] && [ "$3" = "$uid" ] && [ "$4" = "$gid" ] && printf '%s' "$6"; }
home=$(read_home $passwd)
IFS=$old
boot=$(cat /proc/sys/kernel/random/boot_id)
case "$home" in /*) [ -d "$home" ] && [ -w "$home" ];; *) exit 126;; esac
`;

const PROBE = `${READ_IDENTITY}
printf '%s\\n' "$1" "$method" "$account" "$uid" "$gid" "$boot" "$home"`;

const RUN_AS_PINNED = `${READ_IDENTITY}
[ "$uid" = "$1" ] && [ "$gid" = "$2" ] && [ "$boot" = "$3" ] && [ "$home" = "$4" ]
shift 4
cd -- "$home"
export HOME="$home" USER="$account" LOGNAME="$account"
program=$1
shift
exec /bin/sh -c "$program" pi-proxmox "$@"`;

function positiveId(value: string) {
	if (!/^[1-9][0-9]{0,9}$/.test(value)) throw invalidAccount();
	const id = Number(value);
	if (id > 2_147_483_647) throw invalidAccount();
	return id;
}

export function parseGuestAccount(proof: string, nonce: string, account: string): GuestAccountPin {
	// Bound work before splitting; the validated account proof fits in 4 KiB even with a UTF-8 home.
	if (Buffer.byteLength(proof) > 4_096) throw invalidAccount();
	const lines = proof.split("\n");
	const [echo, method, proved, realUid, realGid, boot, home] = lines;
	if (
		lines.length !== 8 ||
		lines[7] !== "" ||
		echo !== nonce ||
		proved !== account ||
		!accountName.test(account) ||
		(method !== "sudo" && method !== "runuser" && method !== "su") ||
		!boot ||
		!bootId.test(boot) ||
		!home ||
		home.length > 1024 ||
		home === "/" ||
		!home.startsWith("/") ||
		/[\p{Cc}]/u.test(home) ||
		!realUid ||
		!realGid
	)
		throw invalidAccount();
	return { account, uid: positiveId(realUid), gid: positiveId(realGid), boot, home, switcher: method };
}

export async function inspectGuestAccount(transport: Transport, account: string, signal: AbortSignal) {
	if (!accountName.test(account) || account === "root") throw invalidAccount();
	const request = outboundLifetime(signal, { ms: 12_000, message: "Guest account verification took too long." });
	try {
		for (const method of SWITCHERS) {
			const nonce = randomUUID();
			request.check();
			const pid = await transport.start(
				["/bin/sh", "-c", SWITCH_ACCOUNT, "pi-proxmox", account, method, PROBE, nonce],
				"",
				request.signal,
				() => {},
			);
			while (true) {
				request.check();
				const checked = await transport.status(pid, request.signal);
				request.check();
				if (checked.exited) {
					// Only a completed probe can authorize trying another switcher; an uncertain reply fails closed.
					if (checked.exitCode === null || checked.signal !== null) throw invalidAccount();
					if (checked.exitCode !== 0 || checked.stderr !== "") break;
					const proof = parseGuestAccount(checked.stdout, nonce, account);
					if (proof.switcher !== method) throw invalidAccount();
					return proof;
				}
				await delay(200, undefined, { signal: request.signal });
			}
		}
		throw invalidAccount();
	} finally {
		request.close();
	}
}

/** Fixed guest-side program with validated identity; caller payload is always passed on stdin separately. */
export function pinnedGuestCommand(pin: GuestAccountPin, program: string, fixedArguments: readonly string[]) {
	return [
		"/bin/sh",
		"-c",
		SWITCH_ACCOUNT,
		"pi-proxmox",
		pin.account,
		pin.switcher,
		RUN_AS_PINNED,
		String(pin.uid),
		String(pin.gid),
		pin.boot,
		pin.home,
		program,
		...fixedArguments,
	];
}
