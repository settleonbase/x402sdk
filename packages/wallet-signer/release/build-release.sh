#!/bin/bash
# Formal build of the wallet-signer product (r2.7 G3). Run from the package directory (packages/wallet-signer).
#   OUT=<dir>            required. Created when missing; refused when it exists and is not empty.
#   NM=<dir>             optional. A node_modules tree installed from package-lock.json, linked read-only. When unset,
#                        the working copy runs npm ci --ignore-scripts from package-lock.json.
#   SOURCE_COMMIT=<sha>  optional. Written into the manifest header; defaults to unknown.
# Steps: copy the package to $OUT/.work -> frozen-source gate (gate.cjs) on the unstripped copy -> strip the marked
# lines (strip-marked.cjs) -> tsc -p tsconfig.release.json -> product files under $OUT/wallet-signer -> checkNoWebSocket
# --dist on the product -> $OUT/MANIFEST.sha256 -> byte comparison with release/MANIFEST.expected.sha256 when present.
# The product holds no timestamp, absolute path, host name or random value. Any failing step exits non-zero.
set -eu
fail() { echo "BUILD FAIL: $*"; exit 1; }
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

[ -n "${OUT:-}" ] || fail "OUT is required"
PKG="$(pwd -P)"
[ -f "$PKG/package.json" ] && [ -d "$PKG/src" ] && [ -f "$PKG/release-gate/gate.cjs" ] || fail "run from the wallet-signer package directory"
if [ -e "$OUT" ]; then
	[ -d "$OUT" ] || fail "OUT exists and is not a directory"
	[ -z "$(ls -A "$OUT")" ] || fail "OUT is not empty"
else
	mkdir -p "$OUT"
fi
OUT="$(cd "$OUT" && pwd -P)"
command -v node >/dev/null 2>&1 || fail "node is required"
command -v npm >/dev/null 2>&1 || fail "npm is required"
NODE_V="$(node -v)"
NPM_V="$(npm -v)"

WORK="$OUT/.work"
trap 'rm -rf "$WORK"' EXIT
W="$WORK/packages/wallet-signer"
P="$OUT/wallet-signer"
MAN="$OUT/MANIFEST.sha256"
mkdir -p "$W"
echo "step 0: copy the package source to the working copy"
(cd "$PKG" && tar --exclude=node_modules --exclude=dist -cf - .) | (cd "$W" && tar -xf -)
cd "$W"

if [ -n "${NM:-}" ]; then
	[ -d "$NM" ] || fail "NM is not a directory"
	ln -s "$(cd "$NM" && pwd -P)" node_modules
	echo "dependencies: linked read-only from NM"
else
	echo "dependencies: npm ci --ignore-scripts from package-lock.json"
	npm ci --ignore-scripts --no-audit --no-fund || fail "npm ci failed"
fi
TSC_V="$(node node_modules/typescript/bin/tsc -v)"

echo "step 1: frozen-source gate (gate:package) on the unstripped working copy"
node release-gate/gate.cjs . || fail "frozen-source gate failed"

echo "step 2: strip marked lines (pure deletion)"
node release-gate/strip-marked.cjs . || fail "strip failed"

echo "step 3: compile the formal closure with tsconfig.release.json"
node node_modules/typescript/bin/tsc -p tsconfig.release.json || fail "tsc failed"
[ -z "$(find dist/src -mindepth 1 -type d)" ] || fail "unexpected directory under dist/src"
for f in dist/src/*; do
	case "$f" in
		*.js) ;;
		*) fail "unexpected compiled output: ${f#dist/src/}" ;;
	esac
done

echo "step 4: product files"
mkdir -p "$P/dist/src"
for f in dist/src/*.js; do cp "$f" "$P/dist/src/"; done
cp package.json package-lock.json "$P/"
[ "$(ls "$P/dist/src" | wc -l | tr -d ' ')" -gt 0 ] || fail "no compiled product files"

echo "step 5: checkNoWebSocket --dist on the product"
set +e
node scripts/checkNoWebSocket.mjs --dist "$P" > "$WORK/nows-dist.log" 2>&1
NOWS=$?
set -e
cat "$WORK/nows-dist.log"
echo "checkNoWebSocket --dist rc=$NOWS"
[ "$NOWS" -eq 0 ] || fail "checkNoWebSocket --dist failed"

echo "step 6: manifest"
{
	(cd "$P" && find . -type f -print) | while IFS= read -r rel; do
		printf '%s  %s\n' "$(sha "$P/${rel#./}")" "${rel#./}"
	done | LC_ALL=C sort
} > "$WORK/manifest.body"
{
	echo "# wallet-signer formal build manifest (r2.7 G3)"
	echo "# node $NODE_V"
	echo "# npm $NPM_V"
	echo "# tsc ${TSC_V#Version }"
	echo "# source-commit ${SOURCE_COMMIT:-unknown}"
	cat "$WORK/manifest.body"
} > "$MAN"
echo "manifest lines=$(wc -l < "$MAN" | tr -d ' ') product files=$(wc -l < "$WORK/manifest.body" | tr -d ' ')"

PIN="$W/release/MANIFEST.expected.sha256"
if [ -f "$PIN" ]; then
	if cmp -s "$PIN" "$MAN"; then
		echo "REPRODUCED manifest matches release/MANIFEST.expected.sha256"
	else
		fail "MANIFEST MISMATCH against release/MANIFEST.expected.sha256"
	fi
else
	echo "MANIFEST NOT PINNED: release/MANIFEST.expected.sha256 is absent in the source commit"
fi
echo "BUILD OK product=$P manifest=$MAN"
