// 常驻入口（冻结包内，随包冻结）。启动方式见同目录 STARTUP.txt：
//   node -r ./signer/dist/src/noWebSocket.js ./resident-entry.mjs
// 只加载包内 reporter（dist/endpoint/validatorClRewardPayoutReporter.js）；不加载 ../util，不读 ~/.master.json。
// RPC 必须由 CONET_VALIDATOR_DEPOSIT_RPC_URL 显式给出（http(s)），否则拒绝启动（非零退出）。
// 可选 CONET_VALIDATOR_DEPOSIT_RPC_FALLBACK_URLS 由 reporter 校验（https 白名单）；本入口只强制本地 URL。
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const reporterPath = path.join(pkgRoot, 'dist', 'endpoint', 'validatorClRewardPayoutReporter.js');

function fail(msg) {
	console.error(`[resident-entry] FATAL ${msg}`);
	process.exit(2);
}

// Per-line in-flight limits. Accepts --flag N and --flag=N. Defaults: follow 4, catch-up 6. Anything else exits with code 2.
const LIMIT_FLAGS = { '--follow-max-blocks': 'followMaxBlocks', '--catchup-max-blocks': 'catchupMaxBlocks' };
// The CL attempt switch: only --cl-attempt-seal on, or --cl-attempt-seal=on. Absent means off. Parsed by parseAttemptSeal; skipped here.
const ATTEMPT_FLAG = '--cl-attempt-seal';
function parseAttemptSeal(argv) {
	let on = null;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eq = arg.indexOf('=');
		const flag = eq >= 0 ? arg.slice(0, eq) : arg;
		if (flag !== ATTEMPT_FLAG) continue;
		if (on !== null) fail(`${ATTEMPT_FLAG} given more than once`);
		let raw;
		if (eq >= 0) {
			raw = arg.slice(eq + 1);
		} else {
			if (i + 1 >= argv.length) fail(`${ATTEMPT_FLAG} needs a value`);
			raw = argv[++i];
		}
		if (raw !== 'on') fail(`${ATTEMPT_FLAG} accepts only 'on', got '${raw}'`);
		on = true;
	}
	return on === true;
}
function parseLineLimits(argv) {
	const out = { followMaxBlocks: 4, catchupMaxBlocks: 6 };
	const seen = new Set();
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const eq = arg.indexOf('=');
		const flag = eq >= 0 ? arg.slice(0, eq) : arg;
		if (flag === ATTEMPT_FLAG) {
			if (eq < 0) i++;
			continue;
		}
		if (!Object.prototype.hasOwnProperty.call(LIMIT_FLAGS, flag)) fail(`unknown argument ${arg}`);
		const key = LIMIT_FLAGS[flag];
		if (seen.has(key)) fail(`${flag} given more than once`);
		seen.add(key);
		let raw;
		if (eq >= 0) {
			raw = arg.slice(eq + 1);
		} else {
			if (i + 1 >= argv.length) fail(`${flag} needs a value`);
			raw = argv[++i];
		}
		if (!/^[1-9]\d*$/.test(raw)) fail(`${flag} must be a positive integer, got '${raw}'`);
		const n = Number(raw);
		if (n < 1 || n > 32) fail(`${flag} must be from 1 to 32, got ${n}`);
		out[key] = n;
	}
	return out;
}
const lineLimits = parseLineLimits(process.argv.slice(2));
const attemptSeal = parseAttemptSeal(process.argv.slice(2));

if (globalThis.__conetWebSocketBan !== true) {
	fail('noWebSocket preload missing: start with node -r ./signer/dist/src/noWebSocket.js');
}
const rpc = (process.env.CONET_VALIDATOR_DEPOSIT_RPC_URL || '').trim();
if (!rpc) fail('CONET_VALIDATOR_DEPOSIT_RPC_URL is required (master.json is not read)');
if (!/^https?:\/\//i.test(rpc)) fail('CONET_VALIDATOR_DEPOSIT_RPC_URL must be http(s); ws/wss refused');

const reporter = require(reporterPath);
const loaded = Object.keys(require.cache)
	.filter((k) => k.startsWith(pkgRoot + path.sep))
	.map((k) => path.relative(pkgRoot, k));
console.log(`[resident-entry] PKG_MODULES ${loaded.join(' ')}`);
if (loaded.some((k) => /(^|[\\/])util\.js$/.test(k))) fail('forbidden module ../util loaded');
if (typeof reporter.startValidatorClRewardPayoutReporter !== 'function') fail('reporter API missing');

let stopping = false;
const stopAll = () => {
	if (stopping) return;
	stopping = true;
	const forcedExit = setTimeout(() => process.exit(2), 1500);
	void reporter.stopValidatorClRewardPayoutReporter().then(() => {
		clearTimeout(forcedExit);
		process.exit(0);
	}, () => {
		process.exit(2);
	});
};
process.on('SIGTERM', stopAll);
process.on('SIGINT', stopAll);

try {
	// The switch field is passed only when it is on; with the switch off the call is the same as before this change.
	reporter.startValidatorClRewardPayoutReporter({
		followMaxBlocks: lineLimits.followMaxBlocks,
		catchupMaxBlocks: lineLimits.catchupMaxBlocks,
		...(attemptSeal ? { clAttemptSeal: true } : {}),
	});
	console.log(`[resident-entry] CL_ATTEMPT_SEAL ${attemptSeal ? 'on' : 'off'}`);
} catch (e) {
	fail(`start refused: ${e?.message ?? e} (state file untouched)`);
}

const runMs = Number(process.env.RESIDENT_RUN_MS || 0);
if (Number.isFinite(runMs) && runMs > 0) setTimeout(stopAll, runMs);
