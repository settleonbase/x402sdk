#!/bin/bash
# Formal build only from the full git archive of SOURCE_COMMIT; working-tree contents are never copied.
# Required: OUT, SOURCE_COMMIT (40-char SHA), SOURCE_REMOTE, SOURCE_REF. OUT must be empty and outside all worktrees.
# Dependencies are installed with npm ci in an isolated directory copied from the archived package lock.
set -euo pipefail
fail() { echo "BUILD FAIL: $*"; exit 1; }
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
body() { grep -v '^#' "$1" || true; }

[ -n "${OUT:-}" ] || fail "OUT is required"
[ -n "${SOURCE_COMMIT:-}" ] || fail "SOURCE_COMMIT is required; working-tree builds are forbidden"
[ -n "${SOURCE_REMOTE:-}" ] || fail "SOURCE_REMOTE is required"
[ -n "${SOURCE_REF:-}" ] || fail "SOURCE_REF is required"
printf '%s\n' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' || fail "SOURCE_COMMIT must be a full 40-character commit"
PKG="$(pwd -P)"
[ -f "$PKG/package.json" ] && [ -d "$PKG/src" ] || fail "run from the wallet-signer package directory"
REPO="$(git -C "$PKG" rev-parse --show-toplevel 2>/dev/null)" || fail "cannot locate the repository"

if [ -e "$OUT" ]; then
	[ -d "$OUT" ] || fail "OUT exists and is not a directory"
	[ -z "$(ls -A "$OUT")" ] || fail "OUT is not empty"
else
	mkdir -p "$OUT"
fi
OUT="$(cd "$OUT" && pwd -P)"
command -v node >/dev/null 2>&1 || fail "node is required"
command -v npm >/dev/null 2>&1 || fail "npm is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
NODE_V="$(node -v)"
NPM_V="$(npm -v)"
WORK="$OUT/.work"
TOOLCHAIN="$OUT/.toolchain"
ARCHIVE="$WORK/archive"
W="$ARCHIVE/packages/wallet-signer"
P="$OUT/wallet-signer"
MAN="$OUT/MANIFEST.sha256"
INFO="$OUT/BUILD-INFO"
SUCCESS=0
cleanup() {
	rm -rf "$WORK" "$TOOLCHAIN"
	if [ "$SUCCESS" -ne 1 ]; then rm -rf "$P" "$MAN" "$INFO"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -p "$ARCHIVE"

echo "step 0: git archive SOURCE_COMMIT (full repository)"
git -C "$REPO" archive --format=tar "$SOURCE_COMMIT" | (cd "$ARCHIVE" && tar -xf -) || fail "cannot export SOURCE_COMMIT"
[ -f "$W/package.json" ] && [ -f "$W/frozen-qa-check.cjs" ] || fail "archive lacks the wallet-signer package or checker"
cmp -s "$PKG/release/build-release.sh" "$W/release/build-release.sh" || fail "working build script differs from SOURCE_COMMIT archive"
[ -f "$W/release/MANIFEST.expected.sha256" ] || fail "release/MANIFEST.expected.sha256 is missing; formal build requires the registered manifest"

# The dedicated toolchain directory contains the exact frozen manifests and an npm ci install.
mkdir -p "$TOOLCHAIN"
cp -R "$W/." "$TOOLCHAIN/"
(cd "$TOOLCHAIN" && npm ci --ignore-scripts --no-audit --no-fund) || fail "npm ci failed for the frozen lockfile"

# Run the checker delivered by the archive. It verifies its own committed bytes, remote ref, archive/tree equality,
# toolchain version and negative controls before any compile starts.
CHECK_WORK="$WORK/checker-work"
mkdir -p "$CHECK_WORK"
(
	cd "$REPO"
	node "$W/frozen-qa-check.cjs" "$SOURCE_COMMIT" --remote "$SOURCE_REMOTE" --ref "$SOURCE_REF" --toolchain "$TOOLCHAIN" --work "$CHECK_WORK"
) || fail "frozen commit QA check failed"

# Build only the exported source. node_modules is a link to the separate lock-matched npm ci toolchain.
ln -s "$TOOLCHAIN/node_modules" "$W/node_modules"
cd "$W"
TSC_V="$(node node_modules/typescript/bin/tsc -v)" || fail "tsc is not runnable"

echo "step 1: frozen-source gate on archived source"
node release-gate/gate.cjs . || fail "frozen-source gate failed"

echo "step 2: compile the unstripped archive as the strip-diff reference"
node node_modules/typescript/bin/tsc -p tsconfig.release.json --outDir "$WORK/plain" || fail "tsc failed on the unstripped archive"

echo "step 3: strip marked lines (pure deletion) on the temporary archive"
node release-gate/strip-marked.cjs . || fail "strip failed"

echo "step 4: compile the stripped formal closure"
node node_modules/typescript/bin/tsc -p tsconfig.release.json || fail "tsc failed"
[ -z "$(find dist/src -mindepth 1 -type d)" ] || fail "unexpected directory under dist/src"
for f in dist/src/*; do
	case "$f" in
		*.js) ;;
		*) fail "unexpected compiled output: ${f#dist/src/}" ;;
	esac
done

echo "step 5: strip diff (only registered marker files may differ)"
node release-gate/gate.cjs --check-strip-diff . "$WORK/plain/src" dist/src || fail "strip diff failed"

echo "step 6: formal product files"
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
(cd "$P" && find . -type f | LC_ALL=C sort) > "$WORK/paths.txt" || fail "cannot list product files"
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

# MANIFEST.expected.sha256 is a mandatory precondition, not an optional note.
PIN="$W/release/MANIFEST.expected.sha256"
[ -f "$PIN" ] || fail "release/MANIFEST.expected.sha256 is missing"
body "$PIN" > "$WORK/pin.body"
body "$MAN" > "$WORK/man.body"
if cmp -s "$WORK/pin.body" "$WORK/man.body"; then
	echo "MANIFEST PASS: generated body matches release/MANIFEST.expected.sha256"
else
	echo "MANIFEST FAIL: generated body differs from release/MANIFEST.expected.sha256"
	fail "manifest body differs from the registered manifest"
fi

# BUILD-INFO binds the product to the checked commit and the frozen lockfile.
LOCK_SHA="$(sha "$W/package-lock.json")" || fail "lock sha256 failed"
MAN_SHA="$(sha "$MAN")" || fail "manifest sha256 failed"
TSC_VER="${TSC_V#Version }"
{
	echo "# wallet-signer formal build information; generated after frozen archive checks."
	echo "source-commit $SOURCE_COMMIT"
	echo "node $NODE_V"
	echo "npm $NPM_V"
	echo "tsc $TSC_VER"
	echo "deps=npm-ci-frozen-archive"
	echo "lockfile-sha256 $LOCK_SHA"
	echo "manifest-sha256 $MAN_SHA"
	echo "releasable: yes (archive source and npm ci from the frozen lockfile)"
} > "$INFO"
SUCCESS=1
echo "BUILD OK source=$SOURCE_COMMIT product=$P manifest=$MAN build-info=$INFO deps=npm-ci-frozen-archive"
