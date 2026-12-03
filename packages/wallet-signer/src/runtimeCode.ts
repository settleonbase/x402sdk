import { createHash } from 'node:crypto'

export function matchesRuntime(code: string, bytes: number, sha: string): boolean {
	return typeof code === 'string' && /^0x(?:[a-f0-9]{2})+$/i.test(code) && code.length === 2 + 2 * bytes &&
		createHash('sha256').update(Buffer.from(code.slice(2), 'hex')).digest('hex') === sha
}
