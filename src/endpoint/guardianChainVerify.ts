/**
 * 直读分类所用的读链工具（CLS5 自旧 chain 核验模块精简而来）。
 * 保留：本机 Beacon 取 finalized validators/{index} 的 pubkey（HttpBeaconPubkeySource），以及有界并发的 mapWithConcurrency。
 * 已删：旧 chain 核验的退避、批次、未确认检查与 localCursor 门（判定改由 clDirectResolution.ts 的快照承担）。
 * 仅 HTTP 读取；无 WebSocket，无订阅类 RPC。
 */
export const UNCONFIRMED_CONCURRENCY = 4

/** Beacon answered 404 for the index: the validator is not in the finalized state. Retry. */
export class BeaconNotFoundError extends Error {}
/** Beacon transport, status, JSON or pubkey failure. Retry. */
export class BeaconUnavailableError extends Error {}

/** Runs fn over items with at most limit in flight. Results keep the input order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length)
	let next = 0
	const worker = async (): Promise<void> => {
		while (next < items.length) {
			const i = next++
			out[i] = await fn(items[i]!)
		}
	}
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()))
	return out
}

/** Beacon REST finalized validators/{index}. Local base only (127.0.0.1:4100 by default); no WebSocket and no fallback base. */
export class HttpBeaconPubkeySource {
	constructor(
		private readonly base: string = 'http://127.0.0.1:4100',
		private readonly timeoutMs: number = 5_000
	) {}

	async pubkeyByIndex(validatorIndex: number): Promise<string> {
		if (!Number.isSafeInteger(validatorIndex) || validatorIndex < 0) throw new BeaconUnavailableError('index')
		const url = this.base.replace(/\/+$/, '') + '/eth/v1/beacon/states/finalized/validators/' + String(validatorIndex)
		let res: Response
		try {
			res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs) })
		} catch {
			throw new BeaconUnavailableError('transport')
		}
		if (res.status === 404) throw new BeaconNotFoundError('404')
		if (!res.ok) throw new BeaconUnavailableError('HTTP ' + String(res.status))
		let body: unknown
		try {
			body = await res.json()
		} catch {
			throw new BeaconUnavailableError('json')
		}
		const pubkey = String((body as { data?: { validator?: { pubkey?: unknown } } })?.data?.validator?.pubkey ?? '')
		if (!/^0x[0-9a-fA-F]{96}$/.test(pubkey)) throw new BeaconUnavailableError('pubkey')
		return pubkey.toLowerCase()
	}
}
