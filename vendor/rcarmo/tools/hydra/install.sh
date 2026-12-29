#!/bin/sh
# Run from the verified bundle. Pairing reads one record from stdin, never argv.
set +x
set -eu
umask 077
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL

root_uid=0
bindir=/usr/local/lib
unitdir=/etc/systemd/system
vardir=/var/lib
rundir=/run
selinux_enforce=/sys/fs/selinux/enforce
bin=$bindir/pi-hydra
linkhome=$vardir/pi-hydra-link
workhome=$vardir/pi-hydra
socket=$rundir/pi-hydra-env.sock
link=pi-hydra.service
env_socket=pi-hydra-env.socket
env_service=pi-hydra-env@.service
unit_names="$link $env_socket $env_service"
release_files="pi-roam-hydra pi-env run-env $unit_names"
boot_link=$unitdir/multi-user.target.wants/$link
boot_socket=$unitdir/sockets.target.wants/$env_socket
rebind_gate=$unitdir/.pi-hydra-rebind-closed
rebind_condition='ConditionPathExists=!/etc/systemd/system/.pi-hydra-rebind-closed'
account_comment='Pi Roam Hydra service'

fail() { printf 'Hydra: %s\n' "$*" >&2; exit 1; }
exists() { [ -e "$1" ] || [ -L "$1" ]; }
hex() { [ "${#1}" -eq "$2" ] && case $1 in *[!0-9a-f]*) false;; *) true;; esac; }
private_file() {
    [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c '%u %a %h' -- "$1")" = "$root_uid 600 1" ]
}
root_dir() {
    [ ! -L "$1" ] && [ -d "$1" ] || return 1
    rd=$(stat -c '%u %a' -- "$1") || return 1
    case $rd in
        "$root_uid "[0-7][0145][0145]) return 0;;
        "$root_uid 1"[0-7][0-7][0-7]) [ "${2:-}" = sticky ];;
        *) return 1;;
    esac
}
trusted_path() (
    tp=$1
    while [ "$tp" != / ]; do
        root_dir "$tp" "${2:-}" || return 1
        tp=${tp%/*}; tp=${tp:-/}
    done
    root_dir /
)
# Fedora Atomic-style hosts put /usr/local in the writable /var tree.
# Allow that one root-owned link, not an arbitrary redirect or symlink chain.
verified_bindir() (
    if trusted_path "$bindir"; then printf '%s\n' "$bindir"; return 0; fi
    case $bindir in */usr/local/lib) :;; *) return 1;; esac
    local_alias=${bindir%/lib}
    mutable_local=/var/usrlocal
    trusted_path "${local_alias%/local}" && [ -L "$local_alias" ] &&
        [ "$(stat -c %u -- "$local_alias")" = "$root_uid" ] || return 1
    # Keep a sentinel so command substitution cannot strip bytes from the link target.
    alias_target=$(readlink -n -- "$local_alias" && printf .) || return 1
    case $alias_target in "$mutable_local".|../var/usrlocal.) :;; *) return 1;; esac
    trusted_path "$mutable_local/lib" && [ "$(readlink -e -- "$bindir")" = "$mutable_local/lib" ] || return 1
    printf '%s\n' "$mutable_local/lib"
)
exact_link() { [ -L "$1" ] && [ "$(readlink -- "$1")" = "$2" ]; }
owned_link() { ! exists "$1" || { [ "$managed" = yes ] && exact_link "$1" "$2"; }; }

account_name() {
    case $1 in ''|[!a-z_]*|*[!a-z0-9_-]*) return 1;; esac
    [ "${#1}" -le 32 ]
}
selected=
rebind_user=
case $#:${1:-} in
    0:) action=pair;;
    3:rebind)
        [ "$2" = --user ] && account_name "$3" || fail 'Specify rebind --user with an existing local non-root account.'
        case $3 in root|pi-hydra|pi-hydra-link) fail 'Select an existing non-root account other than the Hydra service accounts.';; esac
        rebind_user=$3; action=rebind;;
    2:--user)
        account_name "$2" || fail 'Invalid execution account name.'
        case $2 in
            root|pi-hydra-link) fail 'Select an existing non-root account other than pi-hydra-link.';;
            pi-hydra) fail 'Omit --user to use the managed pi-hydra account.';;
        esac
        selected=$2; action=pair;;
    1:upgrade|1:rollback|1:uninstall) action=$1;;
    1:--help) printf '%s\n' 'Usage: sh install.sh [--user NAME] < pairing-record | sh install.sh upgrade|rollback|uninstall | sh install.sh rebind --user NAME'; exit 0;;
    *) fail 'Pair with no arguments or --user NAME, or specify upgrade, rollback, uninstall or rebind --user NAME.';;
esac
for cmd in awk cat chmod cmp env flock getent id install ln mkdir mktemp mv od readlink rm runuser sha256sum sleep stat sync systemctl systemd-analyze timeout uname; do
    command -v "$cmd" >/dev/null || fail "Required command not found: $cmd"
done
case $(uname -s):$(uname -m) in
    Linux:x86_64) machine=62;;
    Linux:aarch64|Linux:arm64) machine=183;;
    *) fail 'Requires 64-bit x86 or ARM Linux.';;
esac
[ "$(id -u)" = "$root_uid" ] || fail 'Run as root.'
[ -d "$rundir/systemd/system" ] || fail 'Requires a running systemd system manager.'
version=$(systemctl show --property=Version --value) || fail 'Cannot reach the systemd system manager.'
version=${version%%[!0-9]*}
[ "${version:-0}" -ge 250 ] || fail 'Requires systemd 250 or later.'
canonical_bindir=$(verified_bindir) || fail "Unsafe or missing system directory: $bindir"
canonical_bin=$canonical_bindir/pi-hydra
for dir in "$vardir" "$unitdir" "$rundir"; do
    trusted_path "$dir" || fail "Unsafe or missing system directory: $dir"
done
# Serialise installers on an existing, trusted directory inode. No lock file or
# other host mutation is needed to preflight. The fd is released on process exit.
exec 9<"$unitdir"
flock -n 9 || fail 'Another Hydra maintenance process is running.'

read_pairing_record() {
    if [ ! -t 0 ]; then IFS= read -r record; return; fi
    terminal=$(stty -g) || fail 'Cannot read terminal settings; use private stdin instead.'
    trap 'stty "$terminal"' EXIT
    trap 'exit 1' HUP INT TERM
    stty -echo || fail 'Cannot disable terminal echo; use private stdin instead.'
    printf '%s\n' 'Enter pairing record:' >&2
    complete=no
    if IFS= read -r record; then complete=yes; fi
    stty "$terminal" || fail 'Cannot restore terminal settings.'
    trap - EXIT HUP INT TERM
    printf '\n' >&2
    [ "$complete" = yes ]
}
if [ "$action" = pair ]; then
    read_pairing_record || fail 'Provide one complete pairing record on stdin.'
    saved_ifs=$IFS; IFS=' '; set -f; set -- $record; set +f; IFS=$saved_ifs
    [ "$#" = 4 ] && [ "$record" = "$1 $2 $3 $4" ] && hex "$1" 64 && hex "$3" 32 && hex "$4" 64 || fail 'Invalid pairing record.'
    printf '%s\n' "$2" | awk '
        function port(p) { return p ~ /^[0-9]+$/ && length(p) <= 5 && p > 0 && p <= 65535 }
        function ipv4(h, parts, n, i) {
            n = split(h, parts, ".")
            if (n != 4) return 0
            for (i = 1; i <= 4; i++)
                if (parts[i] !~ /^(0|[1-9][0-9]*)$/ || length(parts[i]) > 3 || parts[i] > 255) return 0
            return 1
        }
        function hostname(h, labels, n, i) {
            if (length(h) > 253) return 0
            n = split(h, labels, ".")
            if (labels[n] ~ /^([0-9]+|0[xX][0-9a-fA-F]*)$/) return ipv4(h)
            if (!n) return 0
            for (i = 1; i <= n; i++) {
                if (labels[i] !~ /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?$/ || length(labels[i]) > 63) return 0
            }
            return 1
        }
        function https(url, address, n) {
            if (substr(url, 1, 8) != "https://") return 0
            n = split(substr(url, 9), address, ":")
            return hostname(address[1]) && (n == 1 || (n == 2 && port(address[2])))
        }
        {
            count = split($0, route, ",")
            if (count > 2 || (count == 2 && !https(route[2]))) next
            parent = route[1]
            if (parent == "auto" || parent == "public" || https(parent)) ok = 1
            else if (substr(parent, 1, 5) == "auto+") ok = https(substr(parent, 6))
            else if (count == 1) {
                n = split(parent, address, ":")
                ok = n == 2 && address[1] != "0.0.0.0" && ipv4(address[1]) && port(address[2])
            }
        }
        END { exit !ok }' || fail 'Invalid Hydra route or HTTPS relay origin.'
    pairing="$1 $2 $3"
    ticket=$4
    # A previous acknowledgement only applies to that invitation. A new
    # one must reach the parent even when this host retains a working key.
    fingerprint=$(printf '%s' "$ticket" | sha256sum)
    fingerprint=${fingerprint%% *}
    hex "$fingerprint" 64 || fail 'Cannot fingerprint the invitation.'
    unset record
