import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
	ClGasStandbyGate,
	type GasStandbyAlert,
	type GasStandbyHold,
	type GasStandbyLane,
	type GasStandbyLeaseDecision,
	type GasStandbyPriceRead,
	type GasStandbySignHold,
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
	hold?: GasStandbySignHold,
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

// Sets X at the head, judged over cap while no standby exists, and vetoed by `hold` at T0.
// The veto must win: no standby entry, no enter alert, no state change.
function assertVetoedBeforeStandby(hold: GasStandbyHold, reason: string): void {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	const d = narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003 + 1n, hold), 'hold')
	assert.equal(d.reason, reason)
	assert.deepEqual(d.alerts, [])
	assert.deepEqual(g.snapshot(), { active: false, since: null })
	assert.deepEqual(g.waitingOrder(), ['X'])
}

// Sign-time recheck counterpart: a leased X judged over cap while no standby exists, vetoed by `hold`.
function assertRecheckVetoedBeforeStandby(hold: GasStandbySignHold, reason: string): void {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003), 'lease')
	const r = narrow(signCl(g, T0, 'X', CAP_003, CAP_003 + 1n, hold), 'requeue')
	assert.equal(r.reason, reason)
	assert.deepEqual(r.alerts, [])
	assert.deepEqual(g.snapshot(), { active: false, since: null })
	assert.deepEqual(g.waitingOrder(), ['X'])
}

test('[协议50·必修1] 正常模式（无名额）首次广播即登记：此后返回已广播拒绝，不可退回、释放或再签', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.markBroadcast({ now: T0, requestId: 'A', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: null,
	})
	assert.deepEqual(g.returnLease('A'), { returned: false, reason: 'already_broadcast' })
	assert.deepEqual(g.releaseUnused('A'), { released: false, reason: 'already_broadcast' })
	assert.equal(narrow(signCl(g, T0, 'A', CAP_003, CAP_003), 'reject').reason, 'already_broadcast')
	assert.deepEqual(g.waitingOrder(), [])
})

test('[协议50·必修1] 待机中名额被新窗口覆盖后，已广播请求仍不可退回、释放或再签', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const sentAt = at + 3_000
	assert.equal(g.markBroadcast({ now: sentAt, requestId: 'X', purpose: 'first' }).consumed, true)
	// The next window goes to Y and overwrites the reservation that carried X's consumed mark.
	narrow(leaseCl(g, sentAt + 5 * MIN, 'Y', CAP_003, CAP_003 + 1n), 'lease')

	assert.deepEqual(g.returnLease('X'), { returned: false, reason: 'already_broadcast' })
	assert.deepEqual(g.releaseUnused('X'), { released: false, reason: 'already_broadcast' })
	assert.equal(narrow(signCl(g, sentAt + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'reject').reason, 'already_broadcast')
	assert.deepEqual(g.waitingOrder(), [])
})

test('[协议50·必修1] replay 同一 raw 也登记已广播，不可退回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.markBroadcast({ now: T0, requestId: 'A', purpose: 'replay' }), {
		consumed: false,
		reason: 'not_first_broadcast',
		nextSlotAt: null,
	})
	assert.deepEqual(g.returnLease('A'), { returned: false, reason: 'already_broadcast' })
})

