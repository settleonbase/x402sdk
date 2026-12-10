# x402sdk API server frozen source QA gate

Version: `x402sdk-api-server-qa-identifiers-v1` (`qa-identifier-list.json`).

## Run

Run the checker on an already extracted source tree (for example, a `git archive` export):

```sh
node packaging/api-server/release-gate/frozen-source-check.cjs <source-tree>
node packaging/api-server/release-gate/frozen-source-check.cjs <candidate-tree> --baseline <baseline-tree>
node packaging/api-server/release-gate/frozen-source-check.cjs --selftest [--work <temporary-directory>]
```

An absolute scan reports all active findings and exits 1 if any exist. Baseline mode reports only findings present in the candidate and absent from the baseline. Its comparison key is gate ID, relative path and complete source line, so line-number-only movement does not create a new finding. `--selftest` generates disposable samples at runtime, requires every negative control to fail the scan, and verifies an unplanted positive control passes; it exits 2 if a control assertion fails.

## Scan scope

The formal build runs `tsc --outDir dist` (`package.json` `build`). The checker mirrors the `tsconfig.json` input set: all `src/**/*.ts`, plus `src/localServer/num.js` and `src/localServer/workers/sw.ts.old`, excluding `src/**/*.test.ts`. It scans this full compiler input set rather than only the API runtime dependency closure. The `stealth-browser` script starts `dist/endpoint/stealthBrowserDaemon.js`, whose TypeScript source is in the same set. The checker directory and `packaging/cl-payout-v2/release-gate/` are explicitly excluded in the list; both are outside `src/` and outside the configured build inputs.

## Findings and waivers

Each gate has an `id`, `pattern`, and `what` in the JSON list. A waiver must be a single object with `id`, exact `file`, and either `lineSha256` (SHA-256 of the complete UTF-8 source line) or `snippet` (exact non-empty source text), plus a non-empty `reason`. Directory-wide or file-wide waivers are not supported. Stale waivers are reported as errors. Update the list version when changing the rules and review each waiver individually.

The `// @qa-begin` and `// @qa-end` markers match the CL payout gate convention. This API gate and `packaging/cl-payout-v2/release-gate/` coexist and do not replace one another: the CL gate covers its registered payout closure, while this gate covers the complete API server TypeScript build input set.
