/**
 * CL payout limits. Single source for the per-source-block cap.
 *
 * CL_SOURCE_BLOCK_CAP_WEI: 4 CNET (4e18 wei) of CL payments per source block, counted over every route together
 * (settle, pool and project-wallet withdrawNative). The DAEMON is the authority: clBlockCap.ts decides admission from the
 * block's withdrawals alone, so restarts, rescans and the three routes give the same answer. The signer no longer keeps its
 * own per-block total (no second line of defence there); the signer-side check is removed in the signer batch.
 * The daemon-side helpers that still read this constant (assertAmountCapOrAbort, packEntriesUnderAmountCap,
 * peelIndividuallyOverCap) are kept as assertions: after block admission they must never trigger.
 * The boundary is checked by the daemon tests in clBlockCap.test.ts.
 */
export const CL_SOURCE_BLOCK_CAP_WEI = 4_000_000_000_000_000_000n