test('[协议50·J983②] 外部序号：S3 重提的单按集群原序号回队首；序号冲突与非法序号被拒；自动续号取已见最大值加一', () => {
	const g = newGate()
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003 }), { accepted: true, seq: 1 })
	assert.deepEqual(g.admit({ requestId: 'B', lane: 'cl_queue', capWei: CAP_003 }), { accepted: true, seq: 2 })
	assert.deepEqual(g.admit({ requestId: 'C', lane: 'cl_queue', capWei: CAP_003 }), { accepted: true, seq: 3 })
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.equal(g.complete('A'), true)
	// The cluster re-presents A at its original seq 1 and A returns to the head.
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003, seq: 1 }), { accepted: true, seq: 1 })
	assert.deepEqual(g.waitingOrder(), ['A', 'B', 'C'])
	assert.equal(g.head()?.requestId, 'A')

	assert.deepEqual(g.admit({ requestId: 'D', lane: 'cl_queue', capWei: CAP_003, seq: 2 }), {
		accepted: false,
		reason: 'seq_conflict',
	})
	assert.deepEqual(g.admit({ requestId: 'D', lane: 'cl_queue', capWei: CAP_003, seq: 0 }), {
		accepted: false,
		reason: 'invalid_seq',
	})
	assert.deepEqual(g.admit({ requestId: 'D', lane: 'cl_queue', capWei: CAP_003, seq: 1.5 }), {
		accepted: false,
		reason: 'invalid_seq',
	})
	assert.deepEqual(g.waitingOrder(), ['A', 'B', 'C'])

	// Automatic numbering continues from the highest seq seen, here 3, so the next is 4.
	assert.deepEqual(g.admit({ requestId: 'E', lane: 'cl_queue', capWei: CAP_003 }), { accepted: true, seq: 4 })
	assert.deepEqual(g.admit({ requestId: 'F', lane: 'cl_queue', capWei: CAP_003, seq: 10 }), { accepted: true, seq: 10 })
	assert.deepEqual(g.admit({ requestId: 'G', lane: 'cl_queue', capWei: CAP_003 }), { accepted: true, seq: 11 })
	assert.deepEqual(g.waitingOrder(), ['A', 'B', 'C', 'E', 'F', 'G'])
})

test('[协议50·J983③] 未待机时 STOP、锁定、线待机挡住超限请求：先否决，不记入待机、不发进入告警、状态不变', () => {
	assertVetoedBeforeStandby({ stop: true }, 'stop')
	assertVetoedBeforeStandby({ locked: true }, 'locked')
	assertVetoedBeforeStandby({ lineStandby: true }, 'line_standby')
})

test('[协议50·J983③] 签前复核：未待机时锁定、线待机挡住超限请求，原样退回且不记入待机', () => {
	assertRecheckVetoedBeforeStandby({ locked: true }, 'locked')
	assertRecheckVetoedBeforeStandby({ lineStandby: true }, 'line_standby')
})

test('[协议50·J983①] 签前复核不接收 STOP：类型上不能传入 stop，gas 门不替 STOP 做决定', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	// @ts-expect-error STOP has no sign-time input in the gas gate (J983 ①); the existing checkClStop path handles it.
	const r = signCl(g, T0, 'A', CAP_003, CAP_003, { stop: true })
	assert.equal(narrow(r, 'sign').slot, 'none')
	assert.deepEqual(g.snapshot(), { active: false, since: null })
})

// ---- Review gap tests (复核第四节 T1–T13). Behaviour already holds; each gets an independent negative control.

test('[协议50·复核T1] 签前复核被线待机否决：持名额请求原样退回、名额释放，同一窗口可再次预留放行', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n), 'lease')

	const r = narrow(signCl(g, at, 'B', CAP_003, CAP_003 + 1n, { lineStandby: true }), 'requeue')
	assert.equal(r.reason, 'line_standby')
	assert.equal(r.consumesNonce, false)
	assert.equal(r.countsFailure, false)
	assert.equal(r.withdrawn, false)
	assert.deepEqual(g.waitingOrder(), ['B'])
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n), 'lease').slot, 'reserved')
})

test('[协议50·复核T2] 持名额者直接 returnLease（未调 releaseUnused）：名额随之释放，同一窗口它可再次预留', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.deepEqual(g.returnLease('X'), { returned: true, reason: 'requeued' })
	assert.deepEqual(g.waitingOrder(), ['X'])
	assert.equal(narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease').slot, 'reserved')
})

test('[协议50·复核T2] 持名额者 complete 后：同一窗口队首可以预留放行', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(g.complete('X'), true)
	assert.equal(narrow(leaseCl(g, at, 'Y', CAP_003, CAP_003 + 1n), 'lease').slot, 'reserved')
})

test('[协议50·复核T4] 否决顺序：锁定先于线待机，STOP 先于锁定', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const at = T0 + 5 * MIN
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { locked: true, lineStandby: true }), 'hold').reason, 'locked')
	assert.equal(narrow(leaseCl(g, at, 'B', CAP_003, CAP_003 + 1n, { stop: true, locked: true }), 'hold').reason, 'stop')
})

test('[协议50·复核T6] 非持有者调用 markBroadcast first 不消耗他人名额，持有者名额仍可释放', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.deepEqual(g.markBroadcast({ now: at, requestId: 'Y', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: T0 + 5 * MIN,
	})
	assert.deepEqual(g.releaseUnused('X'), { released: true, reason: 'released' })
})

