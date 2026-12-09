#!/bin/bash
# The sole formal build recipe. It verifies and builds one checked Git archive and its lockfile npm-ci installation.
set -euo pipefail

if [ "${WALLET_SIGNER_BUILD_TIMEOUT_GUARD:-0}" != 1 ]; then
	command -v timeout >/dev/null 2>&1 || { echo "BUILD FAIL: GNU timeout is required for the overall hard limit"; exit 1; }
	exec timeout --kill-after=10s 1800s env WALLET_SIGNER_BUILD_TIMEOUT_GUARD=1 bash "${BASH_SOURCE[0]}" </dev/null
fi

fail() { echo "BUILD FAIL: $*"; exit 1; }
sha() {
	local result
	if type -P sha256sum >/dev/null 2>&1; then result="$(sha256sum "$1")"
	else result="$(shasum -a 256 "$1")"; fi
	printf '%s\n' "${result%% *}"
}
run_bounded() { timeout --kill-after=5s 120s "$@" </dev/null; }
bounded_external() { local bin; bin="$(type -P "$1")"; [ -n "$bin" ] || return 127; shift; run_bounded "$bin" "$@"; }
realpath() { bounded_external realpath "$@"; }
mkdir() { bounded_external mkdir "$@"; }
rm() { bounded_external rm "$@"; }
cp() { bounded_external cp "$@"; }
cmp() { bounded_external cmp "$@"; }
chmod() { bounded_external chmod "$@"; }
find() { bounded_external find "$@"; }
sed() { bounded_external sed "$@"; }
grep() { bounded_external grep "$@"; }
cut() { bounded_external cut "$@"; }
sha256sum() { bounded_external sha256sum "$@"; }
shasum() { bounded_external shasum "$@"; }
mv() { bounded_external mv "$@"; }
ln() { bounded_external ln "$@"; }

[ -n "${OUT:-}" ] || fail "OUT is required"
[ -n "${SOURCE_COMMIT:-}" ] || fail "SOURCE_COMMIT is required; working-tree builds are forbidden"
[ -n "${SOURCE_REMOTE:-}" ] || fail "SOURCE_REMOTE is required"
[ -n "${SOURCE_REF:-}" ] || fail "SOURCE_REF is required"
re_source_commit='^[0-9a-f]{40}$'; [[ "$SOURCE_COMMIT" =~ $re_source_commit ]] || fail "SOURCE_COMMIT must be a full 40-character commit"
re_source_ref='^refs/heads/[A-Za-z0-9][A-Za-z0-9._/-]*$'; [[ "$SOURCE_REF" =~ $re_source_ref ]] || fail "SOURCE_REF must be a full refs/heads/... branch ref"
command -v node >/dev/null 2>&1 || fail "node is required"
command -v npm >/dev/null 2>&1 || fail "npm is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v timeout >/dev/null 2>&1 || fail "timeout is required for bounded child processes"

PKG="$(pwd -P)"
[ -f "$PKG/package.json" ] && [ -d "$PKG/src" ] || fail "run from the wallet-signer package directory"
REPO="$PKG"
while [ ! -e "$REPO/.git" ]; do
	[ "$REPO" != / ] || fail "cannot locate repository root"
	REPO="${REPO%/*}"
	[ -n "$REPO" ] || REPO=/
