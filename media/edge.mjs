import { turnLeases } from './turn-leases.mjs';
import { admissions } from './admission.mjs';
import { runningDigest } from './release.mjs';
import { forwardPipe } from './bridge.mjs';
import { pressureMonitor } from './pressure.mjs';
import { machine, counters, samples } from './metrics.mjs';
import { randomBytes } from 'node:crypto';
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
const leases = turnLeases(turnKey);
// This is only the configured reservation ceiling. Actual allocations are
// always subject to coturn admission. Missing native configuration is unknown.
const totalRate = Number(process.env.TURN_BPS),
	allocationRate = Number(process.env.TURN_MAX_BPS);
const turnSlots =
	Number.isSafeInteger(totalRate) &&
	totalRate > 0 &&
	Number.isSafeInteger(allocationRate) &&
	allocationRate > 0
		? Math.min(96, Math.floor(totalRate / allocationRate))
		: 0;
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
			maxSessions: Number(process.env.MAX_SESSIONS || 48),
		};
if (!valid(state) || !Number.isSafeInteger(state.bytes) || state.bytes < 0)
	throw Error('Invalid node policy');
function store() {
	writeFileSync(stateFile + '.tmp', JSON.stringify(state), { mode: 0o600 });
	renameSync(stateFile + '.tmp', stateFile);
}
store();
const metrics = samples(state);
const pressure = pressureMonitor();
const combined = process.env.MEDIA_COLOCATED === '1';
state.originLimitGB ??= 0;
state.originState ??= 'active';
state.originBytes ??= 0;
let mbps = 0,
	failed = false;
const blocked = () =>
	failed || state.state === 'off' || (state.limitGB > 0 && state.bytes >= state.limitGB * 1e9);
