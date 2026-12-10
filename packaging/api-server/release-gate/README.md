# x402sdk API server source gates

Rule-list version: `x402sdk-api-server-qa-identifiers-v2`. The JSON contains separate `gates` for QA code and `domainRules` for the retired domain. `domain-check.cjs` is not part of the QA zero-hit result.

## QA source check

```sh
node packaging/api-server/release-gate/frozen-source-check.cjs <source-tree>
node packaging/api-server/release-gate/frozen-source-check.cjs <candidate-tree> --baseline <baseline-tree>
node packaging/api-server/release-gate/frozen-source-check.cjs --selftest [--work <temporary-directory>]
```

The source tree must be a complete archive export containing `package.json`, `tsconfig.json`, and a non-empty `src/`. The checker verifies the registered `build`, `start`, and `stealth-browser` scripts plus the configured TypeScript include/exclude, `allowJs`, `rootDir`, and `moduleResolution`. It selects the configured include set and follows relative static imports, literal dynamic imports, and literal `require()` calls into JavaScript/TypeScript source extensions. It rejects source symlinks and test-only files pulled into the production compiler graph. The scan excludes only the paths listed in the JSON and reports them on each run.

For merge preflight, `--baseline` compares finding multisets by gate ID, relative path, and complete source line. Repeated findings are counted, and waiver validation errors are never removed by baseline comparison. For a formal build, use an absolute scan and require zero findings. Never pass `--baseline` for a deployment build. Build from the exact complete commit already pushed to the approved GitHub branch; check the full commit and a clean checkout before archiving. Do not scan `dist/` or the tracked legacy `build/` output in place of frozen source. Check the lockfile and any build settings separately; the checker verifies the registered scripts and TypeScript input contract.

The checker reports the list version, list and checker SHA-256, scan mode, scanned file count, exclusions, built-in negative-control result, findings, and a final `RESULT` line. Exit codes are `0` PASS, `1` source findings or invalid/stale waivers, `2` arguments or source input errors, `3` negative-control assertion failure, and `4` internal/configuration error. `--selftest` creates a task-local disposable child directory and removes only that child after completion; the supplied `--work` parent remains.

## Domain check

```sh
node packaging/api-server/release-gate/domain-check.cjs <source-tree>
node packaging/api-server/release-gate/domain-check.cjs <candidate-tree> --baseline <baseline-tree>
node packaging/api-server/release-gate/domain-check.cjs --selftest [--work <temporary-directory>]
```

This independent check uses the same compiler input graph and validates the same build contract. It reports `beamio.app` URL hosts and standalone domain names as `domain-code` or `domain-comment`, with multiset absolute/baseline modes. `/var/www/*.beamio.app/` filesystem paths and `com.beamio.app` application IDs are excluded. Existing domain findings are tracked separately and do not count as QA identifiers or alter the QA gate's absolute-zero requirement.

## Ownership and limits

The `// @qa-begin` / `// @qa-end` marker convention matches the CL payout gate. The API checker and `packaging/cl-payout-v2/release-gate/` coexist and do not replace one another. The checker and CL release-gate directories are explicitly listed as exclusions because they are gate tooling outside the API compiler source set.

This checker covers the API `tsc` source input graph. It does not inspect systemd unit files or lockfile content; verify those as part of the build/release review. Systemd service definitions belong to service deployment review. `scripts/kubo-ingest/conet_kubo_ingest.py`, `scripts/*.mjs`, and `check-gb-mining.js` are operations-script checks; `packages/wallet-signer/` is governed by its own package build and CL gate. These paths do not enter this API compiler input set. No checker approval authorizes a push or deployment.
