import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	ClGasStandbyGate,
	type GasStandbyAlert,
	type GasStandbyHold,
	type GasStandbyLane,
	type GasStandbyLeaseDecision,
	type GasStandbyPriceRead,
	type GasStandbySignRecheck,
	type GasStandbySource,
} from '../src/clGasStandby'

// Caps and prices in wei. 1 Gwei = 1e9 wei.
const CAP_002 = 20_000_000n // 0.02 Gwei
const CAP_003 = 30_000_000n // 0.03 Gwei, unified CL line cap
const CAP_005 = 50_000_000n // 0.05 Gwei
const MIN = 60_000
const T0 = 1_800_000_000_000
const LINE = 'cl-unified'

function newGate(): ClGasStandbyGate {
	return new ClGasStandbyGate({ lineId: LINE })
}

function admitCl(g: ClGasStandbyGate, requestId: string, capWei: bigint | null): void {
	const r = g.admit({ requestId, lane: 'cl_queue', capWei })
	assert.equal(r.accepted, true, `admit ${requestId} should be accepted`)
}

function leaseCl(
	g: ClGasStandbyGate,
	now: number,
	requestId: string,
	capWei: bigint | null,
	marketPriceWei: bigint | null,
	hold?: GasStandbyHold,
): GasStandbyLeaseDecision {
	return g.decideLease({ now, requestId, lane: 'cl_queue', source: 'cl_normal', capWei, marketPriceWei, hold })
}

function signCl(
	g: ClGasStandbyGate,
	now: number,
	requestId: string,
	capWei: bigint | null,
	marketPriceWei: bigint | null,
	hold?: GasStandbyHold,
): GasStandbySignRecheck {
	return g.recheckBeforeSign({ now, requestId, lane: 'cl_queue', source: 'cl_normal', capWei, marketPriceWei, hold })
}

// Narrows a union result by its `action` tag. Fails the test if the action differs.
function narrow<T extends { action: string }, A extends T['action']>(d: T, action: A): Extract<T, { action: A }> {
	assert.equal(d.action, action)
	return d as Extract<T, { action: A }>
}

function mustRead(g: ClGasStandbyGate, now: number): GasStandbyPriceRead {
	const r = g.beginPriceRead(now)
	if (r === null) throw new Error(`price read not due at ${now}`)
	return r
}

// Sets up one gas-standby episode: request X (cap) is the over-cap trigger at T0.
function enterWithX(g: ClGasStandbyGate, capWei: bigint): void {
	admitCl(g, 'X', capWei)
	narrow(leaseCl(g, T0, 'X', capWei, capWei + 1n), 'hold')
}

test('[协议50] 正常付款市场价严格大于策略上限才进入待机，等于上限不进入', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.snapshot(), { active: false, since: null })

	admitCl(g, 'B', CAP_003)
	const over = narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(over.reason, 'gas_standby_entered')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
})

test('[协议50] 触发项原样排回队首，后续超限不重置待机时钟', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const again = narrow(leaseCl(g, T0 + MIN, 'B', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(again.reason, 'gas_standby')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.waitingOrder(), ['B', 'C'])
})

test('[协议50] 待机中每 5 分钟只放行队首一笔：4:59 不放行，5:00 预留并放行队首，只放宽单价', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')

	const early = narrow(leaseCl(g, T0 + 5 * MIN - 1_000, 'B', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(early.reason, 'gas_standby')
	assert.equal(early.nextSlotAt, T0 + 5 * MIN)

	const due = narrow(leaseCl(g, T0 + 5 * MIN, 'B', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
	assert.deepEqual(due.relaxes, ['gas_price_cap'])
})

test('[协议50] 同一窗口内多次唤醒或多钱包并发不再租第二笔', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	narrow(leaseCl(g, T0 + 5 * MIN, 'B', CAP_003, CAP_003 + 1n), 'lease')

	const other = narrow(leaseCl(g, T0 + 5 * MIN, 'C', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(other.reason, 'slot_reserved')
	const leasedAgain = narrow(leaseCl(g, T0 + 5 * MIN, 'B', CAP_003, CAP_003 + 1n), 'reject')
	assert.equal(leasedAgain.reason, 'not_waiting')
	assert.deepEqual(g.waitingOrder(), ['C'])
})

test('[协议50] 只放行队首：非队首请求即使窗口到期也不放行', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const notHead = narrow(leaseCl(g, T0 + 5 * MIN, 'C', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(notHead.reason, 'not_head')
	assert.deepEqual(g.waitingOrder(), ['B', 'C'])
})

test('[协议50] 线门否决名额：STOP、锁定、线待机任一存在时到期名额不预留，且不消耗窗口', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')

	const at = T0 + 5 * MIN
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { stop: true }), 'hold').reason, 'stop')
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { locked: true }), 'hold').reason, 'locked')
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { lineStandby: true }), 'hold').reason, 'line_standby')
	// Priority: STOP outranks line standby, which outranks gas standby.
	assert.equal(
		narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { stop: true, lineStandby: true }), 'hold').reason,
		'stop',
	)

	// The vetoed attempts consumed nothing: the same window still releases the head.
	const due = narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
})

