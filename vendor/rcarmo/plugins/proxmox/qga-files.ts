import { QGA_READ_CHUNK, QGA_WRITE_CHUNK } from "./qga-limits.ts";

const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalid = () => new Error("Invalid bounded guest file operation.");

/** A literal POSIX argument. It is only interpreted by the pinned, non-root guest shell. */
export function guestShellArg(value: string) {
	if (value.includes("\0") || Buffer.byteLength(value) > 65_536) throw invalid();
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function filePath(path: string) {
	if (!path.startsWith("/") || Buffer.byteLength(path) > 4096) throw invalid();
	return guestShellArg(path);
}

function inspectDir(path: string) {
	return `root=${path}
uid=$(id -u)
[ "$uid" != 0 ]
[ -d "$root" ] && [ ! -L "$root" ] && [ "$(stat -c '%u:%a' -- "$root")" = "$uid:700" ] || exit 73
`;
}

function readRoot(lease: string) {
	if (!runId.test(lease)) throw invalid();
	return guestShellArg(`/tmp/pi-proxmox-reader.${lease}`);
}

// dd opens the file with O_NOFOLLOW (when requested), then waits at its output FIFO. GNU dd
// uses fd 0; uutils may use another descriptor. Match the opened inode before publishing the lease.
export function holdGuestFile(path: string, lease: string, noFollow: boolean) {
	const root = readRoot(lease);
	return `set -eu
export LC_ALL=C
umask 077
file=${filePath(path)}
[ -f "$file" ] || exit 74
${noFollow ? '[ ! -L "$file" ] || exit 74' : ""}
inode=$(stat -Lc '%d:%i' -- "$file") || exit 74
mkdir -m 700 -- ${root}
${inspectDir(root)}child=
cleanup() {
  if [ -n "$child" ]; then kill "$child" 2>/dev/null || true; wait "$child" 2>/dev/null || true; fi
  rm -rf -- "$root"
}
trap cleanup EXIT
trap 'exit 125' TERM HUP INT
mkfifo -m 600 -- "$root/hold"
dd if="$file" of="$root/hold" iflag=${noFollow ? "nofollow,nonblock" : "nonblock"} status=none </dev/null & child=$!
descriptor=
for attempt in $(seq 1 50); do
  for fd in "/proc/$child/fd/"[0-9]*; do
    candidate=\${fd##*/}
    case "$candidate" in 1|2) continue ;; esac
    [ -f "$fd" ] && [ "$(stat -Lc '%d:%i' -- "$fd" 2>/dev/null)" = "$inode" ] || continue
    descriptor=$candidate
    break
  done
  [ -z "$descriptor" ] || break
  kill -0 "$child" 2>/dev/null || exit 74
  sleep .02
done
[ -n "$descriptor" ] || exit 74
state=$(cat -- "/proc/$child/stat")
set -f
set -- \${state##*) }
[ "$#" -ge 20 ] || exit 74
shift 19
printf '%s %s %s %s\\n' "$child" "$1" "$descriptor" "$inode" > "$root/.marker"
mv -T -- "$root/.marker" "$root/marker"
wait "$child"`;
}

function pinnedFile(lease: string) {
	return `set -eu
export LC_ALL=C
${inspectDir(readRoot(lease))}[ -f "$root/marker" ] && [ ! -L "$root/marker" ] || exit 74
IFS=' ' read -r pid started descriptor inode extra < "$root/marker"
[ -z "$extra" ] || exit 74
for number in "$pid" "$started" "$descriptor"; do
  case "$number" in ''|*[!0-9]*) exit 74 ;; esac
done
case "$descriptor" in 1|2) exit 74 ;; esac
case "$inode" in *[!0-9:]*|:*|*:) exit 74 ;; esac
[ "$pid" -gt 1 ] || exit 74
fd=/proc/$pid/fd/$descriptor
verify() {
  [ "$(stat -c %u -- "/proc/$pid" 2>/dev/null)" = "$uid" ] || return 1
  state=$(cat -- "/proc/$pid/stat" 2>/dev/null) || return 1
  set -f
  set -- \${state##*) }
  [ "$#" -ge 20 ] || return 1
  shift 19
  [ "$1" = "$started" ] && [ -f "$fd" ] && [ "$(stat -Lc '%d:%i' -- "$fd" 2>/dev/null)" = "$inode" ]
}
verify || exit 74
`;
}

export function guestFileInfo(lease: string) {
	return `${pinnedFile(lease)}stat -Lc '%s:%Y' -- "$fd"
verify || exit 74`;
}

export function readGuestFileRange(lease: string, offset: number, length: number) {
	if (
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		!Number.isInteger(length) ||
		length < 1 ||
		length > QGA_READ_CHUNK
	)
		throw invalid();
	return `${pinnedFile(lease)}dd if="$fd" iflag=skip_bytes,count_bytes skip=${offset} count=${length} status=none
verify || exit 74`;
}

export function prepareGuestWrite(path: string) {
	return `set -eu
file=${filePath(path)}
[ ! -d "$file" ] || exit 72
if [ -e "$file" ] && [ ! -f "$file" ]; then exit 75; fi
parent=$(dirname -- "$file")
ancestor=$parent
while [ ! -d "$ancestor" ]; do
  [ ! -e "$ancestor" ] && [ ! -L "$ancestor" ] || exit 71
  ancestor=$(dirname -- "$ancestor")
done
mkdir -p -- "$parent" || exit 73`;
}

export function appendGuestFile(path: string, bytes: Uint8Array) {
	if (bytes.byteLength > QGA_WRITE_CHUNK) throw invalid();
	const data = guestShellArg(Buffer.from(bytes).toString("base64"));
	return `set -eu
file=${filePath(path)}
[ ! -d "$file" ] || exit 72
[ ! -L "$file" ] || exit 73
if [ -e "$file" ] && [ ! -f "$file" ]; then exit 75; fi
printf '%s' ${data} | base64 -d | dd of="$file" oflag=append,nofollow,nonblock conv=notrunc status=none || exit 73`;
}

function stage(path: string, id: string) {
	if (!runId.test(id)) throw invalid();
	return `file=${filePath(path)}
parent=$(dirname -- "$file")
root=$parent/.pi-proxmox-upload.${id}
`;
}

export function stageGuestWrite(path: string, id: string) {
	return `${prepareGuestWrite(path)}
umask 077
${stage(path, id)}mkdir -m 700 -- "$root"
( set -C; : > "$root/data" )`;
}

export function appendGuestWrite(path: string, id: string, offset: number, bytes: Uint8Array) {
	if (
		!Number.isSafeInteger(offset + bytes.byteLength) ||
		!Number.isSafeInteger(offset) ||
		offset < 0 ||
		bytes.byteLength === 0 ||
		bytes.byteLength > QGA_WRITE_CHUNK
	)
		throw invalid();
	const data = guestShellArg(Buffer.from(bytes).toString("base64"));
	return `set -eu
${stage(path, id)}${inspectDir('"$root"')}[ -f "$root/data" ] && [ ! -L "$root/data" ] || exit 73
[ "$(stat -c '%u:%h:%s' -- "$root/data")" = "$uid:1:${offset}" ] || exit 73
printf '%s' ${data} | base64 -d >> "$root/data"
[ "$(stat -c %s -- "$root/data")" = ${offset + bytes.byteLength} ] || exit 73`;
}

export function commitGuestWrite(path: string, id: string, length: number) {
	if (!Number.isSafeInteger(length) || length < 0) throw invalid();
	return `set -eu
${stage(path, id)}${inspectDir('"$root"')}[ -f "$root/data" ] && [ ! -L "$root/data" ] || exit 73
[ "$(stat -c '%u:%h:%s' -- "$root/data")" = "$uid:1:${length}" ] || exit 73
[ ! -d "$file" ] || exit 72
[ ! -L "$file" ] || exit 73
if [ -e "$file" ] && [ ! -f "$file" ]; then exit 75; fi
sync -- "$root/data"
mv -fT -- "$root/data" "$file"
rmdir -- "$root"`;
}

export function discardGuestWrite(path: string, id: string) {
	return `set -eu
${stage(path, id)}[ -e "$root" ] || exit 0
${inspectDir('"$root"')}rm -f -- "$root/data"
rmdir -- "$root"`;
}