fi

hydra_version() (
    output=$(timeout -k 2 10 env -i PATH="$PATH" LC_ALL=C "$1" --version 9<&-) || exit 1
    case $output in 'pi-roam-hydra '*) version=${output#pi-roam-hydra };; *) exit 1;; esac
    case $version in ''|*[!0-9.]*) exit 1;; esac
    printf '%s\n' "$version" | awk -F '[.]' '
        NF != 3 { exit 1 }
        { for (i=1; i<=3; i++) if ($i !~ /^(0|[1-9][0-9]*)$/) exit 1; print }'
)
not_older() {
    LC_ALL=C awk -v offered="$1" -v installed="$2" 'BEGIN {
        split(offered, a, "[.]"); split(installed, b, "[.]");
        for (i=1; i<=3; i++) {
            # Compare decimal digits exactly, without awk numeric rounding.
            if (length(a[i]) != length(b[i])) exit (length(a[i]) < length(b[i]));
            if ("v" a[i] != "v" b[i]) exit ("v" a[i] < "v" b[i]);
        }
    }'
}

bundle_check() {
    bundle=$(pwd -P)
    root_dir "$bundle" && trusted_path "$bundle" sticky || fail 'Extract the verified archive in a trusted root-owned directory.'
    for bc_file in $release_files; do
        [ ! -L "$bc_file" ] && [ -f "$bc_file" ] && [ "$(stat -c %h -- "$bc_file")" = 1 ] || fail "Invalid bundle member: $bc_file"
        # A root-private extraction also protects old archives whose member uids were retained by tar.
        if [ "$(stat -c %a -- "$bundle")" != 700 ]; then
            case $(stat -c '%u %a' -- "$bc_file") in
                "$root_uid "[0-7][0145][0145]) :;;
                *) fail "Unsafe bundle member: $bc_file";;
            esac
        fi
    done
    for bc_file in pi-roam-hydra pi-env; do
        # ELF64, little-endian, native e_machine. Direct execution also detects
        # unavailable loaders, libraries, or CPU features before installing.
        od -An -v -tu1 -N20 -- "$bc_file" | awk -v machine="$machine" '
            { for (i=1; i<=NF; i++) b[++n]=$i }
            END { exit !(n==20 && b[1]==127 && b[2]==69 && b[3]==76 && b[4]==70 &&
                b[5]==2 && b[6]==1 && b[7]==1 && b[19]==machine && b[20]==0) }' || fail "Wrong native architecture: $bc_file"
    done
    hv=$(hydra_version ./pi-roam-hydra) || fail 'Cannot determine the bundled pi-roam-hydra version.'
    ev=$(timeout -k 2 10 env -i PATH="$PATH" LC_ALL=C ./pi-env --version 9<&-) || fail 'Cannot run the bundled pi-env.'
    [ "$ev" = 'pi-env 1.12.0' ] || fail 'This installer requires the bundled pi-env 1.12.0.'
}
case $action in pair|upgrade) bundle_check;; esac

# Keep v1 receipts and releases usable for the managed account. A distinct
# marker makes a missing custom binding an error, including for old installers.
managed=no
run_name=
run_binding=
current=-
previous=-
# The released template is also the managed-account unit. For a custom
# binding, render only these directives. systemd resolves HOME, SHELL and ~
# for the named User; paths from NSS are never inserted into unit syntax.
custom_unit() {
    awk -v mode="$2" -v user="$run_name" -v uid="$run_uid" -v gid="$run_gid" \
        -v target_user="${3:-}" -v target_uid="${4:-}" -v target_gid="${5:-}" '
        function directive(base, custom, replacement, n) {
            seen[n]++
            if ($0 != (mode == "render" ? base : custom)) invalid = 1
            if (mode == "render" && custom != "") print custom
            if (mode == "retarget" && replacement != "") print replacement
        }
        /^User=/ { directive("User=pi-hydra", "User=" user, "User=" target_user, 1); next }
        /^Group=/ { directive("Group=pi-hydra", "Group=" gid, "Group=" target_gid, 2); next }
        /^WorkingDirectory=/ { directive("WorkingDirectory=/var/lib/pi-hydra", "WorkingDirectory=~", "WorkingDirectory=~", 3); next }
        /^ExecStart=/ {
            cmd = "ExecStart=/usr/local/lib/pi-hydra/current/run-env"
            directive(cmd, cmd " " uid " " gid, cmd " " target_uid " " target_gid, 4); next
        }
        /^Environment=HOME=/ { directive("Environment=HOME=/var/lib/pi-hydra", "", "", 5); next }
        /^Environment=SHELL=/ { directive("Environment=SHELL=/bin/sh", "", "", 6); next }
        /^# Hydra execution account v1$/ { seen[7]++ }
        mode != "check" { print }
        END {
            for (i=1; i <= 7; i++)
                if (seen[i] != ((i == 5 || i == 6) && mode != "render" ? 0 : 1)) invalid = 1
            exit invalid
        }' "$1"
}
release_name() {
    case $1 in release.??????????) :;; *) return 1;; esac
    case ${1#release.} in *[!a-zA-Z0-9]*) return 1;; esac
}
release_files_valid() (
    vr=$1
    release_name "$vr" || return 1
    root_dir "$bin/$vr" || return 1
    for vf in $release_files; do
        case $vf in pi-env|pi-roam-hydra|run-env) vm=755;; *) vm=644;; esac
        [ ! -L "$bin/$vr/$vf" ] && [ -f "$bin/$vr/$vf" ] &&
            [ "$(stat -c '%u %a %h' -- "$bin/$vr/$vf")" = "$root_uid $vm 1" ] || return 1
    done
    return 0
)
valid_release() {
    release_files_valid "$1" && { [ -z "$run_name" ] || custom_unit "$bin/$1/$env_service" check; }
}
entrypoint_labels() (
    [ "$1" != - ] && [ -e "$selinux_enforce" ] || return 0
    valid_release "$1" || return 1
    # Fedora's lib_t is for library files, not systemd entrypoints. Use
    # the standard executable type on these two verified files only. Do
    # not replace a site-specific domain label or change the system policy.
    for entry in pi-roam-hydra run-env; do
        executable=$canonical_bin/$1/$entry
        context=$(stat -c %C -- "$executable") || return 1
        IFS=: read -r _ _ type _ <<CONTEXT
$context
CONTEXT
        [ -n "$type" ] || return 1
        if [ "$type" = lib_t ]; then printf '%s\n' "$entry"; fi
    done
)
label_entrypoints() (
    for entry in $2; do
        executable=$canonical_bin/$1/$entry
        chcon -h -t bin_t -- "$executable" && sync "$executable" || return 1
    done
)
pointer_target() {
    if ! exists "$bin/$1"; then printf '%s\n' -; return; fi
    [ -L "$bin/$1" ] && readlink -- "$bin/$1"
}
pointer() (
    target=$(pointer_target "$1") || return 1
    [ "$target" = - ] || valid_release "$target" || return 1
    printf '%s\n' "$target"
)
has_rebind_condition() {
    awk -v expected="$rebind_condition" '
        /^\[/ {unit=($0 == "[Unit]")}
        unit && $0 == expected {n++}
        END {exit !(n == 1)}' "$1"
}
guarded_release() {
    has_rebind_condition "$bin/$1/$link" && has_rebind_condition "$bin/$1/$env_socket" &&
        awk '$0 == "[ ! -e /etc/systemd/system/.pi-hydra-rebind-closed ] || exit 1" {found=1} END {exit !found}' "$bin/$1/run-env"
}
rebind_phase=
load_rebind() {
    case $managed_format in
        hydra-install-v3-prepared) rebind_phase=prepared;;
        hydra-install-v3-applied) rebind_phase=applied;;
        *) ! exists "$rebind_gate" && [ "$(cat "$bin/.managed")" = "$managed_format" ]; return;;
    esac
    ! exists "$bin/.transaction" && [ "$(stat -c %s -- "$bin/.managed")" -le 16384 ] || return 1
    if exists "$rebind_gate"; then private_file "$rebind_gate" || return 1; fi
    {
        IFS= read -r header && [ "$header" = "$managed_format" ] &&
            read -r rb_format rb_old rb_oldprev rb_new rb_newprev rb_bl rb_bs rb_al rb_as extra &&
            [ -z "$extra" ] && IFS= read -r before_line && IFS= read -r before_home &&
            IFS= read -r after_line && IFS= read -r after_home &&
            ! IFS= read -r extra && [ -z "$extra" ]
    } < "$bin/.managed" || return 1
    case $rb_format in hydra-install-v2|hydra-install-v3) :;; *) return 1;; esac
    for flag in "$rb_bl" "$rb_bs" "$rb_al" "$rb_as"; do case $flag in 0|1) :;; *) return 1;; esac; done
    release_name "$rb_old" && release_name "$rb_new" && [ "$rb_old" != "$rb_new" ] || return 1
    if [ "$rb_oldprev" != - ]; then
        release_name "$rb_oldprev" && release_name "$rb_newprev" &&
            [ "$rb_oldprev" != "$rb_old" ] && [ "$rb_newprev" != "$rb_new" ] &&
            [ "$rb_oldprev" != "$rb_new" ] && [ "$rb_newprev" != "$rb_old" ] &&
            [ "$rb_oldprev" != "$rb_newprev" ] || return 1
    else
        [ "$rb_newprev" = - ] || return 1
    fi
    rb_before="$before_line
