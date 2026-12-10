type IMasterSetup = {
	OPENAI_API_KEY?: string
	CoinMarketCapAPIKey: string
	BeamioOfficial: string
	settle_admin: string
	settle_u1: string
	base_endpoint: string
	base: {
		CDP_API_KEY_ID: string
		CDP_API_KEY_SECRET: string
	}
	settle_contractAdmin: string[]
	beamio_Admins: string[]

	event_endpoint: string
	testPri: string
	coinbase: {
		"CDP_API_KEY_ID": string
		"CDP_API_KEY_SECRET":string
		secret: string
	}
	beamio_nfc?: {
		key0Hex?: string
		key2Hex: string
		cardsDbPath?: string
		debugSun?: boolean
	}
	storagePATH: string

	/**
	 * Durable Kubo pin peers for Beamio fragment payloads (ipfs.conet.network local store + remote pin).
	 * Peers must only accept traffic from the IPFS host (IP allowlist + shared token).
	 */
	kuboPin?: {
		token?: string
		peers?: Array<{ url: string }>
		timeoutMs?: number
	}

	/**
	 * 现役 Stripe 账号 API secret（`~/.master.json`）。Merchant Kit + Consumer Onramp **一律**用此字段。
	 * 也可用环境变量 `STRIPE_SECRET_KEY` 覆盖。见 `beamio-stripe-account-webhook.mdc`。
	 */
	StripeBeamio?: string
	/**
	 * Stripe Connect OAuth Client ID (`ca_…`) for merchant account authorization.
	 * This API-host field is consumed by `getStripeConnectClientId`.
	 */
	StripeOAuthClient?: string
	/**
	 * Dedicated EOA private key for merchant-card Stripe fulfillment.
	 * When omitted, the Stripe fulfillment signer is resolved from initManager[
	 * StripeCardFulfillmentAdminIndex ?? 0]. This key is separate from
	 * settle_contractAdmin[0] and is used only for ExecuteForAdmin signatures
	 * and merchant-card admin binding.
	 */
	StripeCardFulfillmentAdmin?: string
	/** Optional initManager index used as the Stripe fulfillment signer. */
	StripeCardFulfillmentAdminIndex?: number
	/** Legacy/shared admin key array; Stripe fulfillment may use one entry. */
	initManager?: string[]
	/**
	 * @deprecated 旧 Merchant Kit 账号 key。新代码禁止读取；须迁到 `StripeBeamio`。
	 */
	stripe_SecretKey?: string
	/**
	 * 现役 Stripe webhook signing secret（`whsec_`）。
	 * Dashboard 唯一 URL：`https://beamio.app/api/stripeBeamioHook`。
	 * 也可用环境变量 `STRIPE_WEBHOOK_SECRET_MERCHANT_KIT` 覆盖。
	 */
	STRIPE_WEBHOOK_SECRET_MERCHANT_KIT?: string
	/**
	 * @deprecated 旧 Onramp 独立 webhook secret。新代码禁止读取；验签只用 `STRIPE_WEBHOOK_SECRET_MERCHANT_KIT`。
	 */
	STRIPE_WEBHOOK_SECRET_EOA_USDC?: string
	/** ValidatorDepositRedeem 本地 listener/executor 配置；私钥文件只用于 deposit，不复用 settle/admin 私钥。 */
	validatorDeposit?: {
		nodeIp?: string
		privateKeyFile?: string
		newCoNETDir?: string
		stateFile?: string
		dryRun?: boolean
		rpcUrl?: string
	}
	/**
	 * Genesis Node Seat / ValidatorDepositRedeem redeem-admin 私钥（EOA =
	 * `CONET_VALIDATOR_DEPOSIT_REDEEM_ADMIN`）。API 主机优先用此字段签 createRedeemFor / claimRedeemFor。
	 */
	GenesisNode?: string
	/**
	 * APNs Auth Key (.p8) for offline-chat badge pushes. Prefer env APNS_* —
	 * never commit .p8. `apns_p8_path` = absolute path on API host, or `apns_p8` = PEM.
	 */
	apns_key_id?: string
	apns_team_id?: string
	apns_bundle_id?: string
	apns_p8?: string
	apns_p8_path?: string
	apns_production?: boolean
	/**
	 * FCM HTTP v1 (Android). Prefer env FCM_* — never commit service-account private keys.
	 * `fcm_service_account_path` = absolute JSON path, or `fcm_service_account_json` = full JSON string.
	 */
	fcm_project_id?: string
	fcm_service_account_json?: string
	fcm_service_account_path?: string
	/** Shared secret for CoNET-SI → POST /api/notifyOfflineChat (also env SI_OFFLINE_PUSH_SECRET). */
	si_offline_push_secret?: string
}

