import assert from 'node:assert/strict'
import test from 'node:test'
import {
	checkPaymentLedgerSchema,
	createSuccessfulAsyncCheckCache,
	PAYMENT_LEDGER_EXPECTED_COLUMNS,
	PAYMENT_LEDGER_EXPECTED_STATUSES,
	PAYMENT_LEDGER_BROADCASTED_SQL,
	PAYMENT_LEDGER_COMPLETE_SQL,
	PAYMENT_LEDGER_RELEASE_LEASE_SQL,
	PAYMENT_LEDGER_RESERVE_RETRY_SQL,
	PAYMENT_LEDGER_UPDATE_STAGE_SQL,
} from './paymentLedgerSql.ts'

test('r3d payment ledger writes require an exact lease token', () => {
	const statements = [
		[PAYMENT_LEDGER_BROADCASTED_SQL, '$6'],
		[PAYMENT_LEDGER_RESERVE_RETRY_SQL, '$3'],
		[PAYMENT_LEDGER_UPDATE_STAGE_SQL, '$3'],
		[PAYMENT_LEDGER_RELEASE_LEASE_SQL, '$2'],
		[PAYMENT_LEDGER_COMPLETE_SQL, '$6'],
	] as const
	for (const [sql, parameter] of statements) {
		assert.ok(sql.includes(`lease_token=${parameter}`))
		assert.doesNotMatch(sql, /IS\s+NULL\s+OR/i)
	}
})

test('r3d SQL negative control detects the old nullable lease bypass', () => {
	const degradedSql = PAYMENT_LEDGER_COMPLETE_SQL.replace(
		'lease_token=$6',
		'($6::text IS NULL OR lease_token=$6)',
	)
	assert.notEqual(degradedSql, PAYMENT_LEDGER_COMPLETE_SQL)
	assert.match(degradedSql, /IS NULL OR/i)
	assert.doesNotMatch(degradedSql, /WHERE payment_ref=\$1.*AND lease_token=\$6/)
})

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

test('schema check cache retries failure, then caches success', async () => {
	const cachedCheck = createSuccessfulAsyncCheckCache()
	let queries = 0
	await assert.rejects(cachedCheck(async () => { queries++; throw new Error('schema unavailable') }), /schema unavailable/)
	assert.equal(queries, 1)
	await cachedCheck(async () => { queries++ })
	await cachedCheck(async () => { queries++ })
	assert.equal(queries, 2)
})

test('schema check rejects a NOT status constraint', async () => {
	const result = await checkPaymentLedgerSchema(async sql => sql.includes('information_schema.columns')
		? { rows: PAYMENT_LEDGER_EXPECTED_COLUMNS.map(column_name => ({ column_name })) }
		: { rows: [{ definition: "CHECK (status NOT IN ('claimed', 'processing', 'broadcasted', 'succeeded', 'failed'))" }] })
	assert.equal(result.statusConstraintValid, false)
	assert.equal(result.ok, false)
})
