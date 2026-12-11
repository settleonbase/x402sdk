import assert from 'node:assert/strict'
import test from 'node:test'
import {
	checkPaymentLedgerSchema,
	PAYMENT_LEDGER_EXPECTED_COLUMNS,
	PAYMENT_LEDGER_EXPECTED_STATUSES,
} from './paymentLedgerSql.ts'

test('payment ledger schema check is read-only and accepts complete schema', async () => {
	const statements: string[] = []
	const result = await checkPaymentLedgerSchema(async sql => {
		statements.push(sql)
		if (sql.includes('information_schema.columns')) return { rows: PAYMENT_LEDGER_EXPECTED_COLUMNS.map(column_name => ({ column_name })) }
		return { rows: [{ definition: `CHECK (status IN (${PAYMENT_LEDGER_EXPECTED_STATUSES.map(status => `'${status}'`).join(', ')}))` }] }
	})
	assert.equal(result.ok, true)
	assert.deepEqual(result.missingColumns, [])
	assert.equal(result.statusConstraintValid, true)
	assert.equal(statements.length, 2)
	assert.ok(statements.every(sql => /^\s*SELECT\b/i.test(sql)))
})

test('payment ledger schema check reports missing migration elements', async () => {
	const result = await checkPaymentLedgerSchema(async sql => sql.includes('information_schema.columns')
		? { rows: [{ column_name: 'operation_id' }] }
		: { rows: [{ definition: "CHECK (status IN ('claimed', 'processing', 'succeeded', 'failed'))" }] })
	assert.equal(result.ok, false)
	assert.deepEqual(result.missingColumns, PAYMENT_LEDGER_EXPECTED_COLUMNS.filter(column => column !== 'operation_id'))
	assert.equal(result.statusConstraintValid, false)
})