$before_home"
    rb_after="$after_line
$after_home"
    read -r rb_user _ <<BINDING
$rb_after
BINDING
    account_name "$rb_user" && [ "$rb_before" != "$rb_after" ] || return 1
    disk_current=$(pointer_target current) && disk_previous=$(pointer_target previous) || return 1
    if [ "$rebind_phase" = prepared ]; then
        { [ "$disk_current" = "$rb_old" ] || [ "$disk_current" = "$rb_new" ]; } &&
            { [ "$disk_previous" = "$rb_oldprev" ] || [ "$disk_previous" = "$rb_newprev" ]; } &&
            { [ "$run_binding" = "$rb_before" ] || [ "$run_binding" = "$rb_after" ]; } || return 1
        current=$rb_old; previous=$rb_oldprev; run_binding=$rb_before
    else
        [ "$disk_current" = "$rb_new" ] && [ "$disk_previous" = "$rb_newprev" ] &&
            [ "$run_binding" = "$rb_after" ] || return 1
        current=$rb_new; previous=$rb_newprev
    fi
    read -r run_name run_uid run_gid run_group extra <<BINDING
$run_binding
BINDING
    account_name "$run_name" && [ -z "$extra" ] && valid_release "$current" && guarded_release "$current" &&
        { [ "$previous" = - ] || valid_release "$previous"; }
}
if exists "$bin"; then
    root_dir "$bin" && private_file "$bin/.managed" && private_file "$bin/.parent" ||
        fail 'Unmanaged or legacy Hydra installation. Back up the homes and consult installation.md; nothing was changed.'
    IFS= read -r managed_format < "$bin/.managed" || fail 'Invalid Hydra installation receipt.'
    case $managed_format in
        hydra-install-v1)
            ! exists "$bin/.run-account" || fail 'Unexpected execution account record; recover from a trusted backup.'
            [ -z "$selected" ] || fail 'This installation uses managed pi-hydra. Omit --user; changing the retained account in place is not supported.';;
        hydra-install-v2|hydra-install-v3|hydra-install-v3-prepared|hydra-install-v3-applied)
            private_file "$bin/.run-account" && read -r run_name run_uid run_gid run_group extra < "$bin/.run-account" &&
                account_name "$run_name" && [ -z "$extra" ] || fail 'Missing or invalid execution account record; recover from a trusted backup.'
            [ -z "$selected" ] || [ "$selected" = "$run_name" ] ||
                fail 'A different execution account is retained. Omit --user to reuse it; changing the account in place is not supported.'
            run_binding=$(cat "$bin/.run-account");;
        *) fail 'Unrecognized Hydra installation receipt; nothing was changed.';;
    esac
    managed=yes
    load_rebind || fail 'Invalid Hydra account migration journal; recover from a trusted backup.'
    if [ -n "$rebind_phase" ]; then
        [ "$action" = rebind ] && [ "$rebind_user" = "$rb_user" ] ||
            fail 'Interrupted account migration. Rerun rebind with the previously selected account to recover.'
    else
        current=$(pointer current) && previous=$(pointer previous) || fail 'Invalid managed release pointer; recover from a trusted backup.'
    fi
    saved_parent=$(cat "$bin/.parent")
    if [ "$action" = pair ]; then
        [ "${saved_parent%% *}" = "$1" ] && [ "${saved_parent##* }" = "$3" ] ||
            fail 'Already configured for another parent or machine slot; retained state was not changed.'
    fi
else
    ! exists "$rebind_gate" || fail 'Hydra has a rebind gate but no managed state; recover from a trusted backup.'
    run_name=$selected
    for dir in "$linkhome" "$workhome"; do
        ! exists "$dir" || fail 'Unmanaged or legacy Hydra home. Back it up and consult installation.md; nothing was changed.'
    done
fi

unit_file() {
    [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c '%u %a %h' -- "$1")" = "$root_uid 644 1" ]
}
owned_unit() (
    name=$1
    unit=$unitdir/$name
    ! exists "$unit" && return 0
    if [ "$canonical_bin" = "$bin" ]; then owned_link "$unit" "$bin/current/$name" || return 1; return 0; fi
    [ "$managed" = yes ] && unit_file "$unit" || return 1
    # A transaction interrupted between unit copies can leave either release's
    # fragment on disk. Accept only exact bytes from a trusted retained release.
    for source in "$bin"/release.??????????; do
        case ${source##*/release.} in *[!a-zA-Z0-9]*) continue;; esac
        root_dir "$source" && unit_file "$source/$name" && cmp -s -- "$source/$name" "$unit" && return 0
    done
    return 1
)
check_units() (
    paths=$(systemd-analyze unit-paths) || return 1
    cu_ifs=$IFS; IFS='
'
    for d in $paths; do
        IFS=$cu_ifs
        [ "${d#/}" != "$d" ] || return 1
        for name in $unit_names; do
            if [ "$d" = "$unitdir" ]; then
                owned_unit "$name" || return 1
            else
                ! exists "$d/$name" || return 1
            fi
            for ext in d wants requires upholds; do
                ! exists "$d/$name.$ext" || return 1
            done
        done
        for conflict in "$d"/pi-.service.d "$d"/pi-.socket.d "$d"/pi-hydra-.service.d "$d"/pi-hydra-.socket.d \
            "$d"/pi-hydra-env@?*.service "$d"/pi-hydra-env@?*.service.d "$d"/pi-hydra-env@?*.service.wants \
            "$d"/pi-hydra-env@?*.service.requires "$d"/pi-hydra-env@?*.service.upholds; do
            ! exists "$conflict" || return 1
        done
        for dep in "$d"/*.wants "$d"/*.requires "$d"/*.upholds; do
            for name in $unit_names; do
                candidate=$dep/$name
                case $candidate in "$boot_link"|"$boot_socket") :;; *) ! exists "$candidate" || return 1;; esac
            done
        done
        IFS='
'
    done
    for dir in "${boot_link%/*}" "${boot_socket%/*}"; do
        if exists "$dir"; then root_dir "$dir" || return 1; fi
    done
    owned_link "$boot_link" "$unitdir/$link" && owned_link "$boot_socket" "$unitdir/$env_socket"
)
check_units || fail 'Conflicting Hydra unit, dependency or drop-in. Inspect the systemd unit search paths; nothing was changed.'
# Global service/socket drop-ins can reset Conditions even when the unit
# fragment matches. Allow normal distro drop-ins, but not condition overrides.
check_rebind_dropins() (
    paths=$(systemd-analyze unit-paths) || return 1
    saved_ifs=$IFS; IFS='
'
    for d in $paths; do
        IFS=$saved_ifs
        for f in "$d"/service.d/*.conf "$d"/socket.d/*.conf; do
            exists "$f" || continue
            if [ -L "$f" ] && [ "$(readlink -e -- "$f")" = /dev/null ]; then continue; fi
            [ -f "$f" ] && awk '/^[[:space:]]*Condition/ {bad=1} END {exit bad}' "$f" || return 1
        done
        IFS='
'
    done
)
if [ "$action" = rebind ] && [ -z "$rebind_phase" ]; then
    command -v busctl >/dev/null || fail 'Changing the execution account requires systemd busctl.'
    check_rebind_dropins || fail 'A systemd service or socket drop-in can override the account migration gate.'
fi
# A loaded transient unit or stale manager configuration need not have an on-disk file.
check_loaded() (
    output=$(systemctl show --property=LoadState --property=FragmentPath "$1") || case $output in *LoadState=not-found*) :;; *) return 1;; esac
    case "$output" in *LoadState=not-found*) return 0;; esac
    [ "$managed" = yes ] || return 1
    IFS='
'
    for line in $output; do
        case $line in
            "FragmentPath=$unitdir/$1"|"FragmentPath=$bin/current/$1"|"FragmentPath=$bin/"release.??????????"/$1"|\
            "FragmentPath=$canonical_bin/current/$1"|"FragmentPath=$canonical_bin/"release.??????????"/$1") return 0;;
        esac
    done
    return 1
)
check_loaded "$link" && check_loaded "$env_socket" || fail 'The systemd manager already has a conflicting Hydra unit loaded.'

# Fresh accounts must be vacant in NSS. A reserved name from a partial managed
# install is accepted only with its exact local, locked, unprivileged profile.
account_id() (
    ac_user=$1 ac_home=$2 ac_kind=$3
    ac_entry=$(getent "$ac_kind" "$ac_user") || {
        ac_error=$?; [ "$ac_error" = 2 ] || return 1
        printf '%s\n' -; return
    }
    [ "$managed" = yes ] && [ "$ac_entry" = "$(getent -s files "$ac_kind" "$ac_user")" ] || return 1
    IFS=: read -r n pw number fourth gecos home shell <<ACCOUNT
$ac_entry
ACCOUNT
    [ "$n" = "$ac_user" ] || return 1
    case $number in ''|0|*[!0-9]*) return 1;; esac
    [ "$ac_entry" = "$(getent "$ac_kind" "$number")" ] || return 1
    [ "$(getent -s files "$ac_kind" | awk -F: -v id="$number" '$3 == id {n++} END {print n+0}')" = 1 ] || return 1
    case $ac_kind in
        group) [ -z "$fourth" ] || return 1;;
        passwd)
            [ "$gecos" = "$account_comment" ] && [ "$home" = "$ac_home" ] && [ "$shell" = "$nologin" ] || return 1
            [ "$fourth" = "$(account_id "$ac_user" "$ac_home" group)" ] && [ "$fourth" != - ] || return 1
            [ "$(id -G "$ac_user")" = "$fourth" ] || return 1
            [ "$(getent -s files passwd | awk -F: -v id="$fourth" '$4 == id {n++} END {print n+0}')" = 1 ] || return 1
            case $(getent -s files shadow "$ac_user" | awk -F: '{print $2}') in '!'|'!!'|'*') :;; *) return 1;; esac;;
    esac
    printf '%s\n' "$number"
)
# Require one local entry by both name and ID, and make sure NSS resolves
# both keys to it. An NSS name/ID alias must not select a different identity.
local_entry() (
    kind=$1 key=$2
    entries=$(getent -s files "$kind") || return 1
    entry=$(printf '%s\n' "$entries" | awk -F: -v key="$key" -v kind="$kind" '
        (kind == "passwd" ? $1 == key : ("x" $3) == ("x" key)) { entry=$0; n++ }
        END { if (n != 1) exit 1; print entry }') || return 1
    IFS=: read -r name _ number _ <<ENTRY
$entry
ENTRY
    account_name "$name" || return 1
    case $number in ''|0*|65535|*[!0-9]*) return 1;; esac
    [ "$number" -le 4294967294 ] 2>/dev/null || return 1
    printf '%s\n' "$entries" | awk -F: -v name="$name" -v id="$number" '
        $1 == name { names++ } $3 == id { ids++ }
        END { exit !(names == 1 && ids == 1) }' || return 1
    [ "$entry" = "$(getent "$kind" "$name")" ] && [ "$entry" = "$(getent "$kind" "$number")" ] || return 1
    printf '%s\n' "$entry"
)
execution_binding() (
    case $run_name in root|pi-hydra|pi-hydra-link) return 1;; esac
    pw=$(local_entry passwd "$run_name") || return 1
    IFS=: read -r _ _ uid gid _ home _ <<ENTRY
$pw
ENTRY
    group=$(local_entry group "$gid") || return 1
    case $home in /*) :;; *) return 1;; esac
    [ "$home" != / ] && [ "$home" = "$(readlink -e -- "$home")" ] && [ -d "$home" ] &&
        [ "$(stat -c %u -- "$home")" = "$uid" ] || return 1
    for reserved in "$bin" "$canonical_bin" "$linkhome" "$workhome" "$unitdir" "$rundir"; do
        # No alias to, descendant of, or ancestor containing managed state.
        case "$home/" in "$reserved/"*) return 1;; esac
        case "$reserved/" in "$home/"*) return 1;; esac
    done
    printf '%s %s %s %s\n%s\n' "$run_name" "$uid" "$gid" "${group%%:*}" "$home"
)
check_execution_account() {
    [ -n "$run_name" ] || return 0
    binding=$(execution_binding) ||
        fail 'Execution account must be a unique, local non-root user and group with an existing canonical home owned by the user. Check the retained account before retrying.'
    if [ "$managed" = yes ] && [ "$binding" != "$run_binding" ]; then
        fail 'Execution account, primary group or home changed; restore the retained binding before retrying.'
    fi
    run_binding=$binding
    read -r _ run_uid run_gid _ <<BINDING
$run_binding
BINDING
    [ "$run_uid" != "$link_uid" ] && [ "$run_gid" != "$link_gid" ] ||
        fail 'The execution account must not share the link service UID or primary GID.'
}
read_accounts() {
    link_gid=$(account_id pi-hydra-link "$linkhome" group) && link_uid=$(account_id pi-hydra-link "$linkhome" passwd) ||
        fail 'Reserved Hydra account/group is unmanaged or has changed; nothing was adopted.'
    work_gid=- work_uid=-
    if [ -z "$run_name" ]; then
        work_gid=$(account_id pi-hydra "$workhome" group) && work_uid=$(account_id pi-hydra "$workhome" passwd) ||
            fail 'Reserved Hydra account/group is unmanaged or has changed; nothing was adopted.'
    fi
    [ "$link_uid" = - ] || [ "$link_uid" != "$work_uid" ] || fail 'Hydra services must have separate users.'
    [ "$link_gid" = - ] || [ "$link_gid" != "$work_gid" ] || fail 'Hydra services must have separate groups.'
    account_ids="$link_uid $link_gid $work_uid $work_gid"
}
if [ -x /usr/sbin/nologin ]; then nologin=/usr/sbin/nologin
elif [ -x /sbin/nologin ]; then nologin=/sbin/nologin
else fail 'Required non-login shell not found.'; fi
read_accounts
check_execution_account
if [ -n "$run_name" ]; then
    case $action in
        pair|upgrade) custom_unit "$env_service" render >/dev/null || fail 'A selected account requires a matching newer Hydra archive.';;
    esac
fi
if exists "$bin/.accounts"; then
    private_file "$bin/.accounts" && [ "$(cat "$bin/.accounts")" = "$account_ids" ] || fail 'Hydra account IDs changed; retained homes were not touched.'
else
    [ "$current" = - ] && ! exists "$linkhome" && ! exists "$workhome" || fail 'Missing account ownership record; retained homes were not touched.'
fi
for dir in "$linkhome" "$workhome"; do
    if exists "$dir"; then
        if [ "$dir" = "$linkhome" ]; then ids="$link_uid $link_gid"; else ids="$work_uid $work_gid"; fi
        [ ! -L "$dir" ] && [ -d "$dir" ] && [ "$(stat -c '%u %g %a' -- "$dir")" = "$ids 700" ] || fail "Unsafe Hydra home: $dir"
    fi
done
if [ "$link_uid" = - ] || { [ -z "$run_name" ] && [ "$work_uid" = - ]; }; then
    for cmd in groupadd useradd; do command -v "$cmd" >/dev/null || fail "Required command not found: $cmd"; done
fi
if exists "$socket"; then
    [ "$managed" = yes ] && [ ! -L "$socket" ] && [ -S "$socket" ] &&
        [ "$(stat -c '%u %g %a' -- "$socket")" = "$link_uid $link_gid 600" ] || fail 'Conflicting Unix socket at the Hydra path.'
fi

link_file() {
    runuser -u pi-hydra-link -- env -i PATH="$PATH" LC_ALL=C /bin/sh -eu -c '
        umask 077
        cd "$1"
        exists() { [ -e "$1" ] || [ -L "$1" ]; }
        private() {
            [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c "%u %a %h" -- "$1")" = "$(id -u) 600 1" ]
        }
        store() {
            tmp=$(mktemp .install.XXXXXXXXXX)
            trap '\''rm -f -- "$tmp"'\'' EXIT
            cat > "$tmp"
            sync "$tmp"
            mv -fT -- "$tmp" "$1"
            sync .
        }
        backup=.install-route-invite
        case "$2" in
            parent|invite) store "$2";;
            backup)
                ! exists "$backup" || exit 1
                if exists invite; then
                    private invite && [ "$(stat -c %s -- invite)" = 64 ] || exit 1
                    store "$backup" < invite
                else
                    store "$backup" < /dev/null
                fi;;
            restore)
                # No snapshot means the old invitation was never touched.
                exists "$backup" || exit 0
                private "$backup" || exit 1
                case $(stat -c %s -- "$backup") in
                    64) store invite < "$backup";;
                    0) rm -f -- invite && sync .;;
                    *) exit 1;;
                esac;;
            clean)
                if exists "$backup"; then private "$backup" && rm -- "$backup" && sync .; fi;;
            *) exit 1;;
        esac
    ' link-file "$linkhome" "$1"
}
# An interrupted route switch can leave one of the two atomic renames
# outstanding. Only accept the exact pair recorded by the root journal.
alternate=
if [ "$managed" = yes ] && exists "$bin/.transaction"; then
    private_file "$bin/.transaction" || fail 'Invalid maintenance record.'
    read -r _ _ _ _ _ _ original destination old_receipt extra < "$bin/.transaction" || fail 'Invalid maintenance record.'
    if [ -n "$original" ]; then
        [ -n "$destination" ] && [ -z "$extra" ] || fail 'Invalid route recovery record.'
        base=${saved_parent%% *}; slot=${saved_parent##* }
        case "$saved_parent" in
            "$base $original $slot") alternate="$base $destination $slot";;
            "$base $destination $slot") alternate="$base $original $slot";;
            *) fail 'Unexpected parent route during recovery.';;
        esac
    fi
fi

# All lookups below a service-owned home run as that service account.
link_state() {
    printf '%s\n' "$saved_parent" "$alternate" | runuser -u pi-hydra-link -- env -i PATH="$PATH" LC_ALL=C /bin/sh -eu -c '
        cd "$1"
        IFS= read -r expected
        IFS= read -r alternate
        check() {
            [ ! -L "$1" ] && [ -f "$1" ] && [ "$(stat -c "%u %a %h" -- "$1")" = "$(id -u) 600 1" ]
        }
        if [ -e parent ] || [ -L parent ]; then
            check parent || exit 1
            matches() { [ "$(stat -c %s -- parent)" -eq "$((${#1}+1))" ] && [ "$(cat parent)" = "$1" ]; }
            matches "$expected" || { [ -n "$alternate" ] && matches "$alternate"; } || exit 1
        else
            [ "$2" = optional ] && [ ! -e key ] && [ ! -L key ] && [ ! -e invite ] && [ ! -L invite ] || exit 1
        fi
        for f in key invite; do
            if [ -e "$f" ] || [ -L "$f" ]; then
                # The agent may consume invite during this inspection.
                if [ "$f" = key ]; then size=32; else size=64; fi
                if ! { check "$f" && [ "$(stat -c %s -- "$f" 2>/dev/null)" = "$size" ]; }; then
                    [ "$f" = invite ] && [ ! -e invite ] && [ ! -L invite ] || exit 1
                fi
            fi
        done
        if [ "$3" = 1 ] && [ ! -e invite ]; then check key; fi
    ' state "$linkhome" "$1" "$submitted"
}
submitted=0
receipt=
if exists "$bin/.submitted"; then
    private_file "$bin/.submitted" && [ -d "$linkhome" ] || fail 'Invalid enrollment receipt or missing Hydra identity home.'
    receipt=$(cat "$bin/.submitted")
    [ "$receipt" = yes ] || hex "$receipt" 64 || fail 'Invalid enrolment receipt.'
    submitted=1
fi
if [ "$current" != - ]; then
    [ -d "$linkhome" ] && { [ -n "$run_name" ] || [ -d "$workhome" ]; } && [ "$submitted" = 1 ] || fail 'Active deployment is missing retained Hydra state.'
fi
if [ "$managed" = yes ] && [ -d "$linkhome" ]; then
    if [ "$submitted" = 0 ]; then state_mode=optional; else state_mode=required; fi
    link_state "$state_mode" || fail 'Hydra parent or identity state is inconsistent; preserve the home and recover from backup.'
fi

unit_state() {
    us=$(systemctl show --property=ActiveState --value "$1") || [ "$us" = inactive ] || return 1
    printf '%s\n' "$us"
}
active() { [ "$(unit_state "$1")" = active ]; }
active_flag() {
    case $(unit_state "$1") in
        active|activating|reloading) printf '%s\n' 1;;
        deactivating|inactive|failed) printf '%s\n' 0;;
        *) return 1;;
    esac
}
flag() { if exists "$1"; then printf '%s\n' 1; else printf '%s\n' 0; fi; }

set_pointer() (
    if [ "$2" = - ]; then
        rm -f -- "$bin/$1" && sync "$bin"
    else
        ptmp=$(mktemp -d "$bin/.stage.XXXXXXXXXX") || return 1
        ln -sT -- "$2" "$ptmp/pointer" && mv -fT -- "$ptmp/pointer" "$bin/$1" && sync "$bin" || return 1
        rm -d -- "$ptmp"
    fi
)
write_metadata() (
    mt=$(mktemp "$bin/.stage.XXXXXXXXXX") || return 1
    printf '%s\n' "$2" > "$mt" && sync "$mt" && mv -fT -- "$mt" "$bin/$1" && sync "$bin"
)
configure_link() {
    if [ "$3" = 1 ]; then
        exact_link "$1" "$2" && return 0
        ! exists "$1" || return 1
        if ! exists "${1%/*}"; then mkdir -m 755 -- "${1%/*}" && sync "${1%/*}/.." || return 1; fi
        ln -sT -- "$2" "$1" && sync "${1%/*}"
    else
        ! exists "$1" && return 0
        exact_link "$1" "$2" && rm -- "$1" && sync "${1%/*}"
    fi
}
configure_unit() (
    name=$1
    release=$2
    unit=$unitdir/$name
    if [ "$canonical_bin" = "$bin" ]; then
        enabled=0
        if [ "$release" != - ]; then enabled=1; fi
        configure_link "$unit" "$bin/current/$name" "$enabled" || return 1
        return 0
    fi
    # /var can mount after systemd starts loading units on OSTree. Keep these
    # fragments in /etc; the services themselves declare their mount needs.
    owned_unit "$name" || return 1
    if [ "$release" = - ]; then rm -f -- "$unit" && sync "$unitdir" || return 1; return 0; fi
    source=$bin/$release/$name
    if unit_file "$unit" && cmp -s -- "$source" "$unit"; then return 0; fi
    staged=$(mktemp "$unitdir/.pi-hydra-unit.XXXXXXXXXX") || return 1
    trap 'rm -f -- "$staged"' EXIT
    install -m 644 -- "$source" "$staged" && sync "$staged" && mv -fT -- "$staged" "$unit" && sync "$unitdir"
)
configure() {
    # Keep the transaction until every fragment is installed and the manager
    # has reloaded. Recovery rewinds both the release pointers and the units.
    set_pointer current "$1" && set_pointer previous "$2" || return 1
    for cu in $unit_names; do configure_unit "$cu" "$1" || return 1; done
    configure_link "$boot_link" "$unitdir/$link" "$3" &&
        configure_link "$boot_socket" "$unitdir/$env_socket" "$4" && systemctl daemon-reload
}
stop_units() {
    for su in "$link" "$env_socket"; do
        case $(unit_state "$su") in
            active|activating|reloading|deactivating) systemctl stop "$su" || return 1;;
            inactive|failed) :;;
            *) return 1;;
        esac
    done
}
start_units() {
    if [ "$2" = 1 ]; then systemctl start "$env_socket" || return 1; fi
    if [ "$1" = 1 ]; then systemctl start "$link" || return 1; fi
    if [ "$1$2" != 00 ]; then sleep 2 || return 1; fi
    if [ "$1" = 1 ]; then active "$link" || return 1; fi
    if [ "$2" = 1 ]; then active "$env_socket" || return 1; fi
}
clear_transaction() { rm -- "$bin/.transaction" && sync "$bin"; }
restore() (
    private_file "$bin/.transaction" || return 1
    read -r old oldprev bl bs al as original destination old_receipt extra < "$bin/.transaction" || return 1
    [ -z "$extra" ] || return 1
    [ "$old" = - ] || valid_release "$old" || return 1
    [ "$oldprev" = - ] || valid_release "$oldprev" || return 1
    case $bl$bs$al$as in [01][01][01][01]) :;; *) return 1;; esac
    if ! { labels=$(entrypoint_labels "$old") && label_entrypoints "$old" "$labels"; }; then
        printf '%s\n' 'Hydra: could not repair SELinux labels on the previous release during recovery.' >&2
    fi
    stop_units || return 1
    if [ -n "$original" ]; then
        [ -n "$destination" ] && { [ "$old_receipt" = yes ] || hex "$old_receipt" 64; } || return 1
        prior="${saved_parent%% *} $original ${saved_parent##* }"
        printf '%s\n' "$prior" | link_file parent || return 1
        write_metadata .parent "$prior" && write_metadata .submitted "$old_receipt" && link_file restore || return 1
    fi
    configure "$old" "$oldprev" "$bl" "$bs" && start_units "$al" "$as" && clear_transaction || return 1
    if [ -n "$original" ]; then link_file clean; fi
)
# Check jobs first: a queued service can become active before we inspect units.
# Once the link and its socket are both closed there can be no new accepted job.
rebind_idle() {
    jobs=$(systemctl list-jobs --no-legend --no-pager) || return 2
    queued=$(printf '%s\n' "$jobs" | awk '$2 == "pi-hydra.service" || $2 == "pi-hydra-env.socket" || $2 ~ /^pi-hydra-env@.*[.]service$/ {n++} END {print n+0}') || return 2
    [ "$queued" = 0 ] || return 1
    if active_channels; then return 1; else [ "$?" = 1 ] || return 2; fi
}
require_rebind_idle() {
    if rebind_idle; then return 0; else
        case $? in
            1) fail 'Close active Hydra sessions and kept terminals before changing the execution account.';;
            *) fail 'Could not inspect active or queued pi-env services.';;
        esac
    fi
}
rebind_binding_matches() (
    run_name=$1
    live_binding=$(execution_binding) && [ "$live_binding" = "$2" ]
)
rebind_units_match() (
    for unit in $unit_names; do
        if [ "$canonical_bin" = "$bin" ]; then
            exact_link "$unitdir/$unit" "$bin/current/$unit" && cmp -s -- "$unitdir/$unit" "$bin/$1/$unit" || return 1
        else
            unit_file "$unitdir/$unit" && cmp -s -- "$unitdir/$unit" "$bin/$1/$unit" || return 1
        fi
    done
)
rebind_gate_effective() (
    prefix=/org/freedesktop/systemd1/unit/
    for unit in "$link" "$env_socket"; do
        case $unit in
            "$link") object=${prefix}pi_2dhydra_2eservice;;
            "$env_socket") object=${prefix}pi_2dhydra_2denv_2esocket;;
        esac
        # A stopped, unreferenced unit can disappear between these calls.
        # Retry loading it, but never proceed without seeing the condition.
        conditions=
        for attempt in 1 2 3; do
            [ "$(systemctl show --property=LoadState --value "$unit")" = loaded ] || continue
            if conditions=$(timeout -k 2 10 busctl --system get-property org.freedesktop.systemd1 "$object" \
                org.freedesktop.systemd1.Unit Conditions 2>/dev/null); then break; fi
            conditions=
        done
        printf '%s\n' "$conditions" | awk -v gate="$rebind_gate" '
            $1 == "a(sbbsi)" && index($0, " \"ConditionPathExists\" false true \"" gate "\" ") {found=1}
            END {exit !found}' || return 1
    done
)
close_rebind_gate() (
    if ! exists "$rebind_gate"; then
        pending=$(mktemp "$unitdir/.rebind-gate.XXXXXXXXXX") || return 1
        trap 'rm -f -- "$pending"' EXIT
        printf '%s\n' closed > "$pending" && sync "$pending" && mv -fT -- "$pending" "$rebind_gate" || return 1
    fi
    private_file "$rebind_gate" && sync "$unitdir"
)
open_rebind_gate() {
    if exists "$rebind_gate"; then
        private_file "$rebind_gate" && rm -- "$rebind_gate" || return 1
    fi
    sync "$unitdir"
}
stop_for_rebind() {
    # Stop even apparently inactive units to cancel a start already queued
    # before the gate was closed. Do not stop any accepted pi-env unit.
    systemctl stop "$link" "$env_socket" || return 1
    for service in "$link" "$env_socket"; do
        case $(unit_state "$service") in inactive|failed) :;; *) return 1;; esac
    done
}
restore_rebind() (
    binding=$(cat "$bin/.run-account") && disk_current=$(pointer_target current) &&
        disk_previous=$(pointer_target previous) || return 1
    read -r old_user _ <<BINDING
$rb_before
BINDING
    rebind_binding_matches "$old_user" "$rb_before" || return 1
    if [ "$binding" != "$rb_before" ] || [ "$disk_current" != "$rb_old" ] || [ "$disk_previous" != "$rb_oldprev" ] ||
        ! rebind_units_match "$rb_old"; then
        # A mixed installation is reachable only after the gate was made
        # durable, with both old and new unit sets containing its condition.
        private_file "$rebind_gate" && stop_for_rebind && rebind_idle &&
            write_metadata .run-account "$rb_before" && configure "$rb_old" "$rb_oldprev" "$rb_bl" "$rb_bs" || return 1
    fi
    # Even matching bytes can be left by interrupted recovery before reload
    # or fsync. Never open admission against a stale loaded configuration.
    rebind_units_match "$rb_old" && sync "$bin" "$unitdir" && systemctl daemon-reload &&
        open_rebind_gate && start_units "$rb_al" "$rb_as" &&
        discard_rebind_releases "$rb_new" "$rb_newprev" && write_metadata .managed "$rb_format"
)
finish_rebind() (
    # The commit must be durable before accepting new work, including on a
    # retry after the rename of the journal but before the directory sync.
    # The units now describe the committed account. Do not make reopening
    # admission depend on querying a stopped unit that systemd may unload.
    rebind_binding_matches "$rb_user" "$rb_after" && rebind_units_match "$rb_new" &&
        sync "$bin" "$unitdir" && systemctl daemon-reload && open_rebind_gate &&
        start_units "$rb_al" "$rb_as" && write_metadata .managed hydra-install-v3
)
transaction=no
rebind_pending=no
init_dir=
cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    if [ "$transaction" = yes ] && exists "$bin/.transaction"; then
        printf '%s\n' 'Hydra: activation failed; restoring the previous deployment.' >&2
        if ! restore; then printf '%s\n' 'Hydra: automatic recovery incomplete. Retry maintenance with the verified installer.' >&2; status=1; fi
    fi
    if [ "$rebind_pending" = yes ] && IFS= read -r phase < "$bin/.managed" && [ "$phase" = hydra-install-v3-prepared ]; then
        printf '%s\n' 'Hydra: account migration interrupted before activation; restoring the previous binding.' >&2
        if ! restore_rebind; then printf '%s\n' 'Hydra: could not restore the binding. Retry the same rebind command to recover.' >&2; status=1; fi
    fi
    if [ -n "$init_dir" ] && [ -d "$init_dir" ]; then
        rm -f -- "$init_dir/.managed" "$init_dir/.parent" "$init_dir/.run-account"
        rm -d -- "$init_dir"
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if exists "$bin/.transaction"; then
    [ "$action" != rebind ] || fail 'Recover the previous Hydra maintenance operation before changing accounts.'
    printf '%s\n' 'Hydra: recovering interrupted maintenance.' >&2
    restore || fail 'Could not restore the previous deployment; the recovery record was kept.'
    current=$(pointer current) && previous=$(pointer previous) || fail 'Invalid recovered release pointer.'
    saved_parent=$(cat "$bin/.parent")
    if exists "$bin/.submitted"; then receipt=$(cat "$bin/.submitted"); fi
fi
route_change=
if [ "$action" = pair ] && [ "$managed" = yes ] && [ "$pairing" != "$saved_parent" ]; then
    # Discard any snapshot left after a committed transaction. Do not copy
    # invitation bytes outside the service account's private home.
    link_file clean || fail 'Could not clear the previous route recovery snapshot.'
    [ -n "$receipt" ] && [ "$fingerprint" != "$receipt" ] || fail 'Changing the route requires a fresh invitation for this parent and slot.'
    old_route=${saved_parent#* }; old_route=${old_route% *}
    new_route=${pairing#* }; new_route=${new_route% *}
    route_change=" $old_route $new_route $receipt"
fi

same_bundle() {
    [ "$current" != - ] || return 1
    for sb in $release_files; do
        if [ -n "$run_name" ] && [ "$sb" = "$env_service" ]; then
            custom_unit "$sb" render | cmp -s -- - "$bin/$current/$sb" || return 1
        else
            cmp -s -- "$sb" "$bin/$current/$sb" || return 1
        fi
    done
}
create_account() {
    if [ "$3" = - ]; then groupadd --system "$1"; fi
    if [ "$4" = - ]; then
        useradd --system --no-create-home --no-user-group --no-log-init \
            --gid "$1" --home-dir "$2" --shell "$nologin" --comment "$account_comment" "$1"
    fi
}
create_home() (
    # No half-created home with the wrong owner becomes visible after a kill.
    hd=$(mktemp -d "$vardir/.pi-hydra.XXXXXXXXXX") || return 1
    trap 'rm -d -- "$hd/home" "$hd" 2>/dev/null || :' EXIT
    install -d -m 700 -o "$2" -g "$2" -- "$hd/home" && sync "$hd/home" "$hd" &&
        ! exists "$1" && mv -T -- "$hd/home" "$1" && sync "$vardir"
)
link_exists() {
    # Return 1 only for absence. A failed runuser cannot stand in for admission.
    le=$(runuser -u pi-hydra-link -- env -i PATH="$PATH" /bin/sh -eu -c '
        cd "$1"
        if [ -e "$2" ] || [ -L "$2" ]; then printf present; else printf absent; fi
    ' check "$linkhome" "$1") || return 2
    case $le in present) return 0;; absent) return 1;; *) return 2;; esac
}
make_release() (
    newdir=$(mktemp -d "$bin/release.XXXXXXXXXX") || return 1
    for f in $release_files; do
        case $f in pi-env|pi-roam-hydra|run-env) mode=755;; *) mode=644;; esac
        if [ -n "$run_name" ] && [ "$f" = "$env_service" ]; then
            custom_unit "$f" render > "$newdir/$f" && chmod "$mode" -- "$newdir/$f" || return 1
        else
            install -m "$mode" -- "$f" "$newdir/$f" || return 1
        fi
        sync "$newdir/$f" || return 1
    done
    chmod 755 -- "$newdir" && sync "$newdir" "$bin" && printf '%s\n' "${newdir##*/}"
)
prune_releases() (
    for stale in "$bin"/release.??????????; do
        name=${stale##*/}
        [ "$name" != "$1" ] && [ "$name" != "$2" ] && root_dir "$stale" || continue
        for f in $release_files; do rm -f -- "$stale/$f" || return 1; done
        rm -d -- "$stale" || return 1
    done
    sync "$bin"
)
active_channels() {
    channels=$(systemctl list-units --plain --no-legend --no-pager --state=active,activating,reloading,deactivating 'pi-hydra-env@*.service') || return 2
    [ -n "$channels" ]
}
require_idle_channels() {
    if active_channels; then fail 'Stop or close active Hydra sessions and kept terminals before uninstalling.'
    else [ "$?" = 1 ] || fail 'Could not inspect active pi-env services.'; fi
}

rebind_release_name() (
    # Record staging names before creating them. mkdir below still claims
    # each directory exclusively under the trusted installer lock.
    suffix=$(od -An -v -tx1 -N5 -- /dev/urandom | awk '{for (i=1; i<=NF; i++) printf "%s", $i} END {print ""}') || return 1
    hex "$suffix" 10 && ! exists "$bin/release.$suffix" && printf 'release.%s\n' "$suffix"
)
clone_for_rebind() (
    [ "$1" != - ] || { [ "$2" = - ]; return; }
    valid_release "$1" && release_name "$2" || return 1
    source=$bin/$1
    staged=$bin/$2
    mkdir -m 700 -- "$staged" || return 1
    read -r to_user to_uid to_gid _ <<BINDING
$rb_after
BINDING
    for f in $release_files; do
        case $f in pi-env|pi-roam-hydra|run-env) mode=755;; *) mode=644;; esac
        if [ "$f" = "$env_service" ]; then
            custom_unit "$source/$f" retarget "$to_user" "$to_uid" "$to_gid" > "$staged/$f" &&
                chmod "$mode" -- "$staged/$f" || return 1
        elif [ -e "$selinux_enforce" ]; then
            install --preserve-context -m "$mode" -- "$source/$f" "$staged/$f" || return 1
        else
            install -m "$mode" -- "$source/$f" "$staged/$f" || return 1
        fi
        if [ "$f" = "$link" ] || [ "$f" = "$env_socket" ]; then
            # A retained binary can predate the gate. Its staged unit must
            # still support account migrations after a binary rollback.
            if ! has_rebind_condition "$staged/$f"; then
                awk -v gate="$rebind_condition" '
                    {print}
                    $0 == "[Unit]" {print gate; n++}
                    END {exit !(n == 1)}' "$source/$f" > "$staged/$f" || return 1
            fi
            has_rebind_condition "$staged/$f" || return 1
        fi
        sync "$staged/$f" || return 1
    done
    chmod 755 -- "$staged" && sync "$staged" "$bin" || return 1
    run_name=$to_user; run_uid=$to_uid; run_gid=$to_gid
    valid_release "$2" && labels=$(entrypoint_labels "$2") && label_entrypoints "$2" "$labels"
)
discard_rebind_releases() (
    for copy in "$@"; do
        [ "$copy" != - ] || continue
        release_name "$copy" || return 1
        exists "$bin/$copy" || continue
        root_dir "$bin/$copy" || return 1
        for f in $release_files; do rm -f -- "$bin/$copy/$f" || return 1; done
        rmdir -- "$bin/$copy" || return 1
    done
    sync "$bin"
)
if [ "$action" = rebind ]; then
    if [ "$rebind_phase" = prepared ]; then
        restore_rebind || fail 'Could not recover the old binding; the migration journal was kept.'
        fail 'Restored the old binding after an interrupted migration. Rerun rebind to apply the change.'
    fi
    if [ "$rebind_phase" = applied ]; then
        finish_rebind || fail 'The new binding is committed. Rerun the same rebind command to finish activation.'
        prune_releases "$rb_new" "$rb_newprev" || printf '%s\n' 'Hydra: unused release files remain; inspect the installation directory.' >&2
        printf '%s\n' 'Hydra execution account changed; pairing and both homes were retained.'
        exit 0
    fi
    [ "$managed" = yes ] && [ -n "$run_name" ] && [ "$current" != - ] ||
        fail 'Rebind requires an installed Hydra deployment using an existing local execution account.'
    if [ "$rebind_user" = "$run_name" ]; then printf '%s\n' 'Hydra already uses that execution account.'; exit 0; fi
    guarded_release "$current" && rebind_units_match "$current" ||
        fail 'Upgrade Hydra from this verified bundle before changing accounts.'
    rebind_gate_effective || fail 'The loaded Hydra units do not have the account migration gate.'
    rb_user=$rebind_user
    rb_before=$run_binding
    rb_after=$(run_name=$rb_user; execution_binding) ||
        fail 'The new account must be unique and local with a non-root UID and group, and own its canonical home.'
    read -r _ to_uid to_gid _ <<BINDING
