import { runningDigest } from './release.mjs';
import { echoProbe } from './probe.mjs';
import { networkInterfaces } from 'node:os';
import { machine } from './metrics.mjs';
import { createSocket } from 'node:dgram';
import { timingSafeEqual } from 'node:crypto';
import { mac } from '../shared/media-gateway.js';
import { isIPv4 } from 'node:net';
import { availableParallelism, loadavg } from 'node:os';
import { key, serve } from './control.mjs';
import { forwarding } from './sfu.mjs';

const { ENTRY_ADDRESS: ingress, PRIVATE_BIND: configured } = process.env;
const bind =
	configured === 'local'
		? networkInterfaces().eth0?.find((i) => i.family === 'IPv4' && !i.internal)?.address
		: configured;
if (
	!isIPv4(bind) ||
	!isIPv4(ingress) ||
	bind === ingress ||
	!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.)/.test(bind)
)
	throw Error('Use a private bind address and a distinct public ingress');
const originKey = key('ORIGIN_KEY');
const probe = createSocket('udp4');
probe.on('message', (msg, from) => {
	if (msg.length !== 96) return;
	const nonce = msg.subarray(0, 32).toString('ascii');
	if (
		!/^[0-9a-f]{32}$/.test(nonce) ||
		!timingSafeEqual(msg.subarray(32), Buffer.from(mac(originKey, 'ping:' + nonce)))
	)
		return;
	probe.send(mac(originKey, 'pong:' + nonce), from.port, from.address);
});
probe.bind(51127, bind);
const sfu = forwarding({ bind, ingress, last: 51126 });
serve({
	key: originKey,
	host: bind,
	port: 8091,
	processRequest: async (msg) => {
		if (msg.op === 'probe') return echoProbe(bind, ingress, msg.hello);
		if (msg.op === 'health')
			return {
				ingress,
				host: machine(),
				people: sfu.people(),
				artifact: runningDigest,
				bridge: sfu.bridge(msg.scope),
				sessions: sfu.count(),
				rooms: sfu.rooms(),
				load: loadavg()[0] / availableParallelism(),
			};

		return sfu.handle(msg);
	},
});
