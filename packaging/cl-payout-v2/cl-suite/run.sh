#!/bin/bash
# Runs the 54-file CL suite (files.txt) against the source tree of this repository.
# Usage: OUT=<directory outside the repository> NM=<node_modules with typescript 5.8.3, ethers 6.16.0, colors 1.4.0> \
#        bash packaging/cl-payout-v2/cl-suite/run.sh
# Environment set by this script: CL_TEST_PROJECT_PUBKEYS_FILE (repository deployments file),
# CONET_LAB_DENY_LIST_FILE (synthetic fixture in this directory). LAB_SRC_DIR is not needed: the .ts sources are copied
# next to the compiled tests, which is where those tests read them from.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
: "${OUT:?set OUT to a directory outside the repository}"
: "${NM:?set NM to a node_modules directory with typescript}"
rm -rf "$OUT/suite" && mkdir -p "$OUT/suite"
cp -R "$ROOT/src" "$OUT/suite/src"
cp -R "$ROOT/test" "$OUT/suite/test"
ln -s "$NM" "$OUT/suite/node_modules"
cd "$OUT/suite"
{
  echo '{ "compilerOptions": { "target": "ES2022", "moduleResolution": "nodenext", "module": "nodenext",'
  echo '  "outDir": "./.testbuild", "rootDir": "./", "allowJs": true, "strict": true, "strictPropertyInitialization": false,'
  echo '  "esModuleInterop": true, "skipLibCheck": true, "forceConsistentCasingInFileNames": true, "lib": ["ES2022"],'
  echo '  "resolveJsonModule": true, "allowSyntheticDefaultImports": true },'
  echo '  "files": ['
  sed -e 's/.*/    "&"/' -e '$!s/$/,/' "$HERE/files.txt"
  echo '  ] }'
} > tsconfig.json
node node_modules/typescript/bin/tsc -p tsconfig.json
cp -R src/. .testbuild/src/
cp -R test/. .testbuild/test/
export CL_TEST_PROJECT_PUBKEYS_FILE="$ROOT/deployments/conet-lab-mining-pool-pubkeys.json"
# Production pin reads CONET_CL_PROJECT_PUBKEYS_FILE (path only; suite OUT has no deployments/).
export CONET_CL_PROJECT_PUBKEYS_FILE="$ROOT/deployments/conet-lab-mining-pool-pubkeys.json"
export CONET_LAB_DENY_LIST_FILE="$HERE/deny-list.synthetic.json"
sed -e 's#^src/#.testbuild/src/#' -e 's#^test/#.testbuild/test/#' -e 's#\.ts$#.js#' "$HERE/files.txt" > list.txt
set +e
xargs node --test --test-timeout=120000 < list.txt > results.tap 2>&1
status=$?
set -e
grep -E '^# (tests|pass|fail|skipped)' results.tap
exit $status