test('[协议50·复核T7] 非持有者调用 releaseUnused 不释放他人名额', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	admitCl(g, 'Y', CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.deepEqual(g.releaseUnused('Y'), { released: false, reason: 'no_reservation' })
	assert.deepEqual(g.markBroadcast({ now: at, requestId: 'X', purpose: 'first' }), {
		consumed: true,
		reason: 'consumed',
		nextSlotAt: at + 5 * MIN,
	})
})

test('[协议50·复核T8] 读价节拍：令牌发出后不足 10 秒不得再发，满 10 秒才发新令牌', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	mustRead(g, T0 + 10_000)
	assert.equal(g.beginPriceRead(T0 + 10_000 + 9_999), null)
	assert.notEqual(g.beginPriceRead(T0 + 20_000), null)
})

test('[协议50·复核T9] 负价格读数视为读失败，不恢复', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const read = mustRead(g, T0 + 10_000)
	const bad = g.finishPriceRead(read, { now: T0 + 10_000, priceWei: -1n })
	assert.equal(bad.resumed, false)
	assert.equal(bad.reason, 'no_price')
	assert.equal(g.snapshot().active, true)
})

test('[协议50·复核T10] 恢复正常后名额清除：持名额者之后的首次广播不再消耗窗口', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const at = T0 + 5 * MIN
	narrow(leaseCl(g, at, 'X', CAP_003, CAP_003 + 1n), 'lease')
	const resumed = g.finishPriceRead(mustRead(g, at + 10_000), { now: at + 10_000, priceWei: CAP_003 })
	assert.equal(resumed.resumed, true)
	assert.deepEqual(g.markBroadcast({ now: at + 20_000, requestId: 'X', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: null,
	})
})

test('[协议50·复核T11] 持续告警逐字段：价格为最近一次已知读数，上限为触发上限，队列深度为当前队列', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const alerts = g.tick(T0 + 10 * MIN)
	assert.equal(alerts.length, 1)
	const ongoing = alerts[0]
	assert.equal(ongoing?.kind, 'ongoing')
	assert.equal(ongoing?.lineId, LINE)
	assert.equal(ongoing?.durationMs, 10 * MIN)
	assert.equal(ongoing?.knownPriceWei, CAP_003 + 1n)
	assert.equal(ongoing?.capWei, CAP_003)
	assert.equal(ongoing?.queueDepth, 1)
})

test('[协议50·复核T11] 恢复告警逐字段：恢复读数、上限、队列深度与持续时长', () => {
	const g = newGate()
	enterWithX(g, CAP_003)
	const resumed = g.finishPriceRead(mustRead(g, T0 + 10_000), { now: T0 + 10_000, priceWei: CAP_003 })
	assert.equal(resumed.resumed, true)
	const alert = resumed.alerts[0]
	assert.equal(alert?.kind, 'resume')
	assert.equal(alert?.lineId, LINE)
	assert.equal(alert?.durationMs, 10_000)
	assert.equal(alert?.knownPriceWei, CAP_003)
	assert.equal(alert?.capWei, CAP_003)
	assert.equal(alert?.queueDepth, 1)
})

test('[协议50·复核T12] 已租未完成的编号再次入队被拒绝；完成后同编号可重新入队', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003 }), {
		accepted: false,
		reason: 'duplicate',
	})
	assert.equal(g.complete('A'), true)
	admitCl(g, 'A', CAP_003)
	assert.deepEqual(g.waitingOrder(), ['A'])
})

test('[协议50·复核T13] 未待机时非队首请求不放行，队列不变', () => {
	const g = newGate()
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	assert.equal(narrow(leaseCl(g, T0, 'C', CAP_003, CAP_003), 'hold').reason, 'not_head')
	assert.deepEqual(g.waitingOrder(), ['B', 'C'])
	assert.deepEqual(g.snapshot(), { active: false, since: null })
})

// ---- J985 H5③: an uncapped head (capWei null) is released in standby without a window. Other heads are unchanged.

