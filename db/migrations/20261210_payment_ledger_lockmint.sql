BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS beamio_payment_ledger (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_beamio_payment_ledger_provider_ref ON beamio_payment_ledger(provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_beamio_payment_ledger_source_tx ON beamio_payment_ledger(source_tx_hash) WHERE source_tx_hash IS NOT NULL;

ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS operation_id TEXT;
ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS broadcast_tx_hash TEXT;
ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS broadcast_tx_nonce BIGINT;
ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS lockmint_retry_count INTEGER;
ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS stage_meta JSONB;
ALTER TABLE beamio_payment_ledger ADD COLUMN IF NOT EXISTS lease_token TEXT;

DO $$
DECLARE
	definition TEXT;
BEGIN
	SELECT pg_get_constraintdef(oid) INTO definition
	FROM pg_constraint
	WHERE conrelid=to_regclass('beamio_payment_ledger')
	  AND conname='beamio_payment_ledger_status_check';
	IF definition IS NULL
	   OR NOT (definition LIKE '%''claimed''%'
	       AND definition LIKE '%''processing''%'
	       AND definition LIKE '%''broadcasted''%'
	       AND definition LIKE '%''succeeded''%'
	       AND definition LIKE '%''failed''%') THEN
		ALTER TABLE beamio_payment_ledger DROP CONSTRAINT IF EXISTS beamio_payment_ledger_status_check;
		ALTER TABLE beamio_payment_ledger ADD CONSTRAINT beamio_payment_ledger_status_check
			CHECK (status IN ('claimed', 'processing', 'broadcasted', 'succeeded', 'failed'));
	END IF;
END $$;

COMMIT;
