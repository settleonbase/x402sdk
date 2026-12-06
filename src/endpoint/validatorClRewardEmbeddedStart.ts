import Colors from 'colors/safe'
import { logger } from '../logger'
import { startValidatorClRewardPayoutReporter } from './validatorClRewardPayoutReporter'

/**
 * Starts the CL reward reporter embedded in the listener daemon. The reporter marks each configuration refusal raised
 * before any write with the startupRefusal property. Only a marked refusal disables this embedded reporter: one error line
 * is logged, the caller keeps running, and false is returned. Every other start error is rethrown unchanged. The
 * stand-alone CL daemon does not use this helper and still refuses at start.
 * Return value: true when the reporter is running with CL payout on (it started, or it was already started). false when CL
 * payout is configured off (the reporter logs its own disabled line), or the reporter refused to start (a marked refusal, for
 * example a missing deposit RPC URL: the reporter logs its refusing line). The listener does not read the return value.
 */
export function startEmbeddedClRewardReporter(): boolean {
	try {
		startValidatorClRewardPayoutReporter()
		return clPayoutSwitchOn()
	} catch (error) {
		if ((error as { startupRefusal?: unknown } | null | undefined)?.startupRefusal !== true) throw error
		const message = (error as Error).message
		logger(Colors.red(`[validatorDepositRedeemListenerDaemon] embedded CL reward reporter disabled, configuration refused: ${message}; the listener continues`))
		return false
	}
}

/** The same switch as payoutEnabled in validatorClRewardPayoutReporter.ts. That function stays private there: the release strip
 * keeps the reporter export surface to its lifecycle API, so the switch is mirrored here. Keep the two in step. */
function clPayoutSwitchOn(): boolean {
	if (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT === '0') return false
	if (process.env.CONET_VALIDATOR_CL_REWARD_PAYOUT === '1') return true
	return process.env.CONET_VALIDATOR_REDEEM_LISTENER === '1'
}
