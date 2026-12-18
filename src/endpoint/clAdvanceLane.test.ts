/**
 * CL-SIMPLE 推进车道离线正反测试（六条推进规则，见守则「统一 CL 线唯一设计原则」）。
 * 每条注明正例与反例；反例断言具体失败形式（抛错类型码或前沿数值），不以 not X 代替。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ClAdvanceLane, followRangeOf } from './clAdvanceLane.js'

// 规则 1：同块分批——一个块的全部行都完成，前沿才可越过该块
test('rule1 positive: a block advances only after all of its rows are paid', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['r1', 'r2', 'r3'])
	lane.paid(11, 'r1')
	lane.paid(11, 'r2')
	assert.equal(lane.advance(), 10)
	lane.paid(11, 'r3')
	assert.equal(lane.advance(), 11)
})

test('rule1 negative: a partly paid block keeps the frontier at B', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['r1', 'r2'])
	lane.paid(11, 'r1')
	assert.equal(lane.advance(), 10)
	assert.throws(() => lane.paid(11, 'missing'), /CL_LANE_PAID_UNKNOWN_KEY/)
})

// 规则 2：乱序完成——B 只连续前移
test('rule2 positive: out-of-order completion advances once the gap closes', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['a'])
	lane.seal(12, ['b'])
	lane.paid(12, 'b')
	assert.equal(lane.advance(), 10)
	lane.paid(11, 'a')
	assert.equal(lane.advance(), 12)
})

test('rule2 negative: B+2 done while B+1 is unsealed does not move B', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(12, ['b'])
	lane.paid(12, 'b')
	assert.equal(lane.advance(), 10)
})

// 规则 3：空块——扫过即算完成
test('rule3 positive: a sealed empty block completes and lets the frontier pass it', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, [])
	lane.seal(12, ['x'])
	lane.paid(12, 'x')
	assert.equal(lane.advance(), 12)
})

test('rule3 negative: an unsealed empty block (not yet scanned) does not complete', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(12, ['x'])
	lane.paid(12, 'x')
	assert.equal(lane.advance(), 10)
})

// 规则 4：重启同键——只读持久前沿启动；同键重封口后可再次完成，已付前沿不回退
test('rule4 positive: restart from persisted B resumes at B+1 and completes with the same keys', () => {
	const before = new ClAdvanceLane(10)
	before.seal(11, ['k11'])
	before.paid(11, 'k11')
	before.seal(12, ['k12'])
	assert.equal(before.advance(), 11)
	const persisted = before.completedThrough
	// crash: in-flight block 12 is lost; restart reads only the persisted frontier
	const after = new ClAdvanceLane(persisted)
	after.seal(12, ['k12'])
	after.paid(12, 'k12')
	assert.equal(after.advance(), 12)
})

test('rule4 negative: a restarted lane refuses to re-pay a block at or below the persisted frontier', () => {
	const after = new ClAdvanceLane(11)
	assert.throws(() => after.seal(11, ['k11']), /CL_LANE_BLOCK_BEHIND_FRONTIER/)
	assert.equal(after.advance(), 11)
})

// 规则 5：RPC 故障不前移（读链故障、签字机故障均按故障处理）
test('rule5 positive: a faulted block does not move the frontier and completes after resolveRead', () => {
	const lane = new ClAdvanceLane(10)
	lane.fault(11)
	lane.seal(12, ['z'])
	lane.paid(12, 'z')
	assert.equal(lane.advance(), 10)
	lane.resolveRead(11, ['y'])
	lane.paid(11, 'y')
	assert.equal(lane.advance(), 12)
})

test('rule5 negative: sealing a faulted block without resolveRead is refused and B stays', () => {
	const lane = new ClAdvanceLane(10)
	lane.fault(11)
	assert.throws(() => lane.seal(11, []), /CL_LANE_BLOCK_FAULTED_USE_RESOLVE/)
	assert.equal(lane.advance(), 10)
	assert.throws(() => lane.resolveRead(12, []), /CL_LANE_RESOLVE_WITHOUT_FAULT/)
})

// 规则 6：200 非完成——入池应答不推动前沿
test('rule6 positive: a signer 200 admission followed by paid proof completes the row', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['p'])
	lane.admitted(11, 'p')
	assert.equal(lane.advance(), 10)
	lane.paid(11, 'p')
	assert.equal(lane.advance(), 11)
})

test('rule6 negative: admission alone (200 queued) never moves the frontier', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['q1', 'q2'])
	lane.admitted(11, 'q1')
	lane.admitted(11, 'q2')
	assert.equal(lane.advance(), 10)
	assert.throws(() => lane.admitted(11, 'nope'), /CL_LANE_ADMIT_UNKNOWN_KEY/)
})

// 前沿只增不减与输入校验
test('frontier never moves backward and sealing a sealed block is refused', () => {
	const lane = new ClAdvanceLane(10)
	lane.seal(11, ['a'])
	assert.throws(() => lane.seal(11, ['b']), /CL_LANE_BLOCK_ALREADY_SEALED/)
	lane.paid(11, 'a')
	assert.equal(lane.advance(), 11)
	assert.equal(lane.advance(), 11)
	assert.equal(lane.completedThrough, 11)
})

test('duplicate row keys inside one block are refused', () => {
	const lane = new ClAdvanceLane(10)
	assert.throws(() => lane.seal(11, ['d', 'd']), /CL_LANE_ROW_KEY_DUPLICATE/)
})

test('follow lane: range [A, frontier] starts at A and stays null while nothing completes', () => {
	const A = 20
	const follow = new ClAdvanceLane(A - 1)
	assert.equal(followRangeOf(follow, A), null)
	follow.seal(A, [])
	assert.equal(follow.advance(), A)
	assert.deepEqual(followRangeOf(follow, A), { from: A, to: A })
	follow.seal(A + 1, ['f'])
	follow.paid(A + 1, 'f')
	assert.equal(follow.advance(), A + 1)
	assert.deepEqual(followRangeOf(follow, A), { from: A, to: A + 1 })
})

test('follow lane negative: an unpaid row at A keeps the follow range empty', () => {
	const A = 20
	const follow = new ClAdvanceLane(A - 1)
	follow.seal(A, ['g'])
	follow.seal(A + 1, [])
	assert.equal(follow.advance(), A - 1)
	assert.equal(followRangeOf(follow, A), null)
})
