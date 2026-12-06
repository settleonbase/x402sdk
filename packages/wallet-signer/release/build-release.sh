#!/bin/bash
# Formal build of the wallet-signer product. Run from the package directory (packages/wallet-signer).
#   OUT=<dir>            required. Created when missing; refused when it exists and is not empty.
#   NM=<dir>             optional. A node_modules tree installed from package-lock.json, linked read-only. Its typescript and
#                        @types/node versions must equal package-lock.json. Such a build is for local reproduction only
#                        (BUILD-INFO deps=nm). When unset, npm ci --ignore-scripts runs in the working copy (deps=npm-ci).
#   SOURCE_COMMIT=<sha>  optional. A full 40-character lowercase commit, recorded in BUILD-INFO. When unset, the package must
#                        sit in a git repository without uncommitted changes, and HEAD is recorded.
# Steps: 0 copy the package to $OUT/.work; 1 frozen-source gate on the unstripped copy; 2 compile the unstripped copy;
# 3 strip marked lines (pure deletion); 4 compile the stripped copy; 5 strip diff (only registered marker files may
# differ between the two compiles); 6 product files under $OUT/wallet-signer (generated package.json, copied lock);
# 7 product shape check and an npm ci sync check; 8 checkNoWebSocket --dist on the product; 9 $OUT/MANIFEST.sha256
# (body compared with release/MANIFEST.expected.sha256 when present); 10 $OUT/BUILD-INFO.
# Any failing step exits non-zero and removes the product, the manifest and BUILD-INFO. The product holds no timestamp,
# absolute path, host name or random value.
set -euo pipefail
fail() { echo "BUILD FAIL: $*"; exit 1; }
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
# Comparison covers the body only: lines beginning with # are descriptive.
body() { grep -v '^#' "$1" || true; }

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

# Source commit: given, or HEAD of a repository without uncommitted changes. Anything else is refused.
if [ -n "${SOURCE_COMMIT:-}" ]; then
	printf '%s\n' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' || fail "SOURCE_COMMIT must be a full 40-character lowercase commit"
else
	HEAD_SHA="$(cd "$PKG" && git rev-parse --verify -q HEAD 2>/dev/null)" || fail "SOURCE_COMMIT is unset and the package is not in a git repository"
	DIRTY="$(cd "$PKG" && git status --porcelain)" || fail "git status failed"
	[ -z "$DIRTY" ] || fail "the repository has uncommitted changes; commit them or set SOURCE_COMMIT"
	SOURCE_COMMIT="$HEAD_SHA"
	printf '%s\n' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' || fail "HEAD is not a full 40-character lowercase commit"
fi