test('[协议50] 签前放弃未广播：releaseUnused 释放名额，同一窗口可再次放行', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')

	assert.deepEqual(g.releaseUnused('X'), { released: true, reason: 'released' })
	assert.deepEqual(g.releaseUnused('X'), { released: false, reason: 'no_reservation' })
	assert.equal(g.returnLease('X').returned, true)
	const again = narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(again.slot, 'reserved')
})

test('[协议50] 首次真正广播才消耗名额，下一窗口自实际广播起 5 分钟', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')

	const sentAt = at + 3_000
	const sent = g.markBroadcast({ now: sentAt, requestId: 'X', purpose: 'first' })
	assert.deepEqual(sent, { consumed: true, reason: 'consumed', nextSlotAt: sentAt + 5 * MIN })

	const before = narrow(leaseCl(g, at + 5 * MIN, 'Y', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(before.reason, 'gas_standby')
	assert.equal(before.nextSlotAt, sentAt + 5 * MIN)
	const due = narrow(leaseCl(g, sentAt + 5 * MIN, 'Y', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
})

test('[协议50] 重播同一原付款与 S3 顶替都不占名额，同一付款的第二次首发不再计数', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(g.markBroadcast({ now: at, requestId: 'X', purpose: 'first' }).consumed, true)
	const window = at + 5 * MIN

	const replay = g.markBroadcast({ now: at + MIN, requestId: 'X', purpose: 'replay' })
	assert.deepEqual(replay, { consumed: false, reason: 'not_first_broadcast', nextSlotAt: window })
	const replacement = g.markBroadcast({ now: at + MIN, requestId: 'X', purpose: 'replacement' })
	assert.deepEqual(replacement, { consumed: false, reason: 'not_first_broadcast', nextSlotAt: window })
	const second = g.markBroadcast({ now: at + 2 * MIN, requestId: 'X', purpose: 'first' })
	assert.deepEqual(second, { consumed: false, reason: 'no_reservation', nextSlotAt: window })

	const notYet = narrow(leaseCl(g, window - 1_000, 'Y', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(notYet.reason, 'gas_standby')
	narrow(leaseCl(g, window, 'Y', CAP_003, CAP_003 + 1n), 'lease')
})

test('[协议50] 广播即消耗：RPC 超时或拒绝不退名额，已广播的请求不能释放或退回', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(g.markBroadcast({ now: at, requestId: 'X', purpose: 'first' }).consumed, true)

	assert.deepEqual(g.releaseUnused('X'), { released: false, reason: 'already_broadcast' })
	assert.deepEqual(g.returnLease('X'), { returned: false, reason: 'already_broadcast' })
	const after = narrow(leaseCl(g, at + MIN, 'Y', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(after.reason, 'gas_standby')
	assert.equal(after.nextSlotAt, at + 5 * MIN)
})

test('[协议50] 已租未签：待机中无本次名额的请求签名前原样退回队首，保留序号，不耗 nonce、不算失败、不撤回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')

	const r = narrow(signCl(g, T0, 'A', CAP_003, CAP_003 + 1n), 'requeue')
	assert.equal(r.reason, 'gas_standby')
	assert.equal(r.consumesNonce, false)
	assert.equal(r.countsFailure, false)
	assert.equal(r.withdrawn, false)
	assert.deepEqual(g.waitingOrder(), ['A', 'B', 'C'])
})

test('[协议50、守则三] FIFO 竞态：已租未签的 A、B 无论谁先回队，回队后仍按到达序排在 C 前', () => {
	const run = (first: string, second: string): string[] => {
		const g = newGate()
		admitCl(g, 'A', CAP_003)
		admitCl(g, 'B', CAP_003)
		admitCl(g, 'C', CAP_003)
		narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
		narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003), 'lease')
		narrow(leaseCl(g, T0, 'C', CAP_003, CAP_003 + 1n), 'hold')
		narrow(signCl(g, T0, first, CAP_003, CAP_003 + 1n), 'requeue')
		narrow(signCl(g, T0, second, CAP_003, CAP_003 + 1n), 'requeue')
		return g.waitingOrder()
	}
	assert.deepEqual(run('B', 'A'), ['A', 'B', 'C'])
	assert.deepEqual(run('A', 'B'), ['A', 'B', 'C'])
})

test('[协议50] 签名前复核：持本次名额的请求放行并标为预留名额，其余已租请求原样退回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')

	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n), 'lease')
	const holder = narrow(signCl(g, at, 'B', CAP_003, CAP_003 + 1n), 'sign')
	assert.equal(holder.slot, 'reserved')
	assert.deepEqual(holder.relaxes, ['gas_price_cap'])
	narrow(signCl(g, at, 'A', CAP_003, CAP_003 + 1n), 'requeue')
	assert.deepEqual(g.waitingOrder(), ['A', 'C'])
})