const full = () => state.originLimitGB > 0 && state.originBytes >= state.originLimitGB * 1e9;
function sample() {
	try {
		if (state.month !== month()) {
			state.month = month();
			state.bytes = 0;
			state.originBytes = 0;
		}
		const countersNow = counters();
		const host = machine();
		pressure.sample(host.cpu);
		const tx = metrics.sample(Date.now(), host, countersNow, combined);
		if (!Number.isSafeInteger(tx)) throw Error();
		state.bytes += tx;
		mbps = metrics.current().outMbps;
		store();
		failed = combined && !countersNow;
	} catch {
		failed = true;
	}
	leases.sweep();
}
sample();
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
async function health(check = false, details = false, scope) {
	const [turn, r, delta] = await Promise.all([
		turnReady(),
		control(origin, { op: 'health', scope }, 1200).catch(() => null),
		probeRoute(),
	]);
	if (delta !== null) {
		if (lastProbe !== undefined)
			jitter = Math.round(0.8 * jitter + 0.2 * Math.abs(delta - lastProbe));
		lastProbe = delta;
	}
	loss = 0.9 * loss + (delta === null ? 10 : 0);
	const counted =
		r?.signatureValid === true &&
		r.ingress === ingress &&
		Number.isSafeInteger(r.sessions) &&
		r.sessions >= 0 &&
		r.sessions <= 64;
	const sfu = delta !== null && counted;
	if (check)
		state.originBytes += metrics.probe(
			Date.now(),
			!combined && r?.host ? r.host : null,
			sfu,
			turn,
			r?.bridge?.bytes
		);
	const { history, ...policy } = state;
	const edge = pressure.current();
	const originLoad = Number.isFinite(r?.load) && r.load >= 0 ? r.load : 1;

	return {
		ingress,
		turn,
		sfu,
		ms: delta,
		// Older routers use load for both paths. Only SFU needs the origin.
		load: sfu ? Math.max(edge.load, originLoad) : edge.load,
		turnLoad: edge.load,
		sessions: (counted ? r.sessions : 0) + leases.size,
		rooms: counted ? r.rooms : 0,
		loss,
		jitter,
		mbps,
		uptime: Math.floor(process.uptime()),
		...policy,
		combined,
		people: r?.people ?? 0,
		bridge: r?.bridge ?? null,
		artifact: runningDigest,
		originArtifact: counted ? r.artifact : null,
		maintenance: state.maintenance === true,
		turnLeases: leases.size,
		turnSlots,
		current: {
			...metrics.current(),
			edgeCpu: edge.serviceCpu,
			edgeScoped: edge.scoped,
			edgeLoop: edge.loopBusy,
			sfuCpu: r?.serviceCpu,
			sfuScoped: r?.scoped,
			sfuLoop: r?.loopBusy,
			sfuWorkers: r?.workers,
			workerSessions: r?.workerSessions,
			workerLoops: r?.workerLoops,
			sfuHostCpu: r?.host?.cpu,
		},
		originUsedGB: state.originBytes / 1e9,
		originExhausted: full(),
		...(details ? { history } : {}),
		exhausted: failed || (state.limitGB > 0 && state.bytes >= state.limitGB * 1e9),
		usedGB: state.bytes / 1e9,
	};
}
let checking = false;
async function monitor() {
	if (checking) return;
	checking = true;
	try {
		await health(true);
	} finally {
		checking = false;
	}
}
monitor().catch(() => {});
setInterval(() => monitor().catch(() => {}), 15000).unref();
const admission = admissions(
	() => health(),
	(msg, report, issued) => {
		const turn = msg.op === 'turn';
		return (
			!blocked() &&
			msg.expires > Date.now() &&
			report.originArtifact &&
			(turn || (state.originState !== 'off' && !full())) &&
			(report.sessions + issued < state.maxSessions || (turn && leases.canReuse(msg))) &&
			mbps < state.capacity &&
			(turn ? report.turnLoad : report.load) < 1 &&
			(turn ? report.turn : report.sfu)
		);
	},
	(msg) => {
		if (msg.op === 'session') return control(origin, msg, 7000);
		return leases.issue(msg);
	}
);
serve({
	key: edgeKey,
	host: process.env.CONTROL_BIND || '127.0.0.1',
	port: 8090,
	processRequest: async (msg) => {
		if (msg.op === 'health') return health(false, msg.details === true, msg.scope);
		if (msg.op === 'originPolicy') {
			if (state.maintenance) throw Error('Draining');
			if (
				!['active', 'drain', 'off'].includes(msg.state) ||
				!Number.isSafeInteger(msg.limitGB) ||
				msg.limitGB < 0 ||
				msg.limitGB > 1000000 ||
				combined
			)
				throw Error();
			state.originState = msg.state;
			state.originLimitGB = msg.limitGB;
			store();
			return health();
		}
		if (msg.op === 'maintenance') {
			if (typeof msg.enabled !== 'boolean') throw Error('Invalid transition');
			if (msg.enabled) {
				if (state.state === 'off') throw Error('Stopped');
				state.previous = state.previous || state.state;
				state.maintenance = true;
				state.state = 'drain';
			} else {
				state.state = state.previous || state.state;
				delete state.previous;
				delete state.maintenance;
			}
			store();
			return health();
		}
		if (msg.op === 'policy') {
			if (state.maintenance) throw Error('Maintenance underway');
			if (!valid(msg)) throw Error();
			const { state: mode, capacity, limitGB, maxSessions, weight } = msg;
			Object.assign(state, { state: mode, capacity, limitGB, maxSessions, weight });
			try {
				store();
			} catch {
				failed = true;

				throw Error();
			}
			return health();
		}
		if (msg.op === 'release') {
			leases.release(msg);
			admission.cancel(msg);
			if (msg.turnOnly === true) return {};
		}
		if (msg.op === 'release' || msg.op === 'retire' || msg.op === 'tracks/close')
			return control(origin, msg);
		if (blocked() || (msg.op !== 'turn' && (state.originState === 'off' || full()))) throw Error();
		if (
			!Number.isSafeInteger(msg.expires) ||
			msg.expires <= Date.now() ||
			msg.expires > Date.now() + 3600000
		)
			throw Error();
		if (msg.op === 'pipe') return forwardPipe(origin, msg);
		if (msg.op === 'renew' && state.maintenance) throw Error('Draining');
		if (msg.op === 'renew') {
			const until = msg.body?.until;
			if (!Number.isSafeInteger(until) || until <= msg.expires || until > Date.now() + 3600000)
				throw Error();
			const response = await control(origin, msg);
			if (response.until === until) leases.renew(msg, until);
			return response;
		}
		if (msg.op === 'probe') {
			if (
				state.state !== 'active' ||
				state.originState !== 'active' ||
				busy >= 18 ||
				mbps >= state.capacity
			)
				throw Error();
			busy++;
			try {
				return await control(origin, { op: 'probe', hello: msg.hello }, 1900);
			} finally {
				busy--;
			}
		}
		if (['session', 'turn'].includes(msg.op)) return admission.start(msg);
		if (!['tracks/new', 'renegotiate'].includes(msg.op)) throw Error();
		return control(origin, msg, 7000);
	},
});
