import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { CL_SCOPE } from './clScopeStop'

export const CL_PAYMENT_PATH = '/cl/v1/payment'
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const FINGERPRINT = /^[0-9a-f]{64}$/
const NONCE = /^[0-9a-f]{48}$/
export type ClPaymentTls = { port: number; key: string; cert: string; ca: string; clientCertSha256: string; requestPublicKey: string }
export type VerifiedClRequest = Readonly<{ nonce: string; signedAt: number; generation: string }>
type Headers = Readonly<Record<string, readonly string[] | undefined>>

export function normalizeClPaymentTls(raw: unknown): ClPaymentTls | undefined {
	if (raw === undefined) return undefined
	if (!raw || typeof raw !== 'object' || Object.keys(raw).sort().join(',') !== 'ca,cert,clientCertSha256,key,port,requestPublicKey') {
		throw new Error('config: dedicated CL payment TLS listener requires the exact identity fields')
	}
	const input = raw as ClPaymentTls
	if (!Number.isSafeInteger(input.port) || input.port < 1024 || input.port > 65535 ||
		![input.key,input.cert,input.ca,input.requestPublicKey].every((value) => typeof value === 'string' && isAbsolute(value)) ||
		!FINGERPRINT.test(input.clientCertSha256)) throw new Error('config: invalid dedicated CL payment TLS identity')
	return Object.freeze({...input})
}

function one(headers: Headers, key: string): string {
	return headers[key]?.length === 1 ? headers[key][0]! : ''
}

export function createGuardedClIngress(config: ClPaymentTls) {
	const pem = readFileSync(config.requestPublicKey)
	if (pem.length > 4096 || !pem.toString('ascii').trimStart().startsWith('-----BEGIN PUBLIC KEY-----')) {
		throw new Error('CL payment verifier requires only a registered public key')
	}
	const publicKey = createPublicKey(pem)
	if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('CL payment verification requires the registered Ed25519 public key')
	let listening = false
	const matchClient = (client: string, fingerprint: string) => client === CL_SCOPE.client &&
		fingerprint.replaceAll(':','').toLowerCase() === config.clientCertSha256
	return Object.freeze({
		path: CL_PAYMENT_PATH,
		matchClient,
		isListening: () => listening,
		setListening: (active: boolean) => { listening = active },
		verify(client: string, fingerprint: string, method: string, path: string, body: Buffer, headers: Headers): VerifiedClRequest | null {
			if (!matchClient(client,fingerprint) || method !== 'POST' || path !== CL_PAYMENT_PATH) return null
			const time = one(headers,'x-conet-cl-time')
			const nonce = one(headers,'x-conet-cl-nonce')
			const providedGeneration = one(headers,'x-conet-cl-generation')
			const signature = one(headers,'x-conet-cl-signature')
			if (!/^[0-9]{13}$/.test(time) || !NONCE.test(nonce) || !/^[A-Za-z0-9_-]{86}$/.test(signature) || !ID.test(providedGeneration)) return null
			const now = Date.now()
			const signedAt = Number(time)
			if (signedAt < now - 30000 || signedAt > now + 5000) return null
			const signatureBytes = Buffer.from(signature,'base64url')
			if (signatureBytes.length !== 64 || signatureBytes.toString('base64url') !== signature) return null
			const prefix = Buffer.from(['conet-cl-request-v1',method,path,providedGeneration,time,nonce,''].join('\n'),'ascii')
			return verify(null, Buffer.concat([prefix,body]), publicKey, signatureBytes) ? { nonce, signedAt, generation: providedGeneration } : null
		},
	})
}

export type GuardedClIngress = ReturnType<typeof createGuardedClIngress>