test('[协议50] 未进入待机时签名前复核照常签发，不占名额', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	const r = narrow(signCl(g, T0, 'A', CAP_003, CAP_003), 'sign')
	assert.equal(r.slot, 'none')
	assert.deepEqual(r.relaxes, [])
	assert.deepEqual(g.snapshot(), { active: false, since: null })
})

test('[协议50] 签名前复核时若当时单价超过本请求上限，则进入待机并原样退回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	const r = narrow(signCl(g, T0, 'A', CAP_003, CAP_003 + 1n), 'requeue')
	assert.equal(r.reason, 'gas_standby_entered')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.waitingOrder(), ['A'])
	assert.equal(r.alerts.length, 1)
	assert.equal(r.alerts[0]?.kind, 'enter')
})

test('[协议50] 价格恢复：0.02、0.03、0.05 Gwei 各自上限，超出保持待机，恰等于上限即恢复', () => {
	for (const cap of [CAP_002, CAP_003, CAP_005]) {
		const g = newGate()
		enterWithX(g, cap)
		assert.equal(g.beginPriceRead(T0 + 5_000), null, 'read is not due before 10 seconds')
		const r1 = mustRead(g, T0 + 10_000)
		const over = g.finishPriceRead(r1, { now: T0 + 10_000, priceWei: cap + 1n })
		assert.equal(over.resumed, false)
		assert.equal(over.reason, 'above_threshold')
		assert.equal(g.snapshot().active, true)

		const r2 = mustRead(g, T0 + 20_000)
		const at = g.finishPriceRead(r2, { now: T0 + 20_000, priceWei: cap })
		assert.equal(at.resumed, true, `cap ${cap} should resume at exactly the cap`)
		assert.equal(at.reason, 'resumed')
		assert.deepEqual(g.snapshot(), { active: false, since: null })
	}
})

test('[协议50] 读价失败不恢复，且下一个 10 秒周期仍可读价', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const r1 = mustRead(g, T0 + 10_000)
	const failed = g.finishPriceRead(r1, { now: T0 + 10_000, priceWei: null })
	assert.equal(failed.resumed, false)
	assert.equal(failed.reason, 'no_price')
	assert.equal(g.snapshot().active, true)

	const r2 = mustRead(g, T0 + 20_000)
	assert.equal(g.finishPriceRead(r2, { now: T0 + 20_000, priceWei: CAP_003 }).resumed, true)
})

test('[协议50] 迟到的旧读价结果被丢弃：新读价开始后旧结果不改变当前代次', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const r1 = mustRead(g, T0 + 10_000)
	const r2 = mustRead(g, T0 + 20_000)
	const late = g.finishPriceRead(r1, { now: T0 + 25_000, priceWei: CAP_003 })
	assert.equal(late.resumed, false)
	assert.equal(late.reason, 'stale')
	assert.equal(g.snapshot().active, true)
	assert.equal(g.finishPriceRead(r2, { now: T0 + 25_000, priceWei: CAP_003 }).resumed, true)
})

test('[协议50] 队首变化后，此前发出的读价结果作废（按当前队首阈值判定）', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	admitCl(g, 'Y', CAP_003)
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003 + 1n), 'hold')
	const r = mustRead(g, T0 + 10_000)
	// X's reservation at 5:00 leases it out, so the head changes to Y and the generation moves on.
	narrow(leaseCl(g, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const stale = g.finishPriceRead(r, { now: T0 + 5 * MIN + 10_000, priceWei: CAP_003 })
	assert.equal(stale.resumed, false)
	assert.equal(stale.reason, 'stale')
})