/**
 *      address from,
		uint256 usdcAmount,
		uint256 validAfter,
		uint256 validBefore,
		bytes32 nonce,
		uint8 v,
		bytes32 r,
		bytes32 s
 */

type IEIP3009depositWithUSDCAuthorization = {
	address: string
	usdcAmount: string
	validAfter: number
	validBefore: number
	nonce: string
	v: number
	r: string
	s: string
}

type airDrop = {
	wallet: string
	settle: string
}


type reflashData = {
	hash: string
	wallet: string
	SETTLE: string
	USDC: string
	timestmp: string
}

type ISettleEvent = {
	from: string
	amount: string
	SETTLTAmount:string
	txHash: string
}

// ============================================
// EIP-712 typedData
// ============================================
type EIP712 = {
	types: string
	primaryType: string
	domain: {
		chainId: number
		name: string
		verifyingContract: string
		version: string
	}
	message: {
		from: string
		to:string
		value: string
		validAfter: number
		validBefore: number
		nonce: string
	}
}

type x402SettleResponse = {
	network: string
	payer: string
	success: boolean
	transaction: string
}

type x402Response = {
	timestamp: string
	network: string
	payer: string
	success: boolean
	USDC_tx?: string
	SETTLE_tx?: string
}

type payload = {
	
		signature: string
		authorization: {
			from: string
			to: string
			value: string
			validAfter: string
			validBefore: string
			nonce: string
		}

	
}

type x402paymentHeader = {
	x402Version: number
	scheme: 'exact',
	network: string
	payload: payload
}


type facilitatorsPoolType = {
	from: string
	value: string
	validAfter: string
	validBefore: string
	nonce: string
	signature: string
	res: any
	isSettle: boolean
}

type facilitatorsPayLinkPoolType = {
	from: string
	to: string
	value: string
	validAfter: string
	validBefore: string
	nonce: string
	signature: string
	res: any
	linkHash?: string
	note?: string
	newHash: boolean
}


type body402 = {
	EIP712: EIP712
	sig: string
}

type SignatureComponents = {
	v: number
	r: string
	s: string
	recoveredAddress: string
	isValid: boolean
}

interface nodeInfo {
	region: string
	ip_addr: string
	armoredPublicKey: string
	nftNumber: number
	domain: string
	lastEposh?: number
    owner?: string
}


interface beamioAccount {
	accountName: string
	image: string
	darkTheme: boolean
	isUSDCFaucet: boolean
	isETHFaucet: boolean
	initialLoading: boolean
	firstName: string
	lastName: string
	pgpKeyID?: string
	pgpKey?: string
	address: string
	createdAt?: BigInt
}


type IAccountRecover = {
	hash: string
	encrypto: string
}
type IAddUserPool = {
	wallet: string
	account: beamioAccount
	recover?: IAccountRecover[]
	followBeamioOfficial?: boolean
	/** When true, skip ensureAAForEOA after setAccountByAdmin (e.g. tagging an AA address). */
	skipEnsureAa?: boolean
}

type ICurrency = 'CAD'|'USD'|'JPY'|'CNY'|'USDC'|'HKD'|'EUR'|'SGD'|'TWD'

type IAddUserPool = {
	wallet: string
	account: beamioAccount
	recover?: IAccountRecover[]
	followBeamioOfficial?: boolean
	/** When true, skip ensureAAForEOA after setAccountByAdmin (e.g. tagging an AA address). */
	skipEnsureAa?: boolean
}


type paymentCard = {
	amount: number
	currency: ICurrency
	title: string
	timeStamp: number
	usdcAmount: number
	cashcodeUrl: string
}

type searchResult = {
	address: string
	created_at: number
	first_name: string
	image: string
	last_name: string
	username: string
	follow_count: string
	follower_count: string
}



type ChatMessage = {
	id: string
	from: "me" | "them"
	text: string
	createdAt: number
	status?: "sending" | "sent" | "failed"
	paymentCard?: paymentCard
}


type chatData = {
	address: string
	messages: ChatMessage[]
	beamio: searchResult
	chatData: {
		privateArmored: string;
		publicArmored: string;
		routersArmoreds: string;
		online: boolean;
		routePgpKeyID: string;
	}
	pin: boolean
	hide: boolean
	unreadCount: number
	tag: 'red'|'green'|'blue'|'grey'
	muted: boolean
	lastReadTs?: number
}
type searchKeyPGP = {
	userPgpKeyID: string
	userPublicKeyArmored: string
	routePgpKeyID: string
	routePublicKeyArmored: string
	routeOnline: boolean
}