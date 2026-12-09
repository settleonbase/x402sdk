/**
 * Scan pause decision (守则 L390, L425, L460). Pure: the caller reads the flags and, on a pause, reads no
 * block and moves no cursor. A gas standby never pauses scans (守则 L425), so it is not an input here.
 * A fault standby pauses scans until the signer standby driver clears it; the caller passes that state in.
 */
export type ScanPauseReason = 'stop' | 'guardian_not_ready' | 'signer_fault_standby'

export function scanPauseReason(input: {
	stop: boolean
	guardianReady: boolean
	signerFaultStandby?: boolean
}): ScanPauseReason | null {
	if (input.stop) return 'stop'
	if (!input.guardianReady) return 'guardian_not_ready'
	if (input.signerFaultStandby === true) return 'signer_fault_standby'
	return null
}

/**
 * Pause of the guardian follow (the 15 s timer that reads the chain for the local guardian library). Pure: the caller reads the flags
 * and makes no HTTP read when a reason is returned. STOP and a signer fault standby pause it. A gas standby does not, so it is not an input.
 */
export type FollowPauseReason = 'stop' | 'signer_fault_standby'

export function followPauseReason(input: { stop: boolean; signerFaultStandby: boolean }): FollowPauseReason | null {
	if (input.stop) return 'stop'
	if (input.signerFaultStandby) return 'signer_fault_standby'
	return null
}