test('[协议50·J985·H5③] 待机中队首为无上限请求（无名额）：直接放行，不占名额，待机状态与窗口不变', () => {
	const g = newGate()
	admitCl(g, 'N', null)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const at = T0 + MIN
	const d = narrow(leaseCl(g, at, 'N', null, CAP_005), 'lease')
	assert.equal(d.slot, 'none')
	assert.deepEqual(d.relaxes, [])
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.markBroadcast({ now: at, requestId: 'N', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: T0 + 5 * MIN,
	})
	// The window is untouched: B still gets the window at 5:00 as usual.
	const due = narrow(leaseCl(g, T0 + 5 * MIN, 'B', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
})

test('[协议50·J985·H5③] 待机中队首为无上限请求，他人持有未消耗名额：无上限队首仍直接放行，不动他人名额', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'N', null)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const at = T0 + 5 * MIN
	// A is the capped head and takes the 5:00 window, so N becomes the head with A's window still unconsumed.
	narrow(leaseCl(g, at, 'A', CAP_003, CAP_003 + 1n), 'lease')
	const n = narrow(leaseCl(g, at, 'N', null, CAP_005), 'lease')
	assert.equal(n.slot, 'none')
	assert.deepEqual(n.relaxes, [])
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.markBroadcast({ now: at, requestId: 'N', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: T0 + 5 * MIN,
	})
	// A still holds its window and consumes it on its own first broadcast.
	assert.deepEqual(g.markBroadcast({ now: at + 3_000, requestId: 'A', purpose: 'first' }), {
		consumed: true,
		reason: 'consumed',
		nextSlotAt: at + 3_000 + 5 * MIN,
	})
})

test('[协议50·J985·H5③] 待机中队首为有上限请求：维持原行为，未到窗口待机，到窗口预留放行，名额持有时他人被挡', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003 + 1n), 'hold')
	const early = narrow(leaseCl(g, T0 + MIN, 'A', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(early.reason, 'gas_standby')
	assert.equal(early.nextSlotAt, T0 + 5 * MIN)
	const due = narrow(leaseCl(g, T0 + 5 * MIN, 'A', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
	const blocked = narrow(leaseCl(g, T0 + 5 * MIN, 'B', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(blocked.reason, 'slot_reserved')
})

test('[协议50·J985·H5③] 补款（无视 gas）不入本队列：待机中补款的决定与复核均 outside_gate，不占名额，待机状态与窗口不变', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003 + 1n), 'hold')
	const topupDecision = g.decideLease({
		now: T0 + MIN,
		requestId: 'X',
		lane: 'topup',
		source: 'cl_normal',
		capWei: CAP_003,
		marketPriceWei: CAP_003 + 1n,
	})
	assert.equal(narrow(topupDecision, 'outside_gate').reason, 'lane_not_queued')
	const topupSign = g.recheckBeforeSign({
		now: T0 + MIN,
		requestId: 'X',
		lane: 'topup',
		source: 'cl_normal',
		capWei: CAP_003,
		marketPriceWei: CAP_003 + 1n,
	})
	assert.equal(narrow(topupSign, 'outside_gate').reason, 'lane_not_queued')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.equal(narrow(leaseCl(g, T0 + MIN, 'X', CAP_003, CAP_003 + 1n), 'hold').nextSlotAt, T0 + 5 * MIN)
	const due = narrow(leaseCl(g, T0 + 5 * MIN, 'X', CAP_003, CAP_003 + 1n), 'lease')
	assert.equal(due.slot, 'reserved')
})

test('[协议50·J985·H5③] 签前复核：待机中无上限已租请求直接签发，不占名额、不退回', () => {
	const g = newGate()
	admitCl(g, 'N', null)
	narrow(leaseCl(g, T0, 'N', null, CAP_005), 'lease')
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const r = narrow(signCl(g, T0 + MIN, 'N', null, CAP_005), 'sign')
	assert.equal(r.slot, 'none')
	assert.deepEqual(r.relaxes, [])
	assert.deepEqual(g.waitingOrder(), ['B'])
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
})

test('[协议50·J985·H5③] 无上限队首的否决照旧优先：STOP、锁定、线待机先于待机放行，否决不改变待机状态', () => {
	const g = newGate()
	admitCl(g, 'N', null)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const at = T0 + MIN
	assert.equal(narrow(leaseCl(g, at, 'N', null, CAP_005, { stop: true }), 'hold').reason, 'stop')
	assert.equal(narrow(leaseCl(g, at, 'N', null, CAP_005, { locked: true }), 'hold').reason, 'locked')
	assert.equal(narrow(leaseCl(g, at, 'N', null, CAP_005, { lineStandby: true }), 'hold').reason, 'line_standby')
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
	assert.deepEqual(g.waitingOrder(), ['N', 'B'])
})

test('[协议50·J985·H5③] 无上限已租请求签前复核的否决照旧优先：锁定、线待机原样退回，不因待机放行', () => {
	const g = newGate()
	admitCl(g, 'N1', null)
	admitCl(g, 'N2', null)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'N1', null, CAP_005), 'lease')
	narrow(leaseCl(g, T0, 'N2', null, CAP_005), 'lease')
	narrow(leaseCl(g, T0, 'B', CAP_003, CAP_003 + 1n), 'hold')
	const locked = narrow(signCl(g, T0 + MIN, 'N1', null, CAP_005, { locked: true }), 'requeue')
	assert.equal(locked.reason, 'locked')
	assert.deepEqual(g.waitingOrder(), ['N1', 'B'])
	const lineStandby = narrow(signCl(g, T0 + MIN, 'N2', null, CAP_005, { lineStandby: true }), 'requeue')
	assert.equal(lineStandby.reason, 'line_standby')
	assert.deepEqual(g.waitingOrder(), ['N1', 'N2', 'B'])
})