done
REPO="$(cd "$REPO" && pwd -P)"
SCRIPT_PATH="$(realpath "${BASH_SOURCE[0]}")"
OUT_CANDIDATE="$OUT"
OUT="$(timeout --kill-after=5s 15s node - "$OUT_CANDIDATE" "$REPO" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const absolute = path.resolve(process.argv[2])
const repo = process.argv[3]
let cursor = absolute
const tail = []
while (!fs.existsSync(cursor)) {
	const parent = path.dirname(cursor)
	if (parent === cursor) process.exit(2)
	tail.unshift(path.basename(cursor))
	cursor = parent
}
const canonical = path.join(fs.realpathSync(cursor), ...tail)
const current = typeof process.getuid === 'function' ? process.getuid() : fs.statSync(cursor).uid
let existing = null
try { existing = fs.lstatSync(absolute) } catch (e) { if (e.code !== 'ENOENT') throw e }
let ownerParent = existing ? absolute : path.dirname(canonical)
while (!fs.existsSync(ownerParent)) ownerParent = path.dirname(ownerParent)
const ownerStat = fs.statSync(ownerParent)
const stickyWritable = Boolean((ownerStat.mode & 0o1000) && (ownerStat.mode & 0o002))
if (ownerStat.uid !== current && !stickyWritable) process.exit(3)
try { fs.accessSync(ownerParent, fs.constants.W_OK) } catch { process.exit(3) }
if (existing && (existing.isSymbolicLink() || existing.uid !== current || !existing.isDirectory() || fs.readdirSync(absolute).length !== 0)) process.exit(4)
const dotGit = path.join(repo, '.git')
const gitStat = fs.lstatSync(dotGit)
let gitDir
if (gitStat.isDirectory()) gitDir = dotGit
else if (gitStat.isFile()) {
	const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
	if (!m) process.exit(6)
	gitDir = path.resolve(repo, m[1])
} else process.exit(6)
gitDir = fs.realpathSync(gitDir)
const commonFile = path.join(gitDir, 'commondir')
const common = fs.realpathSync(fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir)
const roots = new Set([fs.realpathSync(repo)])
const linked = path.join(common, 'worktrees')
if (fs.existsSync(linked)) for (const name of fs.readdirSync(linked)) {
	const gitdirFile = path.join(linked, name, 'gitdir')
	if (!fs.existsSync(gitdirFile)) continue
	const worktreeGitFile = path.resolve(fs.readFileSync(gitdirFile, 'utf8').trim())
	try { roots.add(fs.realpathSync(path.dirname(worktreeGitFile))) } catch { roots.add(path.resolve(path.dirname(worktreeGitFile))) }
}
const inside = (child, parent) => { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)) }
for (const wt of roots) if (inside(canonical, wt)) process.exit(5)
const cacheCandidate = path.resolve(process.env.npm_config_cache || path.join(canonical, '.work', 'checker', 'checker-run', 'npm-cache'))
let cacheCursor = cacheCandidate
const cacheTail = []
while (!fs.existsSync(cacheCursor)) {
	const parent = path.dirname(cacheCursor)
	if (parent === cacheCursor) process.exit(7)
	cacheTail.unshift(path.basename(cacheCursor))
	cacheCursor = parent
}
const cacheCanonical = path.join(fs.realpathSync(cacheCursor), ...cacheTail)
for (const wt of roots) if (inside(cacheCanonical, wt)) process.exit(8)
const npmHome = path.resolve(process.env.HOME || os.homedir())
if (inside(cacheCanonical, path.join(npmHome, '.npm'))) process.exit(9)
let cacheExisting = null
try { cacheExisting = fs.lstatSync(cacheCandidate) } catch (e) { if (e.code !== 'ENOENT') throw e }
if (cacheExisting && (cacheExisting.isSymbolicLink() || !cacheExisting.isDirectory() || cacheExisting.uid !== current)) process.exit(10)
if (!cacheExisting) {
	let parent = path.dirname(cacheCanonical)
	while (!fs.existsSync(parent)) parent = path.dirname(parent)
	const parentStat = fs.statSync(parent)
	const safeTmp = Boolean((parentStat.mode & 0o1000) && (parentStat.mode & 0o002))
	if (parentStat.uid !== current && !safeTmp) process.exit(11)
	try { fs.accessSync(parent, fs.constants.W_OK) } catch { process.exit(11) }
}
process.stdout.write(canonical)
NODE
)" || fail "OUT must be an owned empty directory outside every worktree"
if [ ! -e "$OUT" ]; then mkdir -m 700 -p "$OUT"; fi
OUT="$(cd "$OUT" && pwd -P)"
case "$OUT/" in "$REPO/"*) fail "OUT resolves inside the repository";; esac

