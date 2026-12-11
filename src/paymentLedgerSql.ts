import type { QueryResultRow } from 'pg'

/** Runtime DDL kept byte-for-byte aligned with the original payment ledger. */
export const PAYMENT_LEDGER_BASE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS beamio_payment_ledger (
	payment_ref TEXT PRIMARY KEY,
	provider_ref TEXT,
	request_hash TEXT,
	chain TEXT,
	token_address TEXT,
	payer TEXT,
	recipient TEXT,
	amount6 NUMERIC(48,0),
	authorization_nonce TEXT,
	signature_hash TEXT,
	source_tx_hash TEXT,
	fulfillment_tx_hash TEXT,
	status TEXT NOT NULL DEFAULT 'claimed'
		CHECK (status IN ('claimed', 'processing', 'succeeded', 'failed')),
	lease_until TIMESTAMPTZ,
	last_error TEXT,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`

export const PAYMENT_LEDGER_PROVIDER_INDEX_SQL =
	'CREATE UNIQUE INDEX IF NOT EXISTS idx_beamio_payment_ledger_provider_ref ON beamio_payment_ledger(provider_ref) WHERE provider_ref IS NOT NULL'
export const PAYMENT_LEDGER_SOURCE_TX_INDEX_SQL =
	'CREATE UNIQUE INDEX IF NOT EXISTS idx_beamio_payment_ledger_source_tx ON beamio_payment_ledger(source_tx_hash) WHERE source_tx_hash IS NOT NULL'

export const PAYMENT_LEDGER_CLAIM_INSERT_SQL = `INSERT INTO beamio_payment_ledger (
				payment_ref, provider_ref, request_hash, chain, token_address, payer,
				recipient, amount6, authorization_nonce, signature_hash, status, lease_until, lease_token
			) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'processing',NOW() + ($11 * INTERVAL '1 second'),$12)
			ON CONFLICT (payment_ref) DO NOTHING
			RETURNING status, source_tx_hash, fulfillment_tx_hash, last_error`

export const PAYMENT_LEDGER_CLAIM_SELECT_SQL = `SELECT status, source_tx_hash, fulfillment_tx_hash, last_error, lease_until,
				 operation_id, broadcast_tx_hash, broadcast_tx_nonce, lockmint_retry_count, stage_meta
			 FROM beamio_payment_ledger WHERE payment_ref = $1 FOR UPDATE`

export const PAYMENT_LEDGER_CLAIM_RENEW_SQL = `UPDATE beamio_payment_ledger
				 SET status=CASE WHEN status='broadcasted' THEN 'broadcasted' ELSE 'processing' END,
				     lease_until=NOW() + ($2 * INTERVAL '1 second'),
			     lease_token=$3, last_error=NULL, updated_at=NOW()
				 WHERE payment_ref=$1
				 RETURNING status, source_tx_hash, fulfillment_tx_hash, last_error,
				 operation_id, broadcast_tx_hash, broadcast_tx_nonce, lockmint_retry_count, stage_meta`

export const PAYMENT_LEDGER_LEASE_HEARTBEAT_SQL = `UPDATE beamio_payment_ledger SET lease_until=NOW() + INTERVAL '15 minutes', updated_at=NOW() WHERE payment_ref=$1 AND lease_token=$2 AND status IN ('processing','broadcasted')`
export const PAYMENT_LEDGER_BROADCASTED_SQL = `UPDATE beamio_payment_ledger SET status='broadcasted', operation_id=$2,
			 broadcast_tx_hash=$3, broadcast_tx_nonce=$4,
			 stage_meta=COALESCE(stage_meta, '{}'::jsonb) || $5::jsonb,
			 source_tx_hash=$3, last_error=NULL, updated_at=NOW()
			 WHERE payment_ref=$1 AND status IN ('processing','broadcasted') AND lease_token=$6`
export const PAYMENT_LEDGER_RESERVE_RETRY_SQL = `UPDATE beamio_payment_ledger SET lockmint_retry_count=1,
			 stage_meta=COALESCE(stage_meta, '{}'::jsonb) || jsonb_build_object('lockMintRetry', $2::jsonb),
			 updated_at=NOW() WHERE payment_ref=$1 AND COALESCE(lockmint_retry_count, 0)=0 AND status='broadcasted' AND lease_token=$3 RETURNING payment_ref`
export const PAYMENT_LEDGER_UPDATE_STAGE_SQL = `UPDATE beamio_payment_ledger SET stage_meta=COALESCE(stage_meta, '{}'::jsonb) || $2::jsonb,
			 updated_at=NOW() WHERE payment_ref=$1 AND status IN ('processing','broadcasted') AND lease_token=$3`
export const PAYMENT_LEDGER_RELEASE_LEASE_SQL = `UPDATE beamio_payment_ledger SET status='claimed', lease_until=NULL, lease_token=NULL, updated_at=NOW()
			 WHERE payment_ref=$1 AND status='processing' AND broadcast_tx_hash IS NULL AND lease_token=$2`
export const PAYMENT_LEDGER_COMPLETE_SQL = `UPDATE beamio_payment_ledger SET status=CASE WHEN status='broadcasted' AND $2='failed' THEN status ELSE $2 END,
			 source_tx_hash=COALESCE($3, source_tx_hash),
			 fulfillment_tx_hash=COALESCE($4, fulfillment_tx_hash), last_error=$5,
			 lease_until=NULL, lease_token=NULL, updated_at=NOW() WHERE payment_ref=$1 AND status IN ('processing','broadcasted') AND lease_token=$6`

export const PAYMENT_LEDGER_EXPECTED_COLUMNS = [
	'operation_id', 'broadcast_tx_hash', 'broadcast_tx_nonce', 'lockmint_retry_count', 'stage_meta', 'lease_token',
] as const
export const PAYMENT_LEDGER_EXPECTED_STATUSES = ['claimed', 'processing', 'broadcasted', 'succeeded', 'failed'] as const

export const MERCHANT_CARD_STRIPE_SESSION_UPDATE_SQL = `UPDATE beamio_stripe_card_sessions SET
	status = COALESCE($2, status),
	fulfillment_status = COALESCE($3, fulfillment_status),
	tx_hash = COALESCE($4, tx_hash),
	payment_intent_id = COALESCE($5, payment_intent_id),
	last_error = $6,
	fulfillment_started_at = CASE WHEN $3 IN ('fulfillment_failed', 'payment_pending') THEN NULL ELSE fulfillment_started_at END,
	updated_at = NOW()
	 WHERE (session_id = $1 OR payment_intent_id = $1)
	   AND (NOT (COALESCE($3, '') = 'fulfillment_failed' OR COALESCE($2, '') = 'failed') OR fulfillment_status <> 'fulfillment_succeeded')
	   AND ($7::timestamptz IS NULL OR (fulfillment_status = 'fulfillment_processing' AND fulfillment_started_at = $7::timestamptz))`

export const MERCHANT_CARD_STRIPE_SESSION_CLAIM_SQL = `UPDATE beamio_stripe_card_sessions
	    SET fulfillment_started_at = NOW(),
	        fulfillment_status = 'fulfillment_processing',
	        updated_at = NOW()
	  WHERE (session_id = $1 OR payment_intent_id = $1)
	    AND fulfillment_status <> 'fulfillment_succeeded'
	    AND (fulfillment_status <> 'fulfillment_processing' OR fulfillment_started_at IS NULL OR fulfillment_started_at < NOW() - INTERVAL '30 minutes')
	  RETURNING fulfillment_started_at::text AS fulfillment_started_at`

export const MERCHANT_CARD_STRIPE_SESSION_STATUS_SQL = `SELECT status, fulfillment_status, tx_hash, last_error
	FROM beamio_stripe_card_sessions
	WHERE session_id = $1 OR payment_intent_id = $1`

export type PaymentLedgerSchemaQuery = (sql: string) => Promise<{ rows: QueryResultRow[] }>
export type PaymentLedgerSchemaCheck = { ok: boolean; missingColumns: string[]; statusConstraintValid: boolean }

/** Shares an in-flight schema check and caches success only. */
export function createSuccessfulAsyncCheckCache(): (check: () => Promise<void>) => Promise<void> {
	let ready = false
	let pending: Promise<void> | undefined
	return async check => {
		if (ready) return
		if (!pending) pending = check().then(() => { ready = true }).finally(() => { pending = undefined })
		await pending
	}
}

/** This preflight is intentionally read-only: both statements are SELECTs. */
export async function checkPaymentLedgerSchema(query: PaymentLedgerSchemaQuery): Promise<PaymentLedgerSchemaCheck> {
	const [columnResult, constraintResult] = await Promise.all([
		query("SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='beamio_payment_ledger'"),
		query("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid=to_regclass('beamio_payment_ledger') AND conname='beamio_payment_ledger_status_check'"),
	])
	const present = new Set(columnResult.rows.map(row => String(row.column_name)))
	const missingColumns = PAYMENT_LEDGER_EXPECTED_COLUMNS.filter(column => !present.has(column))
	const definition = String(constraintResult.rows[0]?.definition ?? '')
	const statusConstraintValid = definition.includes('status') && !definition.includes('NOT ')
		&& PAYMENT_LEDGER_EXPECTED_STATUSES.every(status => definition.includes(`'${status}'`))
	return { ok: missingColumns.length === 0 && statusConstraintValid, missingColumns: [...missingColumns], statusConstraintValid }
}