$rb_after
BINDING
    [ "$to_uid" != "$link_uid" ] && [ "$to_gid" != "$link_gid" ] ||
        fail 'The execution account must not share the link service UID or primary GID.'
    require_rebind_idle
    rb_format=$managed_format; rb_old=$current; rb_oldprev=$previous
    rb_bl=$(flag "$boot_link"); rb_bs=$(flag "$boot_socket")
    rb_al=$(active_flag "$link") && rb_as=$(active_flag "$env_socket") || fail 'Hydra units could not be inspected; retry shortly.'
    rb_new=$(rebind_release_name) || fail 'Could not reserve a staged release name.'
    rb_newprev=-
    if [ "$rb_oldprev" != - ]; then
        rb_newprev=$(rebind_release_name) && [ "$rb_newprev" != "$rb_new" ] || fail 'Could not reserve a retained release name.'
    fi
    # The receipt is also the journal. An older installer must refuse it
    # from the first durable change, even after an interrupted migration.
    rb_record="$rb_format $rb_old $rb_oldprev $rb_new $rb_newprev $rb_bl $rb_bs $rb_al $rb_as
$rb_before
$rb_after"
    rebind_pending=yes
    write_metadata .managed "hydra-install-v3-prepared
$rb_record"
    # The gate lives on the unit filesystem and is synced before publishing
    # mixed deployment metadata. It also blocks starts via external units.
    close_rebind_gate && systemctl daemon-reload && rebind_gate_effective && stop_for_rebind ||
        fail 'Could not stop admission for the account change.'
    require_rebind_idle
    clone_for_rebind "$rb_old" "$rb_new" && clone_for_rebind "$rb_oldprev" "$rb_newprev" ||
        fail 'Could not stage releases for the new account.'
    rebind_binding_matches "$run_name" "$rb_before" && rebind_binding_matches "$rb_user" "$rb_after" ||
        fail 'An execution account changed while staging Hydra; neither home was modified.'
    write_metadata .run-account "$rb_after"
    configure "$rb_new" "$rb_newprev" "$rb_bl" "$rb_bs" || fail 'Could not configure Hydra for the new account.'
    write_metadata .managed "hydra-install-v3-applied
