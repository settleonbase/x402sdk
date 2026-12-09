import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
	FileGuardianStore,
	type GuardianCommit,
	type GuardianStatus,
	type GuardianStore,
	type Resolution,
	type ValidatorBinding,
} from '../../src/endpoint/guardianDb'

/**
 * Test-side GuardianStore that replaces the in-memory store which used to live in the production module.
 *
 * It delegates every answer to the production FileGuardianStore, opened on a file inside a private temporary directory.
 * Only the failure switch is local: while set, it answers exactly as the removed in-memory store did
 * (resolve and resolveWithBinding give unknown(db_unavailable), peekBinding gives null, commit throws
 * GUARDIAN_DB_UNAVAILABLE). The production module is not changed for this.
 *
 * Commit applies to the store state before the returned promise settles, as FileGuardianStore does.
 */

const tempDirs: string[] = []
let exitHookInstalled = false

function removeTempDirsOnExit(): void {
	if (exitHookInstalled) return
	exitHookInstalled = true
	process.once('exit', () => {
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
	})
}

export class MemGuardianStore implements GuardianStore {
	private readonly store: FileGuardianStore
	private failure: string | null = null

	constructor() {
		const dir = mkdtempSync(path.join(tmpdir(), 'cl-guardian-test-'))
		tempDirs.push(dir)
		removeTempDirsOnExit()
		this.store = FileGuardianStore.open(path.join(dir, 'guardian.jsonl'))
	}

	/** Test hook: while set, every resolution is unknown(db_unavailable) and commits are refused. */
	setFailure(message: string | null): void {
		this.failure = message
	}

	async resolve(validatorIndex: number, atBlock: number): Promise<Resolution> {
		if (this.failure !== null) return { kind: 'unknown', reason: 'db_unavailable' }
		return this.store.resolve(validatorIndex, atBlock)
	}

	peekBinding(validatorIndex: number): ValidatorBinding | null {
		if (this.failure !== null) return null
		return this.store.peekBinding(validatorIndex)
	}

	resolveWithBinding(validatorIndex: number, atBlock: number): { resolution: Resolution; binding: ValidatorBinding | null } {
		if (this.failure !== null) return { resolution: { kind: 'unknown', reason: 'db_unavailable' }, binding: null }
		return this.store.resolveWithBinding(validatorIndex, atBlock)
	}

	status(): GuardianStatus {
		return this.store.status()
	}

	async commit(batch: GuardianCommit): Promise<void> {
		if (this.failure !== null) throw new Error('GUARDIAN_DB_UNAVAILABLE')
		await this.store.commit(batch)
	}
}
