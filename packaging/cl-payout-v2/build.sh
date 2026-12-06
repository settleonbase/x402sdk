#!/bin/bash
# 复现 cl-payout-v2 当前发布包。校验清单为 MANIFEST.expected.sha256（当前包）。
# 冻结包 88cdc832 的原清单已移为历史文件 MANIFEST.frozen-88cdc832.sha256，不参与校验。
# 编译器：packaging/cl-payout-v2/tsconfig.json（Claim reporter 闭包），typescript 5.8.3。
# production source is copied into OUT; QA-marked ranges are removed there by the release gate before compilation.
# 依赖：NM 须为干净依赖树，至少含 typescript@5.8.3、ethers@6.16.0、colors@1.4.0、@types/node（及 ethers 传递依赖）。
# 用法：OUT=<仓库外输出目录> NM=<干净依赖树 node_modules> [VERIFY_NWS=1] bash packaging/cl-payout-v2/build.sh
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HERE="$ROOT/packaging/cl-payout-v2"
: "${OUT:?set OUT to an output directory outside the repository}"
: "${NM:?set NM to a clean node_modules directory}"
rv() { node -p "require('$NM/$1/package.json').version" 2>/dev/null || echo ABSENT; }
[ "$(rv typescript)" = "5.8.3" ] || { echo "FATAL typescript=$(rv typescript), expected 5.8.3"; exit 2; }
[ "$(rv ethers)" = "6.16.0" ] || { echo "FATAL ethers=$(rv ethers), expected 6.16.0"; exit 2; }
[ "$(rv colors)" = "1.4.0" ] || { echo "FATAL colors=$(rv colors), expected 1.4.0"; exit 2; }
[ "$(rv @types/node)" != "ABSENT" ] || { echo "FATAL @types/node missing"; exit 2; }
[ -f "$NM/@types/node/package.json" ] || { echo "FATAL @types/node/package.json not in NM"; exit 4; }
SHA=$(command -v sha256sum >/dev/null 2>&1 && echo "sha256sum" || echo "shasum -a 256")
CREATED_LINK=0
trap 'if [ "$CREATED_LINK" = "1" ]; then rm -f "$ROOT/node_modules"; fi' EXIT
if [ ! -e "$ROOT/node_modules" ] && [ ! -L "$ROOT/node_modules" ]; then ln -s "$NM" "$ROOT/node_modules"; CREATED_LINK=1; fi
if [ ! -L "$ROOT/node_modules" ] || [ "$(readlink "$ROOT/node_modules")" != "$NM" ]; then echo "FATAL: $ROOT/node_modules must be a symlink to NM=$NM"; exit 4; fi
for p in ethers colors; do
  r=$(cd "$ROOT" && node -p "require.resolve('$p')" 2>/dev/null || echo none)
  case "$r" in "$NM"/*) ;; *) echo "FATAL: $p does not resolve inside NM (got: $r)"; exit 4 ;; esac
done
rm -rf "$OUT/build" "$OUT/cl-payout-v2" "$OUT/production-src" "$OUT/tsconfig.production.json"; mkdir -p "$OUT" "$OUT/production-src"
cp -R "$ROOT/src/." "$OUT/production-src/"
# Preserve the reviewed reporter's configuration source only in this build closure.
cp "$HERE/chainAddresses.build-source.ts" "$OUT/production-src/chainAddresses.ts"
ln -s "$NM" "$OUT/production-src/node_modules"
(cd "$HERE/release-gate" && $SHA -c GATE.expected.sha256 >/dev/null) || { echo "FATAL: release gate files do not match GATE.expected.sha256"; exit 7; }
node "$HERE/release-gate/gate.cjs" "$OUT/production-src" || { echo "FATAL: release gate failed"; exit 7; }
node "$HERE/release-gate/strip-marked.cjs" "$OUT/production-src"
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
grep -Fq "scheduleRetainedP4Observation(state);" "$REPORTER_BUILD" || { echo "FATAL: Claim retained-intent observation call missing"; exit 5; }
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
for f in endpoint/validatorClRewardPayoutReporter.js endpoint/clGuardianDriver.js endpoint/clLimits.js endpoint/clPaymentHttps.js endpoint/claimStopControl.js endpoint/clPayClassify.js endpoint/ignoredSidecar.js endpoint/guardianDb.js endpoint/guardianEvents.js endpoint/guardianSync.js endpoint/p4ReviewDisposition.js endpoint/unresolvedSidecar.js endpoint/clIntervalModel.js endpoint/clLedgerMigrateV3.js endpoint/clLedgerMigrateV3Cli.js endpoint/vdrDualCursor.js endpoint/vdrPayoutSigner.js chainAddresses.js logger.js onchainTxSerialQueue.js; do cp "$OUT/build/$f" "$PKG/dist/$f"; done
cp "$HERE/resident-entry.mjs" "$HERE/STARTUP.txt" "$HERE/package.json" "$PKG/"
# Project pubkey list (CL-1204D): shipped inside the package; the code pins its SHA256 and count, and the runtime checks both.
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
(cd "$PKG" && $SHA -c "$HERE/MANIFEST.expected.sha256")
NODE_PATH="$NM" node "$HERE/verify-production-closure.cjs" "$PKG" "$HERE/MANIFEST.expected.sha256"
if [ "$CREATED_LINK" = "1" ]; then rm -f "$ROOT/node_modules"; fi
echo "REPRODUCED: $PKG (typescript 5.8.3, manifest matches MANIFEST.expected.sha256)"