$rb_record" || fail 'Could not commit the account change; retry the same rebind command.'
    finish_rebind || fail 'The new binding is committed. Rerun the same rebind command to finish activation.'
    rebind_pending=no
    prune_releases "$rb_new" "$rb_newprev" || printf '%s\n' 'Hydra: unused release files remain; inspect the installation directory.' >&2
    printf '%s\n' 'Hydra execution account changed; pairing and both homes were retained.'
    exit 0
fi

old_bl=$(flag "$boot_link"); old_bs=$(flag "$boot_socket")
old_al=$(active_flag "$link") && old_as=$(active_flag "$env_socket") || fail 'Hydra units could not be inspected; retry shortly.'
new=$current
next_previous=$previous
needs_ticket=no
case $action in
    pair)
        if [ "$current" != - ] && ! same_bundle; then fail 'A different Hydra release is installed. Run upgrade from the verified bundle first.'; fi
        if [ "$managed" = no ]; then
            init_dir=$(mktemp -d "$bindir/.pi-hydra.XXXXXXXXXX")
            if [ -n "$run_name" ]; then
                printf '%s\n' "$run_binding" > "$init_dir/.run-account"
                sync "$init_dir/.run-account"
                printf '%s\n' hydra-install-v2 > "$init_dir/.managed"
            else
                printf '%s\n' hydra-install-v1 > "$init_dir/.managed"
            fi
            printf '%s\n' "$pairing" > "$init_dir/.parent"
            chmod 755 -- "$init_dir"
            sync "$init_dir/.managed" "$init_dir/.parent" "$init_dir"
            mv -T -- "$init_dir" "$bin"
            init_dir=
            sync "$bindir"
            managed=yes
            saved_parent=$pairing
        fi
        create_account pi-hydra-link "$linkhome" "$link_gid" "$link_uid"
        if [ -z "$run_name" ]; then create_account pi-hydra "$workhome" "$work_gid" "$work_uid"; fi
        read_accounts
        check_execution_account
        if ! exists "$bin/.accounts"; then write_metadata .accounts "$account_ids"; fi
        if ! exists "$linkhome"; then create_home "$linkhome" pi-hydra-link; fi
        if [ -z "$run_name" ] && ! exists "$workhome"; then create_home "$workhome" pi-hydra; fi
        if link_exists parent; then :
        else
            [ "$?" = 1 ] || fail 'Could not inspect the Hydra parent file.'
            printf '%s\n' "$saved_parent" | link_file parent
        fi
        if link_exists invite; then needs_ticket=yes
        else
            [ "$?" = 1 ] || fail 'Could not inspect the Hydra invitation.'
            if [ "$receipt" != "$fingerprint" ]; then needs_ticket=yes; fi
        fi
        if [ "$current" = - ]; then new=$(make_release); fi;;
    upgrade)
        [ "$current" != - ] || fail 'No Hydra deployment to upgrade. Pair from this bundle instead.'
        if ! same_bundle; then
            cv=$(hydra_version "$bin/$current/pi-roam-hydra") || fail 'Cannot determine the installed Hydra version.'
            not_older "$hv" "$cv" || fail 'This bundle is older than the installed release. Use rollback to restore the previous release.'
            new=$(make_release); next_previous=$current
        fi;;
    rollback)
        [ "$current" != - ] && [ "$previous" != - ] || fail 'No previous Hydra deployment to roll back to.'
        new=$previous; next_previous=$current;;
    uninstall)
        if [ "$current" = - ]; then printf '%s\n' 'Hydra is not installed; retained accounts and homes were not changed.'; exit 0; fi
        require_idle_channels
        new=-; next_previous=-;;
