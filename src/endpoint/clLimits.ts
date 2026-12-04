/**
 * CL payout limits. Single source for the per-source-block cap (CL-1204D R21, R22).
 *
 * CL_SOURCE_BLOCK_CAP_WEI: 4 CNET (4e18 wei) of CL payments per source block, counting what is already sent,
 * in flight and this request. The signer computes its own cap as 10 x CL_REWARD_WEI (CL_SOURCE_CAP_WEI) and is the
 * authoritative running total; the reporter checks this constant before it sends. The boundary is checked by named cases on
 * each side: signer packages/wallet-signer/test/clBlockCapT7.test.ts (T7-S-b: exactly 4 CNET is admitted, one wei more is
 * refused) and daemon src/endpoint/clBlockCapDaemon.test.ts (T7-D-c: the rows of one block reach exactly 4 CNET, and the next
 * gwei is refused by the signer). There is no per-row limit.
 */
export const CL_SOURCE_BLOCK_CAP_WEI = 4_000_000_000_000_000_000n