test('[协议50·J985·H5③] 无上限请求不在队首时不越过队首：待机中非队首的无上限请求不放行，队列不变', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'N', null)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003 + 1n), 'hold')
	assert.equal(narrow(leaseCl(g, T0 + MIN, 'N', null, CAP_005), 'hold').reason, 'not_head')
	assert.equal(narrow(leaseCl(g, T0 + 5 * MIN, 'N', null, CAP_005), 'hold').reason, 'not_head')
	assert.deepEqual(g.waitingOrder(), ['A', 'N'])
	assert.deepEqual(g.snapshot(), { active: true, since: T0 })
})

// ---- M2 (review-s7p2 第三节 S1–S4). Behaviour already holds; each gets an independent negative control.

test('[协议50·复核M2-a] 已广播的编号 complete 后以原序重提：已广播标志随完成清除，重提后再次租出可释放、可退回', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.markBroadcast({ now: T0, requestId: 'A', purpose: 'first' }), {
		consumed: false,
		reason: 'no_reservation',
		nextSlotAt: null,
	})
	assert.equal(g.complete('A'), true)
	// S3 re-presentation: the cluster returns A at its original seq 1, so A is the head again.
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003, seq: 1 }), { accepted: true, seq: 1 })
	assert.equal(g.head()?.requestId, 'A')
	narrow(leaseCl(g, T0 + MIN, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.releaseUnused('A'), { released: false, reason: 'no_reservation' })
	assert.deepEqual(g.returnLease('A'), { returned: true, reason: 'requeued' })
	assert.deepEqual(g.waitingOrder(), ['A', 'B'])
})

test('[协议50·复核M2-b] 已广播的请求即使线待机，签前复核仍先判已广播拒绝，不退回队首', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	admitCl(g, 'Y', CAP_003)
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003), 'lease')
	assert.equal(g.markBroadcast({ now: T0, requestId: 'X', purpose: 'first' }).consumed, false)
	const r = narrow(signCl(g, T0, 'X', CAP_003, CAP_003, { lineStandby: true }), 'reject')
	assert.equal(r.reason, 'already_broadcast')
	assert.deepEqual(g.waitingOrder(), ['Y'])
	assert.deepEqual(g.returnLease('X'), { returned: false, reason: 'already_broadcast' })
})

test('[协议50·复核M2-c] 签前复核同时受锁定与线待机时，原因按锁定先于线待机返回，原样退回队首', () => {
	const g = newGate()
	admitCl(g, 'X', CAP_003)
	admitCl(g, 'Y', CAP_003)
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_003), 'lease')
	const r = narrow(signCl(g, T0, 'X', CAP_003, CAP_003, { locked: true, lineStandby: true }), 'requeue')
	assert.equal(r.reason, 'locked')
	assert.equal(r.consumesNonce, false)
	assert.equal(r.countsFailure, false)
	assert.equal(r.withdrawn, false)
	assert.deepEqual(g.waitingOrder(), ['X', 'Y'])
})

