import express, { Request, Response, Router} from 'express'
import {getClientIp, oracleBackoud, getOracleRequest, masterSetup, resolveBeamioBaseHttpRpcUrl, resolveBeamioConetHttpRpcUrl, submitUsdcChargeSettleIndexer} from '../util'
import { join, resolve } from 'node:path'
import fs from 'node:fs'
import {logger} from '../logger'
import type { RequestOptions } from 'node:http'
import {request} from 'node:http'
import { inspect } from 'node:util'
import Colors from 'colors/safe'
import {addUser, addFollow, removeFollow, regiestChatRoute, ipfsDataPool, ipfsDataProcess, ipfsAccessPool, ipfsAccessProcess, getLatestCards, getLatestCardsGroupedByCategory, getOwnerNftSeries, listRecentBeamioIssuedCouponSeries, listCouponIssuedNftSeriesForCardDescending, listProductionIssuedNftSeriesForCardDescending, getSeriesByCardAndTokenId, getMintMetadataForOwner, registerSeriesToDb, registerMintMetadataToDb, getCardByAddress, getNftTierMetadataByCardAndToken, upsertNftTierMetadata, updateSeriesMetadataByCardAndToken, searchUsers, FollowerStatus, getMyFollowStatus, getNfcCardByUid, getNfcCardPrivateKeyByUid, registerNfcCardToDb, provisionOrGetNfcWalletByTagId, upsertNfcBeamioUserCardHoldingsFromTrustedCards, ensureAccountRegistryBeamioAdmins, ensureAddressPgpBeamioAdmins, type BeamioLatestCardItem,
	registerBeamioTagForAddress,
	normalizeBeamioAccountName,
	isBeamioAccountNameAvailable} from '../db'
import { claimPaymentLedger, updatePaymentLedger } from '../db'
import { buildUsdcPaymentRef, confirmUsdcTransfer } from '../usdcPaymentRecord'
import { canMarkPaymentLedgerFailed } from './paymentLedgerGuards'
import {coinbaseHooks, coinbaseToken, coinbaseOfframp} from '../coinbase'
import { ethers } from 'ethers'
import { normalizeEip3009WalletSignature } from '../eip3009SignatureNormalize'
import {
	handleRegisterPushDeviceMaster,
	handleSyncChatBadgeMaster,
	handleNotifyOfflineChatMaster,
	handleVoiceCallPushMaster,
} from './offlineChatPush'
import {
	createMerchantKitCheckoutSession,
	getMerchantKitSessionStatus,
	refreshMerchantKitSessionFromStripe,
} from './merchantKitStripe'
import {
	createMerchantCardStripeAccountLink,
	createMerchantCardStripeOAuthUrl,
	completeMerchantCardStripeOAuth,
	disconnectMerchantCardStripeAccountForOwner,
	setMerchantCardStripeTopupEnabledForOwner,
	getMerchantCardStripeStatus,
	createMerchantCardStripeCheckoutSession,
	createMerchantCardStripePaymentIntent,
	createMerchantCardStripeTerminalPaymentIntent,
	createMerchantCardStripeTerminalConnectionToken,
	pollMerchantCardStripeSession,
	cancelMerchantCardStripeSession,
} from './merchantCardStripe'
import { normalizeStatusRid, statusErrorKind, statusLog, statusRouteEndLog } from './merchantCardStripeStatusSupport'
import {
	createFuelPackCheckoutSession,
	getFuelPackSessionStatus,
	refreshFuelPackSessionFromStripe,
} from './fuelPackStripe'
import {
	createEoaUsdcStripeCheckoutSession,
	getEoaUsdcStripeSessionStatus,
	refreshEoaUsdcStripeSessionFromStripe,
} from './eoaUsdcStripe'
import { claimFreeMembershipProcess } from '../MemberCard'
import { handleStripeBeamioWebhook } from './stripeBeamioHook'
import { purchasingCardPool, purchasingCardProcess, purchasingCardPreCheck, createCardPool, createCardPoolPress, applyBeamioCardShareMetadataUpdate, applyBeamioCardMerchantImageUrlUpdate, applyBeamioCardProgramImageUrlUpdate, isAllowedMerchantImageHttpsUrl, executeForOwnerPool, executeForOwnerProcess, executeForAdminPool, executeForAdminProcess, cardRedeemPool, kickCardRedeemPoolPress, cardOpenTransferPool, kickCardOpenTransferPoolPress, cardCouponOpenClaimPool, cardCouponOpenClaimProcess, cardCouponPosClaimWalletPool, cardCouponPosClaimWalletProcess, cardRedeemAdminPool, cardRedeemAdminProcess, cardClearAdminMintCounterProcess, cardTerminalSettlementClearProcess, AAtoEOAPool, AAtoEOAProcess, OpenContainerRelayPool, OpenContainerRelayProcess, OpenContainerRelayPreCheck, ContainerRelayPool, ContainerRelayProcess, ContainerRelayPreCheck, ContainerRelayPreCheckUnsigned, beamioTransferIndexerAccountingPool, beamioTransferIndexerAccountingProcess, requestAccountingPool, requestAccountingProcess, cancelRequestAccountingPool, cancelRequestAccountingProcess, claimBUnitsPool, claimBUnitsProcess, relocateBUnitsToSmartWalletPool, relocateBUnitsToSmartWalletProcess, buintRedeemAirdropPool, buintRedeemAirdropProcess, businessStartKetRedeemUserRedeemPool, businessStartKetRedeemUserRedeemProcess, businessStartKetRedeemCreatePool, businessStartKetRedeemCreateProcess, businessStartKetRedeemCancelPool, businessStartKetRedeemCancelProcess, removePOSPool, removePOSProcess, registerPOSPool, registerPOSProcess, purchaseBUnitFromBasePool, purchaseBUnitFromBaseProcess, Settle_ContractPool, settlePoolIdleSummary, ensureAAForMintTarget, ensureAAForEOA, ensureAAForEOAOnConet, createInstitutionalAaForEoa, CreateInstitutionalAaHttpError, submitAAAccountCreationViaEntryPoint, signUSDC3009ForNfcTopup, nfcTopupPreparePayload, payByNfcUidOpenContainer, payByNfcUidPrepare, payByNfcUidSignContainer, nfcLinkAppExecute, nfcLinkAppCancelExecute, nfcLinkAppClaimWithKeyExecute, nfcLinkAppPaymentBlockedForMintCalldata, startNfcLinkAppAutoCancelSweeper, signExecuteForAdminWithServiceAdmin, getBeamioUserCardFactoryGateway, couponWorkflowDebugEnabled, aaMultisigOfflineSubmitPool, kickAaMultisigOfflineSubmitProcess, aaInstitutionalV2RelayPool, kickAaInstitutionalV2RelayProcess, type AAtoEOAUserOp, type OpenContainerRelayPayload, type ContainerRelayPayload, type ContainerRelayPayloadUnsigned, type BeamioTransferRouteItem } from '../MemberCard'
import { BEAMIO_INDEXER_DIAMOND, CONET_CARD_FACTORY, USDC_BASE } from '../chainAddresses'
import { shiftSettleBase, unshiftSettleBase } from '../settleContractPool'
import { providerForUserCardChain, resolveUserCardChain } from '../beamioUserCardChain'
import { resolveAaUserOpRelayChainFromRequest } from '../aaTransferRelayChain'
import { enrichLatestCardsWithBaseErc1155PointsHolderCounts } from './enrichLatestCardsHolderCounts'
import {
	DISCOVER_FEATURED_PINNED_CARD_ADDRESSES,
	filterLatestCardsByDiscoverMerchantPolicy,
	orderLatestCardsWithDiscoverPins,
	passDiscoverFeaturedBrandsMerchantCardPolicy,
} from './latestCardsShared'
import { filterCouponSeriesRowsByDiscoverMerchantPolicy, isCouponCardDiscoverVisible } from './couponDiscoverFilter'
import { omitCardsOwnedByUnhandedAgentTemp } from './agentTempDiscoverVisibility'
import {
	kickReferralRegistryRedeemRelay,
	referralRegistryRedeemPool,
	type ReferralRegistryRedeemRelayAction,
} from '../MemberCard'
import {
	kickGenesisNodeReferralRedeemRelay,
	genesisNodeReferralRedeemPool,
	type GenesisNodeReferralRedeemAction,
} from '../genesisNodeReferralRedeem'
import { enqueueChatIndexPointerRelay } from '../chatIndexPointer'
import {
	agentCardClaimCompleteProcess,
	agentCardClaimFundTempProcess,
	enqueueAgentReferrerRelay,
} from '../agentReferrerRegistry'
import {
	gbDepinChargeUserPool,
	kickGbDepinChargeUserPoolPress,
	gbDepinAirdropAllPool,
	kickGbDepinAirdropAllPoolPress,
	startGbDepinAirdropCron,
} from '../gbDepinAirdrop'
import {
	kickTreasuryStableSwapRelay,
	treasuryStableSwapPool,
} from '../treasuryStableSwapRelay'
import {
	kickReferralRegistryAdminManagementRelay,
	referralRegistryAdminManagementPool,
	kickReferralPurchaseSplitRelay,
	referralPurchaseSplitPool,
	kickReferralRegistryMerchantShareRelay,
	referralRegistryMerchantSharePool,
	type ReferralRegistryAdminManagementAction,
} from '../MemberCard'
import {
	invalidateIssuedCouponSeriesQueryCachesForCard,
	registerIssuedCouponSeriesQueryCacheInvalidator,
} from './issuedCouponSeriesQueryCache'
import { registerLatestCardsQueryCacheInvalidator } from './latestCardsQueryCache'
import { syncIssuedCouponSocialPromotionMetadata } from './issuedCouponSocialPromotionMetadataSync'
import { isApiExcludedUserCard } from '../apiExcludedUserCards'
import { pushCardGatewayRewardPoolTask } from '../userCumulativeStatRewardPoolMaster'
import {
	kickRedeemReward13ForUsdcProcess,
	redeemReward13ForUsdcPool,
} from '../redeemReward13ForUsdc'
import {
	kickPurchaseMerchantGiftRedeemProcess,
	normalizePayWith,
	purchaseMerchantGiftRedeemPool,
} from '../purchaseMerchantGiftRedeem'
import {
	convertReward13ToProgramPointsPool,
	convertReward13ToUsdcToAaPool,
	kickConvertReward13Process,
} from '../convertReward13'
import {
	kickTopupWithReward13ContainerProcess,
	topupWithReward13ContainerPool,
} from '../topupWithReward13Container'
import { applyExcludeUserCard, warmDynamicApiExcludedUserCardsFromDb } from '../excludeUserCardApi'
import { fetchUIDAssetsForEOA, scheduleEnsureNfcBeamioTagForEoa, type FetchUIDAssetsOptions } from './getUIDAssetsLogic'
import { resolveBeamioAaForEoaWithFallback, resolveBeamioAaOnConet } from './resolveBeamioAaViaUserCardFactory'
import {
	BEAMIO_COUPON_NFT_CATEGORY,
	normalizeCouponCategoryOnTierProperties,
	normalizeCouponSeriesMetadataJson,
	metadataMatchesClientCouponCategoryFilter,
	metadataMatchesListedClientCouponFilter,
	metadataMatchesClientProductionCategoryFilter,
} from '../couponMetadataCategory'
import {
	createLongDhangConetMigrationCard,
	executeLongDhangConetMigrationAuto,
	repairLongDhangMigrationTerminalsOnly,
	runLongDhangConetMigrationBatch,
} from './longDhangConetMigration'
import {
	validatorDepositRedeemCancelPool,
	validatorDepositRedeemCancelProcess,
	validatorDepositRedeemClaimPool,
	validatorDepositRedeemClaimProcess,
	validatorDepositRedeemTransferPool,
	validatorDepositRedeemTransferProcess,
	validatorCreateTransferOrderPool,
	validatorCreateTransferOrderProcess,
	validatorCancelTransferOrderPool,
	validatorCancelTransferOrderProcess,
	validatorFulfillTransferOrderPool,
	validatorFulfillTransferOrderProcess,
	validatorDepositRedeemCreatePool,
	validatorDepositRedeemCreateProcess,
	validatorDepositRedeemClaimAirdropPool,
	validatorDepositRedeemClaimAirdropProcess,
	genesisNodeSeatFulfillPool,
	kickGenesisNodeSeatFulfillPoolPress,
	walletDepositFulfillPool,
	kickWalletDepositFulfillPoolPress,
} from './validatorDepositRedeem'
import {
	treasuryBridgeFulfillPool,
	kickTreasuryBridgeFulfillPoolPress,
} from './treasuryBridgeFulfill'
import {
	fuelPackFulfillPool,
	kickFuelPackFulfillPoolPress,
} from './fuelPackFulfill'

const masterServerPort = 1111

/** HTTP 记账 body 中的 routeItems 归一化（与 MemberCard 内存路径一致） */
function normalizeBeamioRouteItemsFromBody(raw: unknown): BeamioTransferRouteItem[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) {
		return undefined
	}
	const out: BeamioTransferRouteItem[] = []
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') {
			continue
		}
		const r = entry as Record<string, unknown>
		const asset = r.asset
		if (typeof asset !== 'string' || !ethers.isAddress(asset)) {
			continue
		}
		if (r.amountE6 == null) {
			continue
		}
		out.push({
			asset: ethers.getAddress(asset),
			amountE6: String(r.amountE6),
			assetType: typeof r.assetType === 'number' && Number.isFinite(r.assetType) ? r.assetType : Number(r.assetType ?? 0),
			source: typeof r.source === 'number' && Number.isFinite(r.source) ? r.source : Number(r.source ?? 0),
			tokenId: r.tokenId != null ? String(r.tokenId) : '0',
			itemCurrencyType:
				r.itemCurrencyType !== undefined && r.itemCurrencyType !== null ? Number(r.itemCurrencyType) : undefined,
			offsetInRequestCurrencyE6: r.offsetInRequestCurrencyE6 != null ? String(r.offsetInRequestCurrencyE6) : undefined,
		})
	}
	return out.length ? out : undefined
}

const ISSUED_NFT_START_ID = 100_000_000_000n
const BEAMIO_USER_CARD_ISSUED_NFT_ABI = [
	'function issuedNftIndex() view returns (uint256)',
	'function issuedNftTitle(uint256) view returns (bytes32)',
	'function issuedNftSharedMetadataHash(uint256) view returns (bytes32)',
	'function issuedNftValidAfter(uint256) view returns (uint64)',
	'function issuedNftValidBefore(uint256) view returns (uint64)',
	'function issuedNftMaxSupply(uint256) view returns (uint256)',
	'function issuedNftMintedCount(uint256) view returns (uint256)',
	'function issuedNftPriceInCurrency6(uint256) view returns (uint256)',
	'function isIssuedNftValid(uint256 tokenId) view returns (bool)',
	'function owner() view returns (address)',
] as const
const BASE_RPC_URL = resolveBeamioBaseHttpRpcUrl()
/**
 * Disable JSON-RPC batch (与 MemberCard.ts 一致)。base-rpc.conet.network 上游网关在 batch
 * 响应顺序与请求 id 不对齐时会让 ethers 等到 default request timeout（~30s/请求），
 * 直接表现为 Trending Now 单卡 enrichment 用 25s+ 而 base-rpc 单 call 实测仅 ~200ms。
 */
const providerBaseForLatestCards = new ethers.JsonRpcProvider(BASE_RPC_URL, undefined, { batchMaxCount: 1 })

function setOrDeleteStringField(target: Record<string, unknown>, key: string, value: string): void {
	const v = String(value ?? '').trim()
	if (v) {
		target[key] = v
		return
	}
	delete target[key]
}

function setOrDeleteBooleanField(target: Record<string, unknown>, key: string, value: boolean): void {
	if (value) {
		target[key] = true
		return
	}
	delete target[key]
}

/** Log helper: avoid dumping full URLs; show IPFS fragment hash when present. */
function summarizeCouponIconForDebugLog(icon: string | undefined): string {
	const s = String(icon ?? '').trim()
	if (!s) return '(empty)'
	const m = s.match(/hash=(0x[a-fA-F0-9]+)/i)
	if (m) return `hash=${m[1]} len=${s.length}`
	return `len=${s.length} head=${s.slice(0, 80)}`
}

/** When `shareTokenMetadata.coupons` is empty/out-of-sync, authorize updates from `beamio_nft_series.metadata_json`. */
function seriesMetadataMatchesIssuedCoupon(
	metadata: unknown,
	couponId: string,
	issuedTokenIdNorm: string
): boolean {
	if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
	const m = metadata as Record<string, unknown>
	const rootId = String(m.couponId ?? m.id ?? '').trim()
	const rootTok = String(m.issuedTokenId ?? '').trim()
	if (rootId === couponId) {
		if (rootTok === '' || rootTok === issuedTokenIdNorm) return true
	}
	const props = m.properties
	if (props && typeof props === 'object' && !Array.isArray(props)) {
		const bc = (props as Record<string, unknown>).beamioCoupon
		if (bc && typeof bc === 'object' && !Array.isArray(bc)) {
			const b = bc as Record<string, unknown>
			const bid = String(b.couponId ?? b.id ?? '').trim()
			const btok = String(b.issuedTokenId ?? '').trim()
			if (bid === couponId) {
				if (btok === '' || btok === issuedTokenIdNorm) return true
			}
		}
	}
	return false
}

/** Beamio 默认 metadata image（与 BeamioUserCard 一致） */
const DEFAULT_METADATA_IMAGE_URL = 'https://ipfs.conet.network/api/getFragment?hash=0x44e7a175e57a337bf5d0a98deb19a0a545e362d504092a7af1aecd58798eab'

/** Base mainnet chain id —— EIP-712 ExecuteForAdmin domain 用 */
const MASTER_BASE_CHAIN_ID = 8453

/** PR #4 v3：USDC charge session 中央存储
 *
 * 背景：cluster 是 N-worker 多进程；之前 `chargeSessions` Map 在 cluster 端就是进程内 Map，POS 的
 * `GET /api/nfcUsdcChargeSession` / `POST /api/nfcUsdcChargeTopupAuth` 被 LB 派到任何一个 worker 都
 * 极易 404 "Session not found or expired"。修法：把 session store 搬到 Master（单进程，唯一信源）。
 *
 * Master 提供三个内部端点供 cluster 代理：
 *   POST /api/chargeSessionUpsert   — cluster sessionUpdate(...) → fire-and-forget upsert
 *   GET  /api/chargeSessionGet      — cluster GET /api/nfcUsdcChargeSession 透传到这里
 *   POST /api/chargeSessionConsumePosSig — orchestrator awaitTopupSignature 轮询消耗
 *
 * 以及一个对外端点（cluster proxy 后转发过来）：
 *   POST /api/nfcUsdcChargeTopupAuth — POS 离线签字回灌（EIP-712 verify recover==session.pos）
 *
 * TTL 与 cluster 既有逻辑一致，10 分钟。clean up 在每次 GET / upsert 时顺手做一次。 */
type MasterChargeSessionState =
	| 'awaiting_payment'
	| 'verifying'
	| 'settling'
	| 'topup_pending'
	| 'awaiting_topup_auth'
	/** USDC x402 已结算到 cardOwner；待顾客在终端贴卡/扫码后再走 `nfcTopup` 完成 mint（与先 SUN 再付的旧 sid 路径分离） */
	| 'awaiting_beneficiary'
	| 'topup_confirmed'
	| 'charge_pending'
	| 'success'
	| 'error'

interface MasterChargeSession {
	sid: string
	state: MasterChargeSessionState
	cardAddr: string
	pos: string | null
	cardOwner: string | null
	currency: string | null
	subtotal: string
	discount: string
	tax: string
	tip: string
	total: string
	discountBps: number
	taxBps: number
	tipBps: number
	usdcAmount6: string | null
	USDC_tx: string | null
	payer: string | null
	error: string | null
	tmpEOA: string | null
	tmpAA: string | null
	pointsMinted6: string | null
	topupTxHash: string | null
	chargeTxHash: string | null
	pendingTopupCardAddr: string | null
	pendingTopupRecipientEOA: string | null
	pendingTopupData: string | null
	pendingTopupDeadline: number | null
	pendingTopupNonce: string | null
	pendingTopupPoints6: string | null
	pendingTopupBUnitFee: string | null
	pendingTopupVerifyingContract: string | null
	posTopupSignature: string | null
	createdAt: number
	updatedAt: number
}

const MASTER_CHARGE_SESSION_TTL_MS = 10 * 60 * 1000
const masterChargeSessions = new Map<string, MasterChargeSession>()
const MASTER_UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const masterIsValidSid = (sid: unknown): sid is string =>
	typeof sid === 'string' && MASTER_UUID_V4_RE.test(sid)

const masterPruneExpiredChargeSessions = (): void => {
	const now = Date.now()
	for (const [k, v] of masterChargeSessions) {
		if (now - v.updatedAt > MASTER_CHARGE_SESSION_TTL_MS) masterChargeSessions.delete(k)
	}
}

const masterMakeFreshChargeSession = (sid: string, now: number): MasterChargeSession => ({
	sid,
	state: 'verifying',
	cardAddr: '',
	pos: null,
	cardOwner: null,
	currency: null,
	subtotal: '0',
	discount: '0',
	tax: '0',
	tip: '0',
	total: '0',
	discountBps: 0,
	taxBps: 0,
	tipBps: 0,
	usdcAmount6: null,
	USDC_tx: null,
	payer: null,
	error: null,
	tmpEOA: null,
	tmpAA: null,
	pointsMinted6: null,
	topupTxHash: null,
	chargeTxHash: null,
	pendingTopupCardAddr: null,
	pendingTopupRecipientEOA: null,
	pendingTopupData: null,
	pendingTopupDeadline: null,
	pendingTopupNonce: null,
	pendingTopupPoints6: null,
	pendingTopupBUnitFee: null,
	pendingTopupVerifyingContract: null,
	posTopupSignature: null,
	createdAt: now,
	updatedAt: now,
})

const ensureMetadataImage = (meta: Record<string, unknown>): Record<string, unknown> => {
	const props = (meta.properties && typeof meta.properties === 'object') ? meta.properties as Record<string, unknown> : {}
	const image = [meta.image, meta.image_url, meta.imageUrl, props.image, DEFAULT_METADATA_IMAGE_URL]
		.find((v): v is string => typeof v === 'string' && v.trim() !== '')
	if (image) meta.image = image
	return meta
}

/** 通用查询缓存：30 秒协议 */
const QUERY_CACHE_TTL_MS = 30 * 1000
const searchHelpCache = new Map<string, { items: unknown[]; expiry: number }>()
const getNFTMetadataCache = new Map<string, { out: Record<string, unknown>; expiry: number }>()
const latestCardsCache = new Map<string, { items: unknown[]; expiry: number }>()
const cardsByCategoryCache = new Map<string, { groups: unknown[]; expiry: number }>()
const getFollowStatusCache = new Map<string, { data: unknown; expiry: number }>()
const getMyFollowStatusCache = new Map<string, { data: unknown; expiry: number }>()
const ownerNftSeriesCache = new Map<string, { items: unknown[]; expiry: number }>()
const recentIssuedCouponSeriesCache = new Map<string, { items: unknown[]; limit: number; expiry: number }>()
const cardActiveIssuedCouponSeriesCache = new Map<string, { data: { cardAddress: string; limit: number; items: unknown[] }; expiry: number }>()
const cardActiveIssuedProductionSeriesCache = new Map<string, { data: { cardAddress: string; limit: number; items: unknown[] }; expiry: number }>()
const seriesSharedMetadataCache = new Map<string, { data: unknown; expiry: number }>()
const mintMetadataCache = new Map<string, { items: unknown[]; expiry: number }>()

registerIssuedCouponSeriesQueryCacheInvalidator((cardLo, issuedTokenId) => {
	const prefix = `${cardLo}:`
	for (const k of cardActiveIssuedCouponSeriesCache.keys()) {
		if (k.startsWith(prefix)) {
			cardActiveIssuedCouponSeriesCache.delete(k)
		}
	}
	for (const k of cardActiveIssuedProductionSeriesCache.keys()) {
		if (k.startsWith(prefix)) {
			cardActiveIssuedProductionSeriesCache.delete(k)
		}
	}
	recentIssuedCouponSeriesCache.clear()
	if (issuedTokenId) {
		try {
			const tk = String(BigInt(issuedTokenId.trim()))
			seriesSharedMetadataCache.delete(`${cardLo}:${tk}`)
		} catch {
			/* ignore */
		}
	}
})

/**
 * Master prewarm latestCards：
 *  - 实际只拉一次 limit=300（DB → Discover filter → 仅对可见卡 enrichment），其它 limit 用 slice 派生，避免 3 次重复打满 RPC。
 *  - 间隔从 6s 调到 30s：trending 数据无需毫秒级新鲜，且 enrichment 本身 RPC 成本高。
 *  - cache stale 与 chain-fetch-protocol 30s TTL 对齐（之前 15s 在窗口尾部高频 miss）。
 */
const LATEST_CARDS_PREWARM_MS = 30 * 1000
const LATEST_CARDS_CACHE_STALE_MS = 30 * 1000
const LATEST_CARDS_PREWARM_LIMITS = [20, 100, 300] as const
const LATEST_CARDS_SUPERSET_LIMIT = 300

/**
 * Discover 必须先超采再 filter：`getLatestCards(20)` 后再 cutover/exclude 会把刚登记的新卡
 * 挤出窗口（旧卡占满 LIMIT）。prewarm / GET miss 一律拉 SUPERSET，再 slice。
 */
let latestCardsCacheGeneration = 0
let latestCardsInvalidateKickTimer: ReturnType<typeof setTimeout> | undefined
const latestCardsComputeInflight = new Map<string, Promise<BeamioLatestCardItem[]>>()

function writeLatestCardsCacheIfCurrent(
	generation: number,
	key: string,
	items: unknown[],
): void {
	if (generation !== latestCardsCacheGeneration) return
	latestCardsCache.set(key, { items, expiry: Date.now() + LATEST_CARDS_CACHE_STALE_MS })
}

async function ensureDiscoverPinnedLatestCards(
	visible: BeamioLatestCardItem[],
): Promise<BeamioLatestCardItem[]> {
	const have = new Set(visible.map((c) => (c.cardAddress || '').toLowerCase()))
	const extra: BeamioLatestCardItem[] = []
	for (const addr of DISCOVER_FEATURED_PINNED_CARD_ADDRESSES) {
		if (have.has(addr.toLowerCase())) continue
		const row = await getCardByAddress(addr)
		if (!row) continue
		const item: BeamioLatestCardItem = {
			cardAddress: addr,
			cardOwner: row.cardOwner,
			currency: row.currency,
			priceInCurrencyE6: row.priceInCurrencyE6,
			uri: row.uri,
			metadata: row.metadata,
			txHash: row.txHash,
			totalPointsMinted6: '0',
			holderCount: 0,
			createdAt: row.createdAt ?? '',
		}
		if (!passDiscoverFeaturedBrandsMerchantCardPolicy(item)) continue
		extra.push(item)
	}
	return orderLatestCardsWithDiscoverPins([...extra, ...visible])
}

async function computeLatestCardsSuperset(): Promise<BeamioLatestCardItem[]> {
	const gen = latestCardsCacheGeneration
	const inflightKey = `${gen}:${LATEST_CARDS_SUPERSET_LIMIT}`
	const inflight = latestCardsComputeInflight.get(inflightKey)
	if (inflight) return inflight

	const task = (async () => {
		try {
			const raw = await getLatestCards(LATEST_CARDS_SUPERSET_LIMIT)
			// Discover gate 先于 enrichment：exclude / cutover 外的卡不对链上打 RPC
			const visible = filterLatestCardsByDiscoverMerchantPolicy(raw)
			const ordered = await ensureDiscoverPinnedLatestCards(visible)
			const handed = await omitCardsOwnedByUnhandedAgentTemp(ordered)
			return enrichLatestCardsWithBaseErc1155PointsHolderCounts(
				handed,
				providerBaseForLatestCards,
			)
		} finally {
			latestCardsComputeInflight.delete(inflightKey)
		}
	})()

	latestCardsComputeInflight.set(inflightKey, task)
	return task
}

async function computeLatestCardsForMaster(limit: number): Promise<BeamioLatestCardItem[]> {
	const superset = await computeLatestCardsSuperset()
	return superset.slice(0, limit)
}

async function prewarmLatestCardsCacheMaster(): Promise<void> {
	const gen = latestCardsCacheGeneration
	let superset: BeamioLatestCardItem[] | null = null
	try {
		superset = await computeLatestCardsSuperset()
		writeLatestCardsCacheIfCurrent(gen, `limit:${LATEST_CARDS_SUPERSET_LIMIT}`, superset)
	} catch (e: any) {
		logger(Colors.yellow(`[latestCards prewarm] limit=${LATEST_CARDS_SUPERSET_LIMIT}: ${e?.message ?? e}`))
	}
	if (!superset) return
	for (const lim of LATEST_CARDS_PREWARM_LIMITS) {
		if (lim === LATEST_CARDS_SUPERSET_LIMIT) continue
		writeLatestCardsCacheIfCurrent(gen, `limit:${lim}`, superset.slice(0, lim))
	}
}

let latestCardsPrewarmTimeout: ReturnType<typeof setTimeout> | undefined

function startLatestCardsPrewarmTimer(): void {
	const scheduleAfterDelay = (): void => {
		latestCardsPrewarmTimeout = setTimeout(() => {
			void (async () => {
				try {
					await prewarmLatestCardsCacheMaster()
				} finally {
					scheduleAfterDelay()
				}
			})()
		}, LATEST_CARDS_PREWARM_MS)
		latestCardsPrewarmTimeout.unref?.()
	}
	void (async () => {
		try {
			await prewarmLatestCardsCacheMaster()
		} finally {
			scheduleAfterDelay()
		}
	})()
}

registerLatestCardsQueryCacheInvalidator(() => {
	latestCardsCacheGeneration += 1
	latestCardsCache.clear()
	cardsByCategoryCache.clear()
	if (latestCardsInvalidateKickTimer !== undefined) {
		clearTimeout(latestCardsInvalidateKickTimer)
	}
	latestCardsInvalidateKickTimer = setTimeout(() => {
		latestCardsInvalidateKickTimer = undefined
		void prewarmLatestCardsCacheMaster()
	}, 50)
	latestCardsInvalidateKickTimer.unref?.()
})

const DEBUG_INBOUND =
	process.env.DEBUG_INBOUND === '1' ||
	process.env.DEBUG_INBOUND === 'true' ||
	process.env.NODE_ENV !== 'production'

const truncateValue = (value: unknown, maxLen = 600): unknown => {
	if (value == null) return value
	if (typeof value === 'string') {
		return value.length > maxLen ? `${value.slice(0, maxLen)}...<truncated ${value.length - maxLen} chars>` : value
	}
	if (typeof value === 'bigint') return value.toString()
	if (Array.isArray(value)) {
		const maxItems = 20
		const mapped = value.slice(0, maxItems).map((v) => truncateValue(v, maxLen))
		if (value.length > maxItems) mapped.push(`...<truncated ${value.length - maxItems} items>`)
		return mapped
	}
	if (typeof value === 'object') {
		const obj = value as Record<string, unknown>
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(obj)) out[k] = truncateValue(v, maxLen)
		return out
	}
	return value
}

const logInboundDebug = (req: Request) => {
	if (!DEBUG_INBOUND) return
	const body = truncateValue(req.body)
	const query = truncateValue(req.query)
	logger(
		Colors.gray(`[INBOUND][Master] ${req.method} ${req.originalUrl} ip=${getClientIp(req)}`),
		inspect({ query, body }, false, 4, true)
	)
}

const routing = ( router: Router ) => {
	router.use((req, _res, next) => {
		logInboundDebug(req)
		next()
	})

	/** GET /api/manifest.json - 动态 manifest，与 cluster 相同（nginx 可能代理到 master） */
	router.get('/manifest.json', (req, res) => {
		const startUrl = (req.query.start_url as string) || req.get('Referer') || ''
		const protocol = req.get('X-Forwarded-Proto') || req.protocol || 'https'
		const host = req.get('Host') || 'beamio.app'
		const origin = `${protocol}://${host}`
		const fallbackStartUrl = `${origin}/app/`
		const url = startUrl && startUrl.startsWith('http') ? startUrl : fallbackStartUrl
		const manifest = {
			id: '/app/',
			short_name: 'Beamio',
			name: 'Beamio APP',
			start_url: url,
			scope: '/app/',
			display: 'standalone' as const,
			theme_color: '#0d0d0d',
			background_color: '#0d0d0d',
			icons: [
				{ src: `${origin}/app/logo192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
				{ src: `${origin}/app/logo512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
				{ src: `${origin}/app/logo512-maskable.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
			],
			shortcuts: [{ name: 'Open Beamio', short_name: 'Beamio', url: '/app/', icons: [{ src: `${origin}/app/logo192.png`, sizes: '192x192' }] }],
		}
		res.setHeader('Content-Type', 'application/manifest+json')
		res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
		res.json(manifest)
	})

	router.post('/addFollow', (req,res) => {
		return addFollow(req, res)
	})

	router.post('/removeFollow', (req,res) => {
		return removeFollow(req, res)
	})

	router.post('/addUser', (req,res) => {
		return addUser(req, res)
	})

	router.post('/regiestChatRoute', (req, res) => {
		return regiestChatRoute(req, res)
	})

	router.post('/registerPushDevice', (req, res) => {
		return handleRegisterPushDeviceMaster(req, res)
	})

	router.post('/syncChatBadge', (req, res) => {
		return handleSyncChatBadgeMaster(req, res)
	})

	router.post('/notifyOfflineChat', (req, res) => {
		return handleNotifyOfflineChatMaster(req, res)
	})
	router.post('/voiceCallPush', (req, res) => {
		return handleVoiceCallPushMaster(req, res)
	})

	/** Cluster 每 1 分钟从此接口拉取 oracle，供 UI getOracle 直接响应 */
	router.get('/oracleForCluster', (_req, res) => {
		res.status(200).json(getOracleRequest()).end()
	})

	router.get('/debug/ip', (req, res) => {
		console.log('CF-Connecting-IP:', req.headers['cf-connecting-ip'])
		console.log('X-Real-IP:', req.headers['x-real-ip'])
		console.log('X-Forwarded-For:', req.headers['x-forwarded-for'])
		console.log('Remote Address:', req.socket.remoteAddress)
		res.json({
			realIp: getClientIp(req),
			headers: {
			'x-real-ip': req.headers['x-real-ip'],
			'cf-connecting-ip': req.headers['cf-connecting-ip'],
			'x-forwarded-for': req.headers['x-forwarded-for'],
			'Remote Address:': req.socket.remoteAddress
			},
		})
	})

		router.get('/search-users', (req, res) => {
			return searchUsers(req, res)
		})

		/** GET /api/getFollowStatus 30 秒缓存 */
		router.get('/getFollowStatus', async (req, res) => {
			const { wallet, followAddress } = req.query as { wallet?: string; followAddress?: string }
			if (!ethers.isAddress(wallet!) || wallet === ethers.ZeroAddress || !ethers.isAddress(followAddress!) || followAddress === ethers.ZeroAddress) {
				return res.status(400).json({ error: 'Invalid data format' })
			}
			const cacheKey = `${ethers.getAddress(wallet!).toLowerCase()}:${ethers.getAddress(followAddress!).toLowerCase()}`
			const cached = getFollowStatusCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.data).end()
			}
			const followStatus = await FollowerStatus(wallet!, followAddress!)
			if (followStatus === null) {
				return res.status(400).json({ error: 'Follow status check Error!' })
			}
			getFollowStatusCache.set(cacheKey, { data: followStatus, expiry: Date.now() + QUERY_CACHE_TTL_MS })
			return res.status(200).json(followStatus).end()
		})

		/** GET /api/getMyFollowStatus 30 秒缓存 */
		router.get('/getMyFollowStatus', async (req, res) => {
			const { wallet } = req.query as { wallet?: string }
			if (!ethers.isAddress(wallet!) || wallet === ethers.ZeroAddress) {
				return res.status(400).json({ error: 'Invalid data format' })
			}
			const cacheKey = ethers.getAddress(wallet!).toLowerCase()
			const cached = getMyFollowStatusCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.data).end()
			}
			const followStatus = await getMyFollowStatus(wallet!)
			if (followStatus === null) {
				return res.status(400).json({ error: 'Follow status check Error!' })
			}
			getMyFollowStatusCache.set(cacheKey, { data: followStatus, expiry: Date.now() + QUERY_CACHE_TTL_MS })
			return res.status(200).json(followStatus).end()
		})

		router.get('/coinbase-token', (req, res) => {
			return coinbaseToken(req, res)
		})

		router.get('/coinbase-offramp', (req, res) => {
			return coinbaseOfframp(req, res)
		})

		/** GET /api/searchHelp - 返回卡已定义的全部 issued NFT 列表。30 秒缓存 */
		router.get('/searchHelp', async (req, res) => {
			const { card } = req.query as { card?: string }
			if (!card || !ethers.isAddress(card)) {
				return res.status(400).json({ error: 'Invalid card address' })
			}
			const cacheKey = ethers.getAddress(card).toLowerCase()
			const cached = searchHelpCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items })
			}
			try {
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const cardContract = new ethers.Contract(card, BEAMIO_USER_CARD_ISSUED_NFT_ABI, provider)
				const nextIdx = await cardContract.issuedNftIndex()
				const nextIdxN = Number(nextIdx)
				const startN = Number(ISSUED_NFT_START_ID)
				if (nextIdxN <= startN) {
					return res.status(200).json({ items: [] })
				}
				const items: Array<{ tokenId: string; title: string; sharedMetadataHash: string | null; validAfter: string; validBefore: string; maxSupply: string; mintedCount: string; priceInCurrency6: string }> = []
				for (let tid = startN; tid < nextIdxN; tid++) {
					const [title, sharedMetadataHash, validAfter, validBefore, maxSupply, mintedCount, priceInCurrency6] = await Promise.all([
						cardContract.issuedNftTitle(tid),
						cardContract.issuedNftSharedMetadataHash(tid),
						cardContract.issuedNftValidAfter(tid),
						cardContract.issuedNftValidBefore(tid),
						cardContract.issuedNftMaxSupply(tid),
						cardContract.issuedNftMintedCount(tid),
						cardContract.issuedNftPriceInCurrency6(tid),
					])
					let titleStr = ''
					try { titleStr = ethers.toUtf8String(title).replace(/\0/g, '').trim() } catch { titleStr = '0x' + ethers.hexlify(title).slice(2) }
					if (!titleStr) titleStr = '0x' + ethers.hexlify(title).slice(2)
					items.push({
						tokenId: String(tid),
						title: titleStr,
						sharedMetadataHash: sharedMetadataHash !== ethers.ZeroHash ? ethers.hexlify(sharedMetadataHash) : null,
						validAfter: String(validAfter),
						validBefore: String(validBefore),
						maxSupply: String(maxSupply),
						mintedCount: String(mintedCount),
						priceInCurrency6: String(priceInCurrency6),
					})
				}
				searchHelpCache.set(cacheKey, { items, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json({ items })
			} catch (err: any) {
				logger(Colors.red('[searchHelp] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch issued NFTs' })
			}
		})

		/** GET /api/getNFTMetadata - 返回指定 NFT 的 metadata。30 秒缓存 */
		router.get('/getNFTMetadata', async (req, res) => {
			const { card, tokenId, nftSpecialMetadata } = req.query as { card?: string; tokenId?: string; nftSpecialMetadata?: string }
			if (!card || !ethers.isAddress(card) || !tokenId) {
				return res.status(400).json({ error: 'Invalid card or tokenId' })
			}
			const cacheKey = `${ethers.getAddress(card).toLowerCase()}:${tokenId}:${nftSpecialMetadata ?? ''}`
			const cached = getNFTMetadataCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.out)
			}
			const tid = BigInt(tokenId)
			if (tid < ISSUED_NFT_START_ID) {
				return res.status(400).json({ error: 'tokenId must be >= ISSUED_NFT_START_ID (100000000000)' })
			}
			try {
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const cardContract = new ethers.Contract(card, BEAMIO_USER_CARD_ISSUED_NFT_ABI, provider)
				const [title, sharedMetadataHash, validAfter, validBefore, maxSupply, mintedCount, priceInCurrency6] = await Promise.all([
					cardContract.issuedNftTitle(tid),
					cardContract.issuedNftSharedMetadataHash(tid),
					cardContract.issuedNftValidAfter(tid),
					cardContract.issuedNftValidBefore(tid),
					cardContract.issuedNftMaxSupply(tid),
					cardContract.issuedNftMintedCount(tid),
					cardContract.issuedNftPriceInCurrency6(tid),
				])
				if (maxSupply === 0n || maxSupply === 0) {
					return res.status(404).json({ error: 'Issued NFT not defined' })
				}
				let titleStr = ''
				try { titleStr = ethers.toUtf8String(title).replace(/\0/g, '').trim() } catch { titleStr = '0x' + ethers.hexlify(title).slice(2) }
				if (!titleStr) titleStr = '0x' + ethers.hexlify(title).slice(2)
				const out: Record<string, unknown> = {
					tokenId: String(tid),
					title: titleStr,
					sharedMetadataHash: sharedMetadataHash !== ethers.ZeroHash ? ethers.hexlify(sharedMetadataHash) : null,
					validAfter: String(validAfter),
					validBefore: String(validBefore),
					maxSupply: String(maxSupply),
					mintedCount: String(mintedCount),
					priceInCurrency6: String(priceInCurrency6),
				}
				const series = await getSeriesByCardAndTokenId(card, tokenId)
				if (series?.ipfsCid) {
					try {
						const ipfsUrl = `https://ipfs.io/ipfs/${series.ipfsCid}`
						const ipfsRes = await fetch(ipfsUrl)
						if (ipfsRes.ok) {
							const sharedJson = await ipfsRes.json()
							out.sharedSeriesMetadata = sharedJson
							if (nftSpecialMetadata && typeof nftSpecialMetadata === 'string') {
								try {
									const special = JSON.parse(nftSpecialMetadata) as Record<string, unknown>
									const base = (typeof sharedJson === 'object' && sharedJson !== null) ? sharedJson as Record<string, unknown> : {}
									out.assembled = { ...base, ...special }
								} catch {
									out.nftSpecialMetadata = nftSpecialMetadata
								}
							}
						}
				} catch (ipfsErr: any) {
					logger(Colors.yellow('[getNFTMetadata] IPFS fetch failed:'), ipfsErr?.message ?? ipfsErr)
				}
			}
			getNFTMetadataCache.set(cacheKey, { out, expiry: Date.now() + QUERY_CACHE_TTL_MS })
			res.status(200).json(out)
		} catch (err: any) {
			logger(Colors.red('[getNFTMetadata] error:'), err?.message ?? err)
			res.status(500).json({ error: err?.message ?? 'Failed to fetch NFT metadata' })
		}
	})

		/**
		 * 最新发行的前 N 张卡明细；holderCount + token0TotalSupply6 + token0CumulativeMint6。
		 *  - cache 命中（含已过期）一律可用：未过期直接返回；过期则当 stale 兜底。
		 *  - cache miss：优先用 limit=300 超集 slice 派生（一次链上拉取就能服务多个 limit）。
		 *  - 计算失败：若有任何 stale trusted cache，返回 stale 而不是 5xx，避免触发 nginx 504。
		 *  - 严格不返回 [] 表示「无卡」（按 beamio-untrusted-empty-result-discard.mdc，windowed 扫描的空结果不可信）。
		 */
		router.get('/latestCards', async (_req, res) => {
			const limit = Math.min(parseInt(String(_req.query.limit || 20), 10) || 20, 300)
			const cacheKey = `limit:${limit}`
			const cached = latestCardsCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items })
			}

			// 用未过期超集 cache 派生：避免对每个 limit 都触发 enrichment。
			// 不过要求 items.length >= limit：Discover filter 后可见数常小于请求 limit。
			const supersetCacheKey = `limit:${LATEST_CARDS_SUPERSET_LIMIT}`
			const superset = latestCardsCache.get(supersetCacheKey)
			if (superset && Date.now() < superset.expiry && limit <= LATEST_CARDS_SUPERSET_LIMIT) {
				const sliced = superset.items.slice(0, limit)
				latestCardsCache.set(cacheKey, { items: sliced, expiry: Date.now() + LATEST_CARDS_CACHE_STALE_MS })
				return res.status(200).json({ items: sliced })
			}

			try {
				const gen = latestCardsCacheGeneration
				const supersetItems = await computeLatestCardsSuperset()
				writeLatestCardsCacheIfCurrent(gen, supersetCacheKey, supersetItems)
				const items = supersetItems.slice(0, limit)
				writeLatestCardsCacheIfCurrent(gen, cacheKey, items)
				res.status(200).json({ items })
			} catch (e: any) {
				logger(Colors.red('[latestCards] error:'), e?.message ?? e)
				// untrusted 失败：尝试返回 stale trusted cache（同 limit 或超集 slice），避免 nginx 504
				if (cached) return res.status(200).json({ items: cached.items, stale: true })
				if (superset && limit <= LATEST_CARDS_SUPERSET_LIMIT) {
					const sliced = superset.items.slice(0, limit)
					if (sliced.length > 0) return res.status(200).json({ items: sliced, stale: true })
				}
				res.status(503).json({ error: e?.message ?? 'latestCards failed' })
			}
		})

		/** 按 shareTokenMetadata.categories 聚合已登记发卡（与 Cluster GET /api/cardsByCategory 一致） */
		router.get('/cardsByCategory', async (_req, res) => {
			const scanLimit = Math.min(parseInt(String(_req.query.scanLimit || 800), 10) || 800, 3000)
			const limitPerCategory = Math.min(parseInt(String(_req.query.limitPerCategory || 80), 10) || 80, 500)
			const cacheKey = `scan:${scanLimit}:per:${limitPerCategory}`
			const cached = cardsByCategoryCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ groups: cached.groups })
			}
			const groups = await getLatestCardsGroupedByCategory({ scanLimit, limitPerCategory })
			cardsByCategoryCache.set(cacheKey, { groups, expiry: Date.now() + QUERY_CACHE_TTL_MS })
			res.status(200).json({ groups })
		})

		/** GET /api/myCards?owner=0x... 或 ?owners=0x1,0x2 - 客户端 RPC 失败时可由此 API 获取。30 秒缓存。
		 * RPC 错误时返回 500，绝不返回 200+空 items，以便 UI 区分「成功无卡」与「请求失败」。 */
		const MY_CARDS_CACHE_TTL_MS = 30 * 1000
		const myCardsCache = new Map<string, { items: Array<{ cardAddress: string; name: string; currency: string; priceE6: string; ptsPer1Currency: string }>; expiry: number }>()
		router.get('/myCards', async (req, res) => {
			const { owner, owners } = req.query as { owner?: string; owners?: string }
			const ownerList: string[] = []
			if (owner && ethers.isAddress(owner)) ownerList.push(ethers.getAddress(owner))
			if (owners && typeof owners === 'string') {
				for (const addr of owners.split(',').map((s) => s.trim())) {
					if (addr && ethers.isAddress(addr)) ownerList.push(ethers.getAddress(addr))
				}
			}
			if (ownerList.length === 0) {
				return res.status(400).json({ error: 'Invalid owner or owners: require valid 0x address(es)' })
			}
			const cacheKey = [...ownerList].map((o) => o.toLowerCase()).sort().join(',')
			const cached = myCardsCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items })
			}
			const CARD_ABI = ['function currency() view returns (uint8)', 'function pointsUnitPriceInCurrencyE6() view returns (uint256)']
			const FACTORY_ABI = ['function cardsOfOwner(address) view returns (address[])']
			const CURRENCY_MAP: Record<number, string> = { 0: 'CAD', 1: 'USD', 2: 'JPY', 3: 'CNY', 4: 'USDC', 5: 'HKD', 6: 'EUR', 7: 'SGD', 8: 'TWD' }
			const factoryQueries = [
				{ factory: CONET_CARD_FACTORY, provider: providerForUserCardChain('conet') },
			]
			try {
				const seen = new Set<string>()
				const items: Array<{ cardAddress: string; name: string; currency: string; priceE6: string; ptsPer1Currency: string }> = []
				for (const o of ownerList) {
					for (const { factory, provider } of factoryQueries) {
						const factoryContract = new ethers.Contract(factory, FACTORY_ABI, provider)
						const cards: string[] = await factoryContract.cardsOfOwner(o)
						for (const addr of cards) {
							const key = addr.toLowerCase()
							if (isApiExcludedUserCard(key)) continue
							if (seen.has(key)) continue
							seen.add(key)
							try {
								const chain = await resolveUserCardChain(addr)
								const cardProvider = providerForUserCardChain(chain)
								const card = new ethers.Contract(addr, CARD_ABI, cardProvider)
								const [currencyNum, priceE6Raw] = await Promise.all([card.currency(), card.pointsUnitPriceInCurrencyE6()])
								const currency = CURRENCY_MAP[Number(currencyNum)] ?? 'USDC'
								const priceE6 = Number(priceE6Raw)
								const ptsPer1Currency = priceE6 > 0 ? String(1_000_000 / priceE6) : '0'
								items.push({ cardAddress: addr, name: 'User Card', currency, priceE6: String(priceE6), ptsPer1Currency })
							} catch (_) {}
						}
					}
				}
				myCardsCache.set(cacheKey, { items, expiry: Date.now() + MY_CARDS_CACHE_TTL_MS })
				res.status(200).json({ items })
			} catch (err: any) {
				logger(Colors.red('[myCards] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch my cards' })
			}
		})

		/** GET /api/getAAAccount?eoa=0x... - CoNET BEAMIO_AA_FACTORY beamioAccountOf（新 AA 仅 224422）。30 秒缓存。 */
		const GET_AA_CACHE_TTL_MS = 30 * 1000
		const getAAAccountCache = new Map<string, { account: string | null; expiry: number }>()
		router.get('/getAAAccount', async (req, res) => {
			const { eoa } = req.query as { eoa?: string }
			if (!eoa || !ethers.isAddress(eoa)) {
				return res.status(400).json({ error: 'Invalid eoa: require valid 0x address' })
			}
			const cacheKey = ethers.getAddress(eoa).toLowerCase()
			const cached = getAAAccountCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ account: cached.account })
			}
			try {
				const account = await resolveBeamioAaOnConet(eoa)
				if (!account) {
					getAAAccountCache.set(cacheKey, { account: null, expiry: Date.now() + GET_AA_CACHE_TTL_MS })
					return res.status(200).json({ account: null })
				}
				getAAAccountCache.set(cacheKey, { account, expiry: Date.now() + GET_AA_CACHE_TTL_MS })
				res.status(200).json({ account })
			} catch (err: any) {
				logger(Colors.red('[getAAAccount] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch AA account' })
			}
		})

		/** GET /api/ensureAAForEOA?eoa=0x... - 在 CoNET 224422 确保 AA（无则 createAccountFor）；与 ensureAAForEOAOnConet 等价。 */
		router.get('/ensureAAForEOA', async (req, res) => {
			const { eoa } = req.query as { eoa?: string }
			if (!eoa || !ethers.isAddress(eoa)) {
				return res.status(400).json({ error: 'Invalid eoa: require valid 0x address' })
			}
			try {
				const aa = await ensureAAForEOA(ethers.getAddress(eoa))
				res.status(200).json({ aa })
			} catch (err: any) {
				logger(Colors.red('[ensureAAForEOA] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to ensure AA for EOA' })
			}
		})

		/** GET /api/ensureAAForEOAOnConet?eoa=0x... - 在 CoNET 224422 上确保 Beamio AA 已部署（无则 createAccountFor）。 */
		router.get('/ensureAAForEOAOnConet', async (req, res) => {
			const { eoa } = req.query as { eoa?: string }
			if (!eoa || !ethers.isAddress(eoa)) {
				return res.status(400).json({ error: 'Invalid eoa: require valid 0x address' })
			}
			try {
				const aa = await ensureAAForEOAOnConet(ethers.getAddress(eoa))
				res.status(200).json({ aa })
			} catch (err: any) {
				logger(Colors.red('[ensureAAForEOAOnConet] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to ensure CoNET AA for EOA' })
			}
		})

		/**
		 * GET|POST /api/createInstitutionalAa?eoa= / body.eoa —
		 * Optional body.accountName (BeamioTag) binds AccountRegistry name → new AA.
		 * Ensure index=0, then createAccountFor → next institutional AA (index ≥ 1).
		 */
		const handleCreateInstitutionalAa = async (req: Request, res: Response) => {
			const body = (req.body ?? {}) as { eoa?: string; accountName?: string }
			const eoaRaw = (req.query as { eoa?: string }).eoa ?? body.eoa
			const accountNameRaw =
				(req.query as { accountName?: string }).accountName ?? body.accountName
			if (!eoaRaw || !ethers.isAddress(eoaRaw)) {
				return res.status(400).json({ success: false, error: 'Invalid eoa: require valid 0x address' })
			}
			const accountName = accountNameRaw ? normalizeBeamioAccountName(accountNameRaw) : ''
			if (accountNameRaw && !accountName) {
				return res.status(400).json({
					success: false,
					error: 'Invalid BeamioTag: use 3–26 letters, numbers, _ or .',
				})
			}
			try {
				if (accountName) {
					const available = await isBeamioAccountNameAvailable(accountName)
					if (!available) {
						return res.status(400).json({
							success: false,
							error: `BeamioTag @${accountName} is already taken`,
						})
					}
				}
				const out = await createInstitutionalAaForEoa(ethers.getAddress(eoaRaw))
				let tagTxHash = ''
				let boundTag = ''
				if (accountName) {
					const tagged = await registerBeamioTagForAddress({
						wallet: out.aa,
						accountName,
						firstName: 'Institutional',
						lastName: 'Smart Wallet',
					})
					tagTxHash = tagged.txHash
					boundTag = tagged.accountName
				}
				res.status(200).json({
					success: true,
					aa: out.aa,
					index: out.index,
					txHash: out.txHash,
					accountName: boundTag || undefined,
					tagTxHash: tagTxHash || undefined,
				})
			} catch (err: any) {
				const status =
					err instanceof CreateInstitutionalAaHttpError
						? err.statusCode
						: typeof err?.statusCode === 'number'
							? err.statusCode
							: 500
				logger(Colors.red('[createInstitutionalAa] error:'), err?.message ?? err)
				res.status(status).json({
					success: false,
					error: err?.message ?? 'Failed to create institutional AA',
				})
			}
		}
		router.get('/createInstitutionalAa', handleCreateInstitutionalAa)
		router.post('/createInstitutionalAa', handleCreateInstitutionalAa)

		/** POST /api/aaCreateViaEntryPointSubmit - 用户签过 UserOp 后，由 paymaster/admin 通过 Factory.relayHandleOps 提交 EntryPoint。 */
		router.post('/aaCreateViaEntryPointSubmit', async (req, res) => {
			const body = req.body as {
				eoa?: string
				signature?: string
				packedUserOp?: AAtoEOAUserOp
			}
			if (!body.eoa || !ethers.isAddress(body.eoa)) {
				return res.status(400).json({ success: false, error: 'Invalid eoa: require valid 0x address' })
			}
			if (!body.signature || typeof body.signature !== 'string') {
				return res.status(400).json({ success: false, error: 'signature required' })
			}
			if (!body.packedUserOp || typeof body.packedUserOp !== 'object') {
				return res.status(400).json({ success: false, error: 'packedUserOp required' })
			}
			try {
				const out = await submitAAAccountCreationViaEntryPoint({
					eoa: ethers.getAddress(body.eoa),
					signature: body.signature,
					packedUserOp: body.packedUserOp,
				})
				return res.status(200).json(out)
			} catch (err: any) {
				logger(Colors.red('[aaCreateViaEntryPointSubmit] error:'), err?.message ?? err)
				return res.status(500).json({ success: false, error: err?.message ?? 'Failed to submit AA creation UserOp' })
			}
		})

		const parseMerchantInfraFetchOptions = (body: unknown): FetchUIDAssetsOptions => {
			const b = body as {
				merchantInfraCard?: string
				infrastructureCardAddress?: string
				merchantInfraOnly?: boolean
				cardsScope?: string
				includeZeroBalanceCards?: boolean
			}
			const raw =
				typeof b?.merchantInfraCard === 'string' && b.merchantInfraCard.trim()
					? b.merchantInfraCard.trim()
					: typeof b?.infrastructureCardAddress === 'string'
						? b.infrastructureCardAddress.trim()
						: ''
			const resolved =
				raw !== '' && ethers.isAddress(raw)
					? ethers.getAddress(raw)
					: undefined
			const scopeRaw = typeof b?.cardsScope === 'string' ? b.cardsScope.trim().toLowerCase() : ''
			let cardsScope: FetchUIDAssetsOptions['cardsScope'] = undefined
			if (scopeRaw === 'all') {
				cardsScope = 'all'
			} else if ((resolved && scopeRaw === '') || (b?.merchantInfraOnly === true && !!resolved)) {
				cardsScope = 'merchantInfraOnly'
			} else if (scopeRaw === 'infrastructureonly' || scopeRaw === 'infraonly') {
				cardsScope = 'infrastructureOnly'
			}
			return {
				...(resolved ? { infrastructureCardAddress: resolved } : {}),
				...(cardsScope ? { cardsScope } : {}),
				...(b?.includeZeroBalanceCards === true ? { includeZeroBalanceCards: true } : {}),
			}
		}

		/** getUIDAssetsProvision pool：Cluster 预检通过后，TagID 未绑定时转发到此。Master 排队执行 provision → ensureAA → fetchAssets，不预检。 */
		const getUIDAssetsProvisionPool: Array<{ uid: string; tagIdHex: string; c?: string; opts?: FetchUIDAssetsOptions; res: Response }> = []
		const getUIDAssetsProvisionPress = async () => {
			const obj = getUIDAssetsProvisionPool.shift()
			if (!obj) return
			const { uid, tagIdHex, c: counterHex, opts, res } = obj
			try {
				logger(Colors.cyan(`[getUIDAssetsProvision] tagId=${tagIdHex.slice(0, 8)}... provision + ensureAA + fetch`))
				const { eoa, wasNewlyProvisioned } = await provisionOrGetNfcWalletByTagId(tagIdHex, uid || undefined)
				// 始终确保 AA 存在：wasNewlyProvisioned 仅表示 EOA 新建，但 EOA 已存在时可能因 DeployingSmartAccount 曾失败而无 AA
				await ensureAAForEOA(ethers.getAddress(eoa))
				if (wasNewlyProvisioned) logger(Colors.green(`[getUIDAssetsProvision] tagId=${tagIdHex.slice(0, 8)}... provisioned EOA + AA`))
				const result = await fetchUIDAssetsForEOA(eoa, opts)
				if (uid && tagIdHex) {
					await upsertNfcBeamioUserCardHoldingsFromTrustedCards({
						tagIdHex,
						uid: uid.trim(),
						ownerEoa: eoa,
						aaAddress: result.aaAddress ?? null,
						cards: result.cards,
					})
					scheduleEnsureNfcBeamioTagForEoa(eoa, uid.trim(), tagIdHex, result.cards)
				}
				const counterVal = counterHex && /^[0-9a-fA-F]{6}$/.test(counterHex) ? parseInt(counterHex, 16) : undefined
				const merged = {
					...result,
					...(uid && { uid }),
					tagIdHex,
					...(counterHex && { counterHex: counterHex }),
					...(counterVal !== undefined && { counter: counterVal }),
				}
				logger(Colors.green(`[getUIDAssetsProvision] tagId=${tagIdHex.slice(0, 8)}... success`))
				res.status(200).json(merged).end()
			} catch (err: any) {
				const msg = err?.message ?? String(err)
				logger(Colors.red(`[getUIDAssetsProvision] tagId=${tagIdHex.slice(0, 8)}... failed: ${msg}`))
				res.status(500).json({ ok: false, error: msg }).end()
			}
			setTimeout(() => getUIDAssetsProvisionPress(), 0)
		}

		/** POST /api/getUIDAssetsProvision - Cluster 预检后转发。TagID 未绑定时需创建钱包，Master 排队处理。tagIdHex 必填（卡的唯一 ID）；uid 可选（兼容旧客户端）。 */
		router.post('/getUIDAssetsProvision', (req, res) => {
			const { uid, tagIdHex, c } = req.body as { uid?: string; tagIdHex?: string; c?: string }
			if (!tagIdHex || typeof tagIdHex !== 'string' || !tagIdHex.trim()) {
				return res.status(400).json({ ok: false, error: 'Missing tagIdHex (card unique ID)' })
			}
			getUIDAssetsProvisionPool.push({
				uid: typeof uid === 'string' ? uid.trim() : '',
				tagIdHex: tagIdHex.trim(),
				c: typeof c === 'string' ? c.trim() : undefined,
				opts: parseMerchantInfraFetchOptions(req.body),
				res,
			})
			getUIDAssetsProvisionPress()
		})

		/** sunProvision pool：Cluster /sun valid 时 tagID 未绑定，转发到此。Master 排队 provision → ensureAA，返回 { ...sunResult, eoa, aa }。 */
		const sunProvisionPool: Array<{ uid: string; tagIdHex: string; sunResult: Record<string, unknown>; res: Response }> = []
		const sunProvisionPress = async () => {
			const obj = sunProvisionPool.shift()
			if (!obj) return
			const { uid, tagIdHex, sunResult, res } = obj
			try {
				logger(Colors.cyan(`[sunProvision] tagId=${tagIdHex.slice(0, 8)}... provision + ensureAA`))
				const { eoa, wasNewlyProvisioned } = await provisionOrGetNfcWalletByTagId(tagIdHex, uid || undefined)
				// 始终确保 AA 存在（与 getUIDAssetsProvision 一致）
				const aa = await ensureAAForEOA(ethers.getAddress(eoa))
				if (wasNewlyProvisioned) logger(Colors.green(`[sunProvision] tagId=${tagIdHex.slice(0, 8)}... provisioned EOA + AA`))
				const eoaAddr = ethers.getAddress(eoa)
				const uidForTag =
					(typeof uid === 'string' && uid.trim()
						? uid.trim()
						: String((sunResult as { uidHex?: string }).uidHex ?? '').trim()) || tagIdHex
				scheduleEnsureNfcBeamioTagForEoa(eoaAddr, uidForTag, tagIdHex, null)
				res.status(200).json({ ...sunResult, eoa: eoaAddr, aa }).end()
			} catch (err: any) {
				const msg = err?.message ?? String(err)
				logger(Colors.red(`[sunProvision] tagId=${tagIdHex.slice(0, 8)}... failed: ${msg}`))
				res.status(500).json({ ok: false, error: msg }).end()
			}
			setTimeout(() => sunProvisionPress(), 0)
		}

		/** POST /api/sunProvision - Cluster /sun valid 且 tagID 未绑定时转发。Master 排队创建钱包，返回 { ...sunResult, eoa, aa }。tagIdHex 必填；uid 可选。 */
		router.post('/sunProvision', (req, res) => {
			const { uid, tagIdHex, sunResult } = req.body as { uid?: string; tagIdHex?: string; sunResult?: Record<string, unknown> }
			if (!tagIdHex || typeof tagIdHex !== 'string' || !tagIdHex.trim() || !sunResult || typeof sunResult !== 'object') {
				return res.status(400).json({ ok: false, error: 'Missing tagIdHex or sunResult' })
			}
			sunProvisionPool.push({ uid: typeof uid === 'string' ? uid.trim() : '', tagIdHex: tagIdHex.trim(), sunResult, res })
			sunProvisionPress()
		})

		/** GET /api/checkRequestStatus - 校验 Voucher 支付请求是否过期或已支付。用于 Smart Routing 及 beamioTransferIndexerAccounting 前置校验。 */
		const BEAMIO_INDEXER_ADDRESS = BEAMIO_INDEXER_DIAMOND
		const INDEXER_READ_ABI = [
			'function getTransactionFullByTxId(bytes32 txId) view returns ((bytes32 id, bytes32 originalPaymentHash, uint256 chainId, bytes32 txCategory, string displayJson, uint64 timestamp, address payer, address payee, uint256 finalRequestAmountFiat6, uint256 finalRequestAmountUSDC6, bool isAAAccount, address topAdmin, address subordinate, (address asset, uint256 amountE6, uint8 assetType, uint8 source, uint256 tokenId, uint8 itemCurrencyType, uint256 offsetInRequestCurrencyE6)[] route, (uint16 gasChainType, uint256 gasWei, uint256 gasUSDC6, uint256 serviceUSDC6, uint256 bServiceUSDC6, uint256 bServiceUnits6, address feePayer) fees, (uint256 requestAmountFiat6, uint256 requestAmountUSDC6, uint8 currencyFiat, uint256 discountAmountFiat6, uint16 discountRateBps, uint256 taxAmountFiat6, uint16 taxRateBps, string afterNotePayer, string afterNotePayee) meta))',
			'function getAccountTransactionsByMonthOffsetPaged(address account, uint256 periodOffset, uint256 pageOffset, uint256 pageLimit, bytes32 txCategoryFilter) view returns (uint256 total, uint256 periodStart, uint256 periodEnd, (bytes32 id, bytes32 originalPaymentHash, uint256 chainId, bytes32 txCategory, string displayJson, uint64 timestamp, address payer, address payee, uint256 finalRequestAmountFiat6, uint256 finalRequestAmountUSDC6, bool isAAAccount, (uint16 gasChainType, uint256 gasWei, uint256 gasUSDC6, uint256 serviceUSDC6, uint256 bServiceUSDC6, uint256 bServiceUnits6, address feePayer) fees, (uint256 requestAmountFiat6, uint256 requestAmountUSDC6, uint8 currencyFiat, uint256 discountAmountFiat6, uint16 discountRateBps, uint256 taxAmountFiat6, uint16 taxRateBps, string afterNotePayer, string afterNotePayee) meta, bool exists, address topAdmin, address subordinate)[] page)',
		]
		const TX_REQUEST_CREATE = ethers.keccak256(ethers.toUtf8Bytes('request_create:confirmed'))
		const TX_REQUEST_FULFILLED = ethers.keccak256(ethers.toUtf8Bytes('request_fulfilled:confirmed'))

		const checkRequestStatus = async (requestHash: string, validDays: number, payee: string): Promise<{ expired: boolean; fulfilled: boolean; error?: string }> => {
			if (!requestHash || !ethers.isHexString(requestHash) || ethers.dataLength(requestHash) !== 32) {
				return { expired: false, fulfilled: false, error: 'Invalid requestHash' }
			}
			if (!payee || !ethers.isAddress(payee)) {
				return { expired: false, fulfilled: false, error: 'Invalid payee address' }
			}
			const vd = Math.floor(Number(validDays))
			if (vd < 1) {
				return { expired: false, fulfilled: false, error: 'validDays must be >= 1' }
			}
			try {
				const provider = new ethers.JsonRpcProvider(resolveBeamioConetHttpRpcUrl())
				const indexer = new ethers.Contract(BEAMIO_INDEXER_ADDRESS, INDEXER_READ_ABI, provider)
				const txHashBytes32 = ethers.getBytes(requestHash).length === 32 ? (requestHash as `0x${string}`) : ethers.hexlify(ethers.zeroPadValue(requestHash, 32)) as `0x${string}`

				// 1. 查 request_create：txId = requestHash，取 timestamp
				let createTs = 0n
				try {
					const full = await indexer.getTransactionFullByTxId(txHashBytes32)
					if (full && full.txCategory === TX_REQUEST_CREATE && full.timestamp) {
						createTs = BigInt(full.timestamp)
					}
				} catch {
					// 可能不存在（未登记 request_create），按无时间戳处理，视为未过期（由 fulfilled 决定）
				}

				// 2. 过期：createTs + validDays*86400 < now
				const nowSec = BigInt(Math.floor(Date.now() / 1000))
				const validSeconds = BigInt(vd) * 86400n
				const expiresAt = createTs + validSeconds
				const expired = createTs > 0n ? nowSec > expiresAt : false

				// 3. 已支付：payee 的 request_fulfilled 中 originalPaymentHash === requestHash
				let fulfilled = false
				try {
					const [total, , , page] = await indexer.getAccountTransactionsByMonthOffsetPaged(
						ethers.getAddress(payee),
						0,
						0,
						50,
						TX_REQUEST_FULFILLED
					)
					if (page && page.length > 0) {
						const reqHashLower = requestHash.toLowerCase()
						for (const tx of page) {
							if (tx?.exists && tx.originalPaymentHash && String(tx.originalPaymentHash).toLowerCase() === reqHashLower) {
								fulfilled = true
								break
							}
						}
					}
				} catch {
					// RPC 失败时不断言 fulfilled，避免误拒
				}

				return { expired, fulfilled }
			} catch (err: any) {
				return { expired: false, fulfilled: false, error: err?.message ?? 'Indexer query failed' }
			}
		}

		router.get('/checkRequestStatus', async (req, res) => {
			const { requestHash, validDays, payee } = req.query as { requestHash?: string; validDays?: string; payee?: string }
			if (!requestHash || validDays == null || validDays === '' || !payee) {
				return res.status(400).json({ error: 'Missing required: requestHash, validDays, payee' })
			}
			const vd = Math.floor(Number(validDays))
			if (vd < 1) {
				return res.status(400).json({ error: 'validDays must be >= 1' })
			}
			if (!ethers.isAddress(payee)) {
				return res.status(400).json({ error: 'Invalid payee address' })
			}
			const result = await checkRequestStatus(requestHash, vd, payee)
			if (result.error && !result.expired && !result.fulfilled) {
				return res.status(500).json({ error: result.error })
			}
			res.status(200).json({ expired: result.expired, fulfilled: result.fulfilled })
		})

		/** GET /api/getBalance?address=0x... - 客户端 RPC 失败时由此获取 USDC/ETH 余额。30 秒缓存。 */
		const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
		const GET_BALANCE_CACHE_TTL_MS = 30 * 1000
		const getBalanceCache = new Map<string, { eth: string; usdc: string; oracle: Record<string, unknown>; expiry: number }>()
		router.get('/getBalance', async (req, res) => {
			const { address } = req.query as { address?: string }
			if (!address || !ethers.isAddress(address)) {
				return res.status(400).json({ error: 'Invalid address: require valid 0x address' })
			}
			const cacheKey = ethers.getAddress(address).toLowerCase()
			const cached = getBalanceCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ eth: cached.eth, usdc: cached.usdc, oracle: cached.oracle })
			}
			try {
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const usdc = new ethers.Contract(USDC_BASE, ['function balanceOf(address) view returns (uint256)'], provider)
				const [usdcRaw, ethRaw] = await Promise.all([usdc.balanceOf(address), provider.getBalance(address)])
				const oracle = getOracleRequest()
				const data = {
					eth: ethers.formatUnits(ethRaw, 18),
					usdc: ethers.formatUnits(usdcRaw, 6),
					oracle: oracle ?? {},
				}
				getBalanceCache.set(cacheKey, { eth: data.eth, usdc: data.usdc, oracle: data.oracle, expiry: Date.now() + GET_BALANCE_CACHE_TTL_MS })
				res.status(200).json(data)
			} catch (err: any) {
				logger(Colors.red('[getBalance] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch balance' })
			}
		})

		/** GET /api/ownerNftSeries - owner 钱包所有的 NFT 系列。30 秒缓存 */
		router.get('/ownerNftSeries', async (req, res) => {
			const { owner } = req.query as { owner?: string }
			if (!owner || !ethers.isAddress(owner)) {
				return res.status(400).json({ error: 'Invalid owner address' })
			}
			const cacheKey = ethers.getAddress(owner).toLowerCase()
			const cached = ownerNftSeriesCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items })
			}
			try {
				const items = await getOwnerNftSeries(owner, 100)
				ownerNftSeriesCache.set(cacheKey, { items, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json({ items })
			} catch (err: any) {
				logger(Colors.red('[ownerNftSeries] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch owner NFT series' })
			}
		})

		/** GET /api/recentIssuedCouponSeries — Program 优惠券 issued NFT，按登记时间倒序；默认 limit=20，最大 50 */
		router.get('/recentIssuedCouponSeries', async (req, res) => {
			let limit = Number((req.query as { limit?: string }).limit ?? 20)
			if (!Number.isFinite(limit)) limit = 20
			limit = Math.floor(limit)
			limit = Math.min(Math.max(limit, 1), 50)
			const cacheKey = String(limit)
			const cached = recentIssuedCouponSeriesCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items, limit: cached.limit })
			}
			try {
				const scanLimit = Math.min(100, Math.max(limit, limit * 8))
				const rawItems = await listRecentBeamioIssuedCouponSeries(scanLimit)
				const afterDiscover = await filterCouponSeriesRowsByDiscoverMerchantPolicy(rawItems)
				const items = afterDiscover.slice(0, limit)
				recentIssuedCouponSeriesCache.set(cacheKey, { items, limit, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json({ items, limit })
			} catch (err: any) {
				logger(Colors.red('[recentIssuedCouponSeries] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch recent issued coupon series' })
			}
		})

		/** GET /api/cardActiveIssuedCouponSeries — 单卡 Program 优惠券，DB 登记时间倒序且链上 isIssuedNftValid；默认 limit=20，最大 50 */
		router.get('/cardActiveIssuedCouponSeries', async (req, res) => {
			const { card } = req.query as { card?: string; limit?: string }
			if (!card || !ethers.isAddress(card)) {
				return res.status(400).json({ error: 'Invalid card address' })
			}
			let limit = Number((req.query as { limit?: string }).limit ?? 20)
			if (!Number.isFinite(limit)) limit = 20
			limit = Math.floor(limit)
			limit = Math.min(Math.max(limit, 1), 50)
			const checksum = ethers.getAddress(card)
			if (!(await isCouponCardDiscoverVisible(checksum))) {
				return res.status(200).json({ cardAddress: checksum, limit, items: [] })
			}
			const cacheKey = `${checksum.toLowerCase()}:${limit}`
			const cached = cardActiveIssuedCouponSeriesCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.data)
			}
			try {
				const scanLimit = Math.min(400, Math.max(60, limit * 25))
				const candidates = await listCouponIssuedNftSeriesForCardDescending(checksum, scanLimit)
				const seenToken = new Set<string>()
				const ordered = [] as typeof candidates
				for (const row of candidates) {
					if (seenToken.has(row.tokenId)) continue
					seenToken.add(row.tokenId)
					ordered.push(row)
				}
				const chain = await resolveUserCardChain(checksum)
				const provider = providerForUserCardChain(chain)
				const cardContract = new ethers.Contract(checksum, BEAMIO_USER_CARD_ISSUED_NFT_ABI, provider)
				const items: Array<{
					cardAddress: string
					tokenId: string
					sharedMetadataHash: string
					ipfsCid: string
					cardOwner: string
					metadata: Record<string, unknown> | null
					createdAt: string
					issuedNftValidAfter: string
					issuedNftValidBefore: string
					issuedNftMaxSupply?: string
					issuedNftMintedCount?: string
					issuedNftRemainingSupply?: string
				}> = []
				for (const row of ordered) {
					if (items.length >= limit) break
					if (!metadataMatchesClientCouponCategoryFilter(row.metadata)) continue
					if (!metadataMatchesListedClientCouponFilter(row.metadata)) continue
					let tid: bigint
					try {
						tid = BigInt(row.tokenId)
					} catch {
						continue
					}
					if (tid < ISSUED_NFT_START_ID) continue
					let valid = false
					try {
						valid = await cardContract.isIssuedNftValid(tid)
					} catch {
						continue
					}
					if (!valid) continue
					let maxSupply: bigint | null = null
					let mintedCount: bigint | null = null
					try {
						const ms = await cardContract.issuedNftMaxSupply(tid)
						if (ms === 0n) continue
						maxSupply = ms
						try {
							mintedCount = await cardContract.issuedNftMintedCount(tid)
						} catch {
							mintedCount = null
						}
					} catch {
						// unknown maxSupply: keep valid rows
					}
					let va = 0n
					let vb = 0n
					try { va = await cardContract.issuedNftValidAfter(tid) } catch { va = 0n }
					try { vb = await cardContract.issuedNftValidBefore(tid) } catch { vb = 0n }
					const remainingSupply = maxSupply != null && mintedCount != null
						? (maxSupply > mintedCount ? maxSupply - mintedCount : 0n)
						: null
					items.push({
						cardAddress: row.cardAddress,
						tokenId: row.tokenId,
						sharedMetadataHash: row.sharedMetadataHash,
						ipfsCid: row.ipfsCid,
						cardOwner: row.cardOwner,
						metadata: row.metadata,
						createdAt: row.createdAt,
						issuedNftValidAfter: String(va),
						issuedNftValidBefore: String(vb),
						...(maxSupply != null ? { issuedNftMaxSupply: String(maxSupply) } : {}),
						...(mintedCount != null ? { issuedNftMintedCount: String(mintedCount) } : {}),
						...(remainingSupply != null ? { issuedNftRemainingSupply: String(remainingSupply) } : {}),
					})
				}
				const data = { cardAddress: checksum, limit, items }
				cardActiveIssuedCouponSeriesCache.set(cacheKey, { data, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json(data)
			} catch (err: any) {
				logger(Colors.red('[cardActiveIssuedCouponSeries] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch active issued coupons for card' })
			}
		})

		/** GET /api/cardActiveIssuedProductionSeries — Program productions / services (category=productions) */
		router.get('/cardActiveIssuedProductionSeries', async (req, res) => {
			const { card } = req.query as { card?: string; limit?: string }
			if (!card || !ethers.isAddress(card)) {
				return res.status(400).json({ error: 'Invalid card address' })
			}
			let limit = Number((req.query as { limit?: string }).limit ?? 20)
			if (!Number.isFinite(limit)) limit = 20
			limit = Math.floor(limit)
			limit = Math.min(Math.max(limit, 1), 50)
			const checksum = ethers.getAddress(card)
			const cacheKey = `${checksum.toLowerCase()}:${limit}`
			const cached = cardActiveIssuedProductionSeriesCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.data)
			}
			try {
				const scanLimit = Math.min(400, Math.max(60, limit * 25))
				const candidates = await listProductionIssuedNftSeriesForCardDescending(checksum, scanLimit)
				const seenToken = new Set<string>()
				const ordered = [] as typeof candidates
				for (const row of candidates) {
					if (seenToken.has(row.tokenId)) continue
					seenToken.add(row.tokenId)
					ordered.push(row)
				}
				const chain = await resolveUserCardChain(checksum)
				const provider = providerForUserCardChain(chain)
				const cardContract = new ethers.Contract(checksum, BEAMIO_USER_CARD_ISSUED_NFT_ABI, provider)
				const items: Array<{
					cardAddress: string
					tokenId: string
					sharedMetadataHash: string
					ipfsCid: string
					cardOwner: string
					metadata: Record<string, unknown> | null
					createdAt: string
					issuedNftValidAfter: string
					issuedNftValidBefore: string
					issuedNftMaxSupply?: string
					issuedNftMintedCount?: string
					issuedNftRemainingSupply?: string
				}> = []
				for (const row of ordered) {
					if (items.length >= limit) break
					if (!metadataMatchesClientProductionCategoryFilter(row.metadata)) continue
					let tid: bigint
					try {
						tid = BigInt(row.tokenId)
					} catch {
						continue
					}
					if (tid < ISSUED_NFT_START_ID) continue
					let valid = false
					try {
						valid = await cardContract.isIssuedNftValid(tid)
					} catch {
						continue
					}
					if (!valid) continue
					let maxSupply: bigint | null = null
					let mintedCount: bigint | null = null
					try {
						const ms = await cardContract.issuedNftMaxSupply(tid)
						if (ms === 0n) continue
						maxSupply = ms
						try {
							mintedCount = await cardContract.issuedNftMintedCount(tid)
						} catch {
							mintedCount = null
						}
					} catch {
						// unknown maxSupply: keep valid rows
					}
					let va = 0n
					let vb = 0n
					try { va = await cardContract.issuedNftValidAfter(tid) } catch { va = 0n }
					try { vb = await cardContract.issuedNftValidBefore(tid) } catch { vb = 0n }
					const remainingSupply = maxSupply != null && mintedCount != null
						? (maxSupply > mintedCount ? maxSupply - mintedCount : 0n)
						: null
					items.push({
						cardAddress: row.cardAddress,
						tokenId: row.tokenId,
						sharedMetadataHash: row.sharedMetadataHash,
						ipfsCid: row.ipfsCid,
						cardOwner: row.cardOwner,
						metadata: row.metadata,
						createdAt: row.createdAt,
						issuedNftValidAfter: String(va),
						issuedNftValidBefore: String(vb),
						...(maxSupply != null ? { issuedNftMaxSupply: String(maxSupply) } : {}),
						...(mintedCount != null ? { issuedNftMintedCount: String(mintedCount) } : {}),
						...(remainingSupply != null ? { issuedNftRemainingSupply: String(remainingSupply) } : {}),
					})
				}
				const data = { cardAddress: checksum, limit, items }
				cardActiveIssuedProductionSeriesCache.set(cacheKey, { data, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json(data)
			} catch (err: any) {
				logger(Colors.red('[cardActiveIssuedProductionSeries] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch active issued productions for card' })
			}
		})

		/** GET /api/seriesSharedMetadata - 返回 sharedSeriesMetadata（IPFS 或自定义 metadata）。30 秒缓存 */
		router.get('/seriesSharedMetadata', async (req, res) => {
			const { card, tokenId } = req.query as { card?: string; tokenId?: string }
			if (!card || !ethers.isAddress(card) || !tokenId) {
				return res.status(400).json({ error: 'Invalid card or tokenId' })
			}
			const cacheKey = `${ethers.getAddress(card).toLowerCase()}:${tokenId}`
			const cached = seriesSharedMetadataCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json(cached.data)
			}
			const tid = BigInt(tokenId)
			if (tid < ISSUED_NFT_START_ID) {
				return res.status(400).json({ error: 'tokenId must be >= ISSUED_NFT_START_ID' })
			}
			try {
				const series = await getSeriesByCardAndTokenId(card, tokenId)
				if (!series) {
					return res.status(404).json({ error: 'Series not registered' })
				}
				let sharedJson: Record<string, unknown> | null = null
				if (series.ipfsCid && series.ipfsCid.trim() !== '') {
					const ipfsUrl = `https://ipfs.io/ipfs/${series.ipfsCid}`
					const ipfsRes = await fetch(ipfsUrl)
					if (ipfsRes.ok) {
						const parsed = await ipfsRes.json()
						if (parsed && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) sharedJson = parsed as Record<string, unknown>
					}
				}
				if (!sharedJson && series.metadata && typeof series.metadata === 'object') {
					sharedJson = series.metadata
				}
				const rawShared = (sharedJson ?? {}) as Record<string, unknown>
				const sharedWithImage = ensureMetadataImage({ ...rawShared })
				const data = {
					cardAddress: series.cardAddress,
					tokenId: series.tokenId,
					sharedMetadataHash: series.sharedMetadataHash,
					ipfsCid: series.ipfsCid || null,
					metadata: series.metadata ?? null,
					sharedSeriesMetadata: sharedWithImage,
				}
				seriesSharedMetadataCache.set(cacheKey, { data, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json(data)
			} catch (err: any) {
				logger(Colors.red('[seriesSharedMetadata] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch shared metadata' })
			}
		})

		/** GET /api/mintMetadata - owner 在某系列下的各笔 mint metadata。30 秒缓存 */
		router.get('/mintMetadata', async (req, res) => {
			const { card, tokenId, owner } = req.query as { card?: string; tokenId?: string; owner?: string }
			if (!card || !ethers.isAddress(card) || !tokenId || !owner || !ethers.isAddress(owner)) {
				return res.status(400).json({ error: 'Invalid card, tokenId, or owner' })
			}
			const cacheKey = `${ethers.getAddress(card).toLowerCase()}:${tokenId}:${ethers.getAddress(owner).toLowerCase()}`
			const cached = mintMetadataCache.get(cacheKey)
			if (cached && Date.now() < cached.expiry) {
				return res.status(200).json({ items: cached.items })
			}
			try {
				const items = await getMintMetadataForOwner(card, tokenId, owner)
				mintMetadataCache.set(cacheKey, { items, expiry: Date.now() + QUERY_CACHE_TTL_MS })
				res.status(200).json({ items })
			} catch (err: any) {
				logger(Colors.red('[mintMetadata] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to fetch mint metadata' })
			}
		})

		/** POST /api/registerSeries - 登记 NFT 系列到 DB（cluster 预检后转发）。tokenId 必须来自 createIssuedNft 返回值；ipfsCid 可选，无 IPFS 时用 metadata 作为 shared metadata */
		router.post('/registerSeries', async (req, res) => {
			const { cardAddress, tokenId, sharedMetadataHash, ipfsCid, metadata } = req.body as {
				cardAddress?: string
				tokenId?: string
				sharedMetadataHash?: string
				ipfsCid?: string
				metadata?: Record<string, unknown>
			}
			if (!cardAddress || !ethers.isAddress(cardAddress) || !tokenId || !sharedMetadataHash) {
				return res.status(400).json({ error: 'Missing cardAddress, tokenId, or sharedMetadataHash' })
			}
			const hasIpfs = ipfsCid != null && String(ipfsCid).trim() !== ''
			const hasMetadata = metadata != null && typeof metadata === 'object'
			if (!hasIpfs && !hasMetadata) {
				return res.status(400).json({ error: 'Provide ipfsCid or metadata (custom JSON object) for shared metadata' })
			}
			if (couponWorkflowDebugEnabled()) {
				const mk = metadata ? Object.keys(metadata) : []
				logger(
					Colors.magenta(
						`[couponWorkflow][Master] registerSeries card=${ethers.getAddress(cardAddress)} tokenId=${String(tokenId)} hasIpfs=${hasIpfs} metadataKeys=${mk.join(',') || 'none'}`
					)
				)
			}
			try {
				const cardAddrNorm = ethers.getAddress(cardAddress)
				const chain = await resolveUserCardChain(cardAddrNorm)
				const provider = providerForUserCardChain(chain)
				const cardContract = new ethers.Contract(cardAddrNorm, BEAMIO_USER_CARD_ISSUED_NFT_ABI, provider)
				const cardOwner = await cardContract.owner()
				const onChainHash = await cardContract.issuedNftSharedMetadataHash(tokenId)
				const expectedHash = sharedMetadataHash.startsWith('0x') ? sharedMetadataHash : '0x' + sharedMetadataHash
				if (ethers.hexlify(onChainHash) !== expectedHash.toLowerCase()) {
					return res.status(400).json({ error: 'sharedMetadataHash does not match chain' })
				}
				await registerSeriesToDb({
					cardAddress,
					tokenId: String(tokenId),
					sharedMetadataHash: expectedHash,
					ipfsCid: hasIpfs ? String(ipfsCid).trim() : undefined,
					cardOwner,
					metadataJson: metadata ? normalizeCouponSeriesMetadataJson(metadata) : undefined,
				})
				invalidateIssuedCouponSeriesQueryCachesForCard(cardAddrNorm, String(tokenId))
				res.status(200).json({ success: true })
			} catch (err: any) {
				logger(Colors.red('[registerSeries] error:'), err?.message ?? err)
				if (couponWorkflowDebugEnabled()) {
					logger(
						Colors.gray(
							`[couponWorkflow][Master] registerSeries failed card=${cardAddress != null ? String(cardAddress) : 'n/a'} tokenId=${tokenId != null ? String(tokenId) : 'n/a'}`
						)
					)
				}
				res.status(500).json({ error: err?.message ?? 'Failed to register series' })
			}
		})

		/** POST /api/registerMintMetadata - 登记单笔 mint 的 metadata（cluster 预检后转发） */
		router.post('/registerMintMetadata', async (req, res) => {
			const { cardAddress, tokenId, ownerAddress, txHash, metadata } = req.body as {
				cardAddress?: string
				tokenId?: string
				ownerAddress?: string
				txHash?: string
				metadata?: Record<string, unknown>
			}
			if (!cardAddress || !ethers.isAddress(cardAddress) || !tokenId || !ownerAddress || !ethers.isAddress(ownerAddress) || !metadata || typeof metadata !== 'object') {
				return res.status(400).json({ error: 'Missing cardAddress, tokenId, ownerAddress, or metadata (object)' })
			}
			try {
				await registerMintMetadataToDb({
					cardAddress,
					tokenId: String(tokenId),
					ownerAddress,
					txHash,
					metadataJson: metadata,
				})
				res.status(200).json({ success: true })
			} catch (err: any) {
				logger(Colors.red('[registerMintMetadata] error:'), err?.message ?? err)
				res.status(500).json({ error: err?.message ?? 'Failed to register mint metadata' })
			}
		})

		/** 创建 BeamioUserCard。由 cluster 完整预检，master 不做任何入站校验，直接入队 createCardPool。*/
		router.post('/createCard', (req, res) => {
			const body = req.body as {
				cardOwner: string
				currency: 'CAD' | 'USD' | 'JPY' | 'CNY' | 'USDC' | 'HKD' | 'EUR' | 'SGD' | 'TWD'
				priceInCurrencyE6: string
				uri?: string
				shareTokenMetadata?: { name?: string; description?: string; image?: string }
				tiers?: Array<{ index: number; minUsdc6: string; attr: number; tierExpirySeconds?: number; name?: string; description?: string; image?: string; backgroundColor?: string; upgradeByBalance?: boolean; upgradeByCharge?: boolean }>
				upgradeType?: 0 | 1 | 2
				/** Legacy. Card create no longer burns BusinessStartKet #0. */
				businessStartKetBurnFrom?: string
				createCardOwnerAsRequested?: string
			}
			createCardPool.push({ ...body, res })
			logger(Colors.cyan(`[createCard] pushed to pool, cardOwner=${body.cardOwner}`))
			createCardPoolPress()
		})

		router.post('/longDhangMigrationCreateCard', async (req, res) => {
			const body = req.body as { ownerEoa?: string }
			try {
				const result = await createLongDhangConetMigrationCard({
					cardOwnerEoa: body.ownerEoa,
				})
				if (!result.success) {
					return res.status(400).json(result).end()
				}
				return res.status(200).json(result).end()
			} catch (e: any) {
				logger(Colors.red(`[longDhangMigrationCreateCard] failed: ${e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.message ?? 'Create LongDhang CoNET card failed.' }).end()
			}
		})

		router.post('/longDhangMigrationRun', async (req, res) => {
			const body = req.body as { newCardAddress?: string; snapshotHash?: string; limit?: number }
			try {
				if (!body.newCardAddress || !ethers.isAddress(body.newCardAddress)) {
					return res.status(400).json({ success: false, error: 'Invalid newCardAddress.' }).end()
				}
				const result = await runLongDhangConetMigrationBatch({
					newCardAddress: body.newCardAddress,
					snapshotHash: body.snapshotHash,
					limit: Number.isFinite(Number(body.limit)) ? Math.max(1, Math.floor(Number(body.limit))) : undefined,
				})
				return res.status(result.success ? 200 : 400).json(result).end()
			} catch (e: any) {
				logger(Colors.red(`[longDhangMigrationRun] failed: ${e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.message ?? 'LongDhang migration failed.' }).end()
			}
		})

		router.post('/longDhangMigrationExecuteAuto', async (req, res) => {
			const body = req.body as { existingNewCardAddress?: string; snapshotHash?: string; ownerEoa?: string }
			try {
				const result = await executeLongDhangConetMigrationAuto({
					existingNewCardAddress: body.existingNewCardAddress,
					snapshotHash: body.snapshotHash,
					cardOwnerEoa: body.ownerEoa,
				})
				return res.status(result.success ? 200 : 400).json(result).end()
			} catch (e: any) {
				logger(Colors.red(`[longDhangMigrationExecuteAuto] failed: ${e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.message ?? 'LongDhang auto migration failed.' }).end()
			}
		})

		router.post('/longDhangMigrationRepairTerminals', async (req, res) => {
			const body = req.body as { newCardAddress?: string; snapshotHash?: string }
			if (!body.newCardAddress || !ethers.isAddress(body.newCardAddress)) {
				return res.status(400).json({ success: false, error: 'Invalid newCardAddress.' }).end()
			}
			try {
				const result = await repairLongDhangMigrationTerminalsOnly({
					newCardAddress: body.newCardAddress,
					snapshotHash: body.snapshotHash,
				})
				return res.status(result.success ? 200 : 400).json(result).end()
			} catch (e: any) {
				logger(Colors.red(`[longDhangMigrationRepairTerminals] failed: ${e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.message ?? 'Terminal repair failed.' }).end()
			}
		})

		/**
		 * 已发卡仅更新 ERC-1155 卡级 JSON（recharge bonus / shareTokenMetadata / tiers 等），不写链。
		 * Cluster 需在预检（持卡人身份等）后转发至 Master，与 /api/createCard 一致。
		 */
		router.post('/updateCardShareMetadata', async (req, res) => {
			const body = req.body as {
				cardAddress?: string
				shareTokenMetadata?: Record<string, unknown>
				tiers?: Array<Record<string, unknown>>
				baseMembership?: Record<string, unknown> | null
				upgradeType?: number
				tierQualificationMode?: number
				transferWhitelistEnabled?: boolean
			}
			const cardAddress = body.cardAddress?.trim()
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				return
			}
			if (!body.shareTokenMetadata || typeof body.shareTokenMetadata !== 'object') {
				res.status(400).json({ success: false, error: 'shareTokenMetadata object is required' }).end()
				return
			}
			if (couponWorkflowDebugEnabled()) {
				const sm = body.shareTokenMetadata as Record<string, unknown>
				const couponsRaw = sm.coupons
				const couponsLen = Array.isArray(couponsRaw) ? couponsRaw.length : -1
				logger(
					Colors.magenta(
						`[couponWorkflow][Master] updateCardShareMetadata card=${ethers.getAddress(cardAddress)} shareTokenMetadataKeys=${Object.keys(sm).join(',')} couponsLength=${couponsLen}`
					)
				)
			}
			try {
				const r = await applyBeamioCardShareMetadataUpdate({
					cardAddress,
					shareTokenMetadata: body.shareTokenMetadata,
					...(body.tiers != null && { tiers: body.tiers }),
					...(body.baseMembership !== undefined && { baseMembership: body.baseMembership }),
					...(body.upgradeType != null && { upgradeType: body.upgradeType }),
					...(body.tierQualificationMode != null && { tierQualificationMode: body.tierQualificationMode as 0 | 1 | 2 }),
					...(typeof body.transferWhitelistEnabled === 'boolean' && {
						transferWhitelistEnabled: body.transferWhitelistEnabled,
					}),
				})
				if (!r.success) {
					res.status(r.statusCode ?? 400).json({ success: false, error: r.error ?? 'Metadata update failed', ...(r.errorCode ? { errorCode: r.errorCode } : {}) }).end()
					return
				}
				res.status(200).json({ success: true, cardAddress: ethers.getAddress(cardAddress) }).end()
			} catch (err: any) {
				logger(Colors.red('[updateCardShareMetadata] error:'), err?.message ?? err)
				if (couponWorkflowDebugEnabled()) {
					logger(
						Colors.gray(`[couponWorkflow][Master] updateCardShareMetadata failed card=${cardAddress}`)
					)
				}
				res.status(500).json({ success: false, error: err?.message ?? 'Metadata update failed' }).end()
			}
		})

		/**
		 * Merchant owner blacklists program card — DB + runtime exclude set (no on-chain tx).
		 */
		router.post('/excludeUserCard', async (req, res) => {
			const body = req.body as { cardAddress?: string; excludedBy?: string }
			const cardAddress = body.cardAddress?.trim()
			const excludedBy = body.excludedBy?.trim()
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				return
			}
			if (!excludedBy || !ethers.isAddress(excludedBy)) {
				res.status(400).json({ success: false, error: 'Invalid or missing excludedBy' }).end()
				return
			}
			try {
				const r = await applyExcludeUserCard({ cardAddress, excludedBy })
				if (!r.success) {
					res.status(400).json({ success: false, error: r.error ?? 'Exclude failed' }).end()
					return
				}
				res.status(200).json({ success: true, cardAddress: r.cardAddress }).end()
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err)
				logger(Colors.red('[excludeUserCard] error:'), msg)
				res.status(500).json({ success: false, error: msg }).end()
			}
		})

		/**
		 * 仅更新 `shareTokenMetadata.merchantImage`（https URL）或传空字符串清除；合并 DB 现有 metadata 后写 JSON + beamio_cards。
		 */
		router.post('/updateCardMerchantImage', async (req, res) => {
			const body = req.body as { cardAddress?: string; merchantImage?: string }
			const cardAddress = body.cardAddress?.trim()
			const merchantImage = body.merchantImage != null ? String(body.merchantImage) : ''
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				return
			}
			try {
				const r = await applyBeamioCardMerchantImageUrlUpdate({
					cardAddress,
					merchantImage,
				})
				if (!r.success) {
					res.status(400).json({ success: false, error: r.error ?? 'Merchant image update failed' }).end()
					return
				}
				res.status(200).json({ success: true, cardAddress: ethers.getAddress(cardAddress) }).end()
			} catch (err: any) {
				logger(Colors.red('[updateCardMerchantImage] error:'), err?.message ?? err)
				res.status(500).json({ success: false, error: err?.message ?? 'Merchant image update failed' }).end()
			}
		})

		/**
		 * 仅更新 `shareTokenMetadata.image`（https URL）或传空字符串清除；合并 DB 现有 metadata 后写 JSON + beamio_cards。
		 */
		router.post('/updateCardProgramImage', async (req, res) => {
			const body = req.body as { cardAddress?: string; image?: string }
			const cardAddress = body.cardAddress?.trim()
			const image = body.image != null ? String(body.image) : ''
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				return
			}
			try {
				const r = await applyBeamioCardProgramImageUrlUpdate({
					cardAddress,
					image,
				})
				if (!r.success) {
					res.status(400).json({ success: false, error: r.error ?? 'Program image update failed' }).end()
					return
				}
				res.status(200).json({ success: true, cardAddress: ethers.getAddress(cardAddress) }).end()
			} catch (err: any) {
				logger(Colors.red('[updateCardProgramImage] error:'), err?.message ?? err)
				res.status(500).json({ success: false, error: err?.message ?? 'Program image update failed' }).end()
			}
		})

		/** 已发行 coupon：允许更新 metadata（icon / description / backgroundColor / couponImage 宽屏背景图 URL）。 */
		router.post('/updateIssuedCouponMetadata', async (req, res) => {
			try {
				const body = req.body as {
					cardAddress?: string
					couponId?: string
					issuedTokenId?: string
					icon?: string
					backgroundColor?: string
					description?: string
					couponImage?: string
					socialExchange?: Record<string, unknown>
					/** When true, hide from client discover/claim; existing holders may still POS burn. */
					disable?: boolean
				}
				const cardAddress = body.cardAddress?.trim()
				const couponId = body.couponId?.trim() ?? ''
				const issuedTokenIdRaw = body.issuedTokenId?.trim() ?? ''
				if (!cardAddress || !ethers.isAddress(cardAddress)) {
					return res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				}
				if (!couponId) {
					return res.status(400).json({ success: false, error: 'couponId is required' }).end()
				}
				let tokenIdNorm: string
				try {
					tokenIdNorm = String(BigInt(issuedTokenIdRaw))
				} catch {
					return res.status(400).json({ success: false, error: 'issuedTokenId must be an integer string' }).end()
				}
				const couponImageTrim = typeof body.couponImage === 'string' ? body.couponImage.trim() : ''
				if (couponImageTrim && !isAllowedMerchantImageHttpsUrl(couponImageTrim)) {
					return res
						.status(400)
						.json({ success: false, error: 'couponImage must be a non-localhost https URL (max 2048 characters).' })
						.end()
				}
				const cardNorm = ethers.getAddress(cardAddress)
				logger(
					Colors.cyan(
						`[updateIssuedCouponMetadata] start card=${cardNorm} couponId=${couponId} issuedTokenId=${tokenIdNorm} icon=${summarizeCouponIconForDebugLog(body.icon)}`
					)
				)
				const cardRow = await getCardByAddress(cardNorm)
				if (!cardRow) {
					logger(Colors.yellow(`[updateIssuedCouponMetadata] card row missing card=${cardNorm}`))
					return res.status(404).json({ success: false, error: 'Card metadata not found' }).end()
				}
				const cardMeta = (cardRow.metadata ?? {}) as Record<string, unknown>
				const shareTokenMetadata = (
					cardMeta.shareTokenMetadata && typeof cardMeta.shareTokenMetadata === 'object' && !Array.isArray(cardMeta.shareTokenMetadata)
						? { ...(cardMeta.shareTokenMetadata as Record<string, unknown>) }
						: {}
				) as Record<string, unknown>
				const coupons = Array.isArray(shareTokenMetadata.coupons)
					? ([...(shareTokenMetadata.coupons as Array<Record<string, unknown>>)] as Array<Record<string, unknown>>)
					: []
				const couponIdx = coupons.findIndex((item) => {
					const id = String(item?.couponId ?? item?.id ?? '').trim()
					const tok = String(item?.issuedTokenId ?? '').trim()
					return id === couponId && tok === tokenIdNorm
				})
				let seriesOnlyPath = false
				if (couponIdx < 0) {
					const seriesProbe = await getSeriesByCardAndTokenId(cardNorm, tokenIdNorm)
					const seriesMatch = seriesProbe
						? seriesMetadataMatchesIssuedCoupon(seriesProbe.metadata, couponId, tokenIdNorm)
						: false
					const keysForLog = coupons.slice(0, 12).map((item) => ({
						couponId: String(item?.couponId ?? '').trim() || undefined,
						id: String(item?.id ?? '').trim() || undefined,
						issuedTokenId: String(item?.issuedTokenId ?? '').trim() || undefined,
					}))
					if (!seriesProbe || !seriesMatch) {
						logger(
							Colors.yellow(
								`[updateIssuedCouponMetadata] no shareTokenMetadata coupon match wanted couponId=${couponId} issuedTokenId=${tokenIdNorm} couponsLen=${coupons.length} seriesRow=${Boolean(seriesProbe)} seriesMetaMatch=${seriesMatch} sample=${inspect(keysForLog, false, 4, true)}`
							)
						)
						return res.status(404).json({ success: false, error: 'Issued coupon metadata row not found' }).end()
					}
					seriesOnlyPath = true
					logger(
						Colors.cyan(
							`[updateIssuedCouponMetadata] series-only path (shareTokenMetadata.coupons empty/mismatch; beamio_nft_series metadata matches) card=${cardNorm} tokenId=${tokenIdNorm}`
						)
					)
				} else {
					const coupon = { ...coupons[couponIdx] }
					delete coupon.discountPercent
					coupon.category = BEAMIO_COUPON_NFT_CATEGORY
					setOrDeleteStringField(coupon, 'icon', String(body.icon ?? ''))
					setOrDeleteStringField(coupon, 'backgroundColor', String(body.backgroundColor ?? ''))
					setOrDeleteStringField(coupon, 'description', String(body.description ?? ''))
					setOrDeleteStringField(coupon, 'couponImage', couponImageTrim)
					if (body.socialExchange != null) coupon.socialExchange = { ...body.socialExchange }
					if (typeof body.disable === 'boolean') {
						setOrDeleteBooleanField(coupon, 'disable', body.disable)
					}
					coupons[couponIdx] = coupon
					shareTokenMetadata.coupons = coupons
					const applyRes = await applyBeamioCardShareMetadataUpdate({
						cardAddress: cardNorm,
						shareTokenMetadata,
						...(Array.isArray(cardMeta.tiers) ? { tiers: cardMeta.tiers as Array<Record<string, unknown>> } : {}),
						...(cardMeta.upgradeType != null ? { upgradeType: Number(cardMeta.upgradeType) } : {}),
						...(typeof cardMeta.transferWhitelistEnabled === 'boolean'
							? { transferWhitelistEnabled: cardMeta.transferWhitelistEnabled }
							: {}),
					})
					if (!applyRes.success) {
						logger(Colors.red(`[updateIssuedCouponMetadata] applyBeamioCardShareMetadataUpdate failed card=${cardNorm} err=${applyRes.error ?? 'unknown'}`))
						return res.status(400).json({ success: false, error: applyRes.error ?? 'Metadata update failed' }).end()
					}
					logger(Colors.green(`[updateIssuedCouponMetadata] shareTokenMetadata.coupons updated card=${cardNorm} idx=${couponIdx}`))
				}
				const series = await getSeriesByCardAndTokenId(cardNorm, tokenIdNorm)
				if (seriesOnlyPath && !series) {
					logger(
						Colors.red(
							`[updateIssuedCouponMetadata] series row disappeared after probe card=${cardNorm} tokenId=${tokenIdNorm}`
						)
					)
					return res
						.status(500)
						.json({ success: false, error: 'Issued coupon series row unavailable after validation.' })
						.end()
				}
				const seriesMetaObj =
					series?.metadata && typeof series.metadata === 'object' && !Array.isArray(series.metadata)
				logger(
					Colors.cyan(
						`[updateIssuedCouponMetadata] beamio_nft_series row found=${Boolean(series)} metaIsObject=${Boolean(seriesMetaObj)} card=${cardNorm} tokenId=${tokenIdNorm}`
					)
				)
				if (series) {
					const nextSeriesMeta = normalizeCouponSeriesMetadataJson(
						seriesMetaObj
							? { ...(series.metadata as Record<string, unknown>) }
							: {}
					)
					delete nextSeriesMeta.discountPercent
					setOrDeleteStringField(nextSeriesMeta, 'icon', String(body.icon ?? ''))
					setOrDeleteStringField(nextSeriesMeta, 'backgroundColor', String(body.backgroundColor ?? ''))
					setOrDeleteStringField(nextSeriesMeta, 'description', String(body.description ?? ''))
					setOrDeleteStringField(nextSeriesMeta, 'couponImage', couponImageTrim)
					if (body.socialExchange != null) nextSeriesMeta.socialExchange = { ...body.socialExchange }
					if (typeof body.disable === 'boolean') {
						setOrDeleteBooleanField(nextSeriesMeta, 'disable', body.disable)
					}
					if (nextSeriesMeta.properties && typeof nextSeriesMeta.properties === 'object' && !Array.isArray(nextSeriesMeta.properties)) {
						const props = normalizeCouponCategoryOnTierProperties({
							...(nextSeriesMeta.properties as Record<string, unknown>),
						})
						if (props.beamioCoupon && typeof props.beamioCoupon === 'object' && !Array.isArray(props.beamioCoupon)) {
							const beamioCoupon = { ...(props.beamioCoupon as Record<string, unknown>) }
							delete beamioCoupon.discountPercent
							setOrDeleteStringField(beamioCoupon, 'icon', String(body.icon ?? ''))
							setOrDeleteStringField(beamioCoupon, 'backgroundColor', String(body.backgroundColor ?? ''))
							setOrDeleteStringField(beamioCoupon, 'description', String(body.description ?? ''))
							setOrDeleteStringField(beamioCoupon, 'couponImage', couponImageTrim)
							if (body.socialExchange != null) beamioCoupon.socialExchange = { ...body.socialExchange }
							if (typeof body.disable === 'boolean') {
								setOrDeleteBooleanField(beamioCoupon, 'disable', body.disable)
							}
							props.beamioCoupon = beamioCoupon
						}
						nextSeriesMeta.properties = props
					}
					const seriesUpdated = await updateSeriesMetadataByCardAndToken({
						cardAddress: cardNorm,
						tokenId: tokenIdNorm,
						metadataJson: nextSeriesMeta,
					})
					if (!seriesUpdated) {
						logger(
							Colors.red(
								`[updateIssuedCouponMetadata] beamio_nft_series UPDATE rowCount=0 card=${cardNorm} tokenId=${tokenIdNorm} icon=${summarizeCouponIconForDebugLog(body.icon)}`
							)
						)
						return res
							.status(500)
							.json({ success: false, error: 'Failed to persist issued coupon series metadata (beamio_nft_series).' })
							.end()
					}
					logger(
						Colors.green(
							`[updateIssuedCouponMetadata] beamio_nft_series metadata_json updated card=${cardNorm} tokenId=${tokenIdNorm} icon=${summarizeCouponIconForDebugLog(String(body.icon ?? ''))}`
						)
					)
				} else {
					logger(
						Colors.yellow(
							`[updateIssuedCouponMetadata] no beamio_nft_series row (GET /api/cardActiveIssuedCouponSeries may stay stale until registerSeries) card=${cardNorm} tokenId=${tokenIdNorm}`
						)
					)
				}
				const tierMeta = await getNftTierMetadataByCardAndToken(cardNorm, Number(tokenIdNorm))
				if (tierMeta && typeof tierMeta === 'object') {
					const nextTierMeta = { ...(tierMeta as Record<string, unknown>) }
					delete nextTierMeta.discountPercent
					setOrDeleteStringField(nextTierMeta, 'image', String(body.icon ?? ''))
					setOrDeleteStringField(nextTierMeta, 'background_color', String(body.backgroundColor ?? ''))
					setOrDeleteStringField(nextTierMeta, 'description', String(body.description ?? ''))
					const tierProps = normalizeCouponCategoryOnTierProperties(
						nextTierMeta.properties && typeof nextTierMeta.properties === 'object' && !Array.isArray(nextTierMeta.properties)
							? { ...(nextTierMeta.properties as Record<string, unknown>) }
							: {}
					)
					const beamioCoupon =
						tierProps.beamioCoupon && typeof tierProps.beamioCoupon === 'object' && !Array.isArray(tierProps.beamioCoupon)
							? { ...(tierProps.beamioCoupon as Record<string, unknown>) }
							: {}
					delete beamioCoupon.discountPercent
					setOrDeleteStringField(beamioCoupon, 'icon', String(body.icon ?? ''))
					setOrDeleteStringField(beamioCoupon, 'backgroundColor', String(body.backgroundColor ?? ''))
					setOrDeleteStringField(beamioCoupon, 'description', String(body.description ?? ''))
					setOrDeleteStringField(beamioCoupon, 'couponImage', couponImageTrim)
					if (body.socialExchange != null) beamioCoupon.socialExchange = { ...body.socialExchange }
					if (typeof body.disable === 'boolean') {
						setOrDeleteBooleanField(beamioCoupon, 'disable', body.disable)
					}
					if (Object.keys(beamioCoupon).length > 0) {
						tierProps.beamioCoupon = beamioCoupon
					}
					nextTierMeta.properties = tierProps
					await upsertNftTierMetadata({
						cardAddress: cardNorm,
						cardOwner: cardRow.cardOwner,
						tokenId: Number(tokenIdNorm),
						metadataJson: nextTierMeta,
					})
					logger(Colors.green(`[updateIssuedCouponMetadata] nft_tier_metadata upserted card=${cardNorm} tokenId=${tokenIdNorm}`))
				} else {
					logger(
						Colors.cyan(`[updateIssuedCouponMetadata] no nft_tier_metadata row card=${cardNorm} tokenId=${tokenIdNorm}`)
					)
				}
				logger(
					Colors.green(
						`[updateIssuedCouponMetadata] done 200 card=${cardNorm} couponId=${couponId} tokenId=${tokenIdNorm} seriesOnlyPath=${seriesOnlyPath} icon=${summarizeCouponIconForDebugLog(String(body.icon ?? ''))}`
					)
				)
				return res.status(200).json({ success: true, cardAddress: cardNorm }).end()
			} catch (err: any) {
				logger(Colors.red('[updateIssuedCouponMetadata] error:'), err?.message ?? err)
				return res.status(500).json({ success: false, error: err?.message ?? 'Issued coupon metadata update failed' }).end()
			}
		})

		/** Sync issued coupon socialPromotion from biz into beamio_nft_series + nft_tier_metadata (after card publish or explicit save). */
		router.post('/updateIssuedCouponSocialPromotion', async (req, res) => {
			try {
				const body = req.body as {
					cardAddress?: string
					couponId?: string
					issuedTokenId?: string
					socialPromotion?: unknown
				}
				const cardAddress = body.cardAddress?.trim()
				const couponId = body.couponId?.trim() ?? ''
				const issuedTokenIdRaw = body.issuedTokenId?.trim() ?? ''
				if (!cardAddress || !ethers.isAddress(cardAddress)) {
					return res.status(400).json({ success: false, error: 'Invalid or missing cardAddress' }).end()
				}
				if (!couponId) {
					return res.status(400).json({ success: false, error: 'couponId is required' }).end()
				}
				let tokenIdNorm: string
				try {
					tokenIdNorm = String(BigInt(issuedTokenIdRaw))
				} catch {
					return res.status(400).json({ success: false, error: 'issuedTokenId must be an integer string' }).end()
				}
				const cardNorm = ethers.getAddress(cardAddress)
				const cardRow = await getCardByAddress(cardNorm)
				if (!cardRow) {
					return res.status(404).json({ success: false, error: 'Card metadata not found' }).end()
				}
				let socialPromotion: Record<string, unknown> | null | undefined
				if (body.socialPromotion === null) {
					socialPromotion = null
				} else if (body.socialPromotion === undefined) {
					socialPromotion = undefined
				} else if (typeof body.socialPromotion === 'object' && !Array.isArray(body.socialPromotion)) {
					socialPromotion = body.socialPromotion as Record<string, unknown>
				} else {
					return res.status(400).json({ success: false, error: 'socialPromotion must be an object or null' }).end()
				}
				logger(
					Colors.cyan(
						`[updateIssuedCouponSocialPromotion] start card=${cardNorm} couponId=${couponId} tokenId=${tokenIdNorm} hasSocial=${socialPromotion != null}`
					)
				)
				const syncRes = await syncIssuedCouponSocialPromotionMetadata({
					cardAddress: cardNorm,
					cardOwner: cardRow.cardOwner,
					couponId,
					issuedTokenId: tokenIdNorm,
					socialPromotion,
					invalidateQueryCaches: true,
				})
				if (!syncRes.success) {
					return res.status(400).json({ success: false, error: syncRes.error ?? 'Social promotion sync failed' }).end()
				}
				logger(
					Colors.green(
						`[updateIssuedCouponSocialPromotion] done card=${cardNorm} tokenId=${tokenIdNorm} series=${syncRes.seriesUpdated} tier=${syncRes.tierUpdated}`
					)
				)
				return res
					.status(200)
					.json({
						success: true,
						cardAddress: cardNorm,
						issuedTokenId: tokenIdNorm,
						seriesUpdated: syncRes.seriesUpdated,
						tierUpdated: syncRes.tierUpdated,
					})
					.end()
			} catch (err: any) {
				logger(Colors.red('[updateIssuedCouponSocialPromotion] error:'), err?.message ?? err)
				return res
					.status(500)
					.json({ success: false, error: err?.message ?? 'Issued coupon social promotion sync failed' })
					.end()
			}
		})

		router.post('/purchasingCard', (req, res) => {
			const { cardAddress, userSignature, nonce, usdcAmount, from, validAfter, validBefore, preChecked, recommender } = req.body as {
				cardAddress: string
				userSignature: string
				nonce: string
				usdcAmount: string
				from: string
				validAfter: string
				validBefore: string
				preChecked?: import('../MemberCard').PurchasingCardPreChecked
				recommender?: string
			}

			purchasingCardPool.push({
				cardAddress,
				userSignature,
				nonce,
				usdcAmount,
				from,
				validAfter,
				validBefore,
				res: res,
				...(preChecked != null && { preChecked }),
				...(recommender != null && recommender !== '' && { recommender })
			})

			logger(` Master GOT /api/purchasingCard ${preChecked ? '[preChecked]' : ''} doing purchasingCardProcess...`, inspect({ cardAddress, from, usdcAmount, hasPreChecked: !!preChecked }, false, 3, true))
			purchasingCardProcess().catch((err: any) => {
				logger(Colors.red('[purchasingCardProcess] unhandled error (fire-and-forget):'), err?.message ?? err)
			})
		})

		router.post('/redeemReward13ForUsdc', (req, res) => {
			redeemReward13ForUsdcPool.push({
				cardAddress: String(req.body?.cardAddress ?? ''),
				userEOA: String(req.body?.userEOA ?? ''),
				pointsCost: String(req.body?.pointsCost ?? ''),
				usdcReward6: String(req.body?.usdcReward6 ?? ''),
				deadline: Number(req.body?.deadline ?? 0),
				nonce: String(req.body?.nonce ?? ''),
				userSignature: String(req.body?.userSignature ?? ''),
				res,
			})
			logger(
				` Master GOT /api/redeemReward13ForUsdc doing redeemReward13ForUsdcProcess...`,
				inspect(
					{
						cardAddress: req.body?.cardAddress,
						userEOA: req.body?.userEOA,
						pointsCost: req.body?.pointsCost,
						usdcReward6: req.body?.usdcReward6,
					},
					false,
					3,
					true,
				),
			)
			kickRedeemReward13ForUsdcProcess()
		})

		router.post('/purchaseMerchantGiftRedeem', (req, res) => {
			const b = req.body ?? {}
			purchaseMerchantGiftRedeemPool.push({
				payWith: normalizePayWith(b.payWith),
				cardAddress: String(b.cardAddress ?? ''),
				from: String(b.from ?? ''),
				usdcAmount: String(b.usdcAmount ?? '0'),
				userSignature: String(b.userSignature ?? ''),
				nonce: String(b.nonce ?? ''),
				validAfter: String(b.validAfter ?? '0'),
				validBefore: String(b.validBefore ?? ''),
				redeemCode: String(b.redeemCode ?? ''),
				membershipFeeE6: String(b.membershipFeeE6 ?? '0'),
				topupPrincipalE6: String(b.topupPrincipalE6 ?? '0'),
				topupCreditE6: String(b.topupCreditE6 ?? '0'),
				redeemHash: String(b.redeemHash ?? ''),
				cardOwner: String(b.cardOwner ?? ''),
				cardCurrency: Number(b.cardCurrency ?? 0),
				quotedUsdc6: String(b.quotedUsdc6 ?? '0'),
				redeemValidAfter: String(b.redeemValidAfter ?? '0'),
				redeemValidBefore: String(b.redeemValidBefore ?? ''),
				payerAccount: String(b.payerAccount ?? ethers.ZeroAddress),
				burnAmountE6: String(b.burnAmountE6 ?? '0'),
				merchantFeeE6: String(b.merchantFeeE6 ?? '0'),
				cardOwnerEOA: String(b.cardOwnerEOA ?? ''),
				bunitFeeConsumer: String(b.bunitFeeConsumer ?? ''),
				bunitFeeUnits6: String(b.bunitFeeUnits6 ?? '0'),
				res,
			})
			logger(
				` Master GOT /api/purchaseMerchantGiftRedeem…`,
				inspect(
					{
						payWith: b.payWith ?? 'usdc',
						cardAddress: b.cardAddress,
						from: b.from,
						usdcAmount: b.usdcAmount,
						burnAmountE6: b.burnAmountE6,
						membershipFeeE6: b.membershipFeeE6,
						topupCreditE6: b.topupCreditE6,
						redeemHash: b.redeemHash,
					},
					false,
					3,
					true,
				),
			)
			kickPurchaseMerchantGiftRedeemProcess()
		})

		router.post('/topupWithReward13Container', (req, res) => {
			topupWithReward13ContainerPool.push({
				...(req.body as object),
				res,
			} as (typeof topupWithReward13ContainerPool)[number])
			logger(
				` Master GOT /api/topupWithReward13Container…`,
				inspect(
					{
						targetCard: req.body?.targetCard,
						userEOA: req.body?.userEOA,
						sameStoreBurn13: req.body?.sameStoreBurn13,
						peerUsdcCredited6: req.body?.peerUsdcCredited6,
						peers: Array.isArray(req.body?.peers) ? req.body.peers.length : 0,
						cash: Boolean(req.body?.cash),
					},
					false,
					3,
					true,
				),
			)
			kickTopupWithReward13ContainerProcess()
		})

		router.post('/convertReward13ToProgramPoints', (req, res) => {
			convertReward13ToProgramPointsPool.push({
				cardAddress: String(req.body?.cardAddress ?? ''),
				userEOA: String(req.body?.userEOA ?? ''),
				burn13: String(req.body?.burn13 ?? ''),
				deadline: Number(req.body?.deadline ?? 0),
				nonce: String(req.body?.nonce ?? ''),
				userSignature: String(req.body?.userSignature ?? ''),
				kind: 'toProgramPoints',
				res,
			})
			logger(
				` Master GOT /api/convertReward13ToProgramPoints…`,
				inspect(
					{ cardAddress: req.body?.cardAddress, userEOA: req.body?.userEOA, burn13: req.body?.burn13 },
					false,
					3,
					true,
				),
			)
			kickConvertReward13Process()
		})

		router.post('/convertReward13ToUsdcToAa', (req, res) => {
			convertReward13ToUsdcToAaPool.push({
				cardAddress: String(req.body?.cardAddress ?? ''),
				userEOA: String(req.body?.userEOA ?? ''),
				burn13: String(req.body?.burn13 ?? ''),
				deadline: Number(req.body?.deadline ?? 0),
				nonce: String(req.body?.nonce ?? ''),
				userSignature: String(req.body?.userSignature ?? ''),
				kind: 'toUsdcAa',
				res,
			})
			logger(
				` Master GOT /api/convertReward13ToUsdcToAa…`,
				inspect(
					{ cardAddress: req.body?.cardAddress, userEOA: req.body?.userEOA, burn13: req.body?.burn13 },
					false,
					3,
					true,
				),
			)
			kickConvertReward13Process()
		})

		/** USDC Topup（cluster 已完成完整预检）：master 直接入 purchasingCard 队列执行。 */
		router.post('/usdcTopup', (req, res) => {
			const { cardAddress, userSignature, nonce, usdcAmount, from, validAfter, validBefore, preChecked, recommender } = req.body as {
				cardAddress: string
				userSignature: string
				nonce: string
				usdcAmount: string
				from: string
				validAfter: string
				validBefore: string
				preChecked?: import('../MemberCard').PurchasingCardPreChecked
				recommender?: string
			}
			purchasingCardPool.push({
				cardAddress,
				userSignature,
				nonce,
				usdcAmount,
				from,
				validAfter,
				validBefore,
				res,
				...(preChecked != null && { preChecked }),
				...(recommender != null && recommender !== '' && { recommender })
			})
			logger(` Master GOT /api/usdcTopup ${preChecked ? '[preChecked]' : ''} -> purchasingCardProcess`, inspect({ cardAddress, from, usdcAmount, hasPreChecked: !!preChecked }, false, 3, true))
			purchasingCardProcess().catch((err: any) => {
				logger(Colors.red('[purchasingCardProcess] usdcTopup unhandled:'), err?.message ?? err)
			})
		})

		/** x402 BeamioTransfer 成功后：写入 BeamioIndexerDiamond（master 队列处理） */
		router.post('/beamioTransferIndexerAccounting', (req, res) => {
			logger(Colors.gray(`[DEBUG] beamioTransferIndexerAccounting received bodyKeys=${Object.keys(req.body || {}).join(',')} from=${(req.body as any)?.from?.slice?.(0, 10)}… to=${(req.body as any)?.to?.slice?.(0, 10)}… requestHash=${(req.body as any)?.requestHash ?? 'n/a'} poolBefore=${beamioTransferIndexerAccountingPool.length}`))
			const {
				from,
				to,
				amountUSDC6,
				finishedHash,
				displayJson,
				note,
				currency,
				currencyAmount,
				gasWei,
				gasUSDC6,
				gasChainType,
				baseGas,
				feePayer,
				isInternalTransfer,
				requestHash,
				source,
				payeeEOA,
				merchantCardAddress,
				ledgerTxId,
				ledgerOriginalPaymentHash,
				ledgerTxCategory,
				routeItems,
				ledgerFinalRequestAmountFiat6,
				ledgerFinalRequestAmountUSDC6,
				ledgerMetaRequestAmountFiat6,
				ledgerMetaRequestAmountUSDC6,
				ledgerMetaDiscountAmountFiat6,
				ledgerMetaDiscountRateBps,
				ledgerMetaTaxAmountFiat6,
				ledgerMetaTaxRateBps,
				bServiceUSDC6,
				bServiceUnits6,
			} = req.body as {
				from?: string
				to?: string
				amountUSDC6?: string
				finishedHash?: string
				requestHash?: string
				displayJson?: string
				note?: string
				currency?: string
				currencyAmount?: string
				gasWei?: string
				gasUSDC6?: string
				gasChainType?: number
				baseGas?: string
				feePayer?: string
				isInternalTransfer?: boolean
				source?: string
				payeeEOA?: string
				merchantCardAddress?: string
				ledgerTxId?: string
				ledgerOriginalPaymentHash?: string
				ledgerTxCategory?: string
				routeItems?: unknown
				ledgerFinalRequestAmountFiat6?: string
				ledgerFinalRequestAmountUSDC6?: string
				ledgerMetaRequestAmountFiat6?: string
				ledgerMetaRequestAmountUSDC6?: string
				ledgerMetaDiscountAmountFiat6?: string
				ledgerMetaDiscountRateBps?: number
				ledgerMetaTaxAmountFiat6?: string
				ledgerMetaTaxRateBps?: number
				bServiceUSDC6?: string
				bServiceUnits6?: string
			}
			if (!ethers.isAddress(from) || !ethers.isAddress(to) || !amountUSDC6 || !finishedHash || !ethers.isAddress(feePayer)) {
				return res.status(400).json({ success: false, error: 'Invalid payload: from,to,amountUSDC6,finishedHash,feePayer required' }).end()
			}
			if (String(from).toLowerCase() === String(to).toLowerCase()) {
				logger(Colors.red(`[beamioTransferIndexerAccounting] REJECT: from=to (payer=payee) from=${from} finishedHash=${finishedHash}`))
				return res.status(400).json({ success: false, error: 'from and to must be different (payer≠payee)' }).end()
			}
			try {
				const amount = BigInt(amountUSDC6)
				if (amount <= 0n) {
					return res.status(400).json({ success: false, error: 'amountUSDC6 must be > 0' }).end()
				}
				if (!ethers.isHexString(finishedHash) || ethers.dataLength(finishedHash) !== 32) {
					return res.status(400).json({ success: false, error: 'finishedHash must be bytes32 tx hash' }).end()
				}
				const _gasWei = BigInt(gasWei ?? '0')
				if (_gasWei < 0n) {
					return res.status(400).json({ success: false, error: 'gasWei must be >= 0' }).end()
				}
				const _gasUSDC6 = BigInt(gasUSDC6 ?? '0')
				if (_gasUSDC6 < 0n) {
					return res.status(400).json({ success: false, error: 'gasUSDC6 must be >= 0' }).end()
				}
				if (gasChainType == null || !Number.isInteger(gasChainType) || gasChainType < 0 || gasChainType > 1) {
					return res.status(400).json({ success: false, error: 'gasChainType must be 0(ETH) or 1(SOLANA)' }).end()
				}
			} catch {
				return res.status(400).json({ success: false, error: 'Invalid bigint string: amountUSDC6/gasWei/gasUSDC6' }).end()
			}

			const reqHashValid = requestHash && ethers.isHexString(requestHash) && ethers.dataLength(requestHash) === 32 ? requestHash : undefined
			// requestHash 预检已由 Cluster 完成，Master 假定数据合格
			if (!currency || !String(currency).trim()) {
				logger(Colors.yellow(`[DEBUG] beamioTransferIndexerAccounting: currency missing or empty from=${from} to=${to} finishedHash=${finishedHash}`))
			}

			const ledgerTxIdTrim = ledgerTxId != null ? String(ledgerTxId).trim() : ''
			const ledgerTxIdOk =
				ledgerTxIdTrim !== '' && ethers.isHexString(ledgerTxIdTrim) && ethers.dataLength(ledgerTxIdTrim) === 32
			const ledgerOrigTrim = ledgerOriginalPaymentHash != null ? String(ledgerOriginalPaymentHash).trim() : ''
			const ledgerOrigOk =
				ledgerOrigTrim !== '' && ethers.isHexString(ledgerOrigTrim) && ethers.dataLength(ledgerOrigTrim) === 32
			const ledgerCatTrim = ledgerTxCategory != null ? String(ledgerTxCategory).trim() : ''
			const ledgerCatOk =
				ledgerCatTrim !== '' && ethers.isHexString(ledgerCatTrim) && ethers.dataLength(ledgerCatTrim) === 32
			const parsedRouteItems = normalizeBeamioRouteItemsFromBody(routeItems)

			beamioTransferIndexerAccountingPool.push({
				from: String(from),
				to: String(to),
				amountUSDC6: String(amountUSDC6),
				finishedHash: String(finishedHash),
				displayJson: displayJson ? String(displayJson) : undefined,
				note: note ? String(note) : '',
				currency: currency ? String(currency) : undefined,
				currencyAmount: currencyAmount != null ? String(currencyAmount) : undefined,
				gasWei: String(gasWei ?? '0'),
				gasUSDC6: String(gasUSDC6 ?? '0'),
				gasChainType: Number(gasChainType ?? 0),
				baseGas: baseGas != null ? String(baseGas) : undefined,
				feePayer: String(feePayer),
				isInternalTransfer: !!isInternalTransfer,
				requestHash: reqHashValid,
				source: source === 'x402' ? 'x402' : (source === 'open-container' || source === 'container' ? source : undefined),
				payeeEOA: payeeEOA && ethers.isAddress(payeeEOA) ? payeeEOA : undefined,
				merchantCardAddress: merchantCardAddress && ethers.isAddress(merchantCardAddress) ? merchantCardAddress : undefined,
				...(ledgerTxIdOk ? { ledgerTxId: ledgerTxIdTrim } : {}),
				...(ledgerOrigOk ? { ledgerOriginalPaymentHash: ledgerOrigTrim } : {}),
				...(ledgerCatOk ? { ledgerTxCategory: ledgerCatTrim } : {}),
				...(parsedRouteItems ? { routeItems: parsedRouteItems } : {}),
				...(ledgerFinalRequestAmountFiat6 != null && String(ledgerFinalRequestAmountFiat6).trim() !== ''
					? { ledgerFinalRequestAmountFiat6: String(ledgerFinalRequestAmountFiat6) }
					: {}),
				...(ledgerFinalRequestAmountUSDC6 != null && String(ledgerFinalRequestAmountUSDC6).trim() !== ''
					? { ledgerFinalRequestAmountUSDC6: String(ledgerFinalRequestAmountUSDC6) }
					: {}),
				...(ledgerMetaRequestAmountFiat6 != null && String(ledgerMetaRequestAmountFiat6).trim() !== ''
					? { ledgerMetaRequestAmountFiat6: String(ledgerMetaRequestAmountFiat6) }
					: {}),
				...(ledgerMetaRequestAmountUSDC6 != null && String(ledgerMetaRequestAmountUSDC6).trim() !== ''
					? { ledgerMetaRequestAmountUSDC6: String(ledgerMetaRequestAmountUSDC6) }
					: {}),
				...(ledgerMetaDiscountAmountFiat6 != null && String(ledgerMetaDiscountAmountFiat6).trim() !== ''
					? { ledgerMetaDiscountAmountFiat6: String(ledgerMetaDiscountAmountFiat6) }
					: {}),
				...(ledgerMetaDiscountRateBps != null && Number.isFinite(Number(ledgerMetaDiscountRateBps))
					? { ledgerMetaDiscountRateBps: Number(ledgerMetaDiscountRateBps) }
					: {}),
				...(ledgerMetaTaxAmountFiat6 != null && String(ledgerMetaTaxAmountFiat6).trim() !== ''
					? { ledgerMetaTaxAmountFiat6: String(ledgerMetaTaxAmountFiat6) }
					: {}),
				...(ledgerMetaTaxRateBps != null && Number.isFinite(Number(ledgerMetaTaxRateBps))
					? { ledgerMetaTaxRateBps: Number(ledgerMetaTaxRateBps) }
					: {}),
				...(bServiceUSDC6 != null && String(bServiceUSDC6).trim() !== '' ? { bServiceUSDC6: String(bServiceUSDC6) } : {}),
				...(bServiceUnits6 != null && String(bServiceUnits6).trim() !== '' ? { bServiceUnits6: String(bServiceUnits6) } : {}),
				res,
			})
			logger(Colors.cyan(`[beamioTransferIndexerAccounting] pushed to pool from=${from} to=${to} amountUSDC6=${amountUSDC6} requestHash=${reqHashValid ?? 'n/a'} (raw=${requestHash ?? 'undefined'})`))
			beamioTransferIndexerAccountingProcess().catch((err: any) => {
				logger(Colors.red('[beamioTransferIndexerAccountingProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** AA Smart Wallet 离线签字提交：Cluster 已预检；Master 扣 0.1 B-Unit + indexer 后返回。 */
		router.post('/aaMultisigOfflineSubmit', (req, res) => {
			const body = req.body as import('../aaMultisigOfflineSubmit').AaMultisigOfflineSubmitForwardBody
			if (!body?.inner || !body.submitterEoa || !body.feePayer || !body.dedupeKey) {
				return res.status(400).json({ success: false, error: 'Missing preChecked aaMultisigOfflineSubmit body' }).end()
			}
			const feeAmount = BigInt(body.feeAmount ?? '0')
			aaMultisigOfflineSubmitPool.push({
				inner: body.inner,
				submitterEoa: ethers.getAddress(body.submitterEoa),
				feePayer: ethers.getAddress(body.feePayer),
				feeAmount,
				dedupeKey: body.dedupeKey,
				res,
			})
			logger(Colors.cyan(`[aaMultisigOfflineSubmit] pushed to pool task=${body.inner.taskId}`))
			kickAaMultisigOfflineSubmitProcess()
		})

		/** Institutional AA V2 — EIP-712 propose / vote (Cluster prechecked). */
		router.post('/aaInstitutionalV2ProposeTransfer', (req, res) => {
			aaInstitutionalV2RelayPool.push({ kind: 'proposeTransfer', body: req.body as Record<string, unknown>, res })
			kickAaInstitutionalV2RelayProcess()
		})
		router.post('/aaInstitutionalV2ProposeSetPolicy', (req, res) => {
			aaInstitutionalV2RelayPool.push({ kind: 'proposeSetPolicy', body: req.body as Record<string, unknown>, res })
			kickAaInstitutionalV2RelayProcess()
		})
		router.post('/aaInstitutionalV2Vote', (req, res) => {
			aaInstitutionalV2RelayPool.push({ kind: 'vote', body: req.body as Record<string, unknown>, res })
			kickAaInstitutionalV2RelayProcess()
		})

		/** Beamio Pay Me 生成 request 记账（txCategory=request_create:confirmed，originalPaymentHash=requestHash）。Cluster 已预检 B-Unit 费用。 */
		router.post('/requestAccounting', (req, res) => {
			const { requestHash, payee, amount, currency, forText, validDays, feeBUnits, payerEOA } = req.body as {
				requestHash?: string
				payee?: string
				amount?: string
				currency?: string
				forText?: string
				validDays?: number
				feeBUnits?: string
				payerEOA?: string
			}
			if (!requestHash || !payee || !amount || validDays == null) {
				return res.status(400).json({ success: false, error: 'Missing required: requestHash, payee, amount, validDays' }).end()
			}
			if (!ethers.isHexString(requestHash) || ethers.dataLength(requestHash) !== 32) {
				return res.status(400).json({ success: false, error: 'requestHash must be bytes32' }).end()
			}
			if (!ethers.isAddress(payee)) {
				return res.status(400).json({ success: false, error: 'Invalid payee address' }).end()
			}
			const amt = parseFloat(String(amount))
			if (!Number.isFinite(amt) || amt <= 0) {
				return res.status(400).json({ success: false, error: 'amount must be > 0' }).end()
			}
			const vd = Math.floor(Number(validDays))
			if (vd < 1) {
				return res.status(400).json({ success: false, error: 'validDays must be >= 1' }).end()
			}

			requestAccountingPool.push({
				requestHash: String(requestHash),
				payee: String(payee),
				amount: String(amount),
				currency: currency ? String(currency) : 'USD',
				forText: forText ? String(forText) : undefined,
				validDays: vd,
				feeBUnits: feeBUnits ? BigInt(feeBUnits) : undefined,
				payerEOA: payerEOA && ethers.isAddress(payerEOA) ? ethers.getAddress(payerEOA) : undefined,
				res,
			})
			logger(Colors.cyan(`[requestAccounting] pushed to pool requestHash=${requestHash} payee=${payee}`))
			requestAccountingProcess().catch((err: any) => {
				logger(Colors.red('[requestAccountingProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** Payee 取消 Request：验证 payee 对 originalPaymentHash 的签字，创建 request_cancel 记账 */
		router.post('/cancelRequest', (req, res) => {
			const { originalPaymentHash, payeeSignature } = req.body as { originalPaymentHash?: string; payeeSignature?: string }
			if (!originalPaymentHash || !payeeSignature) {
				return res.status(400).json({ success: false, error: 'Missing originalPaymentHash or payeeSignature' }).end()
			}
			if (!ethers.isHexString(originalPaymentHash) || ethers.dataLength(originalPaymentHash) !== 32) {
				return res.status(400).json({ success: false, error: 'originalPaymentHash must be bytes32' }).end()
			}
			if (typeof payeeSignature !== 'string' || !/^0x[a-fA-F0-9]+$/.test(payeeSignature) || (payeeSignature.length - 2) / 2 !== 65) {
				return res.status(400).json({ success: false, error: 'payeeSignature must be 65-byte hex' }).end()
			}
			cancelRequestAccountingPool.push({ originalPaymentHash: String(originalPaymentHash), payeeSignature: String(payeeSignature), res })
			logger(Colors.cyan(`[cancelRequest] pushed to pool originalPaymentHash=${originalPaymentHash.slice(0, 10)}…`))
			cancelRequestAccountingProcess().catch((err: any) => {
				logger(Colors.red('[cancelRequestAccountingProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** cardCreateRedeem：由 cluster 预检后转发，master 推入 executeForOwnerPool，统一经 Settle_ContractPool 排队处理 */
		router.post('/cardCreateRedeem', (req, res) => {
			const preChecked = req.body as {
				cardAddress?: string
				data?: string
				deadline?: number
				nonce?: string
				ownerSignature?: string
			}
			const { cardAddress, data, deadline, nonce, ownerSignature } = preChecked
			if (!cardAddress || !data || deadline == null || !nonce || !ownerSignature) {
				return res.status(400).json({ success: false, error: 'Missing required fields: cardAddress, data, deadline, nonce, ownerSignature' })
			}
			if (couponWorkflowDebugEnabled()) {
				const d = typeof data === 'string' ? data : ''
				const sel = d.length >= 10 ? d.slice(0, 10) : ''
				try {
					const iface = new ethers.Interface([
						'function createRedeemBatch(bytes32[] hashes, uint256 points6, uint256 attr, uint64 validAfter, uint64 validBefore, uint256[] tokenIds, uint256[] amounts)',
					])
					const dec = iface.parseTransaction({ data: d })
					const hashes = dec?.args?.[0] as string[] | undefined
					const hc = Array.isArray(hashes) ? hashes.length : 0
					const tid = dec?.args?.[5] as bigint[] | undefined
					const amt = dec?.args?.[6] as bigint[] | undefined
					logger(
						Colors.magenta(
							`[couponWorkflow][Master] cardCreateRedeem enqueue card=${cardAddress} selector=${sel} hashesInCalldata=${hc} tokenIds=[${(tid ?? []).map(String).join(',')}] amounts=[${(amt ?? []).map(String).join(',')}]`
						)
					)
				} catch {
					logger(
						Colors.magenta(
							`[couponWorkflow][Master] cardCreateRedeem enqueue card=${cardAddress} selector=${sel} (calldata decode skipped)`
						)
					)
				}
			}
			executeForOwnerPool.push({ cardAddress, data, deadline, nonce, ownerSignature, res })
			logger(Colors.cyan(`[cardCreateRedeem] pushed to executeForOwnerPool, card=${cardAddress}`))
			executeForOwnerProcess().catch((err: any) => {
				logger(Colors.red(`[executeForOwnerProcess] unhandled error:`), err?.message ?? err)
			})
		})

		/** ReferralRegistryVaultV1: Cluster has verified the signed authorization; Master only queues the relay. */
		router.post('/referralRegistryRedeem', (req, res) => {
			const body = req.body as {
				action?: ReferralRegistryRedeemRelayAction
				contract?: string
				account?: string
				redeemHash?: string
				rebateBps?: string
				amount?: string
				optionalL0?: string
				bunitAmount?: string
				isPaid?: boolean
				includeStartKet?: boolean
				paymentMethod?: string
				description?: string
				nonce?: string
				deadline?: string
				signature?: string
				secret?: string
			}
			const requiresRedeemHash = body.action !== 'setMerchantAirdrop'
			if (!body.action || !body.contract || !body.account || (requiresRedeemHash && !body.redeemHash) || (body.action === 'setMerchantAirdrop' && !body.amount) || !body.nonce || !body.deadline || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing referral redeem relay fields' }).end()
			}
			if (body.action === 'issueAdminMerchantPackage' && !body.bunitAmount) {
				return res.status(400).json({ success: false, error: 'Missing admin merchant package fields' }).end()
			}
			referralRegistryRedeemPool.push({
				action: body.action,
				contract: body.contract,
				account: body.account,
				redeemHash: body.redeemHash ?? '',
				rebateBps: body.rebateBps ?? '0',
				amount: body.amount,
				optionalL0: body.optionalL0,
				bunitAmount: body.bunitAmount,
				isPaid: body.isPaid,
				includeStartKet: body.includeStartKet,
				paymentMethod: body.paymentMethod,
				description: body.description,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				secret: body.secret,
				res,
			})
			kickReferralRegistryRedeemRelay()
		})

		router.post('/referralRegistryAdminManagement', (req, res) => {
			const body = req.body as {
				action?: ReferralRegistryAdminManagementAction
				contract?: string
				admin?: string
				l0?: string
				merchant?: string
				card?: string
				rebateBps?: string
				starterKetRemaining?: string
				paidBunitRemaining?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!body.action ||
				!body.contract ||
				!body.admin ||
				!body.l0 ||
				!body.nonce ||
				!body.deadline ||
				!body.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing Referral Admin management fields' }).end()
			}
			if (
				(body.action === 'setL0StarterQuota' || body.action === 'setL0Quota') &&
				(body.starterKetRemaining === undefined || body.starterKetRemaining === '')
			) {
				return res.status(400).json({ success: false, error: 'Missing starterKetRemaining' }).end()
			}
			if (body.action === 'setL0Quota' && (body.paidBunitRemaining === undefined || body.paidBunitRemaining === '')) {
				return res.status(400).json({ success: false, error: 'Missing paidBunitRemaining' }).end()
			}
			referralRegistryAdminManagementPool.push({
				action: body.action,
				contract: body.contract,
				admin: body.admin,
				l0: body.l0,
				merchant: body.merchant,
				card: body.card,
				rebateBps: body.rebateBps,
				starterKetRemaining: body.starterKetRemaining,
				paidBunitRemaining: body.paidBunitRemaining,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				res,
			})
			kickReferralRegistryAdminManagementRelay()
		})

		router.post('/referralPurchaseSplit', (req, res) => {
			const body = req.body as {
				contract?: string
				admin?: string
				adminPayout?: string
				adminBps?: string
				wallets?: string[]
				bps?: string[]
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!body.contract ||
				!body.admin ||
				!body.adminPayout ||
				body.adminBps === undefined ||
				body.adminBps === '' ||
				!Array.isArray(body.wallets) ||
				!Array.isArray(body.bps) ||
				!body.nonce ||
				!body.deadline ||
				!body.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing purchase split fields' }).end()
			}
			referralPurchaseSplitPool.push({
				contract: body.contract,
				admin: body.admin,
				adminPayout: body.adminPayout,
				adminBps: body.adminBps,
				wallets: body.wallets,
				bps: body.bps,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				res,
			})
			kickReferralPurchaseSplitRelay()
		})

		router.post('/referralRegistryMerchantShare', (req, res) => {
			const body = req.body as {
				contract?: string
				l0?: string
				merchant?: string
				l1?: string
				shareBps?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!body.contract ||
				!body.l0 ||
				!body.merchant ||
				!body.l1 ||
				body.shareBps === undefined ||
				body.shareBps === '' ||
				!body.nonce ||
				!body.deadline ||
				!body.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing merchant L1 share fields' }).end()
			}
			referralRegistryMerchantSharePool.push({
				contract: body.contract,
				l0: body.l0,
				merchant: body.merchant,
				l1: body.l1,
				shareBps: body.shareBps,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				res,
			})
			kickReferralRegistryMerchantShareRelay()
		})

		router.post('/referralRegistryClaim', async (req, res) => {
			const body = req.body as {
				action?: 'claimL0' | 'claimL1' | 'claimMerchant' | 'claimAdminMerchantPackage'
				contract?: string
				account?: string
				redeemHash?: string
				nonce?: string
				deadline?: string
				signature?: string
				secret?: string
				linkedValidatorRedeemable?: boolean
				linkedValidatorClaim?: {
					contract: string
					claimer: string
					beneficiary: string
					referrer: string
					code: string
					deadline: string
					signature: string
					gasLimit: string
				}
			}
			referralRegistryRedeemPool.push({
				action: body.action as ReferralRegistryRedeemRelayAction,
				contract: body.contract as string,
				account: body.account as string,
				redeemHash: body.redeemHash as string,
				rebateBps: '0',
				nonce: body.nonce as string,
				deadline: body.deadline as string,
				signature: body.signature as string,
				secret: body.secret,
				linkedValidatorRedeemable: Boolean(body.linkedValidatorRedeemable),
				linkedValidatorClaim: body.linkedValidatorClaim,
				res,
			})
			kickReferralRegistryRedeemRelay()
		})

		/** cardOpenTransfer：Cluster 已预检；Master 入队 redeemOpenTransfer */
		router.post('/cardOpenTransfer', (req, res) => {
			const body = req.body as {
				cardAddress?: string
				fromEOA?: string
				to?: string
				id?: string
				amount?: string
				maxAmount?: string
				validAfter?: string
				validBefore?: string
				nonce?: string
				signature?: string
			}
			cardOpenTransferPool.push({
				cardAddress: body.cardAddress as string,
				fromEOA: body.fromEOA as string,
				to: body.to as string,
				id: body.id as string,
				amount: body.amount as string,
				maxAmount: body.maxAmount as string,
				validAfter: body.validAfter as string,
				validBefore: body.validBefore as string,
				nonce: body.nonce as string,
				signature: body.signature as string,
				res,
			})
			kickCardOpenTransferPoolPress()
		})

		/** cardRedeem：Cluster 已 cardRedeemPreCheck；Master 只入队 + Settle_ContractPool 并行上链，不再预检。 */
		router.post('/cardRedeem', (req, res) => {
			const { cardAddress, redeemCode, toUserEOA, posOperator } = req.body as {
				cardAddress?: string
				redeemCode?: string
				toUserEOA?: string
				posOperator?: string
			}
			cardRedeemPool.push({
				cardAddress: cardAddress as string,
				redeemCode: redeemCode as string,
				toUserEOA: toUserEOA as string,
				res,
				...(posOperator && ethers.isAddress(posOperator) ? { posOperator: ethers.getAddress(posOperator) } : {}),
			})
			logger(Colors.cyan(`[cardRedeem] pushed to pool, queue=${cardRedeemPool.length} card=${cardAddress} to=${toUserEOA}`))
			kickCardRedeemPoolPress()
		})

		/** cardCouponOpenClaim：无 redeemcode 的 coupon open-claim，服务端调用 claimIssuedNftWithUserSig。
		 * 产品例外：Cluster 预检已通过后，入队即返回 `{ success, queued }`，链上 claim 后台执行（勿等 tx.wait）。
		 */
		router.post('/cardCouponOpenClaim', (req, res) => {
			const { cardAddress, couponId, userEOA, tokenId, deadline, nonce, userSignature, pointsCost, usdcReward6, isSocialExchange, refWallet, posOperator } = req.body as {
				cardAddress?: string
				couponId?: string
				userEOA?: string
				tokenId?: string
				deadline?: number
				nonce?: string
				userSignature?: string
				pointsCost?: string
				usdcReward6?: string
				isSocialExchange?: boolean
				refWallet?: string
				posOperator?: string
			}
			if (!cardAddress || !couponId || !userEOA || !tokenId || deadline == null || !nonce || !userSignature) {
				return res.status(400).json({ success: false, error: 'Missing required fields for cardCouponOpenClaim' }).end()
			}
			cardCouponOpenClaimPool.push({
				cardAddress,
				couponId,
				userEOA,
				tokenId,
				deadline: Number(deadline),
				nonce,
				userSignature,
				...(isSocialExchange ? { isSocialExchange: true } : {}),
				...(pointsCost != null ? { pointsCost: String(pointsCost) } : {}),
				...(usdcReward6 != null ? { usdcReward6: String(usdcReward6) } : {}),
				...(refWallet && ethers.isAddress(String(refWallet)) ? { refWallet: ethers.getAddress(String(refWallet)) } : {}),
				...(posOperator && ethers.isAddress(String(posOperator))
					? { posOperator: ethers.getAddress(String(posOperator)) }
					: {}),
			})
			logger(Colors.cyan(`[cardCouponOpenClaim] queued, card=${cardAddress} couponId=${couponId} tokenId=${tokenId}`))
			res.status(200).json({
				success: true,
				queued: true,
				cardAddress,
				couponId,
				tokenId,
			}).end()
			cardCouponOpenClaimProcess().catch((err: any) => {
				logger(Colors.red('[cardCouponOpenClaimProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** cardCouponPosClaimWallet：POS Balance / QR 代领（终端 admin，无 NFC 私钥）。 */
		router.post('/cardCouponPosClaimWallet', (req, res) => {
			const { cardAddress, couponId, userEOA, tokenId, posAdminEOA, rewardPtAmount, rewardPtOpenContainer } = req.body as {
				cardAddress?: string
				couponId?: string
				userEOA?: string
				tokenId?: string
				posAdminEOA?: string
				rewardPtAmount?: string
				rewardPtOpenContainer?: OpenContainerRelayPayload
			}
			if (!cardAddress || !couponId || !userEOA || !tokenId || !posAdminEOA) {
				return res.status(400).json({ success: false, error: 'Missing required fields for cardCouponPosClaimWallet' }).end()
			}
			cardCouponPosClaimWalletPool.push({
				cardAddress,
				couponId,
				userEOA,
				tokenId,
				posAdminEOA,
				...(rewardPtAmount && rewardPtOpenContainer ? { rewardPtAmount, rewardPtOpenContainer } : {}),
				res,
			})
			logger(
				Colors.cyan(
					`[cardCouponPosClaimWallet] pushed to pool, card=${cardAddress} couponId=${couponId} tokenId=${tokenId} posAdmin=${posAdminEOA}`
				)
			)
			cardCouponPosClaimWalletProcess().catch((err: any) => {
				logger(Colors.red('[cardCouponPosClaimWalletProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** redeemSeries：与 cardRedeem 同一 pool / worker（Cluster 已预检） */
		router.post('/redeemSeries', (req, res) => {
			const { cardAddress, redeemCode, toUserEOA } = req.body as {
				cardAddress?: string
				redeemCode?: string
				toUserEOA?: string
			}
			cardRedeemPool.push({
				cardAddress: cardAddress as string,
				redeemCode: redeemCode as string,
				toUserEOA: toUserEOA as string,
				res,
			})
			logger(Colors.cyan(`[redeemSeries] pushed to pool, queue=${cardRedeemPool.length} card=${cardAddress} to=${toUserEOA}`))
			kickCardRedeemPoolPress()
		})

		/** cardRedeemAdmin：用户兑换 redeem-admin 码，添加 to 为 admin，服务端 redeemAdminForUser */
		router.post('/cardRedeemAdmin', (req, res) => {
			const { cardAddress, redeemCode, to } = req.body as { cardAddress?: string; redeemCode?: string; to?: string }
			if (!cardAddress || !redeemCode || !to || !ethers.isAddress(cardAddress) || !ethers.isAddress(to)) {
				return res.status(400).json({ success: false, error: 'Missing or invalid: cardAddress, redeemCode, to' })
			}
			cardRedeemAdminPool.push({ cardAddress, redeemCode, to, res })
			logger(Colors.cyan(`[cardRedeemAdmin] pushed to pool, card=${cardAddress} to=${to}`))
			cardRedeemAdminProcess().catch((err: any) => {
				logger(Colors.red('[cardRedeemAdminProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** cardClearAdminMintCounter：parent admin 签字清零 subordinate 的 mint 计数。Cluster 已预检，Master 调用 Factory（Card）+ Indexer */
		router.post('/cardClearAdminMintCounter', async (req, res) => {
			const { cardAddress, subordinate, deadline, nonce, adminSignature, ownerSignature } = req.body as {
				cardAddress?: string; subordinate?: string; deadline?: number; nonce?: string; adminSignature?: string; ownerSignature?: string
			}
			if (!cardAddress || !subordinate || !ethers.isAddress(cardAddress) || !ethers.isAddress(subordinate)) {
				return res.status(400).json({ success: false, error: 'Missing or invalid: cardAddress, subordinate' }).end()
			}
			if (deadline == null || !nonce) {
				return res.status(400).json({ success: false, error: 'Missing: deadline, nonce' }).end()
			}
			if (!adminSignature?.trim() && !ownerSignature?.trim()) {
				return res.status(400).json({ success: false, error: 'Missing: adminSignature or ownerSignature' }).end()
			}
			const result = await cardClearAdminMintCounterProcess({ cardAddress, subordinate, deadline, nonce, adminSignature, ownerSignature })
			if (!result.success) {
				return res.status(400).json(result).end()
			}
			return res.status(200).json({ success: true, tx: result.tx }).end()
		})

		/** cardTerminalSettlementClear：parent admin 签 TerminalSettlementClear；仅 indexer TX_Terminal_RESET，不清 Base mint。Cluster 已预检。 */
		router.post('/cardTerminalSettlementClear', async (req, res) => {
			const { cardAddress, subordinate, deadline, nonce, adminSignature, ownerSignature } = req.body as {
				cardAddress?: string; subordinate?: string; deadline?: number; nonce?: string; adminSignature?: string; ownerSignature?: string
			}
			if (!cardAddress || !subordinate || !ethers.isAddress(cardAddress) || !ethers.isAddress(subordinate)) {
				return res.status(400).json({ success: false, error: 'Missing or invalid: cardAddress, subordinate' }).end()
			}
			if (deadline == null || !nonce) {
				return res.status(400).json({ success: false, error: 'Missing: deadline, nonce' }).end()
			}
			if (!adminSignature?.trim() && !ownerSignature?.trim()) {
				return res.status(400).json({ success: false, error: 'Missing: adminSignature or ownerSignature' }).end()
			}
			const result = await cardTerminalSettlementClearProcess({ cardAddress, subordinate, deadline, nonce, adminSignature, ownerSignature })
			if (!result.success) {
				return res.status(400).json(result).end()
			}
			return res.status(200).json({ success: true, syncTx: result.syncTx }).end()
		})

		/** POST /api/cardGatewayRewardPool — Cluster 预检后转发；factory.gatewayInvokeCard 或 Plan A cardCallData 直调。
		 * recordUserLike / burnUserLike：入队即返回 `{ success, queued }`（对齐 cardCouponOpenClaim），勿等 EntryPoint 确认。
		 */
		router.post('/cardGatewayRewardPool', async (req, res) => {
			const {
				cardAddress,
				factoryCallData,
				cardCallData,
				extraCardCallData,
				label,
				initOnly,
				socialDb,
				permit,
			} = req.body as {
				cardAddress?: string
				factoryCallData?: string
				cardCallData?: string
				extraCardCallData?: string[]
				label?: string
				initOnly?: boolean
				socialDb?: import('../userCumulativeStatRewardPoolMaster').CardProgramSocialDbMeta
				permit?: import('../userCumulativeStatRewardPool').ConetUsdcPermitPayload
			}
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				return res.status(400).json({ success: false, error: 'Missing or invalid cardAddress' }).end()
			}
			const hasFactory =
				typeof factoryCallData === 'string' && factoryCallData.length >= 10
			const hasCard = typeof cardCallData === 'string' && cardCallData.length >= 10
			if (!initOnly && !hasFactory && !hasCard) {
				return res
					.status(400)
					.json({ success: false, error: 'Missing or invalid factoryCallData / cardCallData' })
					.end()
			}
			const taskLabel = typeof label === 'string' && label.trim() ? label.trim() : 'cardGatewayRewardPool'
			/** Coupons / Discover 点赞：预检合格入队后立即成功，改善 UI 等待。 */
			const respondOnEnqueue =
				taskLabel === 'recordUserLike' || taskLabel === 'burnUserLike'
			const extraSteps = Array.isArray(extraCardCallData)
				? extraCardCallData.filter((d) => typeof d === 'string' && d.length >= 10)
				: undefined
			pushCardGatewayRewardPoolTask({
				cardAddress: ethers.getAddress(cardAddress),
				...(hasFactory ? { factoryCallData } : {}),
				...(hasCard ? { cardCallData } : {}),
				...(extraSteps && extraSteps.length > 0 ? { extraCardCallData: extraSteps } : {}),
				...(initOnly ? { initOnly: true } : {}),
				...(socialDb ? { socialDb } : {}),
				...(permit ? { permit } : {}),
				label: taskLabel,
				...(respondOnEnqueue ? {} : { res }),
			})
			logger(Colors.cyan(`[cardGatewayRewardPool] pushed to pool label=${taskLabel} card=${cardAddress}`))
			if (respondOnEnqueue) {
				return res
					.status(200)
					.json({
						success: true,
						queued: true,
						cardAddress: ethers.getAddress(cardAddress),
						label: taskLabel,
					})
					.end()
			}
		})

		/** POST /api/cardGatewayInitializeUserCumulativeStat — Cluster 预检后仅初始化 cumulative stat tokens（无 owner 签名）。 */
		router.post('/cardGatewayInitializeUserCumulativeStat', async (req, res) => {
			const { cardAddress, initOnly, label } = req.body as {
				cardAddress?: string
				initOnly?: boolean
				label?: string
			}
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				return res.status(400).json({ success: false, error: 'Missing or invalid cardAddress' }).end()
			}
			const taskLabel =
				typeof label === 'string' && label.trim() ? label.trim() : 'initializeCardUserCumulativeStat'
			pushCardGatewayRewardPoolTask({
				cardAddress: ethers.getAddress(cardAddress),
				initOnly: initOnly !== false,
				label: taskLabel,
				res,
			})
			logger(
				Colors.cyan(
					`[cardGatewayInitializeUserCumulativeStat] pushed initOnly card=${cardAddress} label=${taskLabel}`,
				),
			)
		})

		router.post('/executeForOwner', async (req, res) => {
			const {
				cardAddress,
				data,
				deadline,
				nonce,
				ownerSignature,
				redeemCode,
				toUserEOA,
				targetAddress,
				description,
				image,
				background_color,
				metadata_extra_properties,
			} = req.body as {
				cardAddress?: string
				data?: string
				deadline?: number
				nonce?: string
				ownerSignature?: string
				redeemCode?: string
				toUserEOA?: string
				targetAddress?: string
				description?: string
				image?: string
				background_color?: string
				metadata_extra_properties?: string | Record<string, unknown>
			}
			if (!cardAddress || !data || deadline == null || !nonce || !ownerSignature) {
				return res.status(400).json({ success: false, error: 'Missing required fields: cardAddress, data, deadline, nonce, ownerSignature' })
			}
			if (targetAddress && ethers.isAddress(targetAddress)) {
				try {
					await ensureAAForMintTarget(targetAddress)
				} catch (e: any) {
					logger(Colors.red(`[executeForOwner] ensureAAForMintTarget failed: ${e?.message ?? e}`))
					return res.status(500).json({ success: false, error: e?.message ?? 'Failed to create AA for recipient' })
				}
			}
			if (couponWorkflowDebugEnabled()) {
				const d = typeof data === 'string' ? data : ''
				const sel = d.length >= 10 ? d.slice(0, 10) : ''
				const byteLen = d.startsWith('0x') ? (d.length - 2) / 2 : 0
				let mexKeys = 'none'
				const mex = metadata_extra_properties
				if (typeof mex === 'string' && mex.trim()) {
					try {
						mexKeys = Object.keys(JSON.parse(mex.trim()) as object).join(',')
					} catch {
						mexKeys = '<json parse fail>'
					}
				} else if (mex != null && typeof mex === 'object' && !Array.isArray(mex)) {
					mexKeys = Object.keys(mex).join(',')
				}
				logger(
					Colors.magenta(
						`[couponWorkflow][Master] executeForOwner enqueue card=${cardAddress} selector=${sel} calldataByteLen=${byteLen} deadline=${deadline} metadataExtraKeys=${mexKeys} descLen=${typeof description === 'string' ? description.length : 0} hasImage=${!!(typeof image === 'string' && image.trim())} hasMintTarget=${!!targetAddress} hasAuxRedeemPair=${redeemCode != null && toUserEOA != null}`
					)
				)
			}
			executeForOwnerPool.push({
				cardAddress,
				data,
				deadline,
				nonce,
				ownerSignature,
				redeemCode,
				toUserEOA,
				res,
				description,
				image,
				background_color,
				metadata_extra_properties,
			})
			logger(Colors.cyan(`[executeForOwner] pushed to pool, card=${cardAddress}`))
			executeForOwnerProcess().catch((err: any) => {
				logger(Colors.red('[executeForOwnerProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** cardUpdateTiers：Cluster 已校验 owner signature + setTiers calldata；Master 执行链上 setTiers，确认后同步 metadata。 */
		router.post('/cardUpdateTiers', async (req, res) => {
			const body = req.body as {
				cardAddress: string
				data: string
				deadline: number
				nonce: string
				ownerSignature: string
				shareTokenMetadata: Record<string, unknown>
				tiers?: Array<Record<string, unknown>>
				baseMembership?: Record<string, unknown> | null
				upgradeType?: number
				transferWhitelistEnabled?: boolean
			}
			executeForOwnerPool.push({
				cardAddress: body.cardAddress,
				data: body.data,
				deadline: body.deadline,
				nonce: body.nonce,
				ownerSignature: body.ownerSignature,
				res,
				metadataUpdate: {
					shareTokenMetadata: body.shareTokenMetadata,
					...(body.tiers != null && { tiers: body.tiers }),
					...(body.baseMembership !== undefined && { baseMembership: body.baseMembership }),
					...(body.upgradeType != null && { upgradeType: body.upgradeType }),
					...(typeof body.transferWhitelistEnabled === 'boolean' && {
						transferWhitelistEnabled: body.transferWhitelistEnabled,
					}),
				},
			})
			logger(Colors.cyan(`[cardUpdateTiers] pushed to executeForOwnerPool, card=${body.cardAddress}`))
			executeForOwnerProcess().catch((err: any) => {
				logger(Colors.red('[executeForOwnerProcess] cardUpdateTiers unhandled error:'), err?.message ?? err)
			})
		})

		/** AA→EOA：支持三种提交。(1) ERC-4337 UserOp → AAtoEOAProcess；(2) openContainerPayload → OpenContainerRelayProcess；(3) containerPayload（绑定 to）→ ContainerRelayProcess。requestHash 预检已由 Cluster 完成 */
		router.post('/AAtoEOA', (req, res) => {
			const body = req.body as {
				toEOA?: string
				amountUSDC6?: string
				packedUserOp?: AAtoEOAUserOp
				transferAsset?: string
				relayChain?: string
				openContainerPayload?: OpenContainerRelayPayload
				containerPayload?: ContainerRelayPayload
				currency?: string | string[]
				currencyAmount?: string | string[]
				currencyDiscount?: string | string[]
				currencyDiscountAmount?: string | string[]
				forText?: string
				requestHash?: string
				validDays?: number | string
				merchantCardAddress?: string
				nfcSubtotalCurrencyAmount?: string
				nfcTipCurrencyAmount?: string
				nfcTipRateBps?: number
				nfcRequestCurrency?: string
				nfcDiscountAmountFiat6?: string
				nfcDiscountRateBps?: number
				nfcTaxAmountFiat6?: string
				nfcTaxRateBps?: number
				chargeOwnerChildBurn?: import('../MemberCard').ChargeOwnerChildBurnPayload
				/** PR #4 (USDC charge orchestrator)：把外部 USDC settle tx + POS sid + 操作员标记到本笔 container charge，
				 *  ContainerRelayPool 持有，便于事后按 sid 关联三段（USDC settle → tmp wallet topup → tmp wallet charge）。 */
				originatingUSDCTx?: string
				chargeSessionId?: string
				posOperator?: string
				chargeLedgerMainUsdc6?: string
				couponOpenContainerSurrender?: boolean
				couponBurnUserEOA?: string
				couponBurnRefWallet?: string
			}
			logger(`[AAtoEOA] [DEBUG] Master received openContainer=${!!body?.openContainerPayload} requestHash=${body?.requestHash ?? 'n/a'} forText=${body?.forText ? `"${String(body.forText).slice(0, 40)}…"` : 'n/a'} OpenContainerRelayPool.len=${OpenContainerRelayPool.length} ${settlePoolIdleSummary()}`)
			logger(`[AAtoEOA] master received POST /api/AAtoEOA`, inspect({ toEOA: body?.toEOA, amountUSDC6: body?.amountUSDC6, sender: body?.packedUserOp?.sender, openContainer: !!body?.openContainerPayload, container: !!body?.containerPayload, requestHash: body?.requestHash ?? 'n/a', forText: body?.forText ? `${body.forText.slice(0, 40)}…` : 'n/a' }, false, 3, true))

			if (body.containerPayload) {
				const preCheck = ContainerRelayPreCheck(body.containerPayload)
				if (!preCheck.success) {
					logger(Colors.red(`[AAtoEOA] master Container validation FAIL: ${preCheck.error}`))
					return res.status(400).json({ success: false, error: preCheck.error ?? 'Invalid containerPayload' }).end()
				}
				const origUsdcTxNorm =
					typeof body.originatingUSDCTx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(body.originatingUSDCTx.trim())
						? body.originatingUSDCTx.trim().toLowerCase()
						: undefined
				const sidNorm =
					typeof body.chargeSessionId === 'string' && body.chargeSessionId.trim().length > 0
						? body.chargeSessionId.trim().toLowerCase()
						: undefined
				const posOpNorm =
					typeof body.posOperator === 'string' && ethers.isAddress(body.posOperator.trim())
						? ethers.getAddress(body.posOperator.trim())
						: undefined
				const poolLenBefore = ContainerRelayPool.length
				ContainerRelayPool.push({
					containerPayload: body.containerPayload,
					currency: body.currency,
					currencyAmount: body.currencyAmount,
					currencyDiscount: body.currencyDiscount,
					currencyDiscountAmount: body.currencyDiscountAmount,
					forText: body.forText?.trim() || undefined,
					requestHash: body.requestHash && ethers.isHexString(body.requestHash) && ethers.dataLength(body.requestHash) === 32 ? body.requestHash : undefined,
					merchantCardAddress: body.merchantCardAddress && ethers.isAddress(body.merchantCardAddress) ? body.merchantCardAddress : undefined,
					nfcSubtotalCurrencyAmount:
						body.nfcSubtotalCurrencyAmount != null && String(body.nfcSubtotalCurrencyAmount).trim() !== ''
							? String(body.nfcSubtotalCurrencyAmount).trim()
							: undefined,
					nfcTipCurrencyAmount:
						body.nfcTipCurrencyAmount != null && String(body.nfcTipCurrencyAmount).trim() !== ''
							? String(body.nfcTipCurrencyAmount).trim()
							: undefined,
					nfcTipRateBps:
						body.nfcTipRateBps != null && Number.isFinite(Number(body.nfcTipRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcTipRateBps))))
							: undefined,
					nfcRequestCurrency:
						body.nfcRequestCurrency != null && String(body.nfcRequestCurrency).trim() !== ''
							? String(body.nfcRequestCurrency).trim()
							: undefined,
					nfcDiscountAmountFiat6:
						body.nfcDiscountAmountFiat6 != null && String(body.nfcDiscountAmountFiat6).trim() !== ''
							? String(body.nfcDiscountAmountFiat6).trim()
							: undefined,
					nfcDiscountRateBps:
						body.nfcDiscountRateBps != null && Number.isFinite(Number(body.nfcDiscountRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcDiscountRateBps))))
							: undefined,
					nfcTaxAmountFiat6:
						body.nfcTaxAmountFiat6 != null && String(body.nfcTaxAmountFiat6).trim() !== ''
							? String(body.nfcTaxAmountFiat6).trim()
							: undefined,
					nfcTaxRateBps:
						body.nfcTaxRateBps != null && Number.isFinite(Number(body.nfcTaxRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcTaxRateBps))))
							: undefined,
					chargeOwnerChildBurn: body.chargeOwnerChildBurn,
					originatingUSDCTx: origUsdcTxNorm,
					chargeSessionId: sidNorm,
					posOperator: posOpNorm,
					...(typeof body.chargeLedgerMainUsdc6 === 'string' && body.chargeLedgerMainUsdc6.trim() !== ''
						? { chargeLedgerMainUsdc6: body.chargeLedgerMainUsdc6.trim() }
						: {}),
					res,
				})
				if (sidNorm || origUsdcTxNorm) {
					logger(Colors.cyan(
						`[AAtoEOA/Container] orchestrator-tagged container: sid=${sidNorm ?? 'n/a'} originatingUSDCTx=${origUsdcTxNorm ?? 'n/a'} pos=${posOpNorm ? posOpNorm.slice(0, 10) + '…' : 'n/a'}`
					))
				}
				logger(`[AAtoEOA] master pushed to ContainerRelayPool (length ${poolLenBefore} -> ${ContainerRelayPool.length}), calling ContainerRelayProcess()`)
				ContainerRelayProcess().catch((err: any) => {
					logger(Colors.red('[ContainerRelayProcess] unhandled error:'), err?.message ?? err)
				})
				return
			}

			if (body.openContainerPayload) {
				logger(Colors.cyan(`[AAtoEOA] [DEBUG] Master openContainerPayload JSON: ${JSON.stringify(body.openContainerPayload)}`))
				const preCheck = OpenContainerRelayPreCheck(body.openContainerPayload)
				if (!preCheck.success) {
					logger(Colors.red(`[AAtoEOA] master OpenContainer validation FAIL: ${preCheck.error}`))
					return res.status(400).json({ success: false, error: preCheck.error ?? 'Invalid openContainerPayload' }).end()
				}
				const poolLenBefore = OpenContainerRelayPool.length
				const posOpOpenNorm =
					typeof body.posOperator === 'string' && ethers.isAddress(body.posOperator.trim())
						? ethers.getAddress(body.posOperator.trim())
						: undefined
				OpenContainerRelayPool.push({
					openContainerPayload: body.openContainerPayload,
					currency: body.currency,
					currencyAmount: body.currencyAmount,
					currencyDiscount: body.currencyDiscount,
					currencyDiscountAmount: body.currencyDiscountAmount,
					forText: body.forText?.trim() || undefined,
					requestHash: body.requestHash && ethers.isHexString(body.requestHash) && ethers.dataLength(body.requestHash) === 32 ? body.requestHash : undefined,
					merchantCardAddress: body.merchantCardAddress && ethers.isAddress(body.merchantCardAddress) ? body.merchantCardAddress : undefined,
					nfcSubtotalCurrencyAmount:
						body.nfcSubtotalCurrencyAmount != null && String(body.nfcSubtotalCurrencyAmount).trim() !== ''
							? String(body.nfcSubtotalCurrencyAmount).trim()
							: undefined,
					nfcTipCurrencyAmount:
						body.nfcTipCurrencyAmount != null && String(body.nfcTipCurrencyAmount).trim() !== ''
							? String(body.nfcTipCurrencyAmount).trim()
							: undefined,
					nfcTipRateBps:
						body.nfcTipRateBps != null && Number.isFinite(Number(body.nfcTipRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcTipRateBps))))
							: undefined,
					nfcRequestCurrency:
						body.nfcRequestCurrency != null && String(body.nfcRequestCurrency).trim() !== ''
							? String(body.nfcRequestCurrency).trim()
							: undefined,
					nfcDiscountAmountFiat6:
						body.nfcDiscountAmountFiat6 != null && String(body.nfcDiscountAmountFiat6).trim() !== ''
							? String(body.nfcDiscountAmountFiat6).trim()
							: undefined,
					nfcDiscountRateBps:
						body.nfcDiscountRateBps != null && Number.isFinite(Number(body.nfcDiscountRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcDiscountRateBps))))
							: undefined,
					nfcTaxAmountFiat6:
						body.nfcTaxAmountFiat6 != null && String(body.nfcTaxAmountFiat6).trim() !== ''
							? String(body.nfcTaxAmountFiat6).trim()
							: undefined,
					nfcTaxRateBps:
						body.nfcTaxRateBps != null && Number.isFinite(Number(body.nfcTaxRateBps))
							? Math.max(0, Math.min(10000, Math.trunc(Number(body.nfcTaxRateBps))))
							: undefined,
					chargeOwnerChildBurn: body.chargeOwnerChildBurn,
					posOperator: posOpOpenNorm,
					...(typeof body.chargeLedgerMainUsdc6 === 'string' && body.chargeLedgerMainUsdc6.trim() !== ''
						? { chargeLedgerMainUsdc6: body.chargeLedgerMainUsdc6.trim() }
						: {}),
					...(body.couponOpenContainerSurrender === true ? { couponOpenContainerSurrender: true } : {}),
					...(typeof body.couponBurnUserEOA === 'string' && ethers.isAddress(body.couponBurnUserEOA.trim())
						? { couponBurnUserEOA: ethers.getAddress(body.couponBurnUserEOA.trim()) }
						: {}),
					...(typeof body.couponBurnRefWallet === 'string' && ethers.isAddress(body.couponBurnRefWallet.trim())
						? { couponBurnRefWallet: ethers.getAddress(body.couponBurnRefWallet.trim()) }
						: {}),
					res,
				})
				logger(`[AAtoEOA] master pushed to OpenContainerRelayPool (length ${poolLenBefore} -> ${OpenContainerRelayPool.length}), calling OpenContainerRelayProcess()`)
				OpenContainerRelayProcess().catch((err: any) => {
					logger(Colors.red('[OpenContainerRelayProcess] unhandled error:'), err?.message ?? err)
				})
				return
			}

			const { toEOA, amountUSDC6, packedUserOp, relayChain, transferAsset } = body
			if (!ethers.isAddress(toEOA) || !amountUSDC6 || !packedUserOp?.sender || !packedUserOp?.callData || packedUserOp?.signature === undefined) {
				logger(Colors.red(`[AAtoEOA] master validation FAIL: need toEOA, amountUSDC6, packedUserOp OR containerPayload OR openContainerPayload`))
				return res.status(400).json({ success: false, error: 'Invalid data: need toEOA, amountUSDC6, packedUserOp OR containerPayload OR openContainerPayload' }).end()
			}
			const relayResolved = resolveAaUserOpRelayChainFromRequest({ transferAsset, relayChain })
			if (!relayResolved.ok) {
				logger(Colors.red(`[AAtoEOA] master relay chain FAIL: ${relayResolved.error}`))
				return res.status(400).json({ success: false, error: relayResolved.error }).end()
			}
			const reqHashValid = body.requestHash && ethers.isHexString(body.requestHash) && ethers.dataLength(body.requestHash) === 32 ? body.requestHash : undefined
			const poolLenBefore = AAtoEOAPool.length
			AAtoEOAPool.push({
				toEOA: toEOA as string,
				amountUSDC6,
				packedUserOp: packedUserOp as AAtoEOAUserOp,
				relayChain: relayResolved.chain,
				...(relayResolved.transferAsset ? { transferAsset: relayResolved.transferAsset } : {}),
				requestHash: reqHashValid,
				res,
			})
			logger(`[AAtoEOA] master pushed to pool (length ${poolLenBefore} -> ${AAtoEOAPool.length}), calling AAtoEOAProcess()`)
			AAtoEOAProcess().catch((err: any) => {
				logger(Colors.red('[AAtoEOAProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/claimBUnits - 由 cluster 预检后转发，master 推入 claimBUnitsPool，经 Settle_ContractPool 执行 BUnitAirdrop.claimFor */
		router.post('/claimBUnits', (req, res) => {
			const body = req.body as {
				claimant?: string
				nonce?: string
				deadline?: string
				signature?: string
				mintBeneficiary?: string
				merchantCard?: string
				targetTokenId?: string
				referrer?: string
			}
			if (!body.claimant || !body.nonce || !body.deadline || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing claimant, nonce, deadline, or signature' }).end()
			}
			claimBUnitsPool.push({
				claimant: body.claimant,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				mintBeneficiary: body.mintBeneficiary,
				merchantCard: body.merchantCard,
				targetTokenId: body.targetTokenId,
				referrer: body.referrer,
				res,
			})
			claimBUnitsProcess().catch((err: any) => {
				logger(Colors.red('[claimBUnitsProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/relocateBUnitToSmartWallet - 已 claim 至 EOA 的免费池 B-Unit 迁至 Beamio AA */
		router.post('/relocateBUnitToSmartWallet', (req, res) => {
			const body = req.body as { eoaOwner?: string; aaAccount?: string }
			if (!body.eoaOwner || !body.aaAccount) {
				return res.status(400).json({ success: false, error: 'Missing eoaOwner or aaAccount' }).end()
			}
			relocateBUnitsToSmartWalletPool.push({
				eoaOwner: body.eoaOwner,
				aaAccount: body.aaAccount,
				res,
			})
			relocateBUnitsToSmartWalletProcess().catch((err: any) => {
				logger(Colors.red('[relocateBUnitsToSmartWalletProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/buintRedeemAirdropRedeem - cluster 完整预检后转发；ensureAAForEOA(Base) 后 redeemWithCodeAsAdmin(CoNET → 用户 AA) */
		router.post('/buintRedeemAirdropRedeem', (req, res) => {
			const body = req.body as { eoa?: string; code?: string }
			if (!body.eoa || !ethers.isAddress(body.eoa) || typeof body.code !== 'string' || !body.code.trim()) {
				return res.status(400).json({ success: false, error: 'Missing eoa or code' }).end()
			}
			buintRedeemAirdropPool.push({
				eoa: ethers.getAddress(body.eoa),
				code: body.code.trim(),
				res,
			})
			buintRedeemAirdropProcess().catch((err: any) => {
				logger(Colors.red('[buintRedeemAirdropProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/businessStartKetRedeemRedeem — cluster 预检合格后转发；Settle 代付 gas 调 redeemWithCodeAsAdmin(recipient=用户 EOA) */
		router.post('/businessStartKetRedeemRedeem', (req, res) => {
			const body = req.body as {
				eoa?: string
				code?: string
				linkedValidatorRedeemable?: boolean
				linkedValidatorClaim?: {
					contract: string
					claimer: string
					beneficiary: string
					referrer: string
					code: string
					deadline: string
					signature: string
					gasLimit: string
				}
			}
			if (!body.eoa || !ethers.isAddress(body.eoa) || typeof body.code !== 'string' || !body.code.trim()) {
				return res.status(400).json({ success: false, error: 'Missing eoa or code' }).end()
			}
			businessStartKetRedeemUserRedeemPool.push({
				eoa: ethers.getAddress(body.eoa),
				code: body.code.trim(),
				linkedValidatorRedeemable: Boolean(body.linkedValidatorRedeemable),
				linkedValidatorClaim: body.linkedValidatorClaim,
				res,
			})
			businessStartKetRedeemUserRedeemProcess().catch((err: any) => {
				logger(Colors.red('[businessStartKetRedeemUserRedeemProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/businessStartKetRedeemAdminCreate — cluster 预检合格后转发；Settle 代付 gas 调 createRedeemFor */
		router.post('/businessStartKetRedeemAdminCreate', (req, res) => {
			const b = req.body as {
				contract?: string
				admin?: string
				codeHash?: string
				tokenId?: string
				ketAmount?: string
				buintAmount?: string
				validAfter?: string
				validBefore?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!b.contract ||
				!b.admin ||
				!b.codeHash ||
				b.tokenId == null ||
				b.ketAmount == null ||
				b.buintAmount == null ||
				b.validAfter == null ||
				b.validBefore == null ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing create fields' }).end()
			}
			businessStartKetRedeemCreatePool.push({
				contract: ethers.getAddress(b.contract),
				admin: ethers.getAddress(b.admin),
				codeHash: b.codeHash,
				tokenId: BigInt(b.tokenId),
				ketAmount: BigInt(b.ketAmount),
				buintAmount: BigInt(b.buintAmount),
				validAfter: BigInt(b.validAfter),
				validBefore: BigInt(b.validBefore),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			businessStartKetRedeemCreateProcess().catch((err: any) => {
				logger(Colors.red('[businessStartKetRedeemCreateProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/businessStartKetRedeemAdminCancel — cluster 预检合格后转发；Settle 代付 gas 调 cancelRedeemFor */
		router.post('/businessStartKetRedeemAdminCancel', (req, res) => {
			const b = req.body as {
				contract?: string
				admin?: string
				codeHash?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (!b.contract || !b.admin || !b.codeHash || b.nonce == null || b.deadline == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing cancel fields' }).end()
			}
			businessStartKetRedeemCancelPool.push({
				contract: ethers.getAddress(b.contract),
				admin: ethers.getAddress(b.admin),
				codeHash: b.codeHash,
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			businessStartKetRedeemCancelProcess().catch((err: any) => {
				logger(Colors.red('[businessStartKetRedeemCancelProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorDepositRedeemAdminCreate', (req, res) => {
			const b = req.body as {
				contract?: string
				admin?: string
				codeHash?: string
				allowedClaimer?: string
				referrer?: string
				validatorCount?: string
				targetNodeIp?: string
				gbMiningNodeCount?: string
				airdrop?: unknown
				validAfter?: string
				validBefore?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!b.contract ||
				!b.admin ||
				!b.codeHash ||
				b.allowedClaimer == null ||
				b.referrer == null ||
				!b.validatorCount ||
				!b.targetNodeIp ||
				!b.gbMiningNodeCount ||
				b.validAfter == null ||
				b.validBefore == null ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing validator redeem create fields' }).end()
			}
			validatorDepositRedeemCreatePool.push({
				contract: ethers.getAddress(b.contract),
				admin: ethers.getAddress(b.admin),
				codeHash: b.codeHash,
				allowedClaimer: ethers.getAddress(b.allowedClaimer),
				referrer: ethers.getAddress(b.referrer),
				validatorCount: BigInt(b.validatorCount),
				targetNodeIp: b.targetNodeIp,
				gbMiningNodeCount: BigInt(b.gbMiningNodeCount),
				airdrop: b.airdrop === true || b.airdrop === 'true' || b.airdrop === 1 || b.airdrop === '1',
				validAfter: BigInt(b.validAfter),
				validBefore: BigInt(b.validBefore),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorDepositRedeemCreateProcess().catch((err: any) => {
				logger(Colors.red('[validatorDepositRedeemCreateProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** After Genesis Seat x402 settle: bindSale + LockMint, then createRedeemFor + claimRedeemFor. */
		router.post('/genesisNodeSeatFulfill', (req, res) => {
			const b = req.body as {
				beneficiary?: string
				qty?: string | number
				payer?: string
				USDC_tx?: string
				usdcAmount6?: string
				referrer?: string
				referrerL1?: string
				referrerL0?: string
				testMode?: boolean
			}
			const beneficiary = String(b.beneficiary ?? '').trim()
			const usdcTx = String(b.USDC_tx ?? '').trim()
			const qtyRaw = String(b.qty ?? '').trim()
			if (!beneficiary || !ethers.isAddress(beneficiary)) {
				return res.status(400).json({ success: false, error: 'Invalid beneficiary' }).end()
			}
			if (!/^0x[0-9a-fA-F]{64}$/.test(usdcTx)) {
				return res.status(400).json({ success: false, error: 'Invalid USDC_tx' }).end()
			}
			if (!/^\d+$/.test(qtyRaw) || BigInt(qtyRaw) <= 0n) {
				return res.status(400).json({ success: false, error: 'Invalid qty' }).end()
			}
			// Client may send referrer / referrerL1 / referrerL0 — Admin, L0, or L1; vault resolves role.
			const refRaw = String(b.referrer ?? b.referrerL1 ?? b.referrerL0 ?? '').trim()
			genesisNodeSeatFulfillPool.push({
				beneficiary: ethers.getAddress(beneficiary),
				qty: BigInt(qtyRaw),
				payer: String(b.payer ?? '').trim(),
				USDC_tx: usdcTx,
				usdcAmount6: String(b.usdcAmount6 ?? ''),
				referrerL0: refRaw && ethers.isAddress(refRaw) ? ethers.getAddress(refRaw) : undefined,
				testMode: Boolean(b.testMode),
				res,
			})
			kickGenesisNodeSeatFulfillPoolPress()
		})

		/** After wallet USDC x402 settle: LockMint CONET-USDC → beneficiary (EOA or AA). */
		router.post('/walletDepositFulfill', (req, res) => {
			const b = req.body as {
				beneficiary?: string
				payer?: string
				USDC_tx?: string
				usdcAmount6?: string
			}
			const beneficiary = String(b.beneficiary ?? '').trim()
			const usdcTx = String(b.USDC_tx ?? '').trim()
			const usdcAmount6 = String(b.usdcAmount6 ?? '').trim()
			if (!beneficiary || !ethers.isAddress(beneficiary)) {
				return res.status(400).json({ success: false, error: 'Invalid beneficiary' }).end()
			}
			if (!/^0x[0-9a-fA-F]{64}$/.test(usdcTx)) {
				return res.status(400).json({ success: false, error: 'Invalid USDC_tx' }).end()
			}
			if (!/^\d+$/.test(usdcAmount6) || BigInt(usdcAmount6) <= 0n) {
				return res.status(400).json({ success: false, error: 'Invalid usdcAmount6' }).end()
			}
			walletDepositFulfillPool.push({
				beneficiary: ethers.getAddress(beneficiary),
				payer: String(b.payer ?? '').trim(),
				USDC_tx: usdcTx,
				usdcAmount6,
				res,
			})
			kickWalletDepositFulfillPoolPress()
		})

		/** After fuel pack x402 settle: mint B-Units (+ Genesis Ket) → merchant beneficiary. */
		router.post('/fuelPackFulfill', (req, res) => {
			const b = req.body as {
				beneficiary?: string
				payer?: string
				USDC_tx?: string
				usdcAmount6?: string
				packId?: string
				mintKet?: boolean | string
				freeBUnits6?: string
			}
			const beneficiary = String(b.beneficiary ?? '').trim()
			const usdcTx = String(b.USDC_tx ?? '').trim()
			const usdcAmount6 = String(b.usdcAmount6 ?? '').trim()
			if (!beneficiary || !ethers.isAddress(beneficiary)) {
				return res.status(400).json({ success: false, error: 'Invalid beneficiary' }).end()
			}
			if (!/^0x[0-9a-fA-F]{64}$/.test(usdcTx)) {
				return res.status(400).json({ success: false, error: 'Invalid USDC_tx' }).end()
			}
			if (!/^\d+$/.test(usdcAmount6) || BigInt(usdcAmount6) <= 0n) {
				return res.status(400).json({ success: false, error: 'Invalid usdcAmount6' }).end()
			}
			fuelPackFulfillPool.push({
				beneficiary: ethers.getAddress(beneficiary),
				payer: String(b.payer ?? '').trim(),
				USDC_tx: usdcTx,
				usdcAmount6,
				packId: String(b.packId ?? '').trim(),
				mintKet: b.mintKet === true || String(b.mintKet ?? '').trim() === 'true',
				freeBUnits6: String(b.freeBUnits6 ?? '0').trim() || '0',
				res,
			})
			kickFuelPackFulfillPoolPress()
		})

		/** After Discover treasuryBridge settle: LockMint CONET-USDC → card.owner + protocol gateway mint. */
		router.post('/treasuryBridgeFulfill', (req, res) => {
			const b = req.body as {
				cardAddress?: string
				cardOwner?: string
				recipientEOA?: string
				points6?: string
				payer?: string
				USDC_tx?: string
				usdcAmount6?: string
				currency?: string
				currencyAmount?: string
				membershipFeeStage?: {
					recipientEOA?: string
					tierIndex?: number | string
					feePaid6?: string | number
					pointsCredit6?: string | number
					bootstrapOnChain?: boolean
					durationKind?: number | string
				}
			}
			const cardAddress = String(b.cardAddress ?? '').trim()
			const cardOwner = String(b.cardOwner ?? '').trim()
			const recipientEOA = String(b.recipientEOA ?? '').trim()
			const usdcTx = String(b.USDC_tx ?? '').trim()
			const usdcAmount6 = String(b.usdcAmount6 ?? '').trim()
			const points6 = String(b.points6 ?? '').trim()
			if (!cardAddress || !ethers.isAddress(cardAddress)) {
				return res.status(400).json({ success: false, error: 'Invalid cardAddress' }).end()
			}
			if (!cardOwner || !ethers.isAddress(cardOwner)) {
				return res.status(400).json({ success: false, error: 'Invalid cardOwner' }).end()
			}
			if (!recipientEOA || !ethers.isAddress(recipientEOA)) {
				return res.status(400).json({ success: false, error: 'Invalid recipientEOA' }).end()
			}
			if (!/^0x[0-9a-fA-F]{64}$/.test(usdcTx)) {
				return res.status(400).json({ success: false, error: 'Invalid USDC_tx' }).end()
			}
			if (!/^\d+$/.test(usdcAmount6) || BigInt(usdcAmount6) <= 0n) {
				return res.status(400).json({ success: false, error: 'Invalid usdcAmount6' }).end()
			}
			if (!/^\d+$/.test(points6) || BigInt(points6) < 0n) {
				return res.status(400).json({ success: false, error: 'Invalid points6' }).end()
			}
			let membershipFeeStage: {
				recipientEOA: string
				tierIndex: number
				feePaid6: bigint
				pointsCredit6: bigint
				bootstrapOnChain?: boolean
				durationKind?: number
			} | undefined
			const rawStage = b.membershipFeeStage
			if (rawStage && typeof rawStage === 'object') {
				const stageRecipient = String(rawStage.recipientEOA ?? '').trim()
				const tierIndex = Number(rawStage.tierIndex)
				const feePaid6 = String(rawStage.feePaid6 ?? '').trim()
				const pointsCredit6 = String(rawStage.pointsCredit6 ?? '').trim()
				if (
					ethers.isAddress(stageRecipient) &&
					Number.isInteger(tierIndex) &&
					tierIndex >= 0 &&
					/^\d+$/.test(feePaid6) &&
					/^\d+$/.test(pointsCredit6) &&
					BigInt(feePaid6) > 0n &&
					BigInt(pointsCredit6) >= 0n
				) {
					membershipFeeStage = {
						recipientEOA: ethers.getAddress(stageRecipient),
						tierIndex,
						feePaid6: BigInt(feePaid6),
						pointsCredit6: BigInt(pointsCredit6),
						...(rawStage.bootstrapOnChain === true
							? {
									bootstrapOnChain: true,
									durationKind: Number(rawStage.durationKind ?? 0),
								}
							: {}),
					}
				}
			}
			if (BigInt(points6) === 0n && !membershipFeeStage) {
				return res.status(400).json({ success: false, error: 'Invalid points6' }).end()
			}
			treasuryBridgeFulfillPool.push({
				cardAddress: ethers.getAddress(cardAddress),
				cardOwner: ethers.getAddress(cardOwner),
				recipientEOA: ethers.getAddress(recipientEOA),
				points6,
				payer: String(b.payer ?? '').trim(),
				USDC_tx: usdcTx,
				usdcAmount6,
				currency: b.currency,
				currencyAmount: b.currencyAmount,
				membershipFeeStage,
				res,
			})
			kickTreasuryBridgeFulfillPoolPress()
		})

		router.post('/treasuryStableSwap', (req, res) => {
			const body = req.body as {
				user?: string
				burnAssetKind?: number
				amount?: string
				destinationChainId?: string
				recipient?: string
				creditAssetKind?: number
				minCreditAmount?: string
				nonce?: string
				deadline?: string
				signature?: string
				permit?: {
					value: string
					deadline: string
					v: number
					r: string
					s: string
				}
			}
			if (
				!body.user ||
				body.burnAssetKind == null ||
				body.creditAssetKind == null ||
				!body.amount ||
				!body.destinationChainId ||
				!body.recipient ||
				body.minCreditAmount == null ||
				body.nonce == null ||
				body.deadline == null ||
				!body.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing treasuryStableSwap fields' }).end()
			}
			treasuryStableSwapPool.push({
				user: body.user,
				burnAssetKind: Number(body.burnAssetKind),
				amount: String(body.amount),
				destinationChainId: String(body.destinationChainId),
				recipient: body.recipient,
				creditAssetKind: Number(body.creditAssetKind),
				minCreditAmount: String(body.minCreditAmount),
				nonce: String(body.nonce),
				deadline: String(body.deadline),
				signature: body.signature,
				permit: body.permit,
				res,
			})
			kickTreasuryStableSwapRelay()
		})

		router.post('/genesisNodeReferralRedeem', (req, res) => {
			const body = req.body as {
				action?: GenesisNodeReferralRedeemAction
				account?: string
				redeemHash?: string
				payoutAddress?: string
				l1Address?: string
				nonce?: string
				deadline?: string
				signature?: string
				secret?: string
				ratioBps?: string
			}
			if (!body.action || !body.account || body.nonce == null || body.deadline == null || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing genesis referral redeem fields' }).end()
			}
			const isPayout =
				body.action === 'setFoundation' || body.action === 'setDefaultAdminPayout'
			if (body.action === 'setL1Ratio') {
				if (!body.l1Address || !ethers.isAddress(body.l1Address)) {
					return res.status(400).json({ success: false, error: 'Missing l1Address' }).end()
				}
				if (body.ratioBps == null || body.ratioBps === '') {
					return res.status(400).json({ success: false, error: 'Missing ratioBps for setL1Ratio' }).end()
				}
			} else if (isPayout) {
				if (!body.payoutAddress || !ethers.isAddress(body.payoutAddress)) {
					return res.status(400).json({ success: false, error: 'Missing payoutAddress' }).end()
				}
			} else if (!body.redeemHash) {
				return res.status(400).json({ success: false, error: 'Missing redeemHash' }).end()
			}
			if ((body.action === 'claimL0' || body.action === 'claimL1') && !body.secret) {
				return res.status(400).json({ success: false, error: `Missing secret for ${body.action}` }).end()
			}
			if (body.action === 'issueL1' && (body.ratioBps == null || body.ratioBps === '')) {
				return res.status(400).json({ success: false, error: 'Missing ratioBps for issueL1' }).end()
			}
			genesisNodeReferralRedeemPool.push({
				action: body.action,
				account: body.account,
				redeemHash: body.redeemHash,
				payoutAddress: body.payoutAddress,
				l1Address: body.l1Address,
				nonce: body.nonce,
				deadline: body.deadline,
				signature: body.signature,
				secret: body.secret,
				ratioBps: body.ratioBps,
				res,
			})
			kickGenesisNodeReferralRedeemRelay()
		})

		router.post('/setChatIndexPointer', (req, res) => {
			const b = req.body as {
				owner?: string
				indexHash?: string
				ts?: string
				seq?: string
				nonce?: string
				signature?: string
			}
			if (!b.owner || !b.indexHash || b.ts == null || b.seq == null || b.nonce == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing chat index pointer fields' }).end()
			}
			enqueueChatIndexPointerRelay({
				owner: b.owner,
				indexHash: b.indexHash,
				ts: b.ts,
				seq: b.seq,
				nonce: b.nonce,
				signature: b.signature,
				res,
			})
		})

		router.post('/agentReferrerRegister', (req, res) => {
			const b = req.body as {
				op?: string
				agent?: string
				temp?: string
				merchant?: string
				card?: string
				introducer?: string
				referee?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			const op = b.op as
				| 'registerAgent'
				| 'registerTemp'
				| 'registerMerchant'
				| 'registerReferrer'
				| undefined
			if (
				!op ||
				!['registerAgent', 'registerTemp', 'registerMerchant', 'registerReferrer'].includes(op) ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing agent referrer fields' }).end()
			}
			if (op === 'registerMerchant' && !b.card) {
				return res.status(400).json({ success: false, error: 'Missing card for registerMerchant' }).end()
			}
			enqueueAgentReferrerRelay({
				op,
				agent: b.agent,
				temp: b.temp,
				merchant: b.merchant,
				card: b.card,
				introducer: b.introducer,
				referee: b.referee,
				nonce: String(b.nonce),
				deadline: String(b.deadline),
				signature: b.signature,
				res,
			})
		})

		/** Agent card claim: fund temp CNET gas (Cluster pre-checked). */
		router.post('/agentCardClaimFundTemp', (req, res) => {
			void agentCardClaimFundTempProcess(req.body as { temp: string; agent?: string; card?: string }, res)
		})

		/** Agent card claim: mint 1000 free B-Unit to the merchant card after ownership transfer. */
		router.post('/agentCardClaimComplete', (req, res) => {
			void agentCardClaimCompleteProcess(
				req.body as { merchant: string; card: string; agent?: string; temp?: string },
				res,
			)
		})

		router.post('/validatorDepositRedeemAdminCancel', (req, res) => {
			const b = req.body as { contract?: string; admin?: string; codeHash?: string; nonce?: string; deadline?: string; signature?: string }
			if (!b.contract || !b.admin || !b.codeHash || b.nonce == null || b.deadline == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing validator redeem cancel fields' }).end()
			}
			validatorDepositRedeemCancelPool.push({
				contract: ethers.getAddress(b.contract),
				admin: ethers.getAddress(b.admin),
				codeHash: b.codeHash,
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorDepositRedeemCancelProcess().catch((err: any) => {
				logger(Colors.red('[validatorDepositRedeemCancelProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorDepositRedeemClaim', (req, res) => {
			const b = req.body as {
				contract?: string
				claimer?: string
				beneficiary?: string
				code?: string
				deadline?: string
				signature?: string
				gasLimit?: string
			}
			if (!b.contract || !b.claimer || !b.beneficiary || typeof b.code !== 'string' || b.deadline == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing validator redeem claim fields' }).end()
			}
			const gasLimitRaw = b.gasLimit != null ? Number(b.gasLimit) : 0
			const gasLimit = Number.isFinite(gasLimitRaw) && gasLimitRaw > 0 ? Math.floor(gasLimitRaw) : 1_800_000
			validatorDepositRedeemClaimPool.push({
				contract: ethers.getAddress(b.contract),
				claimer: ethers.getAddress(b.claimer),
				beneficiary: ethers.getAddress(b.beneficiary),
				referrer: ethers.ZeroAddress,
				code: b.code,
				deadline: BigInt(b.deadline),
				signature: b.signature,
				gasLimit,
				res,
			})
			validatorDepositRedeemClaimProcess().catch((err: any) => {
				logger(Colors.red('[validatorDepositRedeemClaimProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorDepositRedeemClaimAirdrop', (req, res) => {
			const b = req.body as { contract?: string; beneficiary?: string; amount?: string; nonce?: string; deadline?: string; signature?: string }
			if (!b.contract || !b.beneficiary || !b.amount || b.nonce == null || b.deadline == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing validator redeem airdrop claim fields' }).end()
			}
			validatorDepositRedeemClaimAirdropPool.push({
				contract: ethers.getAddress(b.contract),
				beneficiary: ethers.getAddress(b.beneficiary),
				amount: BigInt(b.amount),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorDepositRedeemClaimAirdropProcess().catch((err: any) => {
				logger(Colors.red('[validatorDepositRedeemClaimAirdropProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/gbDepinChargeUserGb', (req, res) => {
			const b = req.body as { guardianNodeId?: string; user?: string; amount?: string }
			if (b.guardianNodeId == null || !b.user || b.amount == null) {
				return res.status(400).json({ success: false, error: 'Missing guardianNodeId, user, or amount' }).end()
			}
			let guardianNodeId: bigint
			try {
				guardianNodeId = BigInt(String(b.guardianNodeId))
			} catch {
				return res.status(400).json({ success: false, error: 'invalid guardianNodeId' }).end()
			}
			let amount: bigint
			try {
				amount = BigInt(String(b.amount))
			} catch {
				return res.status(400).json({ success: false, error: 'invalid amount' }).end()
			}
			gbDepinChargeUserPool.push({
				guardianNodeId,
				user: ethers.getAddress(b.user),
				amount,
				res,
			})
			kickGbDepinChargeUserPoolPress()
		})

		router.post('/gbDepinAirdropPaidAll', (req, res) => {
			gbDepinAirdropAllPool.push({ res })
			kickGbDepinAirdropAllPoolPress()
		})

		router.post('/validatorDepositRedeemTransfer', (req, res) => {
			const b = req.body as {
				contract?: string
				fromBeneficiary?: string
				toBeneficiary?: string
				guardianIds?: string[]
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!b.contract ||
				!b.fromBeneficiary ||
				!b.toBeneficiary ||
				!Array.isArray(b.guardianIds) ||
				b.guardianIds.length === 0 ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing validator redeem transfer fields' }).end()
			}
			validatorDepositRedeemTransferPool.push({
				contract: ethers.getAddress(b.contract),
				fromBeneficiary: ethers.getAddress(b.fromBeneficiary),
				toBeneficiary: ethers.getAddress(b.toBeneficiary),
				guardianIds: b.guardianIds.map((g) => BigInt(g)),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorDepositRedeemTransferProcess().catch((err: any) => {
				logger(Colors.red('[validatorDepositRedeemTransferProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorCreateTransferOrder', (req, res) => {
			const b = req.body as {
				contract?: string
				seller?: string
				guardianIds?: string[]
				priceUsdc6?: string
				nonce?: string
				deadline?: string
				signature?: string
			}
			if (
				!b.contract ||
				!b.seller ||
				!Array.isArray(b.guardianIds) ||
				b.guardianIds.length === 0 ||
				b.priceUsdc6 == null ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature
			) {
				return res.status(400).json({ success: false, error: 'Missing create transfer order fields' }).end()
			}
			validatorCreateTransferOrderPool.push({
				contract: ethers.getAddress(b.contract),
				seller: ethers.getAddress(b.seller),
				guardianIds: b.guardianIds.map((g) => BigInt(g)),
				priceUsdc6: BigInt(b.priceUsdc6),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorCreateTransferOrderProcess().catch((err: any) => {
				logger(Colors.red('[validatorCreateTransferOrderProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorCancelTransferOrder', (req, res) => {
			const b = req.body as { contract?: string; orderId?: string; seller?: string; nonce?: string; deadline?: string; signature?: string }
			if (!b.contract || b.orderId == null || !b.seller || b.nonce == null || b.deadline == null || !b.signature) {
				return res.status(400).json({ success: false, error: 'Missing cancel transfer order fields' }).end()
			}
			validatorCancelTransferOrderPool.push({
				contract: ethers.getAddress(b.contract),
				orderId: BigInt(b.orderId),
				seller: ethers.getAddress(b.seller),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				res,
			})
			validatorCancelTransferOrderProcess().catch((err: any) => {
				logger(Colors.red('[validatorCancelTransferOrderProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/validatorFulfillTransferOrder', (req, res) => {
			const b = req.body as {
				contract?: string
				orderId?: string
				buyer?: string
				nonce?: string
				deadline?: string
				signature?: string
				payValidAfter?: string
				payValidBefore?: string
				payNonce?: string
				paySignature?: string
			}
			if (
				!b.contract ||
				b.orderId == null ||
				!b.buyer ||
				b.nonce == null ||
				b.deadline == null ||
				!b.signature ||
				b.payValidAfter == null ||
				b.payValidBefore == null ||
				!b.payNonce ||
				!b.paySignature
			) {
				return res.status(400).json({ success: false, error: 'Missing fulfill transfer order fields' }).end()
			}
			validatorFulfillTransferOrderPool.push({
				contract: ethers.getAddress(b.contract),
				orderId: BigInt(b.orderId),
				buyer: ethers.getAddress(b.buyer),
				nonce: BigInt(b.nonce),
				deadline: BigInt(b.deadline),
				signature: b.signature,
				payValidAfter: BigInt(b.payValidAfter),
				payValidBefore: BigInt(b.payValidBefore),
				payNonce: b.payNonce,
				paySignature: b.paySignature,
				res,
			})
			validatorFulfillTransferOrderProcess().catch((err: any) => {
				logger(Colors.red('[validatorFulfillTransferOrderProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/purchaseBUnitFromBase - 由 cluster 预检后转发，master 推入 purchaseBUnitFromBasePool，经 Settle_ContractPool 执行 BaseTreasury.purchaseBUnitWith3009Authorization */
		router.post('/purchaseBUnitFromBase', (req, res) => {
			const body = req.body as { from?: string; amount?: string; validAfter?: number; validBefore?: number; nonce?: string; signature?: string }
			if (!body.from || !body.amount || body.validAfter == null || body.validBefore == null || !body.nonce || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing from, amount, validAfter, validBefore, nonce, or signature' }).end()
			}
			purchaseBUnitFromBasePool.push({
				from: body.from,
				amount: body.amount,
				validAfter: body.validAfter,
				validBefore: body.validBefore,
				nonce: body.nonce,
				signature: body.signature,
				res,
			})
			purchaseBUnitFromBaseProcess().catch((err: any) => {
				logger(Colors.red('[purchaseBUnitFromBaseProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/removePOS - 由 cluster 预检后转发，master 推入 removePOSPool，经 Settle_ContractPool 执行 MerchantPOSManagement.removePOSBySignature */
		router.post('/removePOS', (req, res) => {
			const body = req.body as { merchant?: string; pos?: string; deadline?: number; nonce?: string; signature?: string }
			if (!body.merchant || !body.pos || body.deadline == null || !body.nonce || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing merchant, pos, deadline, nonce, or signature' }).end()
			}
			removePOSPool.push({
				merchant: body.merchant,
				pos: body.pos,
				deadline: body.deadline,
				nonce: body.nonce,
				signature: body.signature,
				res,
			})
			removePOSProcess().catch((err: any) => {
				logger(Colors.red('[removePOSProcess] unhandled error:'), err?.message ?? err)
			})
		})

		/** POST /api/registerPOS - 由 cluster 预检后转发，master 推入 registerPOSPool，执行 MerchantPOSManagement.registerPOSBySignature */
		router.post('/registerPOS', (req, res) => {
			const body = req.body as { merchant?: string; pos?: string; deadline?: number; nonce?: string; signature?: string }
			if (!body.merchant || !body.pos || body.deadline == null || !body.nonce || !body.signature) {
				return res.status(400).json({ success: false, error: 'Missing merchant, pos, deadline, nonce, or signature' }).end()
			}
			registerPOSPool.push({
				merchant: body.merchant,
				pos: body.pos,
				deadline: body.deadline,
				nonce: body.nonce,
				signature: body.signature,
				res,
			})
			registerPOSProcess().catch((err: any) => {
				logger(Colors.red('[registerPOSProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/storageFragment', (req, res) => {
			const { hash, wallet, imageLength } = req.body as {
				wallet: string
				imageLength: number
				hash: string
			}
			ipfsDataPool.push({
				wallet, imageLength, hash
			})

			logger(`storageFragment ${hash} ${wallet} ${imageLength}`)

			ipfsDataProcess()
			res.status(200).end()

		})

		router.post('/getFragment', (req, res) => {
			const { hash } = req.body as {
				hash: string
			}
			ipfsAccessPool.push({
				hash
			})

			ipfsAccessProcess()
			res.status(200).end()

		})

		router.post('/coinbase-hooks', express.raw({ type: '*/*' }), (req, res) => {
			return coinbaseHooks(req, res)
		})

		/** POST /api/nfcCardStatus - 查询 NFC 卡状态（Master 可选实现，Cluster 已直接处理） */
		router.post('/nfcCardStatus', async (req, res) => {
			const { uid } = req.body as { uid?: string }
			if (!uid || typeof uid !== 'string') {
				return res.status(400).json({ error: 'Missing uid' })
			}
			const result = await getNfcCardByUid(uid)
			return res.status(200).json(result).end()
		})

		/** POST /api/registerNfcCard - 登记 NFC 卡（uid + private_key；tagId 可选，SUN 解密得到的 TagID） */
		router.post('/registerNfcCard', async (req, res) => {
			const { uid, privateKey, tagId } = req.body as { uid?: string; privateKey?: string; tagId?: string }
			if (!uid || typeof uid !== 'string' || !privateKey || typeof privateKey !== 'string') {
				return res.status(400).json({ ok: false, error: 'Missing uid or privateKey' })
			}
			await registerNfcCardToDb({ uid: uid.trim(), privateKey: privateKey.trim(), ...(tagId && typeof tagId === 'string' && { tagId: tagId.trim() }) })
			return res.status(200).json({ ok: true }).end()
		})

		/** POST /api/payByNfcUidPrepare - 客户端构建 container 前的准备，返回 account、nonce、deadline、payeeAA、cardCurrency、pointsUnitPriceInCurrencyE6（fiat6-only 协议）以及兼容的 unitPriceUSDC6。
		 *  fiat6-only 协议：传 `amountFiat6` + `currency`；`amountUsdc6` 已 deprecated，仅作回退。NFC 格式时需 e/c/m 做 SUN 校验。 */
		router.post('/payByNfcUidPrepare', async (req, res) => {
			const { uid, payee, amountUsdc6, amountFiat6, currency, merchantInfraCard, e, c, m } = req.body as { uid?: string; payee?: string; amountUsdc6?: string; amountFiat6?: string; currency?: string; merchantInfraCard?: string; e?: string; c?: string; m?: string }
			if (!uid || typeof uid !== 'string' || uid.trim().length === 0) {
				return res.status(400).json({ ok: false, error: 'Missing uid' })
			}
			if (!payee || !ethers.isAddress(payee)) {
				return res.status(400).json({ ok: false, error: 'Invalid payee' })
			}
			const fiat6Trim = typeof amountFiat6 === 'string' ? amountFiat6.trim() : ''
			const currencyTrim = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
			const fiat6Ok = fiat6Trim !== '' && /^[0-9]+$/.test(fiat6Trim) && BigInt(fiat6Trim) > 0n && currencyTrim !== ''
			const usdc6Ok = !!amountUsdc6 && /^[0-9]+$/.test(String(amountUsdc6).trim()) && BigInt(String(amountUsdc6).trim()) > 0n
			if (!fiat6Ok && !usdc6Ok) {
				return res.status(400).json({ ok: false, error: 'Missing amountFiat6+currency (preferred) or amountUsdc6 (deprecated)' })
			}
			const merchantInfraForPrepare =
				typeof merchantInfraCard === 'string' && merchantInfraCard.trim() && ethers.isAddress(merchantInfraCard.trim())
					? ethers.getAddress(merchantInfraCard.trim())
					: undefined
			logger(
				Colors.cyan(
					`[payByNfcUidPrepare] Master received uid=${uid.trim().slice(0, 16)}... fiat6=${fiat6Ok ? `${fiat6Trim} ${currencyTrim}` : 'none'} usdc6=${usdc6Ok ? amountUsdc6 : 'none'} merchantInfraCard=${merchantInfraForPrepare ?? 'none'}`
				)
			)
			const result = await payByNfcUidPrepare({
				uid: uid.trim(),
				payee: ethers.getAddress(payee),
				amountUsdc6: usdc6Ok ? amountUsdc6 : undefined,
				amountFiat6: fiat6Ok ? fiat6Trim : undefined,
				currency: fiat6Ok ? currencyTrim : undefined,
				merchantInfraCard: merchantInfraForPrepare,
				e,
				c,
				m,
			})
			return res.status(result.ok ? 200 : 400).json(result).end()
		})

		/** POST /api/payByNfcUidSignContainer - 接受 Android 打包的未签名 container，用 UID 私钥签名后 relay。NFC 格式时需 e/c/m 做 SUN 校验。 */
		router.post('/payByNfcUidSignContainer', async (req, res) => {
			const {
				uid,
				containerPayload,
				amountUsdc6,
				amountFiat6,
				currency,
				merchantInfraCard,
				e,
				c,
				m,
				nfcSubtotalCurrencyAmount,
				nfcTipCurrencyAmount,
				nfcTipRateBps,
				nfcRequestCurrency,
				nfcDiscountAmountFiat6,
				nfcDiscountRateBps,
				nfcTaxAmountFiat6,
				nfcTaxRateBps,
				chargeOwnerChildBurn,
			} = req.body as {
				uid?: string
				containerPayload?: ContainerRelayPayloadUnsigned
				amountUsdc6?: string
				amountFiat6?: string
				currency?: string
				merchantInfraCard?: string
				e?: string
				c?: string
				m?: string
				nfcSubtotalCurrencyAmount?: string
				nfcTipCurrencyAmount?: string
				nfcTipRateBps?: number
				nfcRequestCurrency?: string
				nfcDiscountAmountFiat6?: string
				nfcDiscountRateBps?: number
				nfcTaxAmountFiat6?: string
				nfcTaxRateBps?: number
				chargeOwnerChildBurn?: import('../MemberCard').ChargeOwnerChildBurnPayload
			}
			if (!uid || typeof uid !== 'string' || uid.trim().length === 0) {
				return res.status(400).json({ success: false, error: 'Missing uid' })
			}
			if (!containerPayload || typeof containerPayload !== 'object') {
				return res.status(400).json({ success: false, error: 'Missing containerPayload' })
			}
			const fiat6Trim = typeof amountFiat6 === 'string' ? amountFiat6.trim() : ''
			const currencyTrim = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
			const fiat6Ok = fiat6Trim !== '' && /^[0-9]+$/.test(fiat6Trim) && BigInt(fiat6Trim) > 0n && currencyTrim !== ''
			const usdc6Ok = !!amountUsdc6 && /^[0-9]+$/.test(String(amountUsdc6).trim()) && BigInt(String(amountUsdc6).trim()) > 0n
			const merchantInfraForContainer =
				typeof merchantInfraCard === 'string' && merchantInfraCard.trim() && ethers.isAddress(merchantInfraCard.trim())
					? ethers.getAddress(merchantInfraCard.trim())
					: undefined
			logger(Colors.cyan(`[payByNfcUidSignContainer] Master received container uid=${uid.slice(0, 16)}... amountFiat6=${fiat6Ok ? `${fiat6Trim} ${currencyTrim}` : 'none'} amountUsdc6=${usdc6Ok ? amountUsdc6 : 'none'} merchantInfraCard=${merchantInfraForContainer ?? 'none'}\n` + inspect(containerPayload, false, 4, true)))
			const preCheck = ContainerRelayPreCheckUnsigned(containerPayload)
			if (!preCheck.success) {
				return res.status(400).json({ success: false, error: preCheck.error }).end()
			}
			if (!fiat6Ok && !usdc6Ok) {
				return res.status(400).json({ success: false, error: 'Missing amountFiat6+currency (preferred) or amountUsdc6 (deprecated)' })
			}
			const nfcLog = {
				nfcSubtotalCurrencyAmount: nfcSubtotalCurrencyAmount ?? null,
				nfcTipCurrencyAmount: nfcTipCurrencyAmount ?? null,
				nfcRequestCurrency: nfcRequestCurrency ?? null,
				types: {
					sub: typeof nfcSubtotalCurrencyAmount,
					tip: typeof nfcTipCurrencyAmount,
					cur: typeof nfcRequestCurrency,
				},
			}
			logger(Colors.gray(`[payByNfcUidSignContainer] Master NFC body (raw): ${JSON.stringify(nfcLog)}`))
			const result = await payByNfcUidSignContainer({
				uid: uid.trim(),
				containerPayload,
				amountUsdc6: usdc6Ok ? amountUsdc6 : undefined,
				amountFiat6: fiat6Ok ? fiat6Trim : undefined,
				currency: fiat6Ok ? currencyTrim : undefined,
				merchantInfraCard: merchantInfraForContainer,
				res,
				e,
				c,
				m,
				nfcSubtotalCurrencyAmount:
					nfcSubtotalCurrencyAmount != null && String(nfcSubtotalCurrencyAmount).trim() !== ''
						? String(nfcSubtotalCurrencyAmount).trim()
						: undefined,
				nfcTipCurrencyAmount:
					nfcTipCurrencyAmount != null && String(nfcTipCurrencyAmount).trim() !== ''
						? String(nfcTipCurrencyAmount).trim()
						: undefined,
				nfcTipRateBps:
					nfcTipRateBps != null && Number.isFinite(Number(nfcTipRateBps))
						? Math.max(0, Math.min(10000, Math.trunc(Number(nfcTipRateBps))))
						: undefined,
				nfcRequestCurrency:
					nfcRequestCurrency != null && String(nfcRequestCurrency).trim() !== ''
						? String(nfcRequestCurrency).trim()
						: undefined,
				nfcDiscountAmountFiat6:
					nfcDiscountAmountFiat6 != null && String(nfcDiscountAmountFiat6).trim() !== ''
						? String(nfcDiscountAmountFiat6).trim()
						: undefined,
				nfcDiscountRateBps,
				nfcTaxAmountFiat6:
					nfcTaxAmountFiat6 != null && String(nfcTaxAmountFiat6).trim() !== ''
						? String(nfcTaxAmountFiat6).trim()
						: undefined,
				nfcTaxRateBps,
				chargeOwnerChildBurn,
			})
			if (result.pushed) return
			if (res.headersSent) return
			return res.status(result.httpStatus ?? 400).json({ success: false, error: result.error }).end()
		})

		/** POST /api/payByNfcUid - 以 UID 支付：Smart Routing 聚合 CCSA+USDC 扣款，无 AA 时回退纯 USDC 转账 */
		router.post('/payByNfcUid', async (req, res) => {
			const { uid, amountUsdc6, amountFiat6, currency, payee } = req.body as { uid?: string; amountUsdc6?: string; amountFiat6?: string; currency?: string; payee?: string }
			logger(Colors.cyan(`[payByNfcUid] Master received uid=${uid?.slice(0, 16)}... amountFiat6=${amountFiat6 ?? 'none'} currency=${currency ?? 'none'} amountUsdc6=${amountUsdc6 ?? 'none'} payee=${payee}`))
			if (!uid || typeof uid !== 'string' || uid.trim().length === 0) {
				logger(Colors.red('[payByNfcUid] reject: Missing uid'))
				return res.status(400).json({ success: false, error: 'Missing uid' })
			}
			const fiat6Trim = typeof amountFiat6 === 'string' ? amountFiat6.trim() : ''
			const currencyTrim = typeof currency === 'string' ? currency.trim().toUpperCase() : ''
			const fiat6Ok = fiat6Trim !== '' && /^[0-9]+$/.test(fiat6Trim) && BigInt(fiat6Trim) > 0n && currencyTrim !== ''
			const usdc6Ok = !!amountUsdc6 && /^[0-9]+$/.test(String(amountUsdc6).trim()) && BigInt(String(amountUsdc6).trim()) > 0n
			if (!fiat6Ok && !usdc6Ok) {
				logger(Colors.red(`[payByNfcUid] reject: Missing amountFiat6+currency (preferred) or amountUsdc6 (deprecated)`))
				return res.status(400).json({ success: false, error: 'Missing amountFiat6+currency (preferred) or amountUsdc6 (deprecated)' })
			}
			const amountBig = usdc6Ok ? BigInt(String(amountUsdc6).trim()) : 0n
			if (!payee || !ethers.isAddress(payee)) {
				logger(Colors.red(`[payByNfcUid] reject: Invalid payee=${payee}`))
				return res.status(400).json({ success: false, error: 'Invalid payee address' })
			}
			if (!usdc6Ok && fiat6Ok) {
				// fiat6-only Charge 协议：/payByNfcUid 走 OpenContainer 路径，OpenContainer 仍按 USDC 计费。
				// TODO(下一批)：把 OpenContainer 路径接入 fiat6+chain quote 自洽换算。当前过渡期：要求 fiat6 客户端走 /payByNfcUidSignContainer。
				logger(Colors.red(`[payByNfcUid] fiat6-only client should use /payByNfcUidSignContainer (OpenContainer path 暂未支持 fiat6 自洽换算)`))
				return res.status(400).json({ success: false, error: 'fiat6-only client must use /payByNfcUidSignContainer (OpenContainer path 暂未支持 fiat6)' })
			}
			const privateKey = await getNfcCardPrivateKeyByUid(uid)
			logger(Colors.cyan(`[payByNfcUid] getNfcCardPrivateKeyByUid: ${privateKey ? 'OK (from DB or mnemonic)' : 'null (card not found)'}`))
			if (!privateKey) {
				return res.status(403).json({ success: false, error: 'Card not found' })
			}
			const openResult = await payByNfcUidOpenContainer({ uid: uid.trim(), amountUsdc6: amountUsdc6 ?? amountBig.toString(), payee: ethers.getAddress(payee), res })
			logger(Colors.cyan(`[payByNfcUid] payByNfcUidOpenContainer: pushed=${openResult.pushed}${openResult.error ? ` error=${openResult.error}` : ''}`))
			if (openResult.pushed) {
				return
			}
			if (openResult.error?.includes('linking to the Beamio app')) {
				return res.status(403).json({ success: false, error: openResult.error }).end()
			}
			// Payee cannot receive CCSA (e.g. EOA-only): skip fallback when pure USDC would also fail
			if (
				openResult.error &&
				(openResult.error.includes('EOA') ||
					openResult.error.includes('cannot receive CCSA') ||
					openResult.error.includes('无法接收 CCSA'))
			) {
				return res.status(400).json({ success: false, error: openResult.error }).end()
			}
			logger(Colors.yellow(`[payByNfcUid] fallback to simple USDC transfer`))
			try {
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const wallet = new ethers.Wallet(privateKey, provider)
				const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
				const usdcAbi = ['function transfer(address to, uint256 amount) returns (bool)']
				const usdc = new ethers.Contract(USDC_BASE, usdcAbi, wallet)
				const tx = await usdc.transfer(ethers.getAddress(payee), amountBig)
				await tx.wait()
				logger(Colors.green(`[payByNfcUid] fallback USDC uid=${uid.slice(0, 16)}... -> ${payee} amount=${amountUsdc6} tx=${tx.hash}`))
				try {
					const payerEoa = ethers.getAddress(await wallet.getAddress())
					const assets = await fetchUIDAssetsForEOA(payerEoa)
					scheduleEnsureNfcBeamioTagForEoa(payerEoa, uid.trim(), null, assets.cards)
				} catch (tagErr: any) {
					logger(Colors.yellow(`[payByNfcUid] NFC beamioTag ensure after fallback: ${tagErr?.message ?? tagErr}`))
				}
				return res.status(200).json({ success: true, USDC_tx: tx.hash }).end()
			} catch (e: any) {
				logger(Colors.red(`[payByNfcUid] failed: ${e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.shortMessage ?? e?.message ?? 'Transfer failed' }).end()
			}
		})

		/** POST /api/nfcLinkApp - 基础设施卡 owner 签 executeForOwner(createRedeemBatch)，返回明文 redeem 与深链 */
		router.post('/nfcLinkApp', async (req, res) => {
			await nfcLinkAppExecute(req.body ?? {}, res)
		})

		/** POST /api/nfcLinkAppCancel - 取消进行中 Link：executeForOwner(cancelRedeem)（若有）+ 释放 DB 会话 */
		router.post('/nfcLinkAppCancel', async (req, res) => {
			await nfcLinkAppCancelExecute(req.body ?? {}, res)
		})

		/** POST /api/nfcLinkAppClaimWithKey - App 完成 Link：redeem（若有）+ 将 nfc_cards 私钥换为用户密钥 + 释放会话 */
		router.post('/nfcLinkAppClaimWithKey', async (req, res) => {
			await nfcLinkAppClaimWithKeyExecute(req.body ?? {}, res)
		})

		/** POST /api/nfcTopupPrepare - 返回 executeForAdmin 所需的 cardAddr、data、deadline、nonce。cardAddress 必填；支持 uid（NFC）或 wallet（Scan QR）。Optional paidAmount = 实付本金. */
		router.post('/nfcTopupPrepare', async (req, res) => {
			try {
				const { uid, wallet, amount, currency, cardAddress, membershipTierIndex, membershipFeeFiat6, paidAmount } = req.body as {
					uid?: string
					wallet?: string
					amount?: string
					currency?: string
					cardAddress?: string
					membershipTierIndex?: number | string
					membershipFeeFiat6?: string | number
					paidAmount?: string | number
				}
				const hasUid = uid && typeof uid === 'string' && uid.trim().length > 0
				const hasWallet = wallet && typeof wallet === 'string' && ethers.isAddress(wallet.trim())
				if (!hasUid && !hasWallet) {
					return res.status(400).json({ success: false, error: 'Missing uid or wallet' })
				}
				if (!cardAddress || typeof cardAddress !== 'string' || !ethers.isAddress(cardAddress.trim())) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardAddress' })
				}
				const result = await nfcTopupPreparePayload({
					uid: hasUid ? uid!.trim() : undefined,
					wallet: hasWallet ? ethers.getAddress(wallet!.trim()) : undefined,
					amount: String(amount ?? ''),
					currency: (currency || 'CAD').trim(),
					cardAddress: ethers.getAddress(cardAddress.trim()),
					...(membershipTierIndex != null && String(membershipTierIndex).trim() !== ''
						? { membershipTierIndex }
						: {}),
					...(membershipFeeFiat6 != null && String(membershipFeeFiat6).trim() !== ''
						? { membershipFeeFiat6 }
						: {}),
					...(paidAmount != null && String(paidAmount).trim() !== ''
						? { paidAmount: String(paidAmount).trim() }
						: {}),
				})
				if ('error' in result) {
					return res.status(result.statusCode ?? 400).json({ success: false, error: result.error, ...(result.errorCode ? { errorCode: result.errorCode } : {}) })
				}
				return res.status(200).json(result).end()
			} catch (e: any) {
				logger(Colors.red(`[nfcTopupPrepare][master] error: ${e?.shortMessage ?? e?.message ?? e}`))
				return res.status(500).json({ success: false, error: e?.shortMessage ?? e?.message ?? 'Prepare failed' }).end()
			}
		})

		/** POST /api/executeForAdmin - cardAddAdminByAdmin 等：Cluster 预检后转发，Master 推入 executeForAdminPool */
		router.post('/executeForAdmin', async (req, res) => {
			const {
				cardAddress,
				cardAddr,
				data,
				deadline,
				nonce,
				adminSignature,
				cardOwnerEOA,
				topupFeeBUnits,
				topupKind,
				posOperator,
				couponBurnUserEOA,
				couponBurnRefWallet,
			} = req.body as {
				cardAddress?: string
				cardAddr?: string
				data?: string
				deadline?: number
				nonce?: string
				adminSignature?: string
				cardOwnerEOA?: string
				topupFeeBUnits?: string
				topupKind?: number
				posOperator?: string
				couponBurnUserEOA?: string
				couponBurnRefWallet?: string
			}
			const addr = cardAddr ?? cardAddress
			if (!addr || !ethers.isAddress(addr) || !data || typeof data !== 'string' || data.length === 0) {
				return res.status(400).json({ success: false, error: 'Missing or invalid cardAddress/cardAddr/data' })
			}
			if (typeof deadline !== 'number' || deadline <= 0 || !nonce || typeof nonce !== 'string' || !adminSignature || typeof adminSignature !== 'string') {
				return res.status(400).json({ success: false, error: 'Missing or invalid deadline/nonce/adminSignature' })
			}
			let feeBUnits: bigint | undefined
			if (topupFeeBUnits != null && String(topupFeeBUnits).trim() !== '') {
				try {
					feeBUnits = BigInt(String(topupFeeBUnits).trim())
				} catch {
					return res.status(400).json({ success: false, error: 'Invalid topupFeeBUnits' })
				}
			}
			const ownerEoa =
				cardOwnerEOA && ethers.isAddress(cardOwnerEOA) ? ethers.getAddress(cardOwnerEOA) : undefined
			const posOp =
				posOperator && ethers.isAddress(posOperator) ? ethers.getAddress(posOperator) : undefined
			const burnUser =
				couponBurnUserEOA && ethers.isAddress(couponBurnUserEOA)
					? ethers.getAddress(couponBurnUserEOA)
					: undefined
			const burnRef =
				couponBurnRefWallet && ethers.isAddress(couponBurnRefWallet)
					? ethers.getAddress(couponBurnRefWallet)
					: undefined
			const kindRaw = Number(topupKind)
			const kindParsed: 1 | 2 | 3 | undefined =
				kindRaw === 1 || kindRaw === 2 || kindRaw === 3 ? (kindRaw as 1 | 2 | 3) : undefined
			executeForAdminPool.push({
				cardAddr: ethers.getAddress(addr),
				data,
				deadline,
				nonce,
				adminSignature,
				...(ownerEoa ? { cardOwnerEOA: ownerEoa } : {}),
				...(feeBUnits != null && feeBUnits > 0n ? { topupFeeBUnits: feeBUnits } : {}),
				...(kindParsed != null ? { topupKind: kindParsed } : {}),
				...(posOp ? { posOperator: posOp } : {}),
				...(burnUser ? { couponBurnUserEOA: burnUser } : {}),
				...(burnRef ? { couponBurnRefWallet: burnRef } : {}),
				res,
			})
			logger(Colors.cyan(`[executeForAdmin] pushed to pool, card=${addr}`))
			executeForAdminProcess().catch((err: any) => {
				logger(Colors.red('[executeForAdminProcess] unhandled error:'), err?.message ?? err)
			})
		})

		router.post('/claimFreeMembership', async (req, res) => {
			try {
				const result = await claimFreeMembershipProcess(req.body ?? {})
				res.json({ success: true, hash: result.hash })
			} catch (e: any) {
				res.status(400).json({ success: false, error: e?.message ?? 'Free membership claim failed' })
			}
		})

		/** POST /api/nfcTopup - NFC 卡向 CCSA 充值：读取方 UI 用户用 profile 私钥签 ExecuteForAdmin，Master 调用 factory.executeForAdmin */
		router.post('/nfcTopup', async (req, res) => {
			const {
				cardAddr,
				data,
				deadline,
				nonce,
				adminSignature,
				uid,
				cardOwnerEOA,
				topupFeeBUnits,
				topupKind,
				cardCurrencyAmount,
				cashCurrencyAmount,
				bonusCurrencyAmount,
				currencyAmount,
				usdcTopupSessionId,
				posOperator,
				membershipFeeStage,
				chargeBurnProgramPoints,
				chargeBurnCustomerEOA,
				chargeBurnAmountFiat6,
				chargeBurnCurrency,
			} = req.body as {
				cardAddr?: string
				data?: string
				deadline?: number
				nonce?: string
				adminSignature?: string
				uid?: string
				cardOwnerEOA?: string
				topupFeeBUnits?: string
				topupKind?: number
				cardCurrencyAmount?: string
				cashCurrencyAmount?: string
				bonusCurrencyAmount?: string
				currencyAmount?: string
				usdcTopupSessionId?: string
				posOperator?: string
				membershipFeeStage?: {
					recipientEOA?: string
					tierIndex?: number
					feePaid6?: string
					pointsCredit6?: string
					bootstrapOnChain?: boolean
					durationKind?: number
				}
				chargeBurnProgramPoints?: boolean | string
				chargeBurnCustomerEOA?: string
				chargeBurnAmountFiat6?: string
				chargeBurnCurrency?: string
			}
			/** 仅当本请求成功消费 `awaiting_beneficiary` session 时由本 handler 填入（忽略 body 里伪造的对账元数据）。 */
			let usdcPhase2OriginatingTx: string | undefined
			let usdcPhase2ChargeSid: string | undefined
			let usdcPhase2PosOp: string | undefined
			const usdcSidRaw = typeof usdcTopupSessionId === 'string' ? usdcTopupSessionId.trim().toLowerCase() : ''
			if (usdcSidRaw && masterIsValidSid(usdcSidRaw)) {
				masterPruneExpiredChargeSessions()
				const rec = masterChargeSessions.get(usdcSidRaw)
				if (!rec || rec.state !== 'awaiting_beneficiary') {
					return res
						.status(400)
						.json({ success: false, error: 'Invalid USDC top-up session (not awaiting beneficiary)' })
						.end()
				}
				const cardNorm = ethers.getAddress(String(cardAddr).trim())
				if (!rec.cardAddr || ethers.getAddress(rec.cardAddr) !== cardNorm) {
					return res.status(400).json({ success: false, error: 'USDC session card mismatch' }).end()
				}
				const parseTot = (raw: unknown): bigint => {
					const t = String(raw ?? '')
						.trim()
						.replace(/,/g, '')
					if (!t) return -1n
					try {
						return ethers.parseUnits(t, 6)
					} catch {
						return -1n
					}
				}
				const totBody = parseTot(currencyAmount)
				if (totBody < 0n) {
					return res.status(400).json({ success: false, error: 'Missing currencyAmount for USDC phase-2 topup' }).end()
				}
				const anySplit =
					(cardCurrencyAmount != null && String(cardCurrencyAmount).trim() !== '') ||
					(cashCurrencyAmount != null && String(cashCurrencyAmount).trim() !== '') ||
					(bonusCurrencyAmount != null && String(bonusCurrencyAmount).trim() !== '')
				if (anySplit) {
					const cE = parseTot(cardCurrencyAmount)
					const cashE = parseTot(cashCurrencyAmount)
					const bE = parseTot(bonusCurrencyAmount)
					const totE = parseTot(currencyAmount)
					if (cE < 0n || cashE < 0n || bE < 0n || totE < 0n) {
						return res.status(400).json({ success: false, error: 'Invalid top-up currency split amounts' }).end()
					}
					if (totE <= 0n || cE + cashE + bE !== totE) {
						return res.status(400).json({ success: false, error: 'Split amounts must sum to currencyAmount' }).end()
					}
				}
				const sessTot = parseTot(rec.total)
				if (sessTot < 0n || totBody !== sessTot) {
					return res.status(400).json({ success: false, error: 'USDC session amount mismatch' }).end()
				}
				const curRec = (rec.currency ?? '').trim().toUpperCase()
				if (curRec) {
					let chainCur = ''
					try {
						const c = new ethers.Contract(
							cardNorm,
							['function currency() view returns (string)'],
							providerBaseForLatestCards
						)
						chainCur = String(await c.currency()).trim().toUpperCase()
					} catch {
						chainCur = ''
					}
					if (chainCur && chainCur !== curRec) {
						return res.status(400).json({ success: false, error: 'USDC session currency mismatch' }).end()
					}
				}
				const usdcTx = rec.USDC_tx && /^0x[0-9a-fA-F]{64}$/.test(rec.USDC_tx) ? rec.USDC_tx.toLowerCase() : ''
				if (!usdcTx) {
					return res.status(400).json({ success: false, error: 'USDC session missing settle tx' }).end()
				}
				usdcPhase2OriginatingTx = usdcTx
				usdcPhase2ChargeSid = usdcSidRaw
				if (rec.pos && ethers.isAddress(rec.pos)) usdcPhase2PosOp = ethers.getAddress(rec.pos)
				const now = Date.now()
				masterChargeSessions.set(usdcSidRaw, {
					...rec,
					state: 'topup_pending',
					error: null,
					updatedAt: now,
				})
			}
			if (!cardAddr || !ethers.isAddress(cardAddr) || !data || typeof data !== 'string' || data.length === 0) {
				return res.status(400).json({ success: false, error: 'Missing or invalid cardAddr/data' })
			}
			if (typeof deadline !== 'number' || deadline <= 0 || !nonce || typeof nonce !== 'string' || !adminSignature || typeof adminSignature !== 'string') {
				return res.status(400).json({ success: false, error: 'Missing or invalid deadline/nonce/adminSignature' })
			}
			const mintLinkBlock = await nfcLinkAppPaymentBlockedForMintCalldata(data)
			if (mintLinkBlock) {
				return res.status(403).json({ success: false, error: mintLinkBlock }).end()
			}
			const parseTopupAmtE6 = (raw: unknown): bigint => {
				const t = String(raw ?? '')
					.trim()
					.replace(/,/g, '')
				if (!t) return 0n
				try {
					return ethers.parseUnits(t, 6)
				} catch {
					return -1n
				}
			}
			const cE = parseTopupAmtE6(cardCurrencyAmount)
			const cashE = parseTopupAmtE6(cashCurrencyAmount)
			const bE = parseTopupAmtE6(bonusCurrencyAmount)
			const totE = parseTopupAmtE6(currencyAmount)
			const anySplit =
				(cardCurrencyAmount != null && String(cardCurrencyAmount).trim() !== '') ||
				(cashCurrencyAmount != null && String(cashCurrencyAmount).trim() !== '') ||
				(bonusCurrencyAmount != null && String(bonusCurrencyAmount).trim() !== '') ||
				(currencyAmount != null && String(currencyAmount).trim() !== '')
			let topupCurrencySplit:
				| { currencyAmountE6: bigint; cardE6: bigint; cashE6: bigint; bonusE6: bigint }
				| undefined
			if (anySplit) {
				if (cE < 0n || cashE < 0n || bE < 0n || totE < 0n) {
					return res.status(400).json({ success: false, error: 'Invalid top-up currency split amounts' }).end()
				}
				if (totE <= 0n || cE + cashE + bE !== totE) {
					return res
						.status(400)
						.json({
							success: false,
							error: 'cardCurrencyAmount + cashCurrencyAmount + bonusCurrencyAmount must equal currencyAmount (6dp)',
						})
						.end()
				}
				topupCurrencySplit = { currencyAmountE6: totE, cardE6: cE, cashE6: cashE, bonusE6: bE }
			}
			const posOpNfc =
				typeof posOperator === 'string' && ethers.isAddress(posOperator.trim())
					? ethers.getAddress(posOperator.trim())
					: undefined
			const kindNfc: 1 | 2 | 3 =
				topupKind === 1 || topupKind === 2 || topupKind === 3 ? (topupKind as 1 | 2 | 3) : 2
			let membershipFeeStageParsed:
				| {
						recipientEOA: string
						tierIndex: number
						feePaid6: bigint
						pointsCredit6: bigint
						bootstrapOnChain?: boolean
						durationKind?: number
				  }
				| undefined
			if (membershipFeeStage && typeof membershipFeeStage === 'object') {
				const r = membershipFeeStage.recipientEOA
				const t = Number(membershipFeeStage.tierIndex)
				try {
					const feePaid6 = BigInt(String(membershipFeeStage.feePaid6 ?? '').trim())
					const pointsCredit6 = BigInt(String(membershipFeeStage.pointsCredit6 ?? '').trim())
					const bootstrapOnChain = Boolean(membershipFeeStage.bootstrapOnChain)
					const durationKindRaw = membershipFeeStage.durationKind
					const durationKind =
						durationKindRaw != null && String(durationKindRaw).trim() !== ''
							? Number(durationKindRaw)
							: undefined
					if (
						r &&
						ethers.isAddress(r) &&
						Number.isInteger(t) &&
						t >= 0 &&
						feePaid6 > 0n &&
						pointsCredit6 >= 0n &&
						(!bootstrapOnChain || (Number.isInteger(durationKind) && (durationKind ?? 0) >= 1))
					) {
						membershipFeeStageParsed = {
							recipientEOA: ethers.getAddress(r),
							tierIndex: t,
							feePaid6,
							pointsCredit6,
							...(bootstrapOnChain ? { bootstrapOnChain: true, durationKind } : {}),
						}
					} else {
						return res.status(400).json({ success: false, error: 'Invalid membershipFeeStage' }).end()
					}
				} catch {
					return res.status(400).json({ success: false, error: 'Invalid membershipFeeStage amounts' }).end()
				}
			}
			const wantChargeBurnMaster =
				chargeBurnProgramPoints === true ||
				String(chargeBurnProgramPoints ?? '').trim().toLowerCase() === 'true'
			executeForAdminPool.push({
				cardAddr: ethers.getAddress(cardAddr),
				data,
				deadline,
				nonce,
				adminSignature,
				uid: typeof uid === 'string' ? uid : undefined,
				cardOwnerEOA: cardOwnerEOA && ethers.isAddress(cardOwnerEOA) ? ethers.getAddress(cardOwnerEOA) : undefined,
				topupFeeBUnits: topupFeeBUnits ? BigInt(topupFeeBUnits) : undefined,
				topupKind: kindNfc,
				res,
				topupCurrencySplit,
				...(posOpNfc ? { posOperator: posOpNfc } : {}),
				...(membershipFeeStageParsed ? { membershipFeeStage: membershipFeeStageParsed } : {}),
				...(wantChargeBurnMaster
					? {
							chargeBurnProgramPoints: true,
							...(typeof chargeBurnCustomerEOA === 'string' &&
							ethers.isAddress(chargeBurnCustomerEOA.trim())
								? { chargeBurnCustomerEOA: ethers.getAddress(chargeBurnCustomerEOA.trim()) }
								: {}),
							...(typeof chargeBurnAmountFiat6 === 'string' &&
							String(chargeBurnAmountFiat6).trim() !== ''
								? { chargeBurnAmountFiat6: String(chargeBurnAmountFiat6).trim() }
								: {}),
							...(typeof chargeBurnCurrency === 'string' &&
							String(chargeBurnCurrency).trim() !== ''
								? { chargeBurnCurrency: String(chargeBurnCurrency).trim() }
								: {}),
						}
					: {}),
				...(usdcPhase2ChargeSid && usdcPhase2OriginatingTx
					? {
							originatingUSDCTx: usdcPhase2OriginatingTx,
							chargeSessionId: usdcPhase2ChargeSid,
							...(usdcPhase2PosOp ? { posOperator: usdcPhase2PosOp } : {}),
						}
					: {}),
			})
			logger(Colors.green(`[nfcTopup] cardAddr=${cardAddr} uid=${uid ?? '(not provided)'} pushed to executeForAdminPool`))
			executeForAdminProcess().catch((err: any) => {
				logger(Colors.red('[executeForAdminProcess] nfcTopup error:'), err?.message ?? err)
			})
		})

		/** POST /api/nfcUsdcTopup —— x402 NFC USDC Topup Master 端
		 * Cluster 已完成：
		 *   - SUN 校验 + recipientEOA 解析
		 *   - card.owner() == cardOwner 一致性
		 *   - nfcTopupPreparePayload(data/deadline/nonce, mintPointsByAdmin → recipientEOA)
		 *   - x402 verify + settle USDC（transferWithAuthorization → cardOwner）
		 * Master 在此处：
		 *   - 用 service-admin（masterSetup.settle_contractAdmin[0]）EIP-712 签 ExecuteForAdmin
		 *   - push executeForAdminPool 复用既有 NFC topup 工作流（executeForAdminProcess + post-base-process 记账） */
		router.post('/nfcUsdcTopup', async (req, res) => {
			const {
				cardAddr,
				data,
				deadline,
				nonce,
				recipientEOA,
				cardOwner,
				currency,
				currencyAmount,
				payer,
				USDC_tx,
				usdcAmount6,
				nfcUid,
				topupFeeBUnits,
				originatingUSDCTx,
				chargeSessionId,
				posOperator,
				topupSourceOverride,
				preSignedAdminSignature,
				preSignedAdminSigner,
			} = req.body as {
				cardAddr?: string
				data?: string
				deadline?: number
				nonce?: string
				recipientEOA?: string
				cardOwner?: string
				currency?: string
				currencyAmount?: string
				payer?: string
				USDC_tx?: string
				usdcAmount6?: string
				nfcUid?: string
				nfcTagIdHex?: string
				/** PR #4 (USDC charge orchestrator)：传入 issuer 须扣的 topup B-Unit 服务费（与 NFC topup 一致，每笔固定 20 B-Unit）。
				 *  历史 x402 nfcUsdcTopup 不传此字段 ⇒ 不扣费（与旧行为兼容）。 */
				topupFeeBUnits?: string
				/** PR #4：原始 x402 USDC settle 的 base tx，便于 insertMemberTopupEvent 对账 */
				originatingUSDCTx?: string
				/** PR #4：POS 端轮询 sid（UUID v4），便于「USDC settle → topup → charge」三段对账 */
				chargeSessionId?: string
				/** PR #4：POS 终端钱包地址，作为 operator 进入 admin 记账 */
				posOperator?: string
				/** PR #4：渠道标签覆盖（缺省 'webPosNfcTopup'）。orchestrator 临时钱包 topup 用 'webPosNfcTopup' 走默认即可 */
				topupSourceOverride?: 'usdcPurchasingCard' | 'androidNfcTopup' | 'webPosNfcTopup'
				/** PR #4 v2 (POS-signed admin path)：编排器从 cluster 拿到 POS 终端用 admin EOA 私钥离线签的
				 *  ExecuteForAdmin 65-byte sig。提供时跳过本地 service-admin 签（service admin 不一定是该商户卡的 admin）。
				 *  cluster 已 verify recover==session.pos 且 isAdmin(pos)==true，Master 只做语义校验后直接 push pool。 */
				preSignedAdminSignature?: string
				/** PR #4 v2：与 `preSignedAdminSignature` 配对，用于日志/审计；Master 不依赖此字段做权限判定（链上 recover 才是权威）。 */
				preSignedAdminSigner?: string
			}
			try {
				if (!cardAddr || !ethers.isAddress(cardAddr) || !data || typeof data !== 'string' || data.length === 0) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardAddr/data' }).end()
				}
				if (typeof deadline !== 'number' || deadline <= 0 || !nonce || typeof nonce !== 'string') {
					return res.status(400).json({ success: false, error: 'Missing or invalid deadline/nonce' }).end()
				}
				if (!recipientEOA || !ethers.isAddress(recipientEOA)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid recipientEOA' }).end()
				}
				if (!cardOwner || !ethers.isAddress(cardOwner)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardOwner' }).end()
				}

				const cardAddrNorm = ethers.getAddress(cardAddr)
				const cardOwnerNorm = ethers.getAddress(cardOwner)
				const recipientNorm = ethers.getAddress(recipientEOA)

				/** PR #4 v2：preSignedAdminSignature 优先 —— 由 POS 终端用 admin EOA 离线签 ExecuteForAdmin。
				 *  cluster 端在 `/api/nfcUsdcChargeTopupAuth` 已做 EIP-712 recover==session.pos + isAdmin 双重校验，
				 *  Master 这里仅做格式校验后透传。无 preSigned 时回落到 service-admin 签（兼容 NFC USDC topup 历史路径）。 */
				let adminSignatureForPool: string
				let adminSignerForLog: string
				if (typeof preSignedAdminSignature === 'string' && /^0x[0-9a-fA-F]{130}$/.test(preSignedAdminSignature.trim())) {
					adminSignatureForPool = preSignedAdminSignature.trim()
					if (!preSignedAdminSigner || !ethers.isAddress(preSignedAdminSigner)) {
						return res.status(400).json({ success: false, error: 'preSignedAdminSignature provided without valid preSignedAdminSigner' }).end()
					}
					adminSignerForLog = ethers.getAddress(preSignedAdminSigner)
				} else {
					/** Master 用 service admin key 签 ExecuteForAdmin。要求 settle_contractAdmin[0] 已被 cardOwner 添加为该卡 admin。 */
					const signed = await signExecuteForAdminWithServiceAdmin({ cardAddr: cardAddrNorm, data, deadline, nonce })
					if ('error' in signed) {
						logger(Colors.red(`[nfcUsdcTopup] service admin sign FAIL: ${signed.error}`))
						return res.status(500).json({ success: false, error: `Service admin sign failed: ${signed.error}` }).end()
					}
					adminSignatureForPool = signed.adminSignature
					adminSignerForLog = signed.signer
				}

				/** USDC 已 settle 至 cardOwner（USDC_tx），此处提供 currencyAmount 让 NFC topup post-base 链路按 currency 拆分。
				 *  当前不做拆分，等同 legacy `topupCard`/`newCard`/`upgradeNewCard` 单笔行为。 */
				const totE = (() => {
					const t = String(currencyAmount ?? '').trim().replace(/,/g, '')
					if (!t) return 0n
					try { return ethers.parseUnits(t, 6) } catch { return 0n }
				})()
				const topupCurrencySplit = totE > 0n
					? { currencyAmountE6: totE, cardE6: totE, cashE6: 0n, bonusE6: 0n }
					: undefined

				const feeBUnitsParsed: bigint | undefined = (() => {
					if (topupFeeBUnits == null) return undefined
					const s = String(topupFeeBUnits).trim()
					if (!s || !/^\d+$/.test(s)) return undefined
					try { return BigInt(s) } catch { return undefined }
				})()
				const originatingUsdcTxNorm =
					typeof originatingUSDCTx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(originatingUSDCTx.trim())
						? originatingUSDCTx.trim().toLowerCase()
						: undefined
				const sidNorm =
					typeof chargeSessionId === 'string' && chargeSessionId.trim().length > 0
						? chargeSessionId.trim().toLowerCase()
						: undefined
				const posOperatorNorm =
					typeof posOperator === 'string' && ethers.isAddress(posOperator.trim())
						? ethers.getAddress(posOperator.trim())
						: undefined
				const sourceOverrideNorm: 'usdcPurchasingCard' | 'androidNfcTopup' | 'webPosNfcTopup' =
					topupSourceOverride === 'usdcPurchasingCard' || topupSourceOverride === 'androidNfcTopup'
						? topupSourceOverride
						: 'webPosNfcTopup'

				executeForAdminPool.push({
					cardAddr: cardAddrNorm,
					data,
					deadline,
					nonce,
					adminSignature: adminSignatureForPool,
					uid: typeof nfcUid === 'string' ? nfcUid : undefined,
					cardOwnerEOA: cardOwnerNorm,
					topupFeeBUnits: feeBUnitsParsed,
					topupKind: 2,
					res,
					topupCurrencySplit,
					topupSourceOverride: sourceOverrideNorm,
					originatingUSDCTx: originatingUsdcTxNorm,
					chargeSessionId: sidNorm,
					posOperator: posOperatorNorm,
				})

				logger(Colors.green(
					`[nfcUsdcTopup] queued ExecuteForAdmin card=${cardAddrNorm} recipient=${recipientNorm} cardOwner=${cardOwnerNorm} ` +
					`USDC_tx=${USDC_tx ?? 'n/a'} payer=${payer ?? 'n/a'} usdc6=${usdcAmount6 ?? 'n/a'} ` +
					`currency=${currency ?? 'n/a'} amount=${currencyAmount ?? 'n/a'} ` +
					`feeBUnits=${feeBUnitsParsed?.toString() ?? 'n/a'} sid=${sidNorm ?? 'n/a'} ` +
					`pos=${posOperatorNorm ? posOperatorNorm.slice(0, 10) + '…' : 'n/a'} ` +
					`signer=${adminSignerForLog} signSource=${preSignedAdminSignature ? 'pos-presigned' : 'service-admin'}`
				))
				executeForAdminProcess().catch((err: any) => {
					logger(Colors.red('[executeForAdminProcess] nfcUsdcTopup error:'), err?.message ?? err)
				})
			} catch (err: any) {
				logger(Colors.red(`[nfcUsdcTopup] master error: ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** PR #4 v3 (cross-worker session store) —— 见文件顶部 `MasterChargeSession` block 注释。
		 *  POST /api/chargeSessionUpsert  body: { sid, patch }
		 *  - sid：UUID v4（非法 ⇒ 400）
		 *  - patch：可选字段子集；缺省字段不动；patch.state 必须是合法 state 字符串（非法 ⇒ 400）
		 *  - 不存在 ⇒ 用 makeFresh 创建后再 merge
		 *  - 200 即代表已落地；fire-and-forget 调用方不必读 body
		 *
		 *  这里用宽松的 record 透传 patch（不强 schema），因为 patch 字段经常一起增减；
		 *  cluster `sessionUpdate` 自己保证只送合法字段，Master 这层只做基本 sanity。 */
		router.post('/chargeSessionUpsert', (req, res) => {
			try {
				const { sid, patch } = (req.body ?? {}) as { sid?: string; patch?: Record<string, unknown> }
				const sidNorm = typeof sid === 'string' ? sid.trim().toLowerCase() : ''
				if (!masterIsValidSid(sidNorm)) {
					return res.status(400).json({ ok: false, error: 'Invalid sid (expect UUID v4)' }).end()
				}
				if (!patch || typeof patch !== 'object') {
					return res.status(400).json({ ok: false, error: 'Missing patch object' }).end()
				}
				masterPruneExpiredChargeSessions()
				const now = Date.now()
				const prev = masterChargeSessions.get(sidNorm) ?? masterMakeFreshChargeSession(sidNorm, now)
				const merged = { ...prev, ...patch, sid: sidNorm, updatedAt: now } as MasterChargeSession
				// state 校验：只接受合法字符串；其他字段一律透传
				if (
					patch.state !== undefined &&
					typeof patch.state === 'string' &&
					!['awaiting_payment','verifying','settling','topup_pending','awaiting_topup_auth','awaiting_beneficiary','topup_confirmed','charge_pending','success','error'].includes(patch.state as string)
				) {
					return res.status(400).json({ ok: false, error: `Invalid state: ${patch.state}` }).end()
				}
				masterChargeSessions.set(sidNorm, merged)
				return res.status(200).json({ ok: true, sid: sidNorm, state: merged.state }).end()
			} catch (err: any) {
				logger(Colors.red(`[chargeSessionUpsert] ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ ok: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** GET /api/chargeSessionGet?sid=...  —— cluster GET /api/nfcUsdcChargeSession 透传到这里。
		 *  - sid 不存在 ⇒ `state: 'awaiting_payment'` shell（与之前 cluster 行为一致，POS 不要把它当 error）。
		 *  - sid 存在 ⇒ 返回完整 record（含 USDC_tx / payer / breakdown / orchestrator 中间态）。 */
		router.get('/chargeSessionGet', (req, res) => {
			try {
				const sidQ = (req.query?.sid ?? '').toString().trim().toLowerCase()
				if (!masterIsValidSid(sidQ)) {
					return res.status(400).json({ ok: false, error: 'Invalid sid (expect UUID v4)' }).end()
				}
				masterPruneExpiredChargeSessions()
				const rec = masterChargeSessions.get(sidQ)
				if (!rec) {
					return res.status(200).json({ ok: true, state: 'awaiting_payment', sid: sidQ }).end()
				}
				return res.status(200).json({ ok: true, ...rec }).end()
			} catch (err: any) {
				logger(Colors.red(`[chargeSessionGet] ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ ok: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** POST /api/chargeSessionConsumePosSig  body: { sid }
		 *  orchestrator 的 awaitTopupSignature 闭包通过此端点轮询 + 原子消耗 POS 签名。
		 *  - 签名未到 ⇒ `{ ok: false, error: 'no signature yet' }`，调用方下一轮再来
		 *  - 签名已到 ⇒ 返回 signature + signer，并清掉 posTopupSignature + 全部 pendingTopup* 字段（一次性消耗，避免重放） */
		router.post('/chargeSessionConsumePosSig', (req, res) => {
			try {
				const { sid } = (req.body ?? {}) as { sid?: string }
				const sidNorm = typeof sid === 'string' ? sid.trim().toLowerCase() : ''
				if (!masterIsValidSid(sidNorm)) {
					return res.status(400).json({ ok: false, error: 'Invalid sid (expect UUID v4)' }).end()
				}
				const rec = masterChargeSessions.get(sidNorm)
				if (!rec) return res.status(200).json({ ok: false, error: 'session not found' }).end()
				if (rec.state === 'error') return res.status(200).json({ ok: false, error: rec.error || 'session in error' }).end()
				const sig = rec.posTopupSignature
				if (!sig || !/^0x[0-9a-fA-F]{130}$/.test(sig)) {
					return res.status(200).json({ ok: false, error: 'no signature yet' }).end()
				}
				const signer = rec.pos ?? ''
				const now = Date.now()
				masterChargeSessions.set(sidNorm, {
					...rec,
					posTopupSignature: null,
					pendingTopupCardAddr: null,
					pendingTopupRecipientEOA: null,
					pendingTopupData: null,
					pendingTopupDeadline: null,
					pendingTopupNonce: null,
					pendingTopupPoints6: null,
					pendingTopupBUnitFee: null,
					pendingTopupVerifyingContract: null,
					updatedAt: now,
				})
				return res.status(200).json({ ok: true, signature: sig, signer }).end()
			} catch (err: any) {
				logger(Colors.red(`[chargeSessionConsumePosSig] ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ ok: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** POST /api/nfcUsdcChargeTopupAuth  body: { sid, signature }
		 *  POS 端把 admin EOA 离线签的 ExecuteForAdmin 65-byte sig 回灌（cluster 把 POS 的请求 proxy 到这里）。
		 *  Master 用 session.pendingTopup* 字段重算 EIP-712 digest，recover 必须 == session.pos。
		 *  通过则写 posTopupSignature，编排器的 consumePosSig 闭环立即获取。 */
		router.post('/nfcUsdcChargeTopupAuth', async (req, res) => {
			try {
				const { sid, signature } = (req.body ?? {}) as { sid?: string; signature?: string }
				const sidNorm = typeof sid === 'string' ? sid.trim().toLowerCase() : ''
				if (!masterIsValidSid(sidNorm)) {
					return res.status(400).json({ success: false, error: 'Invalid sid (expect UUID v4)' }).end()
				}
				const sigNorm = typeof signature === 'string' ? signature.trim() : ''
				if (!/^0x[0-9a-fA-F]{130}$/.test(sigNorm)) {
					return res.status(400).json({ success: false, error: 'Invalid signature (expect 65-byte 0x… hex)' }).end()
				}
				masterPruneExpiredChargeSessions()
				const rec = masterChargeSessions.get(sidNorm)
				if (!rec) {
					return res.status(404).json({ success: false, error: 'Session not found or expired' }).end()
				}
				if (rec.state === 'error') {
					return res.status(409).json({ success: false, error: rec.error || 'Session in error state' }).end()
				}
				if (rec.state !== 'awaiting_topup_auth') {
					if (rec.posTopupSignature == null && rec.pendingTopupData == null) {
						return res.status(200).json({ success: true, idempotent: true, state: rec.state }).end()
					}
					return res.status(409).json({ success: false, error: `Session not awaiting topup auth (state=${rec.state})` }).end()
				}
				if (
					!rec.pendingTopupCardAddr || !rec.pendingTopupData ||
					rec.pendingTopupDeadline == null || !rec.pendingTopupNonce
				) {
					return res.status(409).json({ success: false, error: 'Session has no pending topup payload' }).end()
				}
				if (!rec.pos || !ethers.isAddress(rec.pos)) {
					return res.status(409).json({ success: false, error: 'Session has no POS operator bound' }).end()
				}

				const dataBytes = ethers.getBytes(rec.pendingTopupData)
				const dataHash = ethers.keccak256(dataBytes)
				let verifyingContract: string
				try {
					const fromSession =
						rec.pendingTopupVerifyingContract != null &&
						String(rec.pendingTopupVerifyingContract).trim() !== '' &&
						ethers.isAddress(String(rec.pendingTopupVerifyingContract).trim())
							? ethers.getAddress(String(rec.pendingTopupVerifyingContract).trim())
							: null
					verifyingContract =
						fromSession ?? (await getBeamioUserCardFactoryGateway(rec.pendingTopupCardAddr))
				} catch (vcErr: any) {
					return res
						.status(409)
						.json({ success: false, error: `EIP-712 factory gateway: ${vcErr?.message ?? String(vcErr)}` })
						.end()
				}
				const domain = {
					name: 'BeamioUserCardFactory',
					version: '1',
					chainId: MASTER_BASE_CHAIN_ID,
					verifyingContract,
				}
				const types = {
					ExecuteForAdmin: [
						{ name: 'cardAddress', type: 'address' },
						{ name: 'dataHash', type: 'bytes32' },
						{ name: 'deadline', type: 'uint256' },
						{ name: 'nonce', type: 'bytes32' },
					],
				}
				const nonceHex = rec.pendingTopupNonce.startsWith('0x') ? rec.pendingTopupNonce : '0x' + rec.pendingTopupNonce
				const message = {
					cardAddress: ethers.getAddress(rec.pendingTopupCardAddr),
					dataHash,
					deadline: BigInt(rec.pendingTopupDeadline),
					nonce: nonceHex,
				}
				let signer: string
				try {
					const digest = ethers.TypedDataEncoder.hash(domain, types, message)
					signer = ethers.recoverAddress(digest, sigNorm)
				} catch (err: any) {
					return res.status(400).json({ success: false, error: `EIP-712 recover failed: ${err?.shortMessage ?? err?.message ?? String(err)}` }).end()
				}
				if (!signer || !ethers.isAddress(signer)) {
					return res.status(400).json({ success: false, error: 'EIP-712 recover returned invalid address' }).end()
				}
				if (signer.toLowerCase() !== rec.pos.toLowerCase()) {
					logger(Colors.red(`[nfcUsdcChargeTopupAuth] signer mismatch sid=${sidNorm.slice(0, 8)}… expected=${rec.pos} got=${signer}`))
					return res.status(401).json({ success: false, error: 'Signature does not recover to bound POS operator', expectedPos: rec.pos, recoveredSigner: signer }).end()
				}

				const now = Date.now()
				masterChargeSessions.set(sidNorm, { ...rec, posTopupSignature: sigNorm, updatedAt: now })
				logger(Colors.green(`[nfcUsdcChargeTopupAuth] sid=${sidNorm.slice(0, 8)}… POS sig accepted signer=${signer}`))
				return res.status(200).json({ success: true, sid: sidNorm, signer }).end()
			} catch (err: any) {
				logger(Colors.red(`[nfcUsdcChargeTopupAuth] ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** POST /api/nfcUsdcCharge —— x402 NFC USDC Charge Master 端
		 * Cluster 已完成：
		 *   - SUN 校验（确认 NFC 卡确实在 POS 现场）
		 *   - card.owner() == cardOwner 一致性
		 *   - x402 verify + settle USDC（transferWithAuthorization → cardOwner）
		 * Master 在此处：
		 *   - 仅做记账日志（charge 是顾客付款给商家，不需要 mintPointsByAdmin / ExecuteForAdmin）
		 *   - 与 NFC charge 字段同步（subtotal/discount/tax/tip/currency），便于商家端报表对齐
		 * 未来若需要为 NFC 卡持有人发 loyalty points（earn-on-charge），可在此基于 nfcTopupPreparePayload + signExecuteForAdminWithServiceAdmin 扩展。
		 */
		router.post('/nfcUsdcCharge', async (req, res) => {
			const {
				cardAddr,
				cardOwner,
				nfcUid,
				nfcTagIdHex,
				nfcRecipientEOA,
				currency,
				subtotalCurrencyAmount,
				discountAmountFiat6,
				discountRateBps,
				taxAmountFiat6,
				taxRateBps,
				tipCurrencyAmount,
				tipRateBps,
				totalCurrencyAmount,
				usdcAmount6,
				USDC_tx,
				payer,
			} = req.body as {
				cardAddr?: string
				cardOwner?: string
				nfcUid?: string
				nfcTagIdHex?: string
				nfcRecipientEOA?: string
				currency?: string
				subtotalCurrencyAmount?: string
				discountAmountFiat6?: string
				discountRateBps?: number
				taxAmountFiat6?: string
				taxRateBps?: number
				tipCurrencyAmount?: string
				tipRateBps?: number
				totalCurrencyAmount?: string
				usdcAmount6?: string
				USDC_tx?: string
				payer?: string
			}
			try {
				if (!cardAddr || !ethers.isAddress(cardAddr)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardAddr' }).end()
				}
				if (!cardOwner || !ethers.isAddress(cardOwner)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardOwner' }).end()
				}
				const cardAddrNorm = ethers.getAddress(cardAddr)
				const cardOwnerNorm = ethers.getAddress(cardOwner)
				const cur = String(currency ?? 'CAD').toUpperCase()
				logger(Colors.green(
					`[nfcUsdcCharge] OK card=${cardAddrNorm} cardOwner=${cardOwnerNorm} ` +
					`USDC_tx=${USDC_tx ?? 'n/a'} payer=${payer ?? 'n/a'} usdc6=${usdcAmount6 ?? 'n/a'} ` +
					`currency=${cur} subtotal=${subtotalCurrencyAmount ?? '0'} discountE6=${discountAmountFiat6 ?? '0'}` +
					`(${discountRateBps ?? 0}bps) taxE6=${taxAmountFiat6 ?? '0'}(${taxRateBps ?? 0}bps) ` +
					`tip=${tipCurrencyAmount ?? '0'}(${tipRateBps ?? 0}bps) total=${totalCurrencyAmount ?? '0'} ` +
					`nfcUid=${nfcUid ?? 'n/a'} nfcTagId=${nfcTagIdHex ? nfcTagIdHex.slice(0, 8) + '…' : 'n/a'} ` +
					`nfcRecipient=${nfcRecipientEOA ?? 'n/a'}`
				))
				return res.status(200).json({
					success: true,
					cardAddress: cardAddrNorm,
					cardOwner: cardOwnerNorm,
					currency: cur,
					totalCurrencyAmount: totalCurrencyAmount ?? null,
					usdcAmount6: usdcAmount6 ?? null,
					USDC_tx: USDC_tx ?? null,
					payer: payer ?? null,
					nfcUid: nfcUid ?? null,
				}).end()
			} catch (err: any) {
				logger(Colors.red(`[nfcUsdcCharge] master error: ${err?.message ?? err}`))
				if (!res.headersSent) {
					res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/** POST /api/tokenTransferRawSig
		 * Generic EIP-3009 relay for USDC/CADD transferWithAuthorization.
		 * Used by cluster for non-x402 settle paths (e.g. CADD QR pay) before continuing topup/charge flows.
		 */
		router.post('/tokenTransferRawSig', async (req, res) => {
			const {
				paymentToken,
				cardOwner,
				payer,
				value,
				validAfter,
				validBefore,
				nonce,
				permitDeadline,
				permitNonce,
				signature,
				paymentRef: suppliedPaymentRef,
				requestHash,
			} = (req.body ?? {}) as {
				paymentToken?: string
				cardOwner?: string
				payer?: string
				value?: string | number
				validAfter?: string | number
				validBefore?: string | number
				nonce?: string
				permitDeadline?: string | number
				permitNonce?: string | number
				signature?: string
				paymentRef?: string
				requestHash?: string
			}
			let claimedPaymentRef: string | undefined
			let ledgerLeaseToken: string | undefined
			let onChainConfirmed = false
			try {
				const tokenSym = String(paymentToken ?? 'USDC').trim().toUpperCase()
				const tokenMap: Record<string, string> = {
					USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
					CADD: '0x16F93eBC5320C89EfC8701577efe49d14A276a06',
				}
				const tokenAddress = tokenMap[tokenSym]
				if (!tokenAddress) {
					return res.status(400).json({ success: false, error: `Unsupported paymentToken: ${tokenSym}` }).end()
				}
				if (!cardOwner || !ethers.isAddress(cardOwner)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardOwner' }).end()
				}
				if (!payer || !ethers.isAddress(payer)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid payer' }).end()
				}
				if (!value || !/^\d+$/.test(String(value)) || BigInt(String(value)) <= 0n) {
					return res.status(400).json({ success: false, error: 'Missing or invalid value' }).end()
				}
				if (!signature || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
					return res.status(400).json({ success: false, error: 'Invalid signature (expect 0x-prefixed 65-byte hex)' }).end()
				}

				const payerNorm = ethers.getAddress(payer)
				const cardOwnerNorm = ethers.getAddress(cardOwner)
				const valueBig = BigInt(String(value))
				const payment = buildUsdcPaymentRef({
					chain: 'base',
					token: tokenAddress,
					payer: payerNorm,
					recipient: cardOwnerNorm,
					amount6: valueBig,
					authorizationNonce: nonce ?? (permitNonce == null ? null : `0x${BigInt(permitNonce).toString(16).padStart(64, '0')}`),
					signature,
					requestHash,
				})
				if (suppliedPaymentRef && suppliedPaymentRef !== payment.paymentRef) {
					return res.status(400).json({ success: false, error: 'paymentRef does not match payment authorization' }).end()
				}
				const claim = await claimPaymentLedger({
					...payment,
					providerRef: requestHash ?? null,
				})
				if (!claim.claimed) {
					if (claim.status === 'succeeded') {
						return res.status(200).json({
							success: true,
							duplicate: true,
							paymentRef: payment.paymentRef,
							paymentToken: tokenSym,
							payer: payerNorm,
							txHash: claim.sourceTxHash,
							transaction: claim.sourceTxHash,
							USDC_tx: claim.sourceTxHash,
							usdcAmount6: valueBig.toString(),
						}).end()
					}
					return res.status(409).json({
						success: false,
						error: 'This payment is already being processed',
						paymentRef: payment.paymentRef,
					}).end()
				}
				claimedPaymentRef = payment.paymentRef
				ledgerLeaseToken = claim.leaseToken
				if (!ledgerLeaseToken) throw new Error('Payment ledger claim did not return a lease token')

				const pk = (masterSetup as { settle_contractAdmin?: string[] }).settle_contractAdmin?.[0]
				if (!pk) {
					return res.status(500).json({ success: false, error: 'Service admin Base signer not configured (masterSetup.settle_contractAdmin[0])' }).end()
				}
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const wallet = new ethers.Wallet(pk, provider)
				const token = new ethers.Contract(
					tokenAddress,
					[
						'function name() view returns (string)',
						'function version() view returns (string)',
						'function nonces(address) view returns (uint256)',
						'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
						'function transferFrom(address from, address to, uint256 value) returns (bool)',
						'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
					],
					wallet
				)

				let domainName = tokenSym
				let domainVersion = '1'
				try {
					const n = await token.name() as string
					if (typeof n === 'string' && n.trim()) domainName = n.trim()
				} catch {
					/* fallback */
				}
				try {
					const v = await token.version() as string
					if (typeof v === 'string' && v.trim()) domainVersion = v.trim()
				} catch {
					/* fallback */
				}
				const DOMAIN = {
					name: domainName,
					version: domainVersion,
					chainId: MASTER_BASE_CHAIN_ID,
					verifyingContract: ethers.getAddress(tokenAddress),
				}
				let txHash: string | null = null
				if (tokenSym === 'CADD') {
					const permitDeadlineBig = BigInt(permitDeadline ?? '0')
					const permitNonceBig = BigInt(permitNonce ?? '0')
					const nowSec = BigInt(Math.floor(Date.now() / 1000))
					if (permitDeadlineBig <= nowSec) {
						return res.status(400).json({ success: false, error: `Permit expired (deadline=${permitDeadlineBig} <= now=${nowSec})` }).end()
					}
					const spender = ethers.getAddress(wallet.address)
					const permitTypes: Record<string, ethers.TypedDataField[]> = {
						Permit: [
							{ name: 'owner', type: 'address' },
							{ name: 'spender', type: 'address' },
							{ name: 'value', type: 'uint256' },
							{ name: 'nonce', type: 'uint256' },
							{ name: 'deadline', type: 'uint256' },
						],
					}
					const permitMsg = {
						owner: payerNorm,
						spender,
						value: valueBig,
						nonce: permitNonceBig,
						deadline: permitDeadlineBig,
					}
					let recovered: string
					try {
						recovered = ethers.verifyTypedData(DOMAIN, permitTypes, permitMsg, signature)
					} catch (sigErr: any) {
						return res.status(400).json({ success: false, error: `Permit signature recovery failed: ${sigErr?.message ?? sigErr}` }).end()
					}
					if (ethers.getAddress(recovered) !== payerNorm) {
						return res.status(400).json({ success: false, error: `Permit signer mismatch (recovered=${recovered}, payer=${payerNorm})` }).end()
					}
					try {
						const nonceOnChain = await token.nonces(payerNorm) as bigint
						if (BigInt(nonceOnChain) !== permitNonceBig) {
							return res.status(400).json({ success: false, error: `Permit nonce mismatch (onchain=${nonceOnChain.toString()}, signed=${permitNonceBig.toString()})` }).end()
						}
					} catch {
						/* ignore strict nonce check failure */
					}
					try {
						const sig = ethers.Signature.from(signature)
						const txPermit = await token.permit(
							payerNorm,
							spender,
							valueBig,
							permitDeadlineBig,
							sig.v,
							sig.r,
							sig.s
						)
						const permitRcpt = await txPermit.wait(1)
						if (!permitRcpt || permitRcpt.status !== 1) {
							return res.status(502).json({ success: false, error: `CADD permit reverted on-chain (tx=${txPermit.hash})`, txHash: txPermit.hash }).end()
						}
						const txTransfer = await token.transferFrom(payerNorm, cardOwnerNorm, valueBig)
						txHash = txTransfer.hash
						const rcpt = await txTransfer.wait(1)
						if (!rcpt || rcpt.status !== 1) {
							return res.status(502).json({ success: false, error: `CADD transferFrom reverted on-chain (tx=${txHash})`, txHash }).end()
						}
						onChainConfirmed = true
						await confirmUsdcTransfer({
							chain: 'base',
							txHash: txTransfer.hash,
							expectedToken: tokenAddress,
							expectedFrom: payerNorm,
							expectedTo: cardOwnerNorm,
							expectedAmount6: valueBig,
						})
					} catch (txErr: any) {
						const msg = txErr?.shortMessage ?? txErr?.message ?? String(txErr)
						return res.status(502).json({ success: false, error: `CADD permit/transferFrom failed: ${msg}` }).end()
					}
				} else {
					if (!nonce || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
						return res.status(400).json({ success: false, error: 'Invalid nonce (expect 0x-prefixed 32-byte hex)' }).end()
					}
					const validAfterBig = BigInt(validAfter ?? '0')
					const validBeforeBig = BigInt(validBefore ?? '0')
					const nowSec = BigInt(Math.floor(Date.now() / 1000))
					const TIME_TOLERANCE = 300n
					if (validBeforeBig <= nowSec) {
						return res.status(400).json({ success: false, error: `Authorization expired (validBefore=${validBeforeBig} <= now=${nowSec})` }).end()
					}
					if (validAfterBig > nowSec + TIME_TOLERANCE) {
						return res.status(400).json({ success: false, error: `Authorization not yet valid (validAfter=${validAfterBig} > now=${nowSec})` }).end()
					}
					const authTypes: Record<string, ethers.TypedDataField[]> = {
						TransferWithAuthorization: [
							{ name: 'from', type: 'address' },
							{ name: 'to', type: 'address' },
							{ name: 'value', type: 'uint256' },
							{ name: 'validAfter', type: 'uint256' },
							{ name: 'validBefore', type: 'uint256' },
							{ name: 'nonce', type: 'bytes32' },
						],
					}
					const authMsg = {
						from: payerNorm,
						to: cardOwnerNorm,
						value: valueBig,
						validAfter: validAfterBig,
						validBefore: validBeforeBig,
						nonce: nonce as `0x${string}`,
					}
					let recovered: string
					try {
						recovered = ethers.verifyTypedData(DOMAIN, authTypes, authMsg, signature)
					} catch (sigErr: any) {
						return res.status(400).json({ success: false, error: `Signature recovery failed: ${sigErr?.message ?? sigErr}` }).end()
					}
					if (ethers.getAddress(recovered) !== payerNorm) {
						return res.status(400).json({ success: false, error: `EIP-3009 signer mismatch (recovered=${recovered}, payer=${payerNorm})` }).end()
					}
					try {
						const tx = await token.transferWithAuthorization(
							payerNorm,
							cardOwnerNorm,
							valueBig,
							validAfterBig,
							validBeforeBig,
							nonce,
							signature
						)
						txHash = tx.hash
						const rcpt = await tx.wait(1)
						if (!rcpt || rcpt.status !== 1) {
							return res.status(502).json({ success: false, error: `${tokenSym} transferWithAuthorization reverted on-chain (tx=${txHash})`, txHash }).end()
						}
						onChainConfirmed = true
						await confirmUsdcTransfer({
							chain: 'base',
							txHash: tx.hash,
							expectedToken: tokenAddress,
							expectedFrom: payerNorm,
							expectedTo: cardOwnerNorm,
							expectedAmount6: valueBig,
						})
					} catch (txErr: any) {
						const msg = txErr?.shortMessage ?? txErr?.message ?? String(txErr)
						return res.status(502).json({ success: false, error: `${tokenSym} transferWithAuthorization failed: ${msg}` }).end()
					}
				}

				await updatePaymentLedger(payment.paymentRef, {
					status: 'succeeded',
					sourceTxHash: txHash,
					leaseToken: ledgerLeaseToken,
				})
				return res.status(200).json({
					success: true,
					paymentRef: payment.paymentRef,
					paymentToken: tokenSym,
					payer: payerNorm,
					txHash,
					transaction: txHash,
					USDC_tx: txHash,
					usdcAmount6: valueBig.toString(),
				}).end()
			} catch (err: any) {
				logger(Colors.red(`[tokenTransferRawSig] ${err?.message ?? err}`))
				if (canMarkPaymentLedgerFailed({ claimedPaymentRef, ledgerLeaseToken, onChainConfirmed })) {
					await updatePaymentLedger(claimedPaymentRef!, {
						status: 'failed',
						lastError: err?.message ?? String(err),
						leaseToken: ledgerLeaseToken!,
					}).catch(() => {})
				}
				return res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
			}
		})

		/** POST /api/usdcChargeRawSig —— WC v2 / 任意第三方钱包 raw EIP-3009 sig USDC@Base 直发
		 *
		 * 与 `/api/nfcUsdcCharge`（x402 路径）的关键区别：
		 *   - 调用方（POS）已经从顾客钱包拿到完整 transferWithAuthorization (from,to,value,validAfter,validBefore,nonce,signature)；
		 *     Master 这里**不走 x402 facilitator**、**不调 settle()**，直接用 service-admin EOA 在 Base 上提交 USDC 合约的
		 *     `transferWithAuthorization(...)`。USDC 合约自己会做 EIP-712 校验 + nonce 防重放，所以即便我们自己也复算一次
		 *     ECDSA 仅作为 fast-fail（避免烧白 gas）。
		 *   - **不触发 orchestrator 双腿 topup→charge / mintPointsByAdmin** —— 第三方钱包顾客没有 BeamioTag 卡，没有 loyalty
		 *     points 受益人；硬塞 `_requirePointsMintAllowsFirstMembership` 会撞 first-membership tier 阈值（< $10 Base tier 必 revert）。
		 *     这里 settle 完成即视为终态：商户卡 owner EOA 直接收 USDC，记账落库，session → success。
		 *
		 * Cluster 端 `POST /api/nfcUsdcChargeRawSig` 已完成：sid 合法性、card.owner() / currency() / isAdmin(pos) 链上权威读、
		 * breakdown 归一化、Oracle USDC 报价（usdcAmount6 = expected min）。Master 这里仅做：sig 复算 → 链上提交 → 记账 → 200。
		 */
		router.post('/usdcChargeRawSig', async (req, res) => {
			const {
				cardAddress,
				cardOwner,
				pos,
				sid,
				currency,
				totalCurrencyAmount,
				subtotalCurrencyAmount,
				discountAmountFiat6,
				discountRateBps,
				taxAmountFiat6,
				taxRateBps,
				tipCurrencyAmount,
				tipRateBps,
				usdcAmount6,
				paymentToken,
				payer,
				validAfter,
				validBefore,
				nonce,
				signature,
				paymentRef: suppliedPaymentRef,
				requestHash,
			} = (req.body ?? {}) as {
				cardAddress?: string
				cardOwner?: string
				pos?: string
				sid?: string
				currency?: string
				totalCurrencyAmount?: string
				subtotalCurrencyAmount?: string
				discountAmountFiat6?: string
				discountRateBps?: number
				taxAmountFiat6?: string
				taxRateBps?: number
				tipCurrencyAmount?: string
				tipRateBps?: number
				usdcAmount6?: string
				paymentToken?: string
				payer?: string
				validAfter?: string | number
				validBefore?: string | number
				nonce?: string
				signature?: string
				paymentRef?: string
				requestHash?: string
			}
			let claimedPaymentRef: string | undefined
			let ledgerLeaseToken: string | undefined
			let onChainConfirmed = false
			try {
				if (!cardAddress || !ethers.isAddress(cardAddress)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardAddress' }).end()
				}
				if (!cardOwner || !ethers.isAddress(cardOwner)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid cardOwner' }).end()
				}
				if (!payer || !ethers.isAddress(payer)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid payer (EIP-3009 from)' }).end()
				}
				if (!usdcAmount6 || !/^\d+$/.test(usdcAmount6) || BigInt(usdcAmount6) <= 0n) {
					return res.status(400).json({ success: false, error: 'Missing or invalid usdcAmount6 (expect positive uint256 decimal string)' }).end()
				}
				if (!nonce || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
					return res.status(400).json({ success: false, error: 'Invalid nonce (expect 0x-prefixed 32-byte hex)' }).end()
				}
				if (!signature || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
					return res.status(400).json({ success: false, error: 'Invalid signature (expect 0x-prefixed 65-byte hex)' }).end()
				}
				const validAfterBig = BigInt(validAfter ?? '0')
				const validBeforeBig = BigInt(validBefore ?? '0')
				const nowSec = BigInt(Math.floor(Date.now() / 1000))
				const TIME_TOLERANCE = 300n
				if (validBeforeBig <= nowSec) {
					return res.status(400).json({ success: false, error: `Authorization expired (validBefore=${validBeforeBig} <= now=${nowSec})` }).end()
				}
				if (validAfterBig > nowSec + TIME_TOLERANCE) {
					return res.status(400).json({ success: false, error: `Authorization not yet valid (validAfter=${validAfterBig} > now=${nowSec})` }).end()
				}

				const cardAddressNorm = ethers.getAddress(cardAddress)
				const cardOwnerNorm = ethers.getAddress(cardOwner)
				const payerNorm = ethers.getAddress(payer)
				const valueBig = BigInt(usdcAmount6)
				const cur = String(currency ?? 'CAD').toUpperCase()
				const paymentTokenNorm = (() => {
					const t = String(paymentToken ?? '').trim().toUpperCase()
					if (t === 'USDC' || t === 'CADD') return t
					return cur === 'CADD' ? 'CADD' : 'USDC'
				})()
				const sidNorm = typeof sid === 'string' && sid.trim().length > 0 ? sid.trim() : null
				const posNorm = typeof pos === 'string' && ethers.isAddress(pos) ? ethers.getAddress(pos) : null
				const payment = buildUsdcPaymentRef({
					chain: 'base',
					token: paymentTokenNorm === 'USDC'
						? USDC_BASE
						: '0x16F93eBC5320C89EfC8701577efe49d14A276a06',
					payer: payerNorm,
					recipient: cardOwnerNorm,
					amount6: valueBig,
					authorizationNonce: nonce,
					signature,
					requestHash: requestHash ?? sidNorm,
				})
				if (suppliedPaymentRef && suppliedPaymentRef !== payment.paymentRef) {
					return res.status(400).json({ success: false, error: 'paymentRef does not match payment authorization' }).end()
				}
				const claim = await claimPaymentLedger({
					...payment,
					providerRef: sidNorm ?? requestHash ?? null,
				})
				if (!claim.claimed) {
					if (claim.status === 'succeeded') {
						return res.status(200).json({
							success: true,
							duplicate: true,
							paymentRef: payment.paymentRef,
							USDC_tx: claim.sourceTxHash,
							usdcAmount6: valueBig.toString(),
							sid: sidNorm,
						}).end()
					}
					return res.status(409).json({
						success: false,
						error: 'This payment is already being processed',
						paymentRef: payment.paymentRef,
					}).end()
				}
				claimedPaymentRef = payment.paymentRef
				ledgerLeaseToken = claim.leaseToken
				if (!ledgerLeaseToken) throw new Error('Payment ledger claim did not return a lease token')

				// fast-fail：本地 ECDSA 复算 EIP-712 TransferWithAuthorization；与支付 token 合约同 domain/types。
				// 复算失败 ⇒ 不烧 gas、直接 400；复算通过 ⇒ 链上 USDC 合约会再校验一次（nonce 防重放只能在链上做）。
				const tokenMap: Record<string, string> = {
					USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
					CADD: '0x16F93eBC5320C89EfC8701577efe49d14A276a06',
				}
				const tokenAddress = tokenMap[paymentTokenNorm]
				if (!tokenAddress) {
					return res.status(400).json({ success: false, error: `Unsupported paymentToken: ${paymentTokenNorm}` }).end()
				}
				const TRANSFER_WITH_AUTH_TYPES: Record<string, ethers.TypedDataField[]> = {
					TransferWithAuthorization: [
						{ name: 'from', type: 'address' },
						{ name: 'to', type: 'address' },
						{ name: 'value', type: 'uint256' },
						{ name: 'validAfter', type: 'uint256' },
						{ name: 'validBefore', type: 'uint256' },
						{ name: 'nonce', type: 'bytes32' },
					],
				}
				const message = {
					from: payerNorm,
					to: cardOwnerNorm,
					value: valueBig,
					validAfter: validAfterBig,
					validBefore: validBeforeBig,
					nonce: nonce as `0x${string}`,
				}
				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const eip712Read = new ethers.Contract(
					tokenAddress,
					['function name() view returns (string)', 'function version() view returns (string)'],
					provider
				)
				let domainName = paymentTokenNorm
				let domainVersion = '1'
				try {
					const n = await eip712Read.name() as string
					if (typeof n === 'string' && n.trim()) domainName = n.trim()
				} catch {
					/* fallback */
				}
				try {
					const v = await eip712Read.version() as string
					if (typeof v === 'string' && v.trim()) domainVersion = v.trim()
				} catch {
					/* fallback */
				}
				const TOKEN_EIP712_DOMAIN = {
					name: domainName,
					version: domainVersion,
					chainId: MASTER_BASE_CHAIN_ID,
					verifyingContract: ethers.getAddress(tokenAddress),
				}
				let recovered: string
				try {
					recovered = ethers.verifyTypedData(TOKEN_EIP712_DOMAIN, TRANSFER_WITH_AUTH_TYPES, message, signature)
				} catch (sigErr: any) {
					logger(Colors.yellow(`[usdcChargeRawSig] sig recover threw: ${sigErr?.message ?? sigErr}`))
					return res.status(400).json({ success: false, error: 'Signature recovery failed (malformed sig)' }).end()
				}
				if (ethers.getAddress(recovered) !== payerNorm) {
					logger(Colors.yellow(
						`[usdcChargeRawSig] sig signer ${recovered} != payer ${payerNorm} (card=${cardAddressNorm.slice(0, 10)}…)`
					))
					return res.status(400).json({ success: false, error: `EIP-3009 signer mismatch (recovered=${recovered}, payer=${payerNorm})` }).end()
				}

				const pk = (masterSetup as { settle_contractAdmin?: string[] }).settle_contractAdmin?.[0]
				if (!pk) {
					return res.status(500).json({ success: false, error: 'Service admin Base signer not configured (masterSetup.settle_contractAdmin[0])' }).end()
				}
				const wallet = new ethers.Wallet(pk, provider)
				const usdcAbi = [
					'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
				]
				const usdc = new ethers.Contract(tokenAddress, usdcAbi, wallet)

				let txHash: string | null = null
				let blockNumber: number | null = null
				try {
					const tx = await usdc.transferWithAuthorization(
						payerNorm,
						cardOwnerNorm,
						valueBig,
						validAfterBig,
						validBeforeBig,
						nonce,
						signature
					)
					txHash = tx.hash
					logger(Colors.cyan(
						`[usdcChargeRawSig] submit tx=${txHash} card=${cardAddressNorm.slice(0, 10)}… payer=${payerNorm.slice(0, 10)}… ` +
						`cardOwner=${cardOwnerNorm.slice(0, 10)}… value6=${valueBig.toString()} sid=${sidNorm ?? 'n/a'}`
					))
					const rcpt = await tx.wait(1)
					blockNumber = rcpt?.blockNumber ?? null
					if (!rcpt || rcpt.status !== 1) {
						logger(Colors.red(`[usdcChargeRawSig] tx reverted on-chain status=${rcpt?.status} hash=${txHash}`))
						return res.status(502).json({ success: false, error: `USDC transferWithAuthorization reverted on-chain (tx=${txHash})`, USDC_tx: txHash }).end()
					}
					onChainConfirmed = true
					await confirmUsdcTransfer({
						chain: 'base',
						txHash: tx.hash,
						expectedToken: tokenAddress,
						expectedFrom: payerNorm,
						expectedTo: cardOwnerNorm,
						expectedAmount6: valueBig,
					})
				} catch (txErr: any) {
					const msg = txErr?.shortMessage ?? txErr?.message ?? String(txErr)
					logger(Colors.red(`[usdcChargeRawSig] submit tx failed: ${msg}`))
					return res.status(502).json({ success: false, error: `USDC transferWithAuthorization failed: ${msg}` }).end()
				}

				logger(Colors.green(
					`[usdcChargeRawSig] OK card=${cardAddressNorm} cardOwner=${cardOwnerNorm} pos=${posNorm ? posNorm.slice(0, 10) + '…' : '(none)'} ` +
					`USDC_tx=${txHash} payer=${payerNorm} usdc6=${valueBig.toString()} block=${blockNumber} ` +
					`currency=${cur} subtotal=${subtotalCurrencyAmount ?? '0'} discountE6=${discountAmountFiat6 ?? '0'}` +
					`(${discountRateBps ?? 0}bps) taxE6=${taxAmountFiat6 ?? '0'}(${taxRateBps ?? 0}bps) ` +
					`tip=${tipCurrencyAmount ?? '0'}(${tipRateBps ?? 0}bps) total=${totalCurrencyAmount ?? '0'} ` +
					`sid=${sidNorm ?? 'n/a'} mode=raw-sig (no orchestrator)`
				))

				// PR (USDC settle 独立记账)：raw-sig 路径不走 orchestrator（无 L1 topup / L2 charge 行），
				// 唯一的 ledger 行就是这条 USDC settle 行。fire-and-forget enqueue（同 cluster /api/nfcUsdcCharge 路径）。
				// helper 内部走 localhost POST `/api/beamioTransferIndexerAccounting` —— 即便我们已在 Master 进程内，
				// 也保持同一条 enqueue 路径（含 currency/from-to 预检）以避免重复实现校验逻辑。
				if (txHash) {
					void submitUsdcChargeSettleIndexer({
						payer: payerNorm,
						cardOwner: cardOwnerNorm,
						cardAddress: cardAddressNorm,
						posOperator: posNorm,
						sid: sidNorm,
						currency: cur,
						subtotalCurrencyAmount: typeof subtotalCurrencyAmount === 'string' && subtotalCurrencyAmount.trim()
							? subtotalCurrencyAmount
							: (totalCurrencyAmount ?? '0'),
						totalCurrencyAmount: typeof totalCurrencyAmount === 'string' && totalCurrencyAmount.trim()
							? totalCurrencyAmount
							: ethers.formatUnits(valueBig, 6),
						discountAmountFiat6: typeof discountAmountFiat6 === 'string' ? discountAmountFiat6 : '0',
						discountRateBps: Number(discountRateBps ?? 0),
						taxAmountFiat6: typeof taxAmountFiat6 === 'string' ? taxAmountFiat6 : '0',
						taxRateBps: Number(taxRateBps ?? 0),
						tipCurrencyAmount: typeof tipCurrencyAmount === 'string' ? tipCurrencyAmount : '0',
						tipRateBps: Number(tipRateBps ?? 0),
						usdcTxHash: txHash,
						usdcAmount6: valueBig,
					}).catch((err: unknown) => {
						const msg = err instanceof Error ? err.message : String(err)
						logger(Colors.yellow(`[usdcChargeRawSig] USDC settle indexer enqueue failed (non-critical): ${msg}`))
					})
				}
				await updatePaymentLedger(payment.paymentRef, {
					status: 'succeeded',
					sourceTxHash: txHash,
					leaseToken: ledgerLeaseToken,
				})

				return res.status(200).json({
					success: true,
					paymentRef: payment.paymentRef,
					cardAddress: cardAddressNorm,
					cardOwner: cardOwnerNorm,
					pos: posNorm,
					currency: cur,
					totalCurrencyAmount: totalCurrencyAmount ?? null,
					usdcAmount6: valueBig.toString(),
					USDC_tx: txHash,
					blockNumber,
					payer: payerNorm,
					sid: sidNorm,
				}).end()
			} catch (err: any) {
				logger(Colors.red(`[usdcChargeRawSig] master error: ${err?.message ?? err}`))
				if (canMarkPaymentLedgerFailed({ claimedPaymentRef, ledgerLeaseToken, onChainConfirmed })) {
					await updatePaymentLedger(claimedPaymentRef!, {
						status: 'failed',
						lastError: err?.message ?? String(err),
						leaseToken: ledgerLeaseToken!,
					}).catch(() => {})
				}
				if (!res.headersSent) {
					res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
				}
			}
		})

		/**
		 * Fund → Receive from a wallet: EIP-3009 TransferWithAuthorization → Base USDC
		 * (to = Beamio EOA). Cluster prechecks; Master settles via Settle_BasePool.
		 * No card top-up / mint / POS indexer.
		 */
		router.post('/receiveUsdc3009', async (req: any, res: any) => {
			let claimedPaymentRef: string | undefined
			let ledgerLeaseToken: string | undefined
			let onChainConfirmed = false
			let settleSc: ReturnType<typeof shiftSettleBase> | undefined
			try {
				const {
					from,
					to,
					value,
					validAfter,
					validBefore,
					nonce,
					signature,
					paymentRef: suppliedPaymentRef,
				} = req.body as {
					from?: string
					to?: string
					value?: string
					validAfter?: string
					validBefore?: string
					nonce?: string
					signature?: string
					paymentRef?: string
					token?: string
				}
				if (!from || !ethers.isAddress(from)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid from' }).end()
				}
				if (!to || !ethers.isAddress(to)) {
					return res.status(400).json({ success: false, error: 'Missing or invalid to' }).end()
				}
				if (!value || !/^\d+$/.test(value) || BigInt(value) <= 0n) {
					return res.status(400).json({ success: false, error: 'Missing or invalid value' }).end()
				}
				if (!nonce || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
					return res.status(400).json({ success: false, error: 'Invalid nonce (expect 0x-prefixed 32-byte hex)' }).end()
				}
				const signatureNorm = normalizeEip3009WalletSignature(signature)
				if (!signatureNorm) {
					return res.status(400).json({
						success: false,
						error: 'Invalid signature (expect 65-byte ECDSA or EIP-2098 compact; high-s normalized)',
					}).end()
				}
				const fromNorm = ethers.getAddress(from)
				const toNorm = ethers.getAddress(to)
				const valueBig = BigInt(value)
				const validAfterBig = BigInt(validAfter ?? '0')
				const validBeforeBig = BigInt(validBefore ?? '0')
				const nowSec = BigInt(Math.floor(Date.now() / 1000))
				if (validBeforeBig <= nowSec) {
					return res.status(400).json({
						success: false,
						error: `Authorization expired (validBefore=${validBeforeBig} <= now=${nowSec})`,
					}).end()
				}
				if (validAfterBig > nowSec + 300n) {
					return res.status(400).json({
						success: false,
						error: `Authorization not yet valid (validAfter=${validAfterBig} > now=${nowSec})`,
					}).end()
				}

				const payment = buildUsdcPaymentRef({
					chain: 'base',
					token: USDC_BASE,
					payer: fromNorm,
					recipient: toNorm,
					amount6: valueBig,
					authorizationNonce: nonce,
					signature: signatureNorm,
				})
				if (suppliedPaymentRef && suppliedPaymentRef !== payment.paymentRef) {
					return res.status(400).json({ success: false, error: 'paymentRef does not match payment authorization' }).end()
				}
				const claim = await claimPaymentLedger({
					...payment,
					providerRef: `receiveUsdc3009:${fromNorm.slice(0, 10)}`,
				})
				if (!claim.claimed) {
					if (claim.status === 'succeeded') {
						return res.status(200).json({
							success: true,
							duplicate: true,
							paymentRef: payment.paymentRef,
							txHash: claim.sourceTxHash,
							hash: claim.sourceTxHash,
							USDC_tx: claim.sourceTxHash,
							usdcAmount6: valueBig.toString(),
						}).end()
					}
					return res.status(409).json({
						success: false,
						error: 'This payment is already being processed',
						paymentRef: payment.paymentRef,
					}).end()
				}
				claimedPaymentRef = payment.paymentRef
				ledgerLeaseToken = claim.leaseToken
				if (!ledgerLeaseToken) throw new Error('Payment ledger claim did not return a lease token')

				const provider = new ethers.JsonRpcProvider(BASE_RPC_URL)
				const eip712Read = new ethers.Contract(
					USDC_BASE,
					['function name() view returns (string)', 'function version() view returns (string)'],
					provider,
				)
				let domainName = 'USD Coin'
				let domainVersion = '2'
				try {
					const n = await eip712Read.name() as string
					if (typeof n === 'string' && n.trim()) domainName = n.trim()
				} catch { /* fallback */ }
				try {
					const v = await eip712Read.version() as string
					if (typeof v === 'string' && v.trim()) domainVersion = v.trim()
				} catch { /* fallback */ }
				const TRANSFER_WITH_AUTH_TYPES: Record<string, ethers.TypedDataField[]> = {
					TransferWithAuthorization: [
						{ name: 'from', type: 'address' },
						{ name: 'to', type: 'address' },
						{ name: 'value', type: 'uint256' },
						{ name: 'validAfter', type: 'uint256' },
						{ name: 'validBefore', type: 'uint256' },
						{ name: 'nonce', type: 'bytes32' },
					],
				}
				const message = {
					from: fromNorm,
					to: toNorm,
					value: valueBig,
					validAfter: validAfterBig,
					validBefore: validBeforeBig,
					nonce: nonce as `0x${string}`,
				}
				const domain = {
					name: domainName,
					version: domainVersion,
					chainId: MASTER_BASE_CHAIN_ID,
					verifyingContract: ethers.getAddress(USDC_BASE),
				}
				let recovered: string
				try {
					recovered = ethers.verifyTypedData(domain, TRANSFER_WITH_AUTH_TYPES, message, signatureNorm)
				} catch (sigErr: any) {
					logger(Colors.yellow(`[receiveUsdc3009] sig recover threw: ${sigErr?.message ?? sigErr}`))
					await updatePaymentLedger(payment.paymentRef, {
						status: 'failed',
						lastError: 'Signature recovery failed',
						leaseToken: ledgerLeaseToken,
					}).catch(() => {})
					return res.status(400).json({ success: false, error: 'Signature recovery failed (malformed sig)' }).end()
				}
				if (ethers.getAddress(recovered) !== fromNorm) {
					await updatePaymentLedger(payment.paymentRef, {
						status: 'failed',
						lastError: 'EIP-3009 signer mismatch',
						leaseToken: ledgerLeaseToken,
					}).catch(() => {})
					return res.status(400).json({
						success: false,
						error: `EIP-3009 signer mismatch (recovered=${recovered}, from=${fromNorm})`,
					}).end()
				}

				settleSc = shiftSettleBase()
				if (!settleSc) {
					await updatePaymentLedger(payment.paymentRef, {
						status: 'failed',
						lastError: 'Settle_BasePool busy',
						leaseToken: ledgerLeaseToken,
					}).catch(() => {})
					return res.status(503).json({
						success: false,
						error: 'Base settle pool busy; retry shortly',
					}).end()
				}
				const wallet = settleSc.walletBase.connect(provider)
				const usdc = new ethers.Contract(
					USDC_BASE,
					[
						'function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes signature)',
					],
					wallet,
				)

				let txHash: string | null = null
				let blockNumber: number | null = null
				try {
					const tx = await usdc.transferWithAuthorization(
						fromNorm,
						toNorm,
						valueBig,
						validAfterBig,
						validBeforeBig,
						nonce,
						signatureNorm,
					)
					txHash = tx.hash
					logger(Colors.cyan(
						`[receiveUsdc3009] submit tx=${txHash} from=${fromNorm.slice(0, 10)}… to=${toNorm.slice(0, 10)}… ` +
						`value6=${valueBig.toString()}`,
					))
					const rcpt = await tx.wait(1)
					blockNumber = rcpt?.blockNumber ?? null
					if (!rcpt || rcpt.status !== 1) {
						logger(Colors.red(`[receiveUsdc3009] tx reverted on-chain status=${rcpt?.status} hash=${txHash}`))
						await updatePaymentLedger(payment.paymentRef, {
							status: 'failed',
							lastError: `reverted tx=${txHash}`,
							sourceTxHash: txHash ?? undefined,
							leaseToken: ledgerLeaseToken,
						}).catch(() => {})
						return res.status(502).json({
							success: false,
							error: `USDC transferWithAuthorization reverted on-chain (tx=${txHash})`,
							txHash,
						}).end()
					}
					onChainConfirmed = true
					await confirmUsdcTransfer({
						chain: 'base',
						txHash: tx.hash,
						expectedToken: USDC_BASE,
						expectedFrom: fromNorm,
						expectedTo: toNorm,
						expectedAmount6: valueBig,
					})
				} catch (txErr: any) {
					const msg = txErr?.shortMessage ?? txErr?.message ?? String(txErr)
					logger(Colors.red(`[receiveUsdc3009] submit tx failed: ${msg}`))
					if (!onChainConfirmed) {
						await updatePaymentLedger(payment.paymentRef, {
							status: 'failed',
							lastError: msg,
							sourceTxHash: txHash ?? undefined,
							leaseToken: ledgerLeaseToken,
						}).catch(() => {})
					}
					return res.status(502).json({
						success: false,
						error: `USDC transferWithAuthorization failed: ${msg}`,
					}).end()
				}

				await updatePaymentLedger(payment.paymentRef, {
					status: 'succeeded',
					sourceTxHash: txHash,
					leaseToken: ledgerLeaseToken,
				})
				logger(Colors.green(
					`[receiveUsdc3009] OK from=${fromNorm} to=${toNorm} tx=${txHash} usdc6=${valueBig.toString()} block=${blockNumber}`,
				))
				return res.status(200).json({
					success: true,
					paymentRef: payment.paymentRef,
					txHash,
					hash: txHash,
					USDC_tx: txHash,
					usdcAmount6: valueBig.toString(),
					from: fromNorm,
					to: toNorm,
					blockNumber,
				}).end()
			} catch (err: any) {
				logger(Colors.red(`[receiveUsdc3009] master error: ${err?.message ?? err}`))
				if (canMarkPaymentLedgerFailed({ claimedPaymentRef, ledgerLeaseToken, onChainConfirmed })) {
					await updatePaymentLedger(claimedPaymentRef!, {
						status: 'failed',
						lastError: err?.message ?? String(err),
						leaseToken: ledgerLeaseToken!,
					}).catch(() => {})
				}
				if (!res.headersSent) {
					res.status(500).json({ success: false, error: err?.message ?? String(err) }).end()
				}
			} finally {
				if (settleSc) {
					unshiftSettleBase(settleSc)
					settleSc = undefined
				}
			}
		})

		/**
		 * Merchant kit Stripe — Master 单进程持有会话 map（Cluster 预检后 postLocalhost 至此处）。
		 * body: `{ walletAddress, packageType }`
		 */
		router.post('/merchantKitStripe/createSession', async (req, res) => {
			const { walletAddress, packageType } = req.body ?? {}
			if (!walletAddress || typeof packageType !== 'string') {
				return res.status(400).json({ error: 'walletAddress and packageType required' }).end()
			}
			if (!ethers.isAddress(walletAddress)) {
				return res.status(400).json({ error: 'Invalid walletAddress' }).end()
			}
			const out = await createMerchantKitCheckoutSession(walletAddress, packageType)
			if ('error' in out) {
				logger(Colors.red('[merchantKitStripe] createSession HTTP 400 (master)'), walletAddress, out.error)
				return res.status(400).json({ error: out.error }).end()
			}
			return res.status(200).json({ url: out.url, sessionId: out.sessionId }).end()
		})

		router.post('/merchantKitStripe/poll', async (req, res) => {
			const { sessionId, userClosedCheckout } = req.body ?? {}
			if (!sessionId || typeof sessionId !== 'string') {
				return res.status(400).json({ error: 'sessionId required' }).end()
			}
			const closed = Boolean(userClosedCheckout)
			await refreshMerchantKitSessionFromStripe(sessionId, {
				treatOpenUnpaidAsAbandoned: closed,
			})
			const st = getMerchantKitSessionStatus(sessionId)
			if (!st) {
				logger(Colors.yellow('[merchantKitStripe] poll 404 unknown session (master)'), sessionId)
				return res.status(404).json({ error: 'Unknown session' }).end()
			}
			const pollVerbose =
				closed ||
				process.env.MERCHANT_KIT_STRIPE_DEBUG === '1' ||
				process.env.MERCHANT_KIT_STRIPE_DEBUG === 'true'
			if (pollVerbose) {
				logger(
					Colors.cyan('[merchantKitStripe] poll → (master)'),
					inspect(
						{
							sessionId,
							userClosedCheckout: closed,
							status: st.status,
							packageType: st.packageType,
							lastEvent: st.lastEvent,
						},
						false,
						2,
						true
					)
				)
			}
			return res.status(200).json({
				status: st.status,
				packageType: st.packageType,
				eoaAddress: st.eoaAddress,
				lastEvent: st.lastEvent,
				chainFulfillment: st.chainFulfillment ?? null,
			}).end()
		})

		/**
		 * SaaS Fuel Pack Stripe — Master 单进程持有会话 map（Cluster 预检后 postLocalhost）。
		 * body: `{ walletAddress, packId }`
		 */
		router.post('/fuelPackStripe/createSession', async (req, res) => {
			const { walletAddress, packId } = req.body ?? {}
			if (!walletAddress || typeof packId !== 'string') {
				return res.status(400).json({ error: 'walletAddress and packId required' }).end()
			}
			if (!ethers.isAddress(walletAddress)) {
				return res.status(400).json({ error: 'Invalid walletAddress' }).end()
			}
			const out = await createFuelPackCheckoutSession(walletAddress, packId)
			if ('error' in out) {
				logger(Colors.red('[fuelPackStripe] createSession HTTP 400 (master)'), walletAddress, out.error)
				return res.status(400).json({ error: out.error }).end()
			}
			return res.status(200).json({ url: out.url, sessionId: out.sessionId }).end()
		})

		router.post('/fuelPackStripe/poll', async (req, res) => {
			const { sessionId, userClosedCheckout } = req.body ?? {}
			if (!sessionId || typeof sessionId !== 'string') {
				return res.status(400).json({ error: 'sessionId required' }).end()
			}
			const closed = Boolean(userClosedCheckout)
			await refreshFuelPackSessionFromStripe(sessionId, {
				treatOpenUnpaidAsAbandoned: closed,
			})
			const st = getFuelPackSessionStatus(sessionId)
			if (!st) {
				logger(Colors.yellow('[fuelPackStripe] poll 404 unknown session (master)'), sessionId)
				return res.status(404).json({ error: 'Unknown session' }).end()
			}
			const pollVerbose =
				closed ||
				process.env.FUEL_PACK_STRIPE_DEBUG === '1' ||
				process.env.FUEL_PACK_STRIPE_DEBUG === 'true'
			if (pollVerbose) {
				logger(
					Colors.cyan('[fuelPackStripe] poll → (master)'),
					inspect(
						{
							sessionId,
							userClosedCheckout: closed,
							status: st.status,
							packId: st.packId,
							lastEvent: st.lastEvent,
						},
						false,
						2,
						true
					)
				)
			}
			return res.status(200).json({
				status: st.status,
				packId: st.packId,
				eoaAddress: st.eoaAddress,
				lastEvent: st.lastEvent,
				chainFulfillment: st.chainFulfillment ?? null,
			}).end()
		})

		/**
		 * Stripe Crypto Onramp → Stripe 把 Base 原生 USDC 直转用户 EOA。
		 * Master 创建 Onramp session + 读状态；不占用 Settle_BasePool，不发 USDC.transfer。
		 * body: `{ walletAddress, amountUsdc6 }`（6 位定点，最低 1 USDC）
		 */
		router.post('/eoaUsdcStripe/createSession', async (req, res) => {
			const { walletAddress, amountUsdc6 } = req.body ?? {}
			if (!walletAddress) {
				return res.status(400).json({ error: 'walletAddress required' }).end()
			}
			if (!ethers.isAddress(walletAddress)) {
				return res.status(400).json({ error: 'Invalid walletAddress' }).end()
			}
			const out = await createEoaUsdcStripeCheckoutSession(walletAddress, amountUsdc6)
			if ('error' in out) {
				logger(Colors.red('[eoaUsdcStripe] createSession HTTP 400 (master)'), walletAddress, out.error)
				return res.status(400).json({ error: out.error }).end()
			}
			return res.status(200).json({ url: out.url, sessionId: out.sessionId }).end()
		})

		router.post('/eoaUsdcStripe/poll', async (req, res) => {
			const { sessionId, userClosedCheckout } = req.body ?? {}
			if (!sessionId || typeof sessionId !== 'string') {
				return res.status(400).json({ error: 'sessionId required' }).end()
			}
			const closed = Boolean(userClosedCheckout)
			await refreshEoaUsdcStripeSessionFromStripe(sessionId, {
				treatOpenUnpaidAsAbandoned: closed,
			})
			const st = getEoaUsdcStripeSessionStatus(sessionId)
			if (!st) {
				logger(Colors.yellow('[eoaUsdcStripe] poll 404 unknown session (master)'), sessionId)
				return res.status(404).json({ error: 'Unknown session' }).end()
			}
			return res.status(200).json({
				status: st.status,
				walletAddress: st.walletAddress,
				amountUsdc6: st.amountUsdc6,
				lastEvent: st.lastEvent,
				chainFulfillment: st.chainFulfillment ?? null,
			}).end()
		})

}

const initialize = async (reactBuildFolder: string, PORT: number) => {
	console.log('🔧 Initialize called with PORT:', PORT, 'reactBuildFolder:', reactBuildFolder)
	oracleBackoud()

	const defaultPath = join(__dirname, 'workers')
	console.log('📁 defaultPath:', defaultPath)

	const userDataPath = reactBuildFolder
	const updatedPath = join(userDataPath, 'workers')
	console.log('📁 updatedPath:', updatedPath)

	let staticFolder = fs.existsSync(updatedPath) ? updatedPath : defaultPath
	logger(`staticFolder = ${staticFolder}`)
	console.log('📁 staticFolder:', staticFolder)
	const isProd = process.env.NODE_ENV === "production";

	const app = express()
	app.set("trust proxy", true)

	const handleStripeBeamioWebhookPost = async (req: Request, res: Response, routeTag: string) => {
		const ip = getClientIp(req)
		const ua = String(req.headers['user-agent'] ?? '').slice(0, 80)
		logger(Colors.cyan(`[${routeTag}] POST (master)`), `ip=${ip || '(none)'}`, `ua=${ua || '(none)'}`)
		const result = await handleStripeBeamioWebhook(req.body as Buffer, req.headers['stripe-signature'])
		if (result.ok) {
			logger(Colors.green(`[${routeTag}] response 200 received=true`))
			return res.status(200).json({ received: true }).end()
		}
		logger(Colors.red(`[${routeTag}] response 400`), result.error)
		return res.status(400).send(`Webhook Error: ${result.error}`).end()
	}

	/** 唯一现役 Stripe webhook。旧 path 兼容转发到同一 handler。 */
	app.post(
		'/api/stripeBeamioHook',
		express.raw({ type: 'application/json' }),
		(req, res) => void handleStripeBeamioWebhookPost(req, res, 'stripeBeamioHook')
	)
	app.post(
		'/api/merchant-kit-stripe-webhook',
		express.raw({ type: 'application/json' }),
		(req, res) => void handleStripeBeamioWebhookPost(req, res, 'merchant-kit-stripe-webhook')
	)
	app.post(
		'/api/eoa-usdc-stripe-webhook',
		express.raw({ type: 'application/json' }),
		(req, res) => void handleStripeBeamioWebhookPost(req, res, 'eoa-usdc-stripe-webhook')
	)

	if (!isProd) {
			app.use((req, res, next) => {
				res.setHeader('Access-Control-Allow-Origin', '*'); // 或你的白名单 Origin
				res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
				res.setHeader(
					'Access-Control-Allow-Headers',
					// 允许二跳自定义头；顺手加 Access-Control-Expose-Headers 兜底某些客户端误发到预检
					'Content-Type, Authorization, X-Requested-With, X-PAYMENT, Access-Control-Expose-Headers'
				);
				// 暴露自定义响应头，便于浏览器读取
				res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, X-PAYMENT-RESPONSE');
				if (req.method === 'OPTIONS') return res.sendStatus(204);
				next();
			});
	} else {
		app.use((req, _res, next) => {
			if (!req.get('x-forwarded-proto')) {
				req.headers['x-forwarded-proto'] = 'https';
			}
			next();
		});
	}


	// app.use ( express.static ( staticFolder ))
	app.use ( express.json({ limit: '5mb' }) )

	const cors = require('cors')
	

	if (!isProd) {
	// 本地开发才由 Node 处理 CORS（例如直连 http://localhost:4088）
		app.use(/.*/, cors({
			origin: ['http://localhost:4088'],
			methods: ['GET','POST','OPTIONS'],
			allowedHeaders: [
				'Content-Type',
				'Authorization',
				'X-Requested-With',
				'X-PAYMENT',
				'Access-Control-Expose-Headers',
			],
			exposedHeaders: ['X-PAYMENT-RESPONSE'],
			credentials: false,
			optionsSuccessStatus: 204,
			maxAge: 600,
		}));
	}


	const router = express.Router ()

	app.use( '/api', router )
	routing(router)
	app.use((err: any, req: Request, res: Response, next: any) => {
		// Guard noisy body-parser JSON syntax errors (e.g. multipart/form-data sent as application/json).
		if (err?.type === 'entity.parse.failed' && err instanceof SyntaxError) {
			const ct = String(req.headers['content-type'] ?? '')
			logger(Colors.yellow(`[json-parse] ${req.method} ${req.originalUrl} invalid JSON body; content-type=${ct || '(none)'}`))
			if (!res.headersSent) {
				return res.status(400).json({ success: false, error: 'Invalid JSON body' }).end()
			}
			return
		}
		next(err)
	})

	router.post('/merchantCardStripe/createAccountLink', async (req, res) => {
		return res.status(410).json({
			error: 'Express Account Link is deprecated. Use Stripe OAuth Connect.',
		}).end()
	})

	router.post('/merchantCardStripe/oauth/start', async (req, res) => {
		try {
			const { cardAddress, merchantEoa, deadline, nonce } = req.body ?? {}
			return res.json(await createMerchantCardStripeOAuthUrl({
				cardAddress,
				merchantEoa,
				deadline,
				nonce,
			})).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] oauth/start failed'), e?.message ?? e)
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/oauth/callback', async (req, res) => {
		try {
			const { state, code } = req.body ?? {}
			const result = await completeMerchantCardStripeOAuth({ state, code })
			return res.json(result).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] oauth/callback failed'), e?.message ?? e)
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/status', async (req, res) => {
		const rid = normalizeStatusRid(req.headers['x-beamio-status-rid'])
		const startedAt = Date.now()
		statusLog(rid, 'begin')
		try {
			const cardAddress = req.body?.cardAddress
			if (typeof cardAddress !== 'string') {
				statusRouteEndLog(rid, startedAt, 400, 'error')
				return res.status(400).json({ error: 'cardAddress required' }).end()
			}
			const status = await getMerchantCardStripeStatus(cardAddress, rid)
			statusRouteEndLog(rid, startedAt, 200)
			return res.json(status).end()
		} catch (e: any) {
			statusRouteEndLog(rid, startedAt, 400, statusErrorKind(e))
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/disconnect', async (req, res) => {
		try {
			// Cluster has already verified the signed card-owner authorization.
			// Master only claims the nonce and clears the local association.
			return res.json(await disconnectMerchantCardStripeAccountForOwner(req.body)).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] disconnect failed'), e?.message ?? e)
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/topupEnabled', async (req, res) => {
		try {
			// Cluster has already verified the signed card-owner authorization.
			// Master only claims the nonce and persists the availability flag.
			return res.json(await setMerchantCardStripeTopupEnabledForOwner(req.body)).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] topupEnabled failed'), e?.message ?? e)
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/createCheckout', async (req, res) => {
		try {
			const body = req.body ?? {}
			if (!['topup', 'membership', 'gift', 'charge'].includes(body.kind)) throw new Error('kind must be topup, membership, gift, or charge')
			const result = await createMerchantCardStripeCheckoutSession(body)
			if ('success' in result && !result.success) return res.status(result.statusCode).json(result).end()
			return res.json(result).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] createCheckout failed'), e?.message ?? e)
			return res.status(e?.statusCode ?? 400).json({ error: e?.message ?? String(e), ...(e?.errorCode ? { errorCode: e.errorCode } : {}) }).end()
		}
	})

	router.post('/merchantCardStripe/createPaymentIntent', async (req, res) => {
		try {
			const body = req.body ?? {}
			if (!['topup', 'membership', 'gift', 'charge'].includes(body.kind)) throw new Error('kind must be topup, membership, gift, or charge')
			const result = await createMerchantCardStripePaymentIntent(body)
			if ('success' in result && !result.success) return res.status(result.statusCode).json(result).end()
			return res.json(result).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] createPaymentIntent failed'), e?.message ?? e)
			return res.status(e?.statusCode ?? 400).json({ error: e?.message ?? String(e), ...(e?.errorCode ? { errorCode: e.errorCode } : {}) }).end()
		}
	})

	router.post('/merchantCardStripe/createTerminalPaymentIntent', async (req, res) => {
		try {
			const body = req.body ?? {}
			if (!['topup', 'membership', 'charge'].includes(body.kind)) throw new Error('kind must be topup, membership, or charge')
			const result = await createMerchantCardStripeTerminalPaymentIntent(body)
			if ('success' in result && !result.success) return res.status(result.statusCode).json(result).end()
			return res.json(result).end()
		} catch (e: any) {
			logger(Colors.red('[merchantCardStripe] createTerminalPaymentIntent failed'), e?.message ?? e)
			return res.status(e?.statusCode ?? 400).json({ error: e?.message ?? String(e), ...(e?.errorCode ? { errorCode: e.errorCode } : {}) }).end()
		}
	})

	router.post('/merchantCardStripe/connectionToken', async (req, res) => {
		try {
			if (typeof req.body?.cardAddress !== 'string') return res.status(400).json({ error: 'cardAddress required' }).end()
			return res.json(await createMerchantCardStripeTerminalConnectionToken({
				cardAddress: req.body.cardAddress,
				...(req.body.kind === 'charge' ? { charge: req.body } : {}),
			})).end()
		} catch (e: any) {
			if (req.body?.kind === 'charge') {
				const code = ['POS_LOCATION_UNVERIFIED', 'POS_PAYMENT_CONFLICT'].includes(e?.errorCode) ? e.errorCode : 'POS_PAYMENT_UNRESOLVED'
				return res.status(409).json({ errorCode: code }).end()
			}
			logger(Colors.red('[merchantCardStripe] connectionToken failed'), e?.message ?? e)
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/poll', async (req, res) => {
		try {
			if (typeof req.body?.sessionId !== 'string') return res.status(400).json({ error: 'sessionId required' }).end()
			return res.json(await pollMerchantCardStripeSession(req.body.sessionId)).end()
		} catch (e: any) {
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	router.post('/merchantCardStripe/cancel', async (req, res) => {
		try {
			if (typeof req.body?.sessionId !== 'string') return res.status(400).json({ error: 'sessionId required' }).end()
			return res.json(await cancelMerchantCardStripeSession(req.body.sessionId)).end()
		} catch (e: any) {
			return res.status(400).json({ error: e?.message ?? String(e) }).end()
		}
	})

	logger('Router stack:', router.stack.map(r => r.route?.path))


	logger(`🧭 public router after serverRoute(router)`)

		app.get('/_debug', (req, res) => {
			res.json({
				protocol: req.protocol,
				secure: req.secure,
				host: req.get('host'),
				xfp: req.get('x-forwarded-proto'),
			});
		});

	app.once ( 'error', ( err: any ) => {
		logger (err)
		logger (`Local server on ERROR, try restart!`)
		return 
	})

	app.all ('/', (req: any, res: any) => {
		return res.status(404).end ()
	})

	console.log('🚀 Starting express.listen on port:', PORT)
	const server = app.listen( PORT, () => {
		console.log('✅ Server started successfully!')
		console.table([
			{ 'x402 Server': `http://localhost:${PORT}`, 'Serving files from': staticFolder }
		])
		startNfcLinkAppAutoCancelSweeper()
		startLatestCardsPrewarmTimer()
		startGbDepinAirdropCron()
		void warmDynamicApiExcludedUserCardsFromDb().catch((e: unknown) => {
			const msg = e instanceof Error ? e.message : String(e)
			logger(Colors.red('[initialize] warmDynamicApiExcludedUserCardsFromDb error:'), msg)
		})
		void Promise.all([ensureAccountRegistryBeamioAdmins(), ensureAddressPgpBeamioAdmins()]).catch((e: unknown) => {
			const msg = e instanceof Error ? e.message : String(e)
			logger(Colors.red('[initialize] ensure*BeamioAdmins error:'), msg)
		})
	})

	server.on('error', (err: any) => {
		console.error('❌ Server error:', err)
	})

	return server
}

const startMaster = async () => {
	initialize('', masterServerPort)
}

export default startMaster
