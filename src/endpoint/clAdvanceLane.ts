/**
 * CL-SIMPLE 推进车道（纯算术，无 IO、无 RPC、无历史台账）。
 *
 * 依据：Peter 2026-12-17 原话（《全局编程守则》「使用签字机开发」二、开头新条及子条「旧留置全部忽视」）：
 * 追链从上次停下的 B 向 A-1 推进，跟链从 A 向前推进；每完成一批签字机应答，前沿前移一块；
 * 同块全部行完成才算该块完成；乱序完成只连续前移；空块扫过即完成。
 *
 * 语义（与现行 clIntervalModel 持久格式对齐，持久格式本单不改）：
 * - frontier 为「已完成的最后一块（含）」。追链车道以现行 paidThrough（B，含）初始化，下一待扫块为 B+1。
 * - 跟链车道以 A-1 初始化，已完成区间为 [A, frontier]。
 * - 只有 paid(block,key) 能推动完成。admitted(block,key)（签字机 200 入池应答）不计完成。
 * - fault(block) 表示读链或签字机故障：该块不完成，前沿不越过，待 resolveRead 重新封口后再推进。
 * - 重启不保存在途状态：以持久前沿新建车道，由调用方按同键重新封口，同 calldata 得同 idempotencyKey。
 */

export type ClLaneBlock = { sealed: boolean; fault: boolean; pending: Set<string> }

export class ClAdvanceLane {
	private readonly blocks = new Map<number, ClLaneBlock>()
	private frontier: number

	/** `frontierInclusive`: the last completed block (inclusive). Catch-up: the persisted B. Follow: A-1. */
	constructor(frontierInclusive: number) {
		if (!Number.isSafeInteger(frontierInclusive) || frontierInclusive < 0) throw new Error('CL_LANE_FRONTIER_INVALID')
		this.frontier = frontierInclusive
	}

	/** Last completed block (inclusive). Never moves backward. */
	get completedThrough(): number {
		return this.frontier
	}

	/** Seal block `block` with every row key it contributes. An empty key list seals an empty block. */
	seal(block: number, rowKeys: readonly string[]): void {
		this.assertBlock(block)
		if (block <= this.frontier) throw new Error('CL_LANE_BLOCK_BEHIND_FRONTIER')
		const existing = this.blocks.get(block)
		if (existing && existing.sealed) throw new Error('CL_LANE_BLOCK_ALREADY_SEALED')
		if (existing && existing.fault) throw new Error('CL_LANE_BLOCK_FAULTED_USE_RESOLVE')
		const pending = new Set<string>()
		for (const key of rowKeys) {
			if (typeof key !== 'string' || key.length === 0) throw new Error('CL_LANE_ROW_KEY_INVALID')
			if (pending.has(key)) throw new Error('CL_LANE_ROW_KEY_DUPLICATE')
			pending.add(key)
		}
		this.blocks.set(block, { sealed: true, fault: false, pending })
	}

	/** Signer payment proof for one row. Only this call moves a row toward completion. */
	paid(block: number, key: string): void {
		const b = this.blocks.get(block)
		if (!b || !b.sealed) throw new Error('CL_LANE_PAID_UNSEALED_BLOCK')
		if (!b.pending.has(key)) throw new Error('CL_LANE_PAID_UNKNOWN_KEY')
		b.pending.delete(key)
	}

	/** Signer 200 admission acknowledgement (queued). Recorded by the caller for audit only; never completion. */
	admitted(block: number, key: string): void {
		const b = this.blocks.get(block)
		if (!b || !b.sealed || !b.pending.has(key)) throw new Error('CL_LANE_ADMIT_UNKNOWN_KEY')
		// Intentionally no state change: an admission is not a payment proof.
	}

	/** Read or signer fault on this block. The block cannot complete until resolveRead seals it again. */
	fault(block: number): void {
		this.assertBlock(block)
		if (block <= this.frontier) throw new Error('CL_LANE_BLOCK_BEHIND_FRONTIER')
		const existing = this.blocks.get(block)
		if (existing && existing.sealed) throw new Error('CL_LANE_BLOCK_ALREADY_SEALED')
		this.blocks.set(block, { sealed: false, fault: true, pending: new Set() })
	}

	/** Re-read succeeded after a fault: seal the block with the rows it now has. */
	resolveRead(block: number, rowKeys: readonly string[]): void {
		const b = this.blocks.get(block)
		if (!b || !b.fault) throw new Error('CL_LANE_RESOLVE_WITHOUT_FAULT')
		this.blocks.delete(block)
		this.seal(block, rowKeys)
	}

	/** Move the frontier across contiguous sealed blocks whose rows are all paid. Returns the new frontier. */
	advance(): number {
		for (;;) {
			const next = this.frontier + 1
			const b = this.blocks.get(next)
			if (!b || !b.sealed || b.fault || b.pending.size !== 0) break
			this.blocks.delete(next)
			this.frontier = next
		}
		return this.frontier
	}

	private assertBlock(block: number): void {
		if (!Number.isSafeInteger(block) || block < 0) throw new Error('CL_LANE_BLOCK_INVALID')
	}
}

/** Follow range [A, frontier] of a follow lane started at A-1, or null while nothing is complete. */
export function followRangeOf(lane: ClAdvanceLane, runTarget: number): { from: number; to: number } | null {
	if (!Number.isSafeInteger(runTarget) || runTarget < 1) throw new Error('CL_LANE_RUN_TARGET_INVALID')
	return lane.completedThrough >= runTarget ? { from: runTarget, to: lane.completedThrough } : null
}
