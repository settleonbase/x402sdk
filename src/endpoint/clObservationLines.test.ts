import assert from 'node:assert/strict'
import test from 'node:test'
import { clTlsFaultLine } from './clPaymentHttps'
import { signerStandbyAlertLine } from './clSignerStandbyDriver'

const HOST_LIKE = '203.0.113.7:8443'
const ADDRESS_LIKE = '0x' + 'ab'.repeat(20)

test('a TLS fault line carries only the fixed method, phase and code', () => {
	assert.equal(clTlsFaultLine({ method: 'POST', phase: 'tls', code: 'CERT_HAS_EXPIRED' }),
		'[validatorClRewardPayout] CL payment TLS fault method=POST phase=tls code=CERT_HAS_EXPIRED')
})

test('a TLS fault line with a host, an address or free text in a field falls back to other', () => {
	const line = clTlsFaultLine({ method: 'POST', phase: 'connect', code: `ECONNREFUSED ${HOST_LIKE}` as string })
	assert.equal(line, '[validatorClRewardPayout] CL payment TLS fault method=POST phase=connect code=other')
	const addressLine = clTlsFaultLine({ method: 'GET', phase: ADDRESS_LIKE as 'tls', code: 'other' })
	assert.ok(!addressLine.includes(ADDRESS_LIKE))
	assert.ok(addressLine.includes('phase=other'))
	assert.ok(!addressLine.includes('203.0.113.7'))
})

test('a standby alert without detail is the baseline line', () => {
	assert.equal(signerStandbyAlertLine('probe_wait_repeated'), '[validatorClRewardPayout] ALERT signer_standby_probe_wait_repeated')
})

test('a standby alert with detail carries its mode, lane, reason class and eight-character key hash only', () => {
	const line = signerStandbyAlertLine('probe_wait_repeated', { mode: 'intakeProbe', lane: 'withdraw', reasonClass: 'proof_too_large/-32011', keyHash: 'a1b2c3d4' })
	assert.equal(line, '[validatorClRewardPayout] ALERT signer_standby_probe_wait_repeated mode=intakeProbe lane=withdraw reason=proof_too_large/-32011 key=a1b2c3d4')
})

test('a standby alert whose detail holds a raw address or a free-text reason is redacted to other', () => {
	const line = signerStandbyAlertLine('probe_wait_repeated', { mode: 'intakeProbe', lane: 'withdraw', reasonClass: ADDRESS_LIKE, keyHash: 'none' })
	assert.ok(!line.includes(ADDRESS_LIKE))
	assert.ok(line.includes('reason=other'))
	const free = signerStandbyAlertLine('probe_wait_repeated', { mode: 'intakeProbe', lane: 'withdraw', reasonClass: 'read failed at https://rpc.example', keyHash: 'none' })
	assert.ok(!free.includes('rpc.example'))
	assert.ok(free.includes('reason=other'))
})
