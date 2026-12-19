#!/bin/bash
# 复现 cl-payout-v2 当前发布包。校验清单为 MANIFEST.expected.sha256（当前包）。
# 冻结包 88cdc832 的原清单已移为历史文件 MANIFEST.frozen-88cdc832.sha256，不参与校验。
# 编译器：packaging/cl-payout-v2/tsconfig.json（Claim reporter 闭包），typescript 5.8.3。
# production source is copied into OUT and checked as shipped by the release gate (zero QA markers) before compilation; nothing is rewritten at build time.
# 依赖：packaging/cl-payout-v2/package.json 与 package-lock.json，精确钉版。
#   未给 NM 时，在 $OUT/.deps 内执行 npm ci --ignore-scripts，BUILD-INFO 记 deps=npm-ci（可发布）。
#   给了 NM（须为干净依赖树）时记 deps=nm，仅供本地复现，不可发布。
# 源码提交：SOURCE_COMMIT 给定时须为完整 40 位小写 sha；未给时取包所在仓库的 HEAD，且工作树须无未提交改动。
#   在仓库内给定 SOURCE_COMMIT 时，还须等于仓库 HEAD，且工作树无未提交改动；导出目录（无 .git）不做此核对。
# OUT 须不存在或为空，且位于仓库之外。任一步失败时清除本次在 OUT 下建立的 cl-payout-v2、.deps、build、production-src、tsconfig.production.json、npm-sync.log、nws-verify、MANIFEST.sha256 与 BUILD-INFO。
# 用法：OUT=<仓库外输出目录> [NM=<干净依赖树 node_modules>] [SOURCE_COMMIT=<40 位小写 sha>] [VERIFY_NWS=1] bash packaging/cl-payout-v2/build.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$ROOT/packaging/cl-payout-v2"
: "${OUT:?set OUT to an output directory outside the repository}"
if [ -e "$OUT" ] && [ -n "$(ls -A "$OUT" 2>/dev/null)" ]; then echo "FATAL: OUT is not empty: $OUT"; exit 2; fi
ROOT_P="$(cd "$ROOT" && pwd -P)"
# The location is judged before OUT is created: the nearest existing ancestor is resolved, and the missing rest of the path is appended.
OUT_ANCESTOR="${OUT%/}"
OUT_TAIL=""
while [ ! -d "$OUT_ANCESTOR" ]; do OUT_TAIL="/$(basename "$OUT_ANCESTOR")$OUT_TAIL"; OUT_ANCESTOR="$(dirname "$OUT_ANCESTOR")"; done
case "$OUT_TAIL" in */..|*/../*|*/.|*/./*) echo "FATAL: OUT must not contain . or .. in its missing part"; exit 2 ;; esac
OUT_ANCESTOR_P="$(cd "$OUT_ANCESTOR" && pwd -P)"
OUT_CANON="${OUT_ANCESTOR_P%/}${OUT_TAIL}"
case "$OUT_CANON/" in "$ROOT_P"/*) echo "FATAL: OUT must be outside the repository"; exit 2 ;; esac
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd -P)"
SHA=$(command -v sha256sum >/dev/null 2>&1 && echo "sha256sum" || echo "shasum -a 256")
rv() { node -p "require('$NM/$1/package.json').version" 2>/dev/null || echo ABSENT; }
# 源码提交：记入 BUILD-INFO。
if [ -n "${SOURCE_COMMIT:-}" ]; then
  printf '%s\n' "$SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' || { echo "FATAL: SOURCE_COMMIT must be a full 40-character lowercase commit"; exit 2; }
  if [ -e "$ROOT/.git" ]; then
    REPO_HEAD="$(cd "$ROOT" && git rev-parse --verify -q HEAD)" || { echo "FATAL: git rev-parse HEAD failed"; exit 2; }
    [ "$SOURCE_COMMIT" = "$REPO_HEAD" ] || { echo "FATAL: SOURCE_COMMIT is not the repository HEAD"; exit 2; }
    [ -z "$(cd "$ROOT" && git status --porcelain)" ] || { echo "FATAL: the repository has uncommitted changes"; exit 2; }
  fi
else
  HEAD_SHA="$(cd "$HERE" && git rev-parse --verify -q HEAD 2>/dev/null)" || { echo "FATAL: SOURCE_COMMIT is unset and the package is not in a git repository"; exit 2; }
  DIRTY="$(cd "$HERE" && git status --porcelain)" || { echo "FATAL: git status failed"; exit 2; }
  [ -z "$DIRTY" ] || { echo "FATAL: the repository has uncommitted changes; commit them or set SOURCE_COMMIT"; exit 2; }
  printf '%s\n' "$HEAD_SHA" | grep -Eq '^[0-9a-f]{40}$' || { echo "FATAL: HEAD is not a full 40-character lowercase commit"; exit 2; }
  SOURCE_COMMIT="$HEAD_SHA"
fi
# 静态核对（不依赖 NM）：直接依赖精确钉版且与锁一致；锁条目须来自 registry.npmjs.org 并带 integrity；来源不得为 file:、link: 或 git+。
lock_check() {
node - "$HERE/package.json" "$HERE/package-lock.json" "${1:-}" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [pkgPath, lockPath, nmDir] = process.argv.slice(2)
const pkgText = fs.readFileSync(pkgPath, 'utf8')
const lockText = fs.readFileSync(lockPath, 'utf8')
const pkg = JSON.parse(pkgText)
const lock = JSON.parse(lockText)
const problems = []
const canon = (o) => JSON.stringify(Object.keys(o || {}).sort().map((k) => [k, o[k]]))
const runtime = pkg.dependencies || {}
const buildTime = pkg.devDependencies || {}
const direct = { ...runtime, ...buildTime }
if (Object.keys(runtime).sort().join(',') !== 'colors,ethers') problems.push('dependencies must be exactly colors and ethers')
if (Object.keys(buildTime).sort().join(',') !== '@types/node,typescript') problems.push('devDependencies must be exactly @types/node and typescript')
if (pkg.scripts !== undefined) problems.push('package.json must not declare scripts')
for (const field of ['optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'overrides', 'workspaces']) {
  if (Object.prototype.hasOwnProperty.call(pkg, field)) problems.push(`package.json must not declare ${field}`)
}
for (const [name, range] of Object.entries(direct)) {
  if (!/^\d+\.\d+\.\d+$/.test(range)) problems.push(`${name} is not an exact version: ${range}`)
}
const packages = lock.packages || {}
if (lock.lockfileVersion !== 3) problems.push(`lockfileVersion ${lock.lockfileVersion}, expected 3`)
if (!packages['']) problems.push('lock has no root entry')
else {
  if (canon(packages[''].dependencies) !== canon(runtime)) problems.push('lock root dependencies differ from package.json')
  if (canon(packages[''].devDependencies) !== canon(buildTime)) problems.push('lock root devDependencies differ from package.json')
}
for (const [name, range] of Object.entries(direct)) {
  const entry = packages[`node_modules/${name}`]
  if (!entry) {
    problems.push(`lock has no entry for ${name}`)
    continue
  }
  if (entry.version !== range) problems.push(`lock ${name} ${entry.version} differs from package.json ${range}`)
  if (nmDir) {
    let installed = 'ABSENT'
    try {
      installed = JSON.parse(fs.readFileSync(path.join(nmDir, name, 'package.json'), 'utf8')).version
    } catch {
      installed = 'ABSENT'
    }
    if (installed !== entry.version) problems.push(`NM ${name} ${installed} differs from lock ${entry.version}`)
  }
}
for (const [key, v] of Object.entries(packages)) {
  if (key === '') continue
  if (!key.startsWith('node_modules/')) problems.push(`lock path outside node_modules: ${key}`)
  if (v.link) problems.push(`lock link entry: ${key}`)
  if (typeof v.resolved !== 'string' || !v.resolved.startsWith('https://registry.npmjs.org/')) problems.push(`lock resolved not from registry.npmjs.org: ${key}`)
  if (typeof v.integrity !== 'string' || !v.integrity.startsWith('sha512-')) problems.push(`lock integrity is not sha512: ${key}`)
}
if (/file:|link:|git\+/.test(lockText)) problems.push('lock contains a file:, link: or git+ source')
for (const p of problems) console.log(`MISMATCH ${p}`)
process.exit(problems.length ? 1 : 0)
NODE
}
lock_check "" || { echo "FATAL: package.json and package-lock.json are not pinned or not consistent"; exit 2; }
CREATED_LINK=0
cleanup_on_exit() {
  rc=$?
  if [ "$rc" -ne 0 ]; then rm -rf "$OUT/cl-payout-v2" "$OUT/.deps" "$OUT/MANIFEST.sha256" "$OUT/BUILD-INFO" "$OUT/build" "$OUT/production-src" "$OUT/tsconfig.production.json" "$OUT/npm-sync.log" "$OUT/nws-verify"; fi
  if [ "$CREATED_LINK" = "1" ]; then rm -f "$ROOT/node_modules"; fi
}
trap cleanup_on_exit EXIT
trap 'exit 1' HUP INT TERM
rm -rf "$OUT/build" "$OUT/cl-payout-v2" "$OUT/production-src" "$OUT/tsconfig.production.json" "$OUT/.deps" "$OUT/BUILD-INFO"
mkdir -p "$OUT" "$OUT/production-src"
OUT="$(cd "$OUT" && pwd -P)"
if [ -n "${NM:-}" ]; then
  [ -d "$NM" ] || { echo "FATAL: NM is not a directory"; exit 2; }
  NM="$(cd "$NM" && pwd -P)"
  DEPS=nm
  echo "dependencies: NM given (local reproduction only; BUILD-INFO deps=nm is not releasable)"
else
  DEPS=npm-ci
  mkdir -p "$OUT/.deps"
  cp "$HERE/package.json" "$HERE/package-lock.json" "$OUT/.deps/"
  (cd "$OUT/.deps" && npm ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/) || { echo "FATAL: npm ci failed"; exit 2; }
  NM="$OUT/.deps/node_modules"
  echo "dependencies: npm ci --ignore-scripts from package-lock.json"
fi
[ "$(rv typescript)" = "5.8.3" ] || { echo "FATAL typescript=$(rv typescript), expected 5.8.3"; exit 2; }
[ "$(rv ethers)" = "6.16.0" ] || { echo "FATAL ethers=$(rv ethers), expected 6.16.0"; exit 2; }
[ "$(rv colors)" = "1.4.0" ] || { echo "FATAL colors=$(rv colors), expected 1.4.0"; exit 2; }
[ "$(rv @types/node)" != "ABSENT" ] || { echo "FATAL @types/node missing"; exit 2; }
[ -f "$NM/@types/node/package.json" ] || { echo "FATAL @types/node/package.json not in NM"; exit 4; }
lock_check "$NM" || { echo "FATAL: the installed dependencies differ from package-lock.json"; exit 2; }
if [ ! -e "$ROOT/node_modules" ] && [ ! -L "$ROOT/node_modules" ]; then ln -s "$NM" "$ROOT/node_modules"; CREATED_LINK=1; fi
if [ ! -L "$ROOT/node_modules" ] || [ "$(readlink "$ROOT/node_modules")" != "$NM" ]; then echo "FATAL: $ROOT/node_modules must be a symlink to NM=$NM"; exit 4; fi
for p in ethers colors; do
  r=$(cd "$ROOT" && node -p "require.resolve('$p')" 2>/dev/null || echo none)
  case "$r" in "$NM"/*) ;; *) echo "FATAL: $p does not resolve inside NM (got: $r)"; exit 4 ;; esac
done
cp -R "$ROOT/src/." "$OUT/production-src/"
# Preserve the reviewed reporter's configuration source only in this build closure.
cp "$HERE/chainAddresses.build-source.ts" "$OUT/production-src/chainAddresses.ts"
ln -s "$NM" "$OUT/production-src/node_modules"
(cd "$HERE/release-gate" && $SHA -c GATE.expected.sha256 >/dev/null) || { echo "FATAL: release gate files do not match GATE.expected.sha256"; exit 7; }
node "$HERE/release-gate/gate.cjs" "$OUT/production-src" || { echo "FATAL: release gate failed"; exit 7; }
node - "$HERE/tsconfig.json" "$OUT/tsconfig.production.json" "$OUT/production-src" <<'NODE'
const fs = require('node:fs')
const path = require('node:path')
const [inputPath, outputPath, sourceRoot] = process.argv.slice(2)
const config = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
config.compilerOptions.rootDir = sourceRoot
config.files = config.files.map((file) => path.join(sourceRoot, file.replace(/^\.\.\/\.\.\/src\//, '')))
fs.writeFileSync(outputPath, `${JSON.stringify(config, null, 2)}\n`)
NODE
node "$NM/typescript/bin/tsc" -p "$OUT/tsconfig.production.json" --outDir "$OUT/build"
node "$HERE/release-gate/regression-checks.cjs" "$OUT/build" || { echo "FATAL: regression checks failed"; exit 8; }
REPORTER_BUILD="$OUT/build/endpoint/validatorClRewardPayoutReporter.js"
grep -Fq "CLAIM_DISPATCH_ONLY_FROM_RELEASED_RESIDENT" "$REPORTER_BUILD" || { echo "FATAL: Claim release guard missing"; exit 5; }
grep -Fq "scheduleRetainedBatchObservation(state);" "$REPORTER_BUILD" || { echo "FATAL: Claim retained-intent observation call missing"; exit 5; }
SIGNER_BUILD="$OUT/build/endpoint/vdrPayoutSigner.js"
grep -Fq "clSourceRows: tx.clSourceRows" "$SIGNER_BUILD" || { echo "FATAL: Claim source row binding missing"; exit 5; }
grep -Fq "SIGNER_TRANSACTION_METHOD = 'signer_sendTransaction';" "$SIGNER_BUILD" || { echo "FATAL: Claim must use the verified generic signer_sendTransaction route"; exit 5; }
if grep -Eq "signer_sendClPayout|labMiningPoolPayoutSigner|validatorLabMiningPoolClPayoutReporter|withSettleWallet|new ethers\.Wallet" "$REPORTER_BUILD" "$SIGNER_BUILD"; then
  echo "FATAL: Claim production closure contains the retired Lab/local-wallet signer path"; exit 5
fi
# Legacy open-intent drop: the migration module must carry its count and digest guards; the CLI must name the explicit switch.
MIGRATE_BUILD="$OUT/build/endpoint/clLedgerMigrateV3.js"
MIGRATE_CLI_BUILD="$OUT/build/endpoint/clLedgerMigrateV3Cli.js"
grep -Fq "LEGACY_DROP_COUNT_MISMATCH" "$MIGRATE_BUILD" || { echo "FATAL: legacy drop count guard missing"; exit 5; }
grep -Fq "LEGACY_DROP_LIST_MISMATCH" "$MIGRATE_BUILD" || { echo "FATAL: legacy drop digest guard missing"; exit 5; }
grep -Fq "CL_MIGRATE_DROP_LEGACY_OPEN_INTENTS" "$MIGRATE_CLI_BUILD" || { echo "FATAL: legacy drop switch missing from the migration CLI"; exit 5; }
PKG="$OUT/cl-payout-v2"; mkdir -p "$PKG/dist/endpoint" "$PKG/signer/dist/src"
for f in endpoint/validatorClRewardPayoutReporter.js endpoint/clBlockCap.js endpoint/clBlockPorts.js endpoint/clCatchupWorker.js endpoint/clLaneReadiness.js endpoint/guardianChainVerify.js endpoint/clDirectResolution.js endpoint/clResolution.js endpoint/clProjectPubkeys.js endpoint/clLimits.js endpoint/clPaymentHttps.js endpoint/clWithdrawBatch.js endpoint/clWithdrawEngine.js endpoint/clWithdrawIntents.js endpoint/clWithdrawSigner.js endpoint/claimStopControl.js endpoint/clPayClassify.js endpoint/ignoredSidecar.js endpoint/batchEvidenceGate.js endpoint/clIntervalModel.js endpoint/clLedgerMigrateV3.js endpoint/clLedgerMigrateV3Cli.js endpoint/vdrDualCursor.js endpoint/vdrPayoutSigner.js chainAddresses.js logger.js onchainTxSerialQueue.js endpoint/clRegroupWiring.js endpoint/clScanGate.js endpoint/clSettlementRecover.js endpoint/clSignerProbe.js endpoint/clSignerReplyMap.js endpoint/clSignerStandby.js endpoint/clSignerStandbyDriver.js endpoint/clSignerStandbyRuntime.js endpoint/clSubmissionPool.js endpoint/clWorkerSchedule.js endpoint/clUnsentRegroup.js endpoint/clWithdrawProofStatus.js endpoint/clBlockBatches.js endpoint/clBlockLines.js endpoint/clBlockLoop.js endpoint/clBlockSend.js endpoint/clBlockWiring.js endpoint/clLightState.js endpoint/clRewardBill.js; do cp "$OUT/build/$f" "$PKG/dist/$f"; done
cp "$HERE/resident-entry.mjs" "$HERE/STARTUP.txt" "$HERE/package.json" "$HERE/package-lock.json" "$PKG/"
# Project pubkey list: shipped inside the package; the code pins its SHA256 and count, and the runtime checks both.
PUBKEYS_SRC="$ROOT/deployments/conet-lab-mining-pool-pubkeys.json"
PUBKEYS_PINNED_SHA256="5aee231a3d9337cb6b65d6d4d0b39293fcdc475c89737d5ea147bace4cb2584d"
[ -f "$PUBKEYS_SRC" ] || { echo "FATAL: project pubkey list missing: $PUBKEYS_SRC"; exit 6; }
[ "$($SHA "$PUBKEYS_SRC" | cut -d' ' -f1)" = "$PUBKEYS_PINNED_SHA256" ] || { echo "FATAL: project pubkey list does not match the pinned SHA256"; exit 6; }
mkdir -p "$PKG/deployments"
cp "$PUBKEYS_SRC" "$PKG/deployments/conet-lab-mining-pool-pubkeys.json"
if [ "${VERIFY_NWS:-0}" = "1" ]; then
  rm -rf "$OUT/nws-verify"
  node "$NM/typescript/bin/tsc" -p "$HERE/noWebSocket-src/tsconfig.json" --outDir "$OUT/nws-verify"
  cmp -s "$OUT/nws-verify/src/noWebSocket.js" "$HERE/vendor/noWebSocket.js" || { echo "FATAL: noWebSocket source does not reproduce vendor"; exit 3; }
  echo "noWebSocket source reproduces vendor/noWebSocket.js byte-identical"
fi
cp "$HERE/vendor/noWebSocket.js" "$PKG/signer/dist/src/noWebSocket.js"
# 产物内依赖须与锁一致：在产物目录做只读同步检查（不安装、不写锁），输出写在包目录之外。
(cd "$PKG" && npm ci --omit=dev --dry-run --ignore-scripts --no-audit --no-fund) > "$OUT/npm-sync.log" 2>&1 || { cat "$OUT/npm-sync.log"; echo "FATAL: product package.json and package-lock.json are out of sync"; exit 9; }
(cd "$PKG" && $SHA -c "$HERE/MANIFEST.expected.sha256")
NODE_PATH="$NM" node "$HERE/verify-production-closure.cjs" "$PKG" "$HERE/MANIFEST.expected.sha256"
# Product manifest: the sha256 of every product file, written beside the product (outside its tree). BUILD-INFO records its sha256.
(cd "$PKG" && find . -type f | LC_ALL=C sort | xargs $SHA) > "$OUT/MANIFEST.sha256"
MANIFEST_SHA="$($SHA "$OUT/MANIFEST.sha256" | cut -d' ' -f1)"
# BUILD-INFO 写在包目录之外，记录源码提交、工具链、依赖来源与锁哈希。
LOCK_SHA="$($SHA "$HERE/package-lock.json" | cut -d' ' -f1)"
NODE_V="$(node -v)"
NPM_V="$(npm -v)"
TSC_V="$(node "$NM/typescript/bin/tsc" -v)"
{
  echo "# CL payout v2 build information. Not compared by the release gate."
  echo "source-commit $SOURCE_COMMIT"
  echo "node $NODE_V"
  echo "npm $NPM_V"
  echo "tsc ${TSC_V#Version }"
  echo "deps=$DEPS"
  echo "lockfile-sha256 $LOCK_SHA"
  echo "manifest-sha256 $MANIFEST_SHA"
  if [ "$DEPS" = npm-ci ]; then
    echo "releasable: yes (dependencies installed by npm ci from package-lock.json)"
  else
    echo "releasable: no (deps=nm links a local node_modules; local reproduction only, never register or deploy)"
  fi
} > "$OUT/BUILD-INFO"
if [ "$CREATED_LINK" = "1" ]; then rm -f "$ROOT/node_modules"; fi
echo "REPRODUCED: $PKG (typescript 5.8.3, manifest matches MANIFEST.expected.sha256, deps=$DEPS)"
