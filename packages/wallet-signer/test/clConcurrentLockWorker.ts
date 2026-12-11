import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HdRoot } from '../src/hd'
import { Keyring } from '../src/keyring'
import { WalletAllocator } from '../src/walletAllocation'

const [role, registry, dir] = process.argv.slice(2)
if ((role !== 'oracle' && role !== 'cl') || !registry || !dir) throw new Error('invalid lock-worker arguments')

const hd = HdRoot.fromEntropy(new Uint8Array(32).fill(91))
const keyring = new Keyring()
keyring.load(hd, null)
const allocator = new WalletAllocator(registry)
const marker = (name: string) => join(dir, name)

try {
	if (role === 'oracle') {
		allocator.withCurrentRegistry(() => {
			writeFileSync(marker('oracle-locked'), 'locked')
			const releaseAt = Date.now() + 500
			while (Date.now() < releaseAt) { /* hold the shared flock across processes */ }
			writeFileSync(marker('oracle-released'), String(Date.now()))
		})
	} else {
		writeFileSync(marker('cl-started'), 'started')
		const file = JSON.parse(readFileSync(registry, 'utf8')) as { arrays: Array<{ name: string; account: number; count: number }> }
		const line = file.arrays.find((array) => array.name === 'cl_signing')
		if (!line) throw new Error('CL signing array missing')
		allocator.reserve(`cl:${line.account}:${line.count}`,
			{ operation: 'cl', name: 'cl_signing', account: line.account, position: line.count }, hd, keyring)
		writeFileSync(marker('cl-done'), String(Date.now()))
	}
} finally {
	keyring.wipe()
	hd.wipe()
}