test('[协议50] 队首无上限时结束价格门；队首有上限时按队首上限判定', () => {
	const noCap = newGate()
	admitCl(noCap, 'X', CAP_003)
	admitCl(noCap, 'Y', null)
	narrow(leaseCl(noCap, T0, 'X', CAP_003, CAP_003 + 1n), 'hold')
	narrow(leaseCl(noCap, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const freeHead = noCap.finishPriceRead(mustRead(noCap, T0 + 5 * MIN + 10_000), {
		now: T0 + 5 * MIN + 10_000,
		priceWei: CAP_005,
	})
	assert.equal(freeHead.resumed, true)
	assert.equal(freeHead.reason, 'resumed')

	const capped = newGate()
	admitCl(capped, 'X', CAP_003)
	admitCl(capped, 'Y', CAP_002)
	narrow(leaseCl(capped, T0, 'X', CAP_003, CAP_003 + 1n), 'hold')
	narrow(leaseCl(capped, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const midRead = capped.finishPriceRead(mustRead(capped, T0 + 5 * MIN + 10_000), {
		now: T0 + 5 * MIN + 10_000,
		priceWei: 25_000_000n,
	})
	assert.equal(midRead.reason, 'above_threshold')
	const lowRead = capped.finishPriceRead(mustRead(capped, T0 + 5 * MIN + 20_000), {
		now: T0 + 5 * MIN + 20_000,
		priceWei: CAP_002,
	})
	assert.equal(lowRead.resumed, true)
})

test('[协议50] 待机中队列为空时沿用触发项的上限判定恢复', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	narrow(leaseCl(g, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(g.head(), null)
	const above = g.finishPriceRead(mustRead(g, T0 + 5 * MIN + 10_000), {
		now: T0 + 5 * MIN + 10_000,
		priceWei: CAP_003 + 1n,
	})
	assert.equal(above.reason, 'above_threshold')
	const at = g.finishPriceRead(mustRead(g, T0 + 5 * MIN + 20_000), {
		now: T0 + 5 * MIN + 20_000,
		priceWei: CAP_003,
	})
	assert.equal(at.resumed, true)
})

test('[协议50] 退出待机后清除未用名额，已租请求签名前不再需要名额', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	narrow(leaseCl(g, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const at = g.finishPriceRead(mustRead(g, T0 + 5 * MIN + 10_000), {
		now: T0 + 5 * MIN + 10_000,
		priceWei: CAP_003,
	})
	assert.equal(at.resumed, true)
	const r = narrow(signCl(g, T0 + 5 * MIN + 20_000, 'X', CAP_003, CAP_003), 'sign')
	assert.equal(r.slot, 'none')
	assert.deepEqual(r.relaxes, [])
})

test('[协议50] 告警：进入、恢复各一条；持续满 10 分钟起每 10 分钟一条，不补发漏过的周期，告警不含请求编号', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	const enter = narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(enter.alerts.length, 1)
	const enterAlert = enter.alerts[0] as GasStandbyAlert
	assert.equal(enterAlert.kind, 'enter')
	assert.deepEqual(Object.keys(enterAlert).sort(), [
		'capWei',
		'durationMs',
		'kind',
		'knownPriceWei',
		'lineId',
		'queueDepth',
	])
	assert.equal(enterAlert.lineId, LINE)
	assert.equal(enterAlert.durationMs, 0)
	assert.equal(enterAlert.knownPriceWei, CAP_003 + 1n)
	assert.equal(enterAlert.capWei, CAP_003)
	assert.equal(enterAlert.queueDepth, 1)

	assert.deepEqual(g.tick(T0 + 10 * MIN - 1_000), [])
	const first = g.tick(T0 + 10 * MIN)
	assert.equal(first.length, 1)
	assert.equal(first[0]?.kind, 'ongoing')
	assert.equal(first[0]?.durationMs, 10 * MIN)
	assert.deepEqual(g.tick(T0 + 15 * MIN), [])
	assert.equal(g.tick(T0 + 20 * MIN).length, 1)
	// Missed periods are not back-filled: one alert at 45 minutes, the next boundary is 50 minutes.
	const late = g.tick(T0 + 45 * MIN)
	assert.equal(late.length, 1)
	assert.equal(late[0]?.durationMs, 45 * MIN)
	assert.deepEqual(g.tick(T0 + 49 * MIN), [])
	assert.equal(g.tick(T0 + 50 * MIN).length, 1)

	const resume = g.finishPriceRead(mustRead(g, T0 + 55 * MIN), { now: T0 + 55 * MIN, priceWei: CAP_003 })
	assert.equal(resume.resumed, true)
	assert.equal(resume.alerts.length, 1)
	assert.equal(resume.alerts[0]?.kind, 'resume')
	assert.equal(resume.alerts[0]?.durationMs, 55 * MIN)
})

test('[协议50] 重启不继承待机状态：新实例不在待机，仍高价时由新的超限重新计时', () => {
	const before = newGate()
	enterWithX(before, CAP_003)
	assert.equal(before.snapshot().active, true)

	const restarted = newGate()
	assert.deepEqual(restarted.snapshot(), { active: false, since: null })
	admitCl(restarted, 'X', CAP_003)
	const t1 = T0 + 20 * MIN
	narrow(leaseCl(restarted, t1, 'X', CAP_003, CAP_003 + 1n), 'hold')
	assert.deepEqual(restarted.snapshot(), { active: true, since: t1 })
	const early = narrow(leaseCl(restarted, t1 + 4 * MIN, 'X', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(early.reason, 'gas_standby')
	narrow(leaseCl(restarted, t1 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
})

test('[协议50] 就绪只读内存：snapshot 只含 active 与 since，读取不推进读价周期', () => {
	const g = newGate()
	assert.deepEqual(g.snapshot(), { active: false, since: null })
	enterWithX(g, CAP_003)
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.notEqual(g.beginPriceRead(T0 + 10_000), null, 'snapshot must not move the read schedule')
})

test('[协议50] 只对统一 CL 排队线生效：直发、预言机、补款、PM 管理不入队，也不触发待机', () => {
	const g = newGate()
	for (const lane of ['cl_direct', 'oracle', 'topup', 'pm_admin'] as GasStandbyLane[]) {
		const r = g.admit({ requestId: `L-${lane}`, lane, capWei: CAP_003 })
		assert.deepEqual(r, { accepted: false, reason: 'lane_not_queued' })
	}
	assert.deepEqual(g.waitingOrder(), [])

	admitCl(g, 'X', CAP_003)
	for (const lane of ['topup', 'oracle', 'pm_admin', 'cl_direct'] as GasStandbyLane[]) {
		const d = g.decideLease({
			now: T0,
			requestId: 'X',
			lane,
			source: 'cl_normal',
			capWei: CAP_003,
			marketPriceWei: CAP_003 + 1n,
		})
		assert.equal(narrow(d, 'outside_gate').reason, 'lane_not_queued')
		const s = g.recheckBeforeSign({
			now: T0,
			requestId: 'X',
			lane,
			source: 'cl_normal',
			capWei: CAP_003,
			marketPriceWei: CAP_003 + 1n,
		})
		assert.equal(narrow(s, 'outside_gate').reason, 'lane_not_queued')
	}
	assert.deepEqual(g.snapshot(), { active: false, since: null })
	assert.deepEqual(g.waitingOrder(), ['X'])
})

test('[协议50] 无上限请求不进入待机，队列照常按序放行', () => {
	const g = newGate()
	admitCl(g, 'X', null)
	narrow(leaseCl(g, T0, 'X', null, CAP_005), 'lease')
	assert.deepEqual(g.snapshot(), { active: false, since: null })

	admitCl(g, 'Y', CAP_003)
	narrow(leaseCl(g, T0, 'Y', CAP_003, CAP_003 + 1n), 'hold')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
})

test('[协议50] 入待机的价格只认 CL 普通付款真实市场价：其他来源不触发待机', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	const d = g.decideLease({
		now: T0,
		requestId: 'X',
		lane: 'cl_queue',
		source: 'other' as GasStandbySource,
		capWei: CAP_003,
		marketPriceWei: CAP_005,
	})
	narrow(d, 'lease')
	assert.deepEqual(g.snapshot(), { active: false, since: null })
	const s = g.recheckBeforeSign({
		now: T0,
		requestId: 'X',
		lane: 'cl_queue',
		source: 'other',
		capWei: CAP_003,
		marketPriceWei: CAP_005,
	})
	const signed = narrow(s, 'sign')
	assert.equal(signed.slot, 'none')
	assert.deepEqual(g.snapshot(), { active: false, since: null })
})

test('[协议50] 同一编号重复入队被拒绝，不改变原到达序', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003 }), {
		accepted: false,
		reason: 'duplicate',
	})
	assert.deepEqual(g.waitingOrder(), ['A', 'B'])
})

test('[协议50] 完成后的请求离开登记：complete 返回 true 一次，之后不能再退回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.equal(g.complete('A'), true)
	assert.equal(g.complete('A'), false)
	assert.deepEqual(g.returnLease('A'), { returned: false, reason: 'not_leased' })
	assert.deepEqual(g.waitingOrder(), [])
})
