# CL test directory (`test/cl-qa-seam`)

QA seam tests (345 cases) are on the registered local branch `qa/cl-pay-harness`. This directory keeps only the
main-side tests that use no QA seam:

- `clFreshStart.test.ts`: start-path tests. The Linux-only case is skipped on darwin.
- `vdrBoundaryFix.test.ts`
- `guardianDb.test.ts`, `guardianDbIndex.test.ts`, `guardianSync.test.ts`: guardian library tests. They use
  `memGuardianStore.ts`, a test-side `GuardianStore` built on the production `FileGuardianStore` in a private temporary
  directory. The production module has no in-memory store.

The main product source carries no test-only seam. Tests that need one run on `qa/cl-pay-harness` and are not kept in this
directory.

The suite runner (`packaging/cl-payout-v2/cl-suite/run.sh`) reads `packaging/cl-payout-v2/cl-suite/files.txt`, the list of
test files it compiles and runs.
