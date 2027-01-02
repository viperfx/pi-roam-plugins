#!/bin/sh
set -eu
# Account migration must not admit work even if a service is started directly.
[ ! -e /etc/systemd/system/.pi-hydra-rebind-closed ] || exit 1
uid=$(PATH=/usr/bin:/bin id -u)
[ "$uid" != 0 ] || exit 1
case $# in
    0) :;; # Managed pi-hydra account.
    2) [ "$uid" = "$1" ] && [ "$(PATH=/usr/bin:/bin id -g)" = "$2" ] || exit 1;;
    *) exit 1;;
esac
IFS= read -r token
[ "${#token}" = 32 ] || exit 1
case "$token" in *[!0-9a-f]*) exit 1;; esac
# This wrapper and pi-env are published as one immutable release.
self=$(readlink -f -- "$0")
exec "${self%/*}/pi-env" serve --token "$token"