esac

label_error='Could not set the SELinux executable labels. Check the installed file contexts and chcon.'
labels=$(entrypoint_labels "$new") || fail "$label_error"
label_restart=no
if exists "$bin/.label-restart"; then
    private_file "$bin/.label-restart" && [ "$(cat "$bin/.label-restart")" = yes ] || fail 'Invalid SELinux restart marker.'
    label_restart=yes
fi
if [ "$new" = "$current" ] && [ -n "$labels" ] && [ "$label_restart" = no ]; then
    # Relabelling does not change the domain of a process already running.
    # Keep restart intent separate from the activation journal: if chcon
    # fails we must still be able to roll back or uninstall without it.
    write_metadata .label-restart yes
    label_restart=yes
fi
label_entrypoints "$new" "$labels" || fail "$label_error"
bl=$old_bl; bs=$old_bs; al=$old_al; as=$old_as
case $action in pair) bl=1; bs=1; al=1; as=1;; uninstall) bl=0; bs=0; al=0; as=0;; esac
if [ "$new $bl $bs $al $as $needs_ticket" != "$current $old_bl $old_bs $old_al $old_as no" ] || [ "$label_restart" = yes ]; then
    write_metadata .transaction "$current $previous $old_bl $old_bs $old_al $old_as$route_change"
    transaction=yes
    stop_units || fail 'Could not stop the old Hydra deployment.'
    if [ "$action" = uninstall ]; then require_idle_channels; fi
    if [ -n "$route_change" ]; then
        link_file backup
        printf '%s\n' "$pairing" | link_file parent
        write_metadata .parent "$pairing"
    fi
    if [ "$needs_ticket" = yes ]; then
        # Recheck after stopping: the daemon could have acknowledged the old
        # invitation while the installer was staging. Do not re-enroll it.
        if link_exists invite; then replace=yes
        else
            [ "$?" = 1 ] || fail 'Could not inspect stopped Hydra invitation.'
            if [ "$receipt" = "$fingerprint" ]; then replace=no; else replace=yes; fi
        fi
        if [ "$replace" = yes ]; then
            printf '%s' "$ticket" | link_file invite
            write_metadata .submitted "$fingerprint"
        fi
    fi
    configure "$new" "$next_previous" "$bl" "$bs" && start_units "$al" "$as" || fail 'Could not activate Hydra.'
    if [ "$label_restart" = yes ]; then rm -- "$bin/.label-restart" && sync "$bin"; fi
    clear_transaction
    transaction=no
    if [ -n "$route_change" ]; then link_file clean; fi
fi
unset ticket
prune_releases "$new" "$next_previous" || printf '%s\n' 'Hydra: unused release files remain; inspect the installation directory.' >&2
case $action in
    upgrade) printf '%s\n' 'Hydra upgrade complete; previous release retained for rollback.';;
    rollback) printf '%s\n' 'Hydra rollback complete.';;
    uninstall) printf '%s\n' 'Hydra services and binaries removed. Accounts, identity and remote work were retained.';;
    pair)
        seconds=0
        while [ "$seconds" -lt 45 ]; do
            if link_exists invite; then :
            else
                [ "$?" = 1 ] || fail 'Could not verify admission; the deployment remains installed.'
                if link_exists key && active "$link"; then
                    if [ "$needs_ticket" = yes ]; then
                        printf '%s\n' 'Hydra is installed and the parent has accepted the pairing.'
                    else
                        printf '%s\n' 'Hydra is installed. This command was already used. Check Link status in Pi.'
                    fi
                    exit 0
                fi
            fi
            sleep 1
            seconds=$((seconds+1))
        done
        fail 'Installed, but pairing was not confirmed. The service will retry; check the invitation, selected route and journal.';;
esac
