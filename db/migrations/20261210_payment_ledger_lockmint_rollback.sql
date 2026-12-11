BEGIN;
LOCK TABLE beamio_payment_ledger IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM beamio_payment_ledger WHERE status = 'broadcasted') THEN
    RAISE EXCEPTION 'Resolve all broadcasted payments before LockMint ledger rollback';
  END IF;
END $$;

ALTER TABLE beamio_payment_ledger DROP CONSTRAINT IF EXISTS beamio_payment_ledger_status_check;
ALTER TABLE beamio_payment_ledger ADD CONSTRAINT beamio_payment_ledger_status_check
  CHECK (status IN ('claimed', 'processing', 'succeeded', 'failed'));
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS lease_token;
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS operation_id;
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS broadcast_tx_hash;
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS broadcast_tx_nonce;
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS lockmint_retry_count;
ALTER TABLE beamio_payment_ledger DROP COLUMN IF EXISTS stage_meta;

COMMIT;
