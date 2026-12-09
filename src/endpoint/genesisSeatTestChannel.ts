/**
 * Genesis node-seat test channel, beamioServer side. The two constants were moved here verbatim from
 * src/chainAddresses.ts: the name, the value and the behaviour are unchanged. The validator CL daemon does not import this module.
 */

/**
 * E2E test gate for `/usdc-topup?...&workflow=genesisNodeSeat&test=…`.
 * When body `test` matches, Cluster settles **4.00 USDC** (1/1000 seat) then runs
 * `genesisNodeSeatFulfill` with vault `testMode=true` (micro split).
 *
 * **Third-party**: code-only (`test=332266`); no buyer allowlist on API.
 * **PWA**: client attaches `test` only for buyers on SilentPassUI
 * `GENESIS_NODE_SEAT_PWA_TEST_BUYER_WHITELIST`. Disabled forever after on-chain
 * `disableSaleTestMode`.
 */
export const GENESIS_NODE_SEAT_TEST_CODE = '332266'
/** Test-mode settle amount per seat (4.00 USDC = 3.88 + 0.12, 6 decimals) */
export const GENESIS_NODE_SEAT_TEST_USDC6 = 4_000_000n