WORK="$OUT/.work"
ARCHIVE="$WORK/archive"
TARFILE="$WORK/source.tar"
CHECK_WORK="$WORK/checker"
W="$ARCHIVE/packages/wallet-signer"
STAGE="$WORK/stage/packages/wallet-signer"
PRODUCT_STAGE="$WORK/output/wallet-signer"
FINAL_PRODUCT="$OUT/wallet-signer"
FINAL_MAN="$OUT/MANIFEST.sha256"
FINAL_INFO="$OUT/BUILD-INFO"
SUCCESS=0
cleanup() {
	rm -rf "$WORK"
	if [ "$SUCCESS" -ne 1 ]; then rm -rf "$FINAL_PRODUCT" "$FINAL_MAN" "$FINAL_INFO"; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
mkdir -m 700 "$WORK"
GIT_HOME="$WORK/git-home"
mkdir -m 700 "$GIT_HOME"
: > "$GIT_HOME/config"
TMP_ROOT="$WORK/tmp"
mkdir -m 700 "$TMP_ROOT"
export TMPDIR="$TMP_ROOT" TMP="$TMP_ROOT" TEMP="$TMP_ROOT"
run_git() { run_bounded env -i PATH="$PATH" HOME="$GIT_HOME" TMPDIR="$TMP_ROOT" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL="$GIT_HOME/config" GIT_CONFIG_SYSTEM="$GIT_HOME/config" GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0 git "$@"; }
mkdir "$ARCHIVE"

echo "step 0: export one commit archive for validation, QA, formal source, and release recipe"
run_git -C "$REPO" archive --format=tar "$SOURCE_COMMIT" > "$TARFILE" || fail "cannot export requested commit"
run_bounded tar -xf "$TARFILE" -C "$ARCHIVE" || fail "cannot extract source archive"
[ -f "$W/package.json" ] && [ -f "$W/frozen-qa-check.cjs" ] || fail "archive lacks signer package or frozen checker"
[ -f "$W/release/build-release.sh" ] || fail "archive lacks formal build recipe"
cmp -s "$SCRIPT_PATH" "$W/release/build-release.sh" || fail "executing build recipe bytes differ from the requested commit archive"

mkdir "$CHECK_WORK"
echo "step 1: anonymous remote readback, commit/tree/archive verification, frozen QA, and locked npm ci"
(
	cd "$REPO"
	timeout --kill-after=5s 960s node "$W/frozen-qa-check.cjs" "$SOURCE_COMMIT" --remote "$SOURCE_REMOTE" --ref "$SOURCE_REF" --archive-root "$ARCHIVE" --work "$CHECK_WORK" </dev/null
) || fail "frozen archive QA and locked install failed"
TOOLCHAIN="$CHECK_WORK/checker-run/npm-ci-toolchain"
NPM_CACHE="${npm_config_cache:-$CHECK_WORK/checker-run/npm-cache}"
MANIFEST_PIN="$CHECK_WORK/checker-run/MANIFEST.expected.sha256.readonly"
[ -d "$TOOLCHAIN/node_modules/typescript" ] || fail "checker did not provide the npm-ci toolchain handoff"
[ -f "$MANIFEST_PIN" ] && [ ! -L "$MANIFEST_PIN" ] || fail "archive-fixed expected MANIFEST is missing or not a regular file"
chmod 0444 "$MANIFEST_PIN"
PIN_SHA="$(sha "$MANIFEST_PIN")"
echo "archive-fixed MANIFEST expected sha256=$PIN_SHA"

mkdir -p "$(dirname "$STAGE")"
echo "step 2: copy the verified archive package into private build staging"
cp -R "$W" "$STAGE"
node - "$W" "$STAGE" <<'NODE' || fail "staged package differs from the verified archive package tree"
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto')
function collect(root,dir=root,out=new Map()) {
 for(const e of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
  const f=path.join(dir,e.name), r=path.relative(root,f).split(path.sep).join('/')
  const s=fs.lstatSync(f)
  if(s.isDirectory()&&!s.isSymbolicLink()) collect(root,f,out)
  else if(s.isFile()||s.isSymbolicLink()) out.set(r,{mode:s.isSymbolicLink()?'120000':(s.mode&0o111)?'100755':'100644',data:s.isSymbolicLink()?Buffer.from(fs.readlinkSync(f)):fs.readFileSync(f)})
  else throw new Error(`unsupported staged path ${r}`)
 }
 return out
}
const a=collect(process.argv[2]),b=collect(process.argv[3]),hash=x=>crypto.createHash('sha256').update(x).digest('hex')
if(a.size!==b.size) process.exit(2)
for(const [p,x] of a){const y=b.get(p); if(!y||x.mode!==y.mode||!x.data.equals(y.data)) process.exit(3)}
process.stdout.write(`verified ${a.size} staged package paths; summary=${hash(Buffer.from([...a].map(([p,x])=>`${x.mode} ${hash(x.data)} ${p}\n`).join('')))}\n`)
NODE
[ ! -e "$STAGE/node_modules" ] && [ ! -L "$STAGE/node_modules" ] || fail "staging already contains node_modules"
ln -s "$TOOLCHAIN/node_modules" "$STAGE/node_modules" || fail "cannot attach the single frozen npm-ci dependency tree to staging"
[ -L "$STAGE/node_modules" ] || fail "staging dependency mount is not the checker-owned link"
[ "$(realpath "$STAGE/node_modules")" = "$(realpath "$TOOLCHAIN/node_modules")" ] || fail "staging dependency mount differs from the locked installation"

# Keep the install external to the copied source. The gate's TypeScript host resolves bare packages from this exact lock install.
echo "step 3: formal gate on the staged archive package and its lock installation"
run_bounded node "$STAGE/release-gate/gate.cjs" "$STAGE" --toolchain "$TOOLCHAIN" || fail "staged formal gate failed"
echo "step 4: compile unstripped source as strip reference"
run_bounded node "$TOOLCHAIN/node_modules/typescript/bin/tsc" -p "$STAGE/tsconfig.release.json" --outDir "$WORK/plain" || fail "tsc failed on staged unstripped source"
echo "step 5: remove only registered marker lines from the private staging copy"
run_bounded node "$STAGE/release-gate/strip-marked.cjs" "$STAGE" || fail "registered marker stripping failed"
echo "step 6: compile stripped formal source"
run_bounded node "$TOOLCHAIN/node_modules/typescript/bin/tsc" -p "$STAGE/tsconfig.release.json" --outDir "$STAGE/dist" || fail "tsc failed on stripped formal source"
run_bounded node "$STAGE/release-gate/gate.cjs" --check-strip-diff "$STAGE" "$WORK/plain/src" "$STAGE/dist/src" || fail "strip diff check failed"

mkdir -p "$PRODUCT_STAGE/dist/src"
for f in "$STAGE"/dist/src/*.js; do [ -f "$f" ] || fail "no compiled source files"; cp "$f" "$PRODUCT_STAGE/dist/src/"; done
[ -n "$(find "$PRODUCT_STAGE/dist/src" -mindepth 1 -maxdepth 1 -type f -print -quit)" ] || fail "no formal JS files emitted"
run_bounded node "$STAGE/release-gate/gate.cjs" --emit-product-package-json "$STAGE" > "$PRODUCT_STAGE/package.json" || fail "cannot generate product package.json"
cp "$STAGE/package-lock.json" "$PRODUCT_STAGE/package-lock.json"
echo "step 7: exact product path set and lock synchronization"
run_bounded node "$STAGE/release-gate/gate.cjs" --check-product "$PRODUCT_STAGE" --source "$STAGE" || fail "formal product path set or shape failed"
(
	cd "$PRODUCT_STAGE"
	run_bounded env -i PATH="$PATH" HOME="$CHECK_WORK/checker-run/npm-home" npm_config_cache="$NPM_CACHE" npm_config_registry=https://registry.npmjs.org/ npm_config_userconfig="$CHECK_WORK/checker-run/npmrc-empty" npm_config_globalconfig="$CHECK_WORK/checker-run/npmrc-global-empty" npm_config_ignore_scripts=true npm ci --omit=dev --dry-run --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/
) > "$WORK/sync.log" 2>&1 || { sed -n '1,120p' "$WORK/sync.log"; fail "product package/lock synchronization failed"; }
echo "step 8: checkNoWebSocket against the private product"
run_bounded node "$STAGE/scripts/checkNoWebSocket.mjs" --dist "$PRODUCT_STAGE" || fail "checkNoWebSocket --dist failed"

echo "step 9: generated manifest compared against immutable archive-fixed expected bytes"
find "$PRODUCT_STAGE" -type f -print > "$WORK/product.found" || fail "cannot list product files"
sed "s#^$PRODUCT_STAGE/##" "$WORK/product.found" | LC_ALL=C sort > "$WORK/product.paths"
: > "$WORK/manifest.body"
while IFS= read -r rel; do
	[ -n "$rel" ] || continue
	[ -f "$PRODUCT_STAGE/$rel" ] && [ ! -L "$PRODUCT_STAGE/$rel" ] || fail "invalid product path: $rel"
	printf '%s  %s\n' "$(sha "$PRODUCT_STAGE/$rel")" "$rel" >> "$WORK/manifest.body"
done < "$WORK/product.paths"
[ -s "$WORK/manifest.body" ] || fail "empty product manifest"
run_bounded node "$STAGE/release-gate/gate.cjs" --check-manifest "$MANIFEST_PIN" "$WORK/manifest.body" || fail "manifest is missing, linked, writable, invalid, or differs from the immutable archive-fixed expected MANIFEST"
[ "$(sha "$MANIFEST_PIN")" = "$PIN_SHA" ] || fail "fixed expected MANIFEST bytes changed during build"
{
	echo "# wallet-signer formal build manifest"
	echo "# SHA-256 of each product file, sorted by path. Descriptive lines are not compared."
	cat "$WORK/manifest.body"
} > "$WORK/MANIFEST.sha256"

LOCK_SHA="$(sha "$STAGE/package-lock.json")"
MAN_SHA="$(sha "$WORK/MANIFEST.sha256")"
NODE_V="$(node -v)"
NPM_V="$(npm -v)"
TSC_V="$(node "$TOOLCHAIN/node_modules/typescript/bin/tsc" -v)"
{
	echo "# wallet-signer formal build; all inputs came from one verified archive."
	echo "source-commit $SOURCE_COMMIT"
	echo "source-remote $SOURCE_REMOTE"
	echo "source-ref $SOURCE_REF"
	echo "node $NODE_V"
	echo "npm $NPM_V"
	echo "tsc $TSC_V"
	echo "deps=npm-ci-frozen-archive"
	echo "lockfile-sha256 $LOCK_SHA"
	echo "expected-manifest-sha256 $PIN_SHA"
	echo "manifest-sha256 $MAN_SHA"
} > "$WORK/BUILD-INFO"

# Nothing is published until every gate, compile, shape, dependency and MANIFEST check has passed.
mv "$PRODUCT_STAGE" "$FINAL_PRODUCT"
mv "$WORK/MANIFEST.sha256" "$FINAL_MAN"
mv "$WORK/BUILD-INFO" "$FINAL_INFO"
SUCCESS=1
echo "BUILD OK source=$SOURCE_COMMIT remote=$SOURCE_REMOTE ref=$SOURCE_REF product=$FINAL_PRODUCT manifest=$FINAL_MAN build-info=$FINAL_INFO deps=npm-ci-frozen-archive"
