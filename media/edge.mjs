import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { createSocket } from 'node:dgram';
import { key, serve } from './control.mjs';
import { control, mac } from '../shared/media-gateway.js';
const {
	ENTRY_ADDRESS: ingress,
	ORIGIN_CONTROL: controlUrl,
	MEDIA_INTERFACE: iface = 'eth0',
	MEDIA_STATE: stateFile = '/var/lib/veilroom/state.json',
} = process.env;
if (!isIPv4(ingress) || !/^[a-z0-9.-]+$/.test(iface)) throw Error('Invalid ingress configuration');
const origin = { control: controlUrl, key: key('ORIGIN_KEY') };
const turnKey = key('TURN_SECRET'),
	edgeKey = key('EDGE_KEY');
if (new Set([origin.key, turnKey, edgeKey]).size !== 3) throw Error('Use separate keys');
const leases = new Map();
const valid = (p) =>
	['active', 'off', 'drain'].includes(p.state) &&
	[p.weight, p.capacity, p.limitGB, p.maxSessions].every(Number.isSafeInteger) &&
	p.weight >= 1 &&
	p.weight <= 10 &&
	p.capacity > 0 &&
	p.capacity <= 100000 &&
	p.limitGB >= 0 &&
	p.limitGB <= 1000000 &&
	p.maxSessions > 0 &&
	p.maxSessions <= 64;
const month = () => new Date().toISOString().slice(0, 7);
const state = existsSync(stateFile)
	? JSON.parse(readFileSync(stateFile, 'utf8'))
	: {
			month: month(),
			bytes: 0,
			state: 'active',
			weight: 1,
			capacity: Number(process.env.CAPACITY_MBPS || 100),
			limitGB: Number(process.env.LIMIT_GB || 500),
			maxSessions: Number(process.env.MAX_SESSIONS || 32),
		};
if (!valid(state) || !Number.isSafeInteger(state.bytes) || state.bytes < 0)
	throw Error('Invalid node policy');
function store() {
	writeFileSync(stateFile + '.tmp', JSON.stringify(state), { mode: 0o600 });
	renameSync(stateFile + '.tmp', stateFile);
}
store();
const read = (name) =>
	Number(readFileSync('/sys/class/net/' + iface + '/statistics/' + name, 'utf8'));
let last = read('tx_bytes'),
	previous = Date.now(),
	mbps = 0,
	failed = false,
	dirty = false;
const blocked = () =>
	failed || state.state === 'off' || (state.limitGB > 0 && state.bytes >= state.limitGB * 1e9);
function sample() {
	try {
		if (state.month !== month()) {
			state.month = month();
			state.bytes = 0;
			dirty = true;
		}
		const now = Date.now(),
			tx = read('tx_bytes'),
			diff = tx < last ? tx : tx - last;
		if (!Number.isSafeInteger(tx)) throw Error();
		state.bytes += diff;
		dirty ||= diff > 0;
		mbps = (diff * 0.008) / Math.max(1, now - previous);
		last = tx;
		previous = now;
		if (dirty) {
			store();
			dirty = false;
		}
		failed = false;
	} catch {
		failed = true;
	}
	for (const [id, until] of leases) if (until < Date.now()) leases.delete(id);
}
setInterval(sample, 5000).unref();
function turnReady() {
	return new Promise((resolve) => {
		const socket = createSocket('udp4');
		const req = Buffer.alloc(20);
		req.writeUInt16BE(1);
		req.writeUInt32BE(0x2112a442, 4);
		randomBytes(12).copy(req, 8);
		let done = false;
		const end = (value) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			socket.close();
			resolve(value);
		};
		const timer = setTimeout(() => end(false), 600);
		socket.once('error', () => end(false));
		socket.on('message', (b) => {
			if (b.length >= 20 && b.readUInt16BE() === 257 && b.subarray(8, 20).equals(req.subarray(8)))
				end(true);
		});
		socket.send(req, 3478, '127.0.0.1');
	});
}
function probeRoute() {
	return new Promise((resolve) => {
		const socket = createSocket('udp4');
		const nonce = randomBytes(16).toString('hex');
		const start = performance.now();
		let done = false;
		const finish = (result) => {
			if (!done) {
				done = true;
				clearTimeout(timer);
				socket.close();
				resolve(result);
			}
		};
		const timer = setTimeout(() => finish(null), 1000);
		socket.once('error', () => finish(null));
		socket.on('message', (b) => {
			if (b.toString() === mac(origin.key, 'pong:' + nonce)) finish(performance.now() - start);
		});
		socket.send(nonce + mac(origin.key, 'ping:' + nonce), 51127, '127.0.0.1');
	});
}
let lastProbe,
	loss = 0,
	jitter = 0,
	busy = 0;
async function health() {
	const [turn, r, delta] = await Promise.all([
		turnReady(),
		control(origin, { op: 'health' }, 1200).catch(() => null),
		probeRoute(),
	]);
	if (delta !== null) {
		if (lastProbe !== undefined)
			jitter = Math.round(0.8 * jitter + 0.2 * Math.abs(delta - lastProbe));
		lastProbe = delta;
	}
	loss = 0.9 * loss + (delta === null ? 10 : 0);
	const sfu = delta !== null && !!r && r.ingress === ingress;
	return {
		ingress,
		turn,
		sfu,
		ms: delta,
		load: sfu ? r.load : 0,
		sessions: (sfu ? r.sessions : 0) + leases.size,
		rooms: sfu ? r.rooms : 0,
		loss,
		jitter,
		mbps,
		uptime: Math.floor(process.uptime()),
		...state,
		exhausted: failed || (state.limitGB > 0 && state.bytes >= state.limitGB * 1e9),
		usedGB: state.bytes / 1e9,
	};
}
serve({
	key: edgeKey,
	host: process.env.CONTROL_BIND || '127.0.0.1',
	port: 8090,
	processRequest: async (msg) => {
		if (msg.op === 'health') return health();
		if (msg.op === 'policy') {
			if (!valid(msg)) throw Error();
			const { state: mode, capacity, limitGB, maxSessions, weight } = msg;
			Object.assign(state, { state: mode, capacity, limitGB, maxSessions, weight });
			try {
				store();
			} catch {
				failed = true;
				dirty = true;
				throw Error();
			}
			return health();
		}
		if (msg.op === 'release' || msg.op === 'tracks/close') return control(origin, msg);
		if (blocked()) throw Error();
		if (
			!Number.isSafeInteger(msg.expires) ||
			msg.expires <= Date.now() ||
			msg.expires > Date.now() + 3600000
		)
			throw Error();
		if (['session', 'turn'].includes(msg.op)) {
			const report = await health();
			if (
				blocked() ||
				report.sessions + busy >= state.maxSessions ||
				mbps >= state.capacity ||
				report.load >= 1 ||
				!report[msg.op === 'turn' ? 'turn' : 'sfu']
			)
				throw Error();
		}
		if (msg.op === 'turn') {
			const ttl = Math.min(3300, Math.floor((msg.expires - Date.now()) / 1000));
			const username = Math.floor(msg.expires / 1000) + ':' + randomBytes(16).toString('hex');
			leases.set(username, msg.expires);
			return {
				ttl,
				username,
				credential: createHmac('sha1', turnKey).update(username).digest('base64'),
			};
		}
		if (!['session', 'tracks/new', 'renegotiate'].includes(msg.op)) throw Error();
		busy++;
		try {
			return await control(origin, msg, 7000);
		} finally {
			busy--;
		}
	},
});
