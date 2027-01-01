#!/bin/sh
# CL-PERF-02 Linux targeted tests (PM-02). Runs only on Linux, inside the Linux environment that the owner names.
# It starts no VM, downloads nothing and installs nothing. On any other platform it refuses, and the tests it covers are 未验 there.
#
# Covers: clHydrationRecovery (wire, held reply), clRealServiceE2E (wire, listener close), clTerminalStop (stop wake, flock),
# and the SO_PEERCRED smoke in clClaimPeerCheck.
#
# Usage: sh scripts/cl-perf-02/linux-targeted.sh <repoRoot>
set -eu

if [ "$(uname -s)" != "Linux" ]; then
	echo "refused: this script runs on Linux only; the targeted tests are 未验 on $(uname -s)" >&2
	exit 2
fi
ROOT="${1:?usage: linux-targeted.sh <repoRoot>}"
cd "$ROOT"

NODE_VERSION="$(node -v)"
if [ "$NODE_VERSION" != "v22.14.0" ]; then
	echo "refused: Node $NODE_VERSION is not v22.14.0" >&2
	exit 2
fi

npx tsc -p tsconfig.json

TESTS="clHydrationRecovery clRealServiceE2E clTerminalStop clClaimPeerCheck"
FILES=""
for t in $TESTS; do
	f="$(find dist -name "$t.test.js" -o -name "$t.js" | grep -v node_modules | head -n 1)"
	if [ -z "$f" ]; then
		echo "missing compiled test: $t" >&2
		exit 1
	fi
	FILES="$FILES $f"
done

echo "node $NODE_VERSION; tests:$FILES"
node --require ./dist/src/noWebSocket.js --test $FILES
