#!/bin/bash
# Usage: no-network.sh <home> [more options for sigistry check]
# Linux only. 1: list every network system call the check and its children make. 2: run it with no network at all.
HERE=$(cd "$(dirname "$0")/.." && pwd); H=$1; shift
T=$(mktemp); trap 'rm -f "$T"' EXIT
strace -f -qq -e trace=%network -o "$T" node "$HERE/bin/sigistry.mjs" check --no-save --json --home "$H" "$@" > "$T.on"
# socketpair is how a program talks to its own child process; it reaches nothing else.
N=$(grep -cE '(socket|connect|sendto|sendmsg|bind)\(' "$T")
echo "sockets opened, connections and messages: $N"; grep -E '(socket|connect|sendto|sendmsg|bind)\(' "$T" | head
unshare -rn node "$HERE/bin/sigistry.mjs" check --no-save --json --home "$H" "$@" > "$T.off"; echo "exit code with the network cut off: $?"
cmp "$T.on" "$T.off" && echo "same result with and without a network"; S=$?; rm -f "$T.on" "$T.off"
[ "$N" = 0 ] && [ $S = 0 ]