test('[协议50·复核M2-d] 已租未完成的序号仍视为占用：外部序号与已租请求冲突被拒，与在队请求冲突也被拒', () => {
	const g = newGate()
	assert.deepEqual(g.admit({ requestId: 'A', lane: 'cl_queue', capWei: CAP_003, seq: 1 }), { accepted: true, seq: 1 })
	assert.deepEqual(g.admit({ requestId: 'B', lane: 'cl_queue', capWei: CAP_003, seq: 2 }), { accepted: true, seq: 2 })
	narrow(leaseCl(g, T0, 'A', CAP_003, CAP_003), 'lease')
	assert.deepEqual(g.admit({ requestId: 'D', lane: 'cl_queue', capWei: CAP_003, seq: 1 }), {
		accepted: false,
		reason: 'seq_conflict',
	})
	assert.deepEqual(g.admit({ requestId: 'E', lane: 'cl_queue', capWei: CAP_003, seq: 2 }), {
		accepted: false,
		reason: 'seq_conflict',
	})
	assert.deepEqual(g.waitingOrder(), ['B'])
})

test('[协议50] 排队中被拒的队首离门后，下一个请求可以租出', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	// The cluster rejects A while it is still queued. cancelWaiting removes it, so B becomes the head.
	assert.equal(g.cancelWaiting('A'), true)
	narrow(leaseCl(g, T0, 'B', CAP_003, null), 'lease')
	assert.equal(g.head(), null)
})

test('[协议50] 排队中被拒的非队首请求离门后，队首与其余请求的顺序不变，不留幽灵登记', () => {
	const g = newGate()
	admitCl(g, 'A', CAP_003)
	admitCl(g, 'B', CAP_003)
	admitCl(g, 'C', CAP_003)
	// The cluster rejects B while A is the head. cancelWaiting removes B; A and C keep their order.
	assert.equal(g.cancelWaiting('B'), true)
	assert.deepEqual(g.waitingOrder(), ['A', 'C'])
	narrow(leaseCl(g, T0, 'A', CAP_003, null), 'lease')
	narrow(leaseCl(g, T0, 'C', CAP_003, null), 'lease')
	assert.equal(g.complete('A'), true)
	assert.equal(g.complete('C'), true)
	assert.equal(g.head(), null)
	assert.deepEqual(g.waitingOrder(), [])
})

test('[协议50] 队首无上限且读价持续失败：租出照常，不退出待机，读价成功回落到 0.03 Gwei 以内才恢复，每 5 分钟仍放行一笔', () => {
	const g = newGate()
	admitCl(g, 'U', null)
	admitCl(g, 'X', CAP_003)
	// X alone is over its cap at T0 and enters standby. The head U is uncapped and queued first.
	narrow(leaseCl(g, T0, 'X', CAP_003, CAP_005), 'hold')
	assert.equal(g.snapshot().active, true)
	// Every price read fails. None of them resumes, and the standby stays active.
	for (let t = T0 + 10_000; t <= T0 + 60_000; t += 10_000) {
		const res = g.finishPriceRead(mustRead(g, t), { now: t, priceWei: null })
		assert.equal(res.resumed, false)
		assert.equal(res.reason, 'no_price')
	}
	assert.equal(g.snapshot().active, true)
	// The uncapped head is released at once, with no window and no price reading.
	narrow(leaseCl(g, T0 + 60_000, 'U', null, null), 'lease')
	assert.equal(g.snapshot().active, true)
	// The next five-minute window releases one capped request, as before.
	const slot = narrow(leaseCl(g, T0 + 5 * MIN, 'X', CAP_003, CAP_005), 'lease')
	assert.equal(slot.slot, 'reserved')
	g.markBroadcast({ now: T0 + 5 * MIN, requestId: 'X', purpose: 'first' })
	assert.equal(g.complete('X'), true)
	// A successful reading above 0.03 Gwei keeps the standby. One at 0.03 Gwei resumes it.
	const above = g.finishPriceRead(mustRead(g, T0 + 5 * MIN + 10_000), { now: T0 + 5 * MIN + 10_000, priceWei: CAP_005 })
	assert.equal(above.resumed, false)
	assert.equal(above.reason, 'above_threshold')
	assert.equal(g.snapshot().active, true)
	const back = g.finishPriceRead(mustRead(g, T0 + 5 * MIN + 20_000), { now: T0 + 5 * MIN + 20_000, priceWei: CAP_003 })
	assert.equal(back.resumed, true)
	assert.equal(g.snapshot().active, false)
})
