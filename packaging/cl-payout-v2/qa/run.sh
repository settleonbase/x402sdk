#!/bin/sh
set -eu
umask 077
unset NODE_OPTIONS NODE_PATH

qa=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
root=$(CDPATH='' cd -- "$qa/../../.." && pwd -P)
[ "$#" -eq 2 ] || { echo 'usage: run.sh /absolute/path/to/node /absolute/path/to/node_modules' >&2; exit 20; }
case "$1:$2" in /*:/*) ;; *) echo 'Node and dependency paths must be absolute' >&2; exit 20 ;; esac
node=$1
deps=$(CDPATH='' cd -- "$2" && pwd -P)
[ "$("$node" --version)" = v22.23.3 ] || { echo 'unexpected Node version' >&2; exit 21; }

if command -v sha256sum >/dev/null 2>&1; then
  hash_check() { sha256sum -c "$@"; }
else
  hash_check() { shasum -a 256 -c "$@"; }
fi

# Verify source provenance before reading the selected fixtures or running the compiler.
(cd "$root" && hash_check "$qa/INPUTS.sha256")
scratch=$(mktemp -d /tmp/clqa.XXXXXXXX)
scratch=$(CDPATH='' cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$scratch"/source "$scratch"/fixtures "$scratch"/bin "$scratch"/home
ln -s "$node" "$scratch/bin/node"
ln -s "$deps" "$scratch/source/node_modules"
ln -s "$deps" "$scratch/node_modules"
while read -r _ relative; do
  mkdir -p -- "$scratch/source/$(dirname -- "$relative")"
  cp -- "$root/$relative" "$scratch/source/$relative"
done < "$qa/INPUTS.sha256"

# Production compiles unmodified f87 source. Fixture adjustments are made only after the production build.
env -i PATH="$scratch/bin:/usr/bin:/bin" HOME="$scratch/home" TMPDIR="$scratch/fixtures" LC_ALL=C \
  OUT="$scratch/production" NM="$deps" VERIFY_NWS=1 \
  /bin/bash "$scratch/source/packaging/cl-payout-v2/build.sh"
cp -- "$qa/tsconfig.json" "$scratch/source/qa-tsconfig.json"
cp -- "$scratch/source/src/endpoint/vdrPayoutSigner.test.ts" "$scratch/source/src/endpoint/vdrPayoutSigner.test.mts"
names="$qa/selected-test-names.txt"
"$node" "$qa/test-plan.cjs" stage "$names" "$scratch/source/src/endpoint/claimHoldsAndControl.test.ts"
env -i PATH="$scratch/bin:/usr/bin:/bin" HOME="$scratch/home" TMPDIR="$scratch/fixtures" LC_ALL=C \
  "$node" "$deps/typescript/bin/tsc" --project "$scratch/source/qa-tsconfig.json" --pretty false
cp -- "$scratch/source/src/endpoint/validatorClRewardPayoutReporter.ts" "$scratch/source/tests/endpoint/"
pattern=$("$node" "$qa/test-plan.cjs" pattern "$names")
tap="$scratch/tests.tap"
test_rc=0
env -i PATH="$scratch/bin:/usr/bin:/bin" HOME="$scratch/home" TMPDIR="$scratch/fixtures" LC_ALL=C \
  "$node" --require "$scratch/production/cl-payout-v2/signer/dist/src/noWebSocket.js" \
  --require "$qa/fixture-socket-only.cjs" --test --test-reporter=tap --test-name-pattern "$pattern" \
  "$scratch/source/tests/endpoint/vdrPayoutSigner.test.mjs" \
  "$scratch/source/tests/endpoint/claimHoldsAndControl.test.js" > "$tap" || test_rc=$?
cat "$tap"
[ "$test_rc" -eq 0 ] || exit "$test_rc"
"$node" "$qa/test-plan.cjs" verify "$names" "$tap"