WORK="$OUT/.work"
P="$OUT/wallet-signer"
MAN="$OUT/MANIFEST.sha256"
INFO="$OUT/BUILD-INFO"
SUCCESS=0
cleanup() {
	rm -rf "$WORK"
	if [ "$SUCCESS" -ne 1 ]; then rm -rf "$P" "$MAN" "$INFO"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
W="$WORK/packages/wallet-signer"
mkdir -p "$W"
echo "step 0: copy the package source to the working copy"
(cd "$PKG" && tar --exclude=node_modules --exclude=dist -cf - .) | (cd "$W" && tar -xf -)
cd "$W"

if [ -n "${NM:-}" ]; then
	[ -d "$NM" ] || fail "NM is not a directory"
	ln -s "$(cd "$NM" && pwd -P)" node_modules
	DEPS=nm
	echo "dependencies: linked read-only from NM (local reproduction only)"
	for spec in typescript @types/node; do
		want="$(node -p "require('./package-lock.json').packages['node_modules/$spec'].version")" || fail "package-lock.json has no entry for $spec"
		have="$(node -p "require('./node_modules/$spec/package.json').version")" || fail "NM has no readable $spec"
		[ -n "$want" ] && [ "$want" = "$have" ] || fail "NM $spec $have differs from package-lock.json $want"
	done
else
	DEPS=npm-ci
	echo "dependencies: npm ci --ignore-scripts from package-lock.json"
	npm ci --ignore-scripts --no-audit --no-fund || fail "npm ci failed"
fi
TSC_V="$(node node_modules/typescript/bin/tsc -v)" || fail "tsc is not runnable"

echo "step 1: frozen-source gate on the unstripped working copy"
node release-gate/gate.cjs . || fail "frozen-source gate failed"

echo "step 2: compile the unstripped working copy (reference for the strip diff)"
node node_modules/typescript/bin/tsc -p tsconfig.release.json --outDir "$WORK/plain" || fail "tsc failed on the unstripped copy"

echo "step 3: strip marked lines (pure deletion)"
node release-gate/strip-marked.cjs . || fail "strip failed"

echo "step 4: compile the formal closure with tsconfig.release.json"
node node_modules/typescript/bin/tsc -p tsconfig.release.json || fail "tsc failed"
[ -z "$(find dist/src -mindepth 1 -type d)" ] || fail "unexpected directory under dist/src"
for f in dist/src/*; do
	case "$f" in
		*.js) ;;
		*) fail "unexpected compiled output: ${f#dist/src/}" ;;
	esac
done

echo "step 5: strip diff (only registered marker files may differ between the two compiles)"
node release-gate/gate.cjs --check-strip-diff . "$WORK/plain/src" dist/src || fail "strip diff: compiled output differs outside the registered marker files"

echo "step 6: product files"
mkdir -p "$P/dist/src"
for f in dist/src/*.js; do cp "$f" "$P/dist/src/"; done
[ "$(ls "$P/dist/src" | wc -l | tr -d ' ')" -gt 0 ] || fail "no compiled product files"
node release-gate/gate.cjs --emit-product-package-json . > "$P/package.json" || fail "product package.json was not generated"
cp package-lock.json "$P/"

echo "step 7: product shape check and npm ci sync check"
node release-gate/gate.cjs --check-product "$P" || fail "product shape check failed"
(cd "$P" && npm ci --omit=dev --dry-run --ignore-scripts --no-audit --no-fund) > "$WORK/sync.log" 2>&1 || { cat "$WORK/sync.log"; fail "product package.json and package-lock.json are out of sync"; }

echo "step 8: checkNoWebSocket --dist on the product"
set +e
node scripts/checkNoWebSocket.mjs --dist "$P" > "$WORK/nows-dist.log" 2>&1
NOWS=$?
set -e
cat "$WORK/nows-dist.log"
echo "checkNoWebSocket --dist rc=$NOWS"
[ "$NOWS" -eq 0 ] || fail "checkNoWebSocket --dist failed"

echo "step 9: manifest"
(cd "$P" && find . -type f | LC_ALL=C sort) > "$WORK/paths.txt" || fail "cannot list the product files"
: > "$WORK/manifest.body"
while IFS= read -r rel; do
	rel="${rel#./}"
	h="$(sha "$P/$rel")" || fail "sha256 failed: $rel"
	[ -n "$h" ] || fail "empty sha256: $rel"
	printf '%s  %s\n' "$h" "$rel" >> "$WORK/manifest.body"
done < "$WORK/paths.txt"
[ -s "$WORK/manifest.body" ] || fail "no product files"
{
	echo "# wallet-signer formal build manifest"
	echo "# SHA-256 of each product file, sorted by path. Lines beginning with # are descriptive and are not compared."
	cat "$WORK/manifest.body"
} > "$MAN"
echo "manifest lines=$(wc -l < "$MAN" | tr -d ' ') product files=$(wc -l < "$WORK/manifest.body" | tr -d ' ')"

echo "step 10: comparison with release/MANIFEST.expected.sha256 (body only)"
PIN="$W/release/MANIFEST.expected.sha256"
if [ -f "$PIN" ]; then
	body "$PIN" > "$WORK/pin.body"
	body "$MAN" > "$WORK/man.body"
	if cmp -s "$WORK/pin.body" "$WORK/man.body"; then
		echo "REPRODUCED manifest body matches release/MANIFEST.expected.sha256"
	else
		echo "MANIFEST MISMATCH against release/MANIFEST.expected.sha256"
		fail "manifest body differs from the registered manifest"
	fi
else
	echo "MANIFEST NOT PINNED: release/MANIFEST.expected.sha256 is absent in the source commit"
fi

echo "step 11: BUILD-INFO (toolchain and source commit; not compared)"
LOCK_SHA="$(sha "$W/package-lock.json")" || fail "lock sha256 failed"
MAN_SHA="$(sha "$MAN")" || fail "manifest sha256 failed"
TSC_VER="${TSC_V#Version }"
{
	echo "# wallet-signer formal build information. Not compared; the manifest comparison covers MANIFEST.sha256 bodies only."
	echo "source-commit $SOURCE_COMMIT"
	echo "node $NODE_V"
	echo "npm $NPM_V"
	echo "tsc $TSC_VER"
	echo "deps=$DEPS"
	echo "lockfile-sha256 $LOCK_SHA"
	echo "manifest-sha256 $MAN_SHA"
	if [ "$DEPS" = npm-ci ]; then
		echo "releasable: yes (dependencies installed by npm ci from package-lock.json)"
	else
		echo "releasable: no (deps=nm links a local node_modules; local reproduction only, never register or deploy)"
	fi
} > "$INFO"

SUCCESS=1
echo "BUILD OK product=$P manifest=$MAN build-info=$INFO deps=$DEPS"
