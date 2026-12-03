#!/usr/bin/env node
// Operator client of the resident reporter's ops entry. It only writes one request line and prints the reply.
// usage: node stop-control.mjs --socket <path> status [--payment-key <key>]
//        node stop-control.mjs --socket <path> release|stop --operator <name> --reason <text>
// Run as the service user (or root): the socket directory is 0700 and the socket 0600.
import net from 'node:net';

const argv = process.argv.slice(2);
const take = (flag) => {
	const i = argv.indexOf(flag);
	if (i < 0) return undefined;
	const [, value] = argv.splice(i, 2);
	return value;
};
const socketPath = take('--socket');
const operator = take('--operator');
const reason = take('--reason');
const hasPaymentKey = argv.includes('--payment-key');
const paymentKey = take('--payment-key');
const [cmd, ...extra] = argv;
if (!socketPath || !['status', 'release', 'stop'].includes(cmd) || extra.length ||
	(cmd === 'status' ? operator || reason || (hasPaymentKey && !/^vdr-settle:0x[0-9a-f]{64}$/.test(paymentKey ?? ''))
		: !operator || !reason || hasPaymentKey)) {
	console.error('usage: stop-control.mjs --socket <path> status [--payment-key <key>] | release|stop --operator <name> --reason <text>');
	process.exit(64);
}
const request = cmd === 'status' ? { v: 1, cmd, paymentKey } : { v: 1, cmd, operator, reason };
const socket = net.createConnection(socketPath);
let reply = '';
socket.setTimeout(30_000, () => { console.error('no reply from the ops entry; check status before retrying'); socket.destroy(); process.exit(1); });
socket.on('error', (e) => { console.error(`ops entry unreachable: ${e.message}`); process.exit(1); });
socket.on('data', (d) => { reply += d; });
socket.on('end', () => {
	process.stdout.write(reply);
	let ok = false;
	try { ok = JSON.parse(reply).ok === true; } catch { ok = false; }
	process.exit(ok ? 0 : 1);
});
socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
