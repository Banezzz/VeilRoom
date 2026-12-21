import { candidates, globalPool, regionFor } from './directory.js';
import { GLOBAL_PROBES } from '../shared/media-pool.js';
import { MEDIA_DIGEST } from '../shared/media-release.js';
import { bridgeTracks } from './topology.js';
import { LEASE_MS } from '../shared/meeting.js';
import { probeNodes, retryableProbe, startProbes, saveMeasurements } from './probes.js';
import { routeSnapshot } from './activity.js';
import {
	providers,
	inspectNode,
	inspectPool,
	selectRoute,
	nodeRequest,
	eligible,
} from './providers.js';
import { liveTraffic, budgetSnapshot } from './traffic.js';
import { monitoringEnabled } from './usage.js';
import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const REALTIME = 'https://rtc.live.cloudflare.com/v1';
const MAX_SFU_SESSIONS = 6;
const issuing = new WeakMap();
// The first receivers join before the final room size is known. On an
// opted-in video seat, check that the selected private gateway can afford
// a full room and two allocations per credential. Never ask a different
// gateway or consume the cloud budget. Share one lookup for the opening pair.
const admissionChecks = new WeakMap();
function initialTransport(node, lease) {
	const saved = admissionChecks.get(lease);
	if (saved?.node === node.id && saved.until > Date.now()) return saved.result;
	const result = inspectNode(node, undefined, false, undefined, 1250)
		.then(
			(n) =>
				n.verified &&
				n.current?.measured &&
				!n.maintenance &&
				eligible(n, 'sfu') &&
				eligible(n, 'turn') &&
				n.maxSessions >= 64 &&
				n.sessions + 2 <= n.maxSessions * 0.75 &&
				n.mbps + 3 <= n.capacity * 0.75 &&
				n.load < 0.75 &&
				n.turnLoad < 0.75 &&
				Number.isSafeInteger(n.turnSlots) &&
				n.turnSlots >= 64 &&
				n.turnSlots <= 96 &&
				Number.isSafeInteger(n.turnLeases) &&
				n.turnLeases >= 0 &&
				(n.turnLeases + 1) * 2 <= n.turnSlots * 0.75
		)
		.catch(() => false);
	admissionChecks.set(lease, { node: node.id, until: Date.now() + 5000, result });
	return result;
}
// Reclaiming a live transport must not turn its concurrent limit into
// unlimited creation. These windows are per server-issued seat, never per IP.
const seatWindows = new WeakMap();
function chargeSession(lease, standby) {
	const minute = Math.floor(Date.now() / 60000);
	const window = seatWindows.get(lease);
	const used = window?.minute === minute ? window.count : 0;
	if (used >= (standby ? 4 : MAX_SFU_SESSIONS)) return false;
	seatWindows.set(lease, { minute, count: used + 1 });
	return true;
}
const proofs = new WeakMap();
const MAX_BODY_BYTES = 256 * 1024;
const SESSION_PATH =
	/^\/api\/calls\/sfu\/sessions\/([a-fA-F0-9]{32}(?:[a-fA-F0-9]{32})?)\/(tracks\/new|renegotiate|tracks\/close|ice|retire)$/;
const isId = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id);
const isSession = (id) => typeof id === 'string' && /^(?:[a-f0-9]{32}){1,2}$/i.test(id);
const isSecret = (value) => typeof value === 'string' && /^[!-~]{16,512}$/.test(value);
const digest = (value) => createHash('sha256').update(value).digest();

function validCode(env, code) {
	return (
		typeof code === 'string' &&
		/^[a-zA-Z0-9_-]{32,128}$/.test(code) &&
		![
			env.MEDIA_TICKET_KEY,
			env.TURN_KEY_ID,
			env.SFU_APP_ID,
			env.TURN_KEY_API_TOKEN,
			env.SFU_APP_SECRET,
			env.CALL_ACCOUNT_ID,
			env.CALL_ANALYTICS_TOKEN,
		].includes(code)
	);
}

function authorized(request, code) {
	const auth = request.headers.get('Authorization') || '';
	return auth.length <= 135 && timingSafeEqual(digest(auth), digest('Bearer ' + code));
}

function cloudFeatures(env) {
	const enabled =
		env.CALL_HOST_ACCESS === 'public' ||
		(validCode(env, env.CALL_ACCESS_CODE) && env.CALL_ACCESS_CODE !== env.CALL_USAGE_CODE);
	return {
		relay: enabled && isId(env.TURN_KEY_ID) && isSecret(env.TURN_KEY_API_TOKEN),
		sfu: enabled && isId(env.SFU_APP_ID) && isSecret(env.SFU_APP_SECRET),
	};
}

function features(env) {
	const { mode, nodes } = providers(env);
	const cloud = cloudFeatures(env);
	const allowed =
		env.CALL_HOST_ACCESS === 'public' ||
		(validCode(env, env.CALL_ACCESS_CODE) && env.CALL_ACCESS_CODE !== env.CALL_USAGE_CODE);
	if (mode === 'cloudflare') return cloud;
	const fallback =
		mode === 'hybrid' &&
		!!(env.CALL_ANALYTICS_TOKEN && env.CALL_ACCOUNT_ID && configuredMonitor(env));
	return {
		relay: allowed && (nodes.some((n) => n.turn) || (fallback && cloud.relay)),
		sfu: allowed && (nodes.some((n) => n.sfu) || (fallback && cloud.sfu)),
	};
}
function json(data, status = 200) {
	return Response.json(data, {
		status,
		headers: { 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' },
	});
}

const fail = (status) => json({ error: 'call_request_failed' }, status);

// No user, IP or room identifier is retained. Isolate limits reset on eviction
// and are a burst guard, not a global usage budget.
const bursts = new Map();
const controlBursts = new WeakMap();
function localControlLimit(lease) {
	const minute = Math.floor(Date.now() / 60000);
	let bucket = controlBursts.get(lease);
	if (!bucket || bucket.minute !== minute) {
		bucket = { minute, count: 0 };
		controlBursts.set(lease, bucket);
	}
	// One roster change can require close + subscribe + answer per receiver.
	return ++bucket.count <= 160;
}

// These bounded pools are only for self-hosted sessions authorized by
// the room. A full 16-seat restore costs 32 openings. Speculative work
// must never consume the budget for a subsequent emergency handoff.
const privateLimits = new Map([
	['private-standby', 64],
	['private-spare-retry', 16],
	['private-move', 40],
	['private-failover', 96],
	['private-repair', 64],
	// Three successive private paths can each need 16 relay attempts.
	// A failed provider request is still charged. Keep room for one retry wave.
	['private-ice', 64],
	['private-spare-ice', 32],
	['private-probe-retry', 16],
]);
function privateLane(meta, lease, ticket) {
	const path = lease.route || meta?.mediaRoute;
	if (!path || path === 'cloud') return;
	if (meta.preparing?.id === ticket.meetingId)
		return meta.preparing.reason === 'standby'
			? lease.retired
				? 'private-spare-retry'
				: 'private-standby'
			: 'private-move';
	if (lease.recoveryUntil > Date.now()) return 'private-failover';
	if (lease.retired) return 'private-repair';
}
async function withinLimit(env, bucket, recovering = false, lane) {
	const scope =
		lane || (recovering && ['session', 'turn'].includes(bucket) ? 'recovery-' + bucket : bucket);
	const minute = Math.floor(Date.now() / 60000);
	if (bursts.get(scope)?.minute !== minute) bursts.set(scope, { minute, count: 0 });
	const current = bursts.get(scope);
	// Each SFU member creates a publisher and a subscriber.
	const limit =
		privateLimits.get(scope) ?? (bucket === 'control' ? 600 : bucket === 'session' ? 40 : 20);
	if (++current.count > limit) return false;
	if (bucket !== 'control' && env.CALL_LIMITER) {
		return (await env.CALL_LIMITER.limit({ key: bucket })).success === true;
	}
	return true;
}

// Only the encrypted room control plane accepts the deployment access code.
// A temporary admission ticket is signed with a provider secret that neither
// the host nor participants receive, so knowing the code cannot mint tickets.
function signature(env, mode, data) {
	const sfu = mode.endsWith('sfu');
	const multi = providers(env).nodes.length > 0;
	const key = multi ? env.MEDIA_TICKET_KEY : sfu ? env.SFU_APP_SECRET : env.TURN_KEY_API_TOKEN;
	const resource = multi ? 'pool' : sfu ? env.SFU_APP_ID : env.TURN_KEY_ID;
	return createHmac('sha256', key)
		.update(
			'nodecrypt:room-ticket:v1:' + resource + ':' + (env.CALL_ACCESS_CODE || '') + ':' + data
		)
		.digest();
}

export function meetingAccess(env, objectId) {
	const offered = features(env);
	return {
		publicHosts: env.CALL_HOST_ACCESS === 'public',
		metered:
			(providers(env).nodes.length > 0 || monitoringEnabled(env)) && (offered.sfu || offered.relay),
		available(connection) {
			return (
				!!objectId && (connection === 'sfu' ? offered.sfu : connection === 'relay' && offered.relay)
			);
		},
		authorize(code) {
			return (
				(offered.sfu || offered.relay) &&
				validCode(env, env.CALL_ACCESS_CODE) &&
				typeof code === 'string' &&
				code.length <= 128 &&
				timingSafeEqual(digest(code), digest(env.CALL_ACCESS_CODE))
			);
		},
		issue(memberId, meta, lease) {
			const payload = [
				'nc1',
				meta.mode,
				objectId,
				memberId,
				meta.meetingId,
				lease.epoch,
				lease.until,
			].join('.');
			return payload + '.' + signature(env, meta.mode, payload).toString('hex');
		},
	};
}

export function readMeetingTicket(env, authorization) {
	if (
		typeof authorization !== 'string' ||
		authorization.length > 320 ||
		!authorization.startsWith('Bearer nc1.')
	)
		return null;
	const value = authorization.slice(7);
	const [version, mode, objectId, memberId, meetingId, epoch, until, mac, ...extra] =
		value.split('.');
	if (
		extra.length ||
		version !== 'nc1' ||
		!['sfu', 'voice-sfu', 'relay', 'voice-relay'].includes(mode) ||
		!/^[a-f0-9]{64}$/.test(objectId) ||
		!/^[a-f0-9]{16}$/.test(memberId) ||
		!isId(meetingId) ||
		!isId(epoch) ||
		!/^\d{13}$/.test(until) ||
		Number(until) <= Date.now() ||
		!/^[a-f0-9]{64}$/.test(mac)
	)
		return null;
	const offered = features(env);
	if (!(mode.endsWith('sfu') ? offered.sfu : offered.relay)) return null;
	const expected = signature(env, mode, value.slice(0, value.lastIndexOf('.')));
	if (!timingSafeEqual(expected, Buffer.from(mac, 'hex'))) return null;
	return { objectId, memberId, meetingId, epoch, mode, expires: Number(until) };
}

function ownerMac(env, ticket, sessionId) {
	return signature(
		env,
		ticket.mode,
		['session', ticket.meetingId, ticket.memberId, ticket.epoch, sessionId].join('.')
	);
}

function ownsSession(env, ticket, sessionId, token) {
	return (
		/^[a-f0-9]{64}$/.test(token) &&
		timingSafeEqual(ownerMac(env, ticket, sessionId), Buffer.from(token, 'hex'))
	);
}

// Enforce the limit while reading, including requests without Content-Length.
async function readBody(request, maxBytes) {
	if (Number(request.headers.get('Content-Length')) > maxBytes) return null;
	if (!request.body) return {};
	const reader = request.body.getReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let text = '';
	let size = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				await reader.cancel();
				return null;
			}
			text += decoder.decode(value, { stream: true });
		}
		if (!size) return {};
		if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type'))) return null;
		return JSON.parse(text + decoder.decode());
	} catch {
		return null;
	}
}

function fields(obj, ...names) {
	return (
		obj !== null &&
		typeof obj === 'object' &&
		!Array.isArray(obj) &&
		Object.keys(obj).length === names.length &&
		names.every((name) => Object.hasOwn(obj, name))
	);
}

function sdp(value, type) {
	return (
		fields(value, 'type', 'sdp') &&
		value.type === type &&
		typeof value.sdp === 'string' &&
		value.sdp.startsWith('v=0')
	);
}

function validMid(mid) {
	return typeof mid === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(mid);
}

function validBody(action, body) {
	if (action === 'session' || action === 'turn' || action === 'ice' || action === 'retire')
		return fields(body);
	if (action === 'renegotiate') {
		return fields(body, 'sessionDescription') && sdp(body.sessionDescription, 'answer');
	}
	const tracks = body?.tracks;
	if (!Array.isArray(tracks) || !tracks.length || tracks.length > 40) return false;
	if (action === 'tracks/close') {
		return (
			fields(body, 'tracks', 'sessionDescription', 'force') &&
			body.force === false &&
			sdp(body.sessionDescription, 'offer') &&
			tracks.every((track) => fields(track, 'mid') && validMid(track.mid))
		);
	}
	if (
		!tracks.every(
			(track) =>
				typeof track?.trackName === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(track.trackName)
		)
	)
		return false;
	if (tracks[0].location === 'local') {
		return (
			fields(body, 'tracks', 'sessionDescription') &&
			sdp(body.sessionDescription, 'offer') &&
			tracks.every(
				(t) =>
					fields(t, 'location', 'mid', 'trackName') && t.location === 'local' && validMid(t.mid)
			)
		);
	}
	return (
		fields(body, 'tracks') &&
		tracks.every(
			(t) =>
				fields(t, 'location', 'sessionId', 'trackName') &&
				t.location === 'remote' &&
				isSession(t.sessionId)
		)
	);
}

function route(path) {
	if (path === '/api/calls/probe') return { action: 'probe', method: 'POST' };
	if (path === '/api/calls/probe/report') return { action: 'reportProbe', method: 'POST' };
	if (path === '/api/calls/renew') return { action: 'renew', method: 'POST' };
	if (path === '/api/calls/turn') return { action: 'turn', method: 'POST' };
	if (path === '/api/calls/sfu/sessions/new') return { action: 'session', method: 'POST' };
	const match = SESSION_PATH.exec(path);
	if (!match) return null;
	return {
		sessionId: match[1],
		action: match[2],
		method: ['tracks/new', 'ice', 'retire'].includes(match[2]) ? 'POST' : 'PUT',
	};
}

async function upstream(path, method, secret, body) {
	const response = await fetch(REALTIME + path, {
		method,
		headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' },
		body: JSON.stringify(body),
		redirect: 'manual',
		signal: AbortSignal.timeout(10000),
	});
	if (!response.ok) throw new Error('Realtime unavailable');
	return response.json();
}

async function turnCredentials(env, ttl) {
	const result = await upstream(
		'/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate-ice-servers',
		'POST',
		env.TURN_KEY_API_TOKEN,
		{ ttl }
	);
	const iceServers = [];
	for (const { urls, username, credential } of result.iceServers) {
		if (!Array.isArray(urls) || !username || !credential) continue;
		const relayURLs = urls.filter((url) =>
			/^turns?:turn\.cloudflare\.com:\d+\?transport=(tcp|udp)$/.test(url)
		);
		if (relayURLs.length) iceServers.push({ urls: relayURLs, username, credential });
	}
	return iceServers.length ? json({ iceServers, ttl }) : fail(502);
}

function configuredMonitor(env) {
	return validCode(env, env.CALL_USAGE_CODE) && env.CALL_USAGE_CODE !== env.CALL_ACCESS_CODE;
}

// Scope expensive signed reads to a single operator-selected window. Only
// authenticated configuration can name or address a node.
const PAGE_SIZE = 10;
const validPage = (n) => Number.isSafeInteger(n) && n > 0 && n <= 100;
async function operatorPage(pool, requested = 1, concurrency = 5) {
	const total = pool.length;
	// A running dashboard can outlive a reduction in the pool size.
	const number = Math.min(requested, Math.max(1, Math.ceil(total / PAGE_SIZE)));
	const page = pool.slice((number - 1) * PAGE_SIZE, number * PAGE_SIZE);
	const nodes = await inspectPool(page, { details: true, concurrency });
	for (const [i, n] of page.entries()) {
		if (typeof n.region === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(n.region))
			nodes[i].region = n.region;
	}
	return { nodes, ...(total > PAGE_SIZE ? { nodePage: { number, size: PAGE_SIZE, total } } : {}) };
}

async function handleUsage(request, env, editing = false) {
	if (request.method !== 'POST') return fail(405);
	const code = env.CALL_USAGE_CODE;
	if (!configuredMonitor(env)) return fail(404);
	if (!authorized(request, code)) return fail(401);
	const body = await readBody(request, editing ? 96 : 32);
	const keys = editing ? ['stopGB'] : [];
	if (!fields(body, ...keys) && !(fields(body, ...keys, 'page') && validPage(body.page)))
		return fail(400);
	if (
		editing &&
		(!Number.isInteger(body.stopGB) ||
			body.stopGB < 0 ||
			body.stopGB > Number(env.CALL_STOP_GB ?? 950))
	)
		return fail(400);
	try {
		if (!(await withinLimit(env, 'report'))) return fail(429);
		const activity = await routeSnapshot(env);
		const pool = providers(env);
		if (pool.mode === 'self-hosted') {
			if (editing) return fail(405);
			return json({ mode: pool.mode, ...(await operatorPage(pool.nodes, body.page)), activity });
		}
		const [usage, traffic, page] = await Promise.all([
			budgetSnapshot(env, editing ? body.stopGB : undefined).catch(() => null),
			liveTraffic(env),
			operatorPage(pool.nodes, body.page, 4),
		]);
		if (!usage) {
			if (!editing && page.nodes.length)
				return json({ mode: pool.mode, ...page, activity, cloudUnavailable: true });
			return fail(503);
		}
		return json({
			...usage,
			traffic,
			activity,
			...(page.nodes.length ? { mode: pool.mode, ...page } : {}),
		});
	} catch {
		return fail(503);
	}
}

export async function handleCallRequest(request, env, url, room) {
	const origin = request.headers.get('Origin');
	if ((origin !== null || request.method !== 'GET') && origin !== url.origin) return fail(403);
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
		return fail(403);
	if (url.search || request.headers.has('Upgrade')) return fail(400);
	if (url.pathname === '/stats/api/nodes') {
		if (request.method !== 'POST') return fail(405);
		if (!configuredMonitor(env) || !authorized(request, env.CALL_USAGE_CODE)) return fail(401);
		if (!(await withinLimit(env, 'report'))) return fail(429);
		const { nodes, mode } = providers(env);
		const edit = await readBody(request, 256);
		if (fields(edit, 'page')) {
			if (!validPage(edit.page)) return fail(400);
			return json({ mode, ...(await operatorPage(nodes, edit.page)) });
		}
		if (fields(edit, 'id', 'origin', 'state', 'limitGB') && edit.origin === true) {
			const node = nodes.find((n) => n.id === edit.id);
			if (
				!node ||
				!['active', 'drain', 'off'].includes(edit.state) ||
				!Number.isSafeInteger(edit.limitGB) ||
				edit.limitGB < 0 ||
				edit.limitGB > 1000000
			)
				return fail(400);
			const result = await inspectNode(node, {
				origin: true,
				state: edit.state,
				limitGB: edit.limitGB,
			});
			if (!result.ok || result.originState !== edit.state || result.originLimitGB !== edit.limitGB)
				return fail(503);
		} else if (!fields(edit)) {
			if (
				!fields(edit, 'id', 'state', 'weight', 'capacity', 'limitGB', 'maxSessions') ||
				!nodes.some((n) => n.id === edit.id) ||
				!['active', 'drain', 'off'].includes(edit.state) ||
				![edit.weight, edit.capacity, edit.limitGB, edit.maxSessions].every(Number.isSafeInteger) ||
				edit.weight < 1 ||
				edit.weight > 10 ||
				edit.capacity < 1 ||
				edit.capacity > 100000 ||
				edit.limitGB < 0 ||
				edit.limitGB > 1000000 ||
				edit.maxSessions < 1 ||
				edit.maxSessions > 64
			)
				return fail(400);
			const { state, weight, capacity, limitGB, maxSessions } = edit;
			const result = await inspectNode(
				nodes.find((n) => n.id === edit.id),
				{ state, weight, capacity, limitGB, maxSessions }
			);
			if (!result.ok) return fail(503);
		}
		// Locate the edited node on the server rather than trusting a client cursor.
		const index = nodes.findIndex((n) => n.id === edit.id);
		const page = Math.floor(Math.max(0, index) / PAGE_SIZE) + 1;
		return json({ mode, ...(await operatorPage(nodes, page)) });
	}
	if (['/stats/api/usage', '/stats/api/policy'].includes(url.pathname)) {
		return handleUsage(request, env, url.pathname.endsWith('/policy'));
	}
	if (url.pathname === '/api/calls/release') {
		if (request.method !== 'GET') return fail(405);
		const prev = proofs.get(env);
		if (prev && Date.now() - prev.at < 30000) return json(prev);
		if (!(await withinLimit(env, 'reportProof'))) return fail(429);
		const directory = providers(env);
		const first = (Math.floor(Date.now() / 30000) * PAGE_SIZE) % (directory.nodes.length || 1);
		const nodes = globalPool(directory)
			? Array.from(
					{ length: PAGE_SIZE },
					(_, i) => directory.nodes[(first + i) % directory.nodes.length]
				)
			: directory.nodes;
		// Build verification can wait for a slow signed reply without delaying
		// admission or outage checks. The browser allows 6.5s for this request.
		const states = await inspectPool(nodes, { timeoutMs: 3500 });
		const result = {
			digest: MEDIA_DIGEST,
			total: nodes.length,
			...(globalPool(directory) ? { configured: directory.nodes.length } : {}),
			matching: states.filter((n) => n.verified && n.ok).length,
			at: Date.now(),
		};
		proofs.set(env, result);
		return json(result);
	}
	const available = features(env);
	if (url.pathname === '/api/calls') {
		if (['low', 'standard', 'high', 'auto'].includes(env.CALL_DEFAULT_QUALITY))
			available.quality = env.CALL_DEFAULT_QUALITY;
		const directory = providers(env);
		const count =
			directory.probing === false
				? 0
				: probeNodes(candidates(directory, { limit: GLOBAL_PROBES })).length;
		if (count) available.probes = count;
		return request.method === 'GET' ? json(available) : fail(405);
	}
	const target = route(url.pathname);
	if (!target) return fail(404);
	const { action, method, sessionId } = target;
	if (request.method !== method) return fail(405);
	const probing = action === 'probe' || action === 'reportProbe';
	const renewing = action === 'renew';
	if (!probing && !renewing && !(action === 'turn' ? available.relay : available.sfu))
		return fail(404);
	const ticket = readMeetingTicket(env, request.headers.get('Authorization'));
	if (!ticket) return fail(401);
	if (!probing && !renewing && ticket.mode.endsWith('relay') !== (action === 'turn'))
		return fail(403);
	// Route through the owning DO for live revocation and per-room SFU scope.
	// The DO repeats the validation rather than accepting a forwarded identity.
	if (!room) {
		try {
			const namespace = env.CHAT_ROOM;
			return await namespace.get(namespace.idFromString(ticket.objectId)).fetch(request);
		} catch {
			return fail(503);
		}
	}
	const lease = room.activePermit(ticket);
	if (!lease) return fail(403);
	if (
		sessionId &&
		(!lease.sessions.includes(sessionId) ||
			!ownsSession(env, ticket, sessionId, request.headers.get('X-Session-Token')))
	)
		return fail(403);

	try {
		if (probing) {
			const body = await readBody(request, 4096);
			if (!fields(body, 'values') || room.activePermit(ticket) !== lease) return fail(400);
			if (action === 'probe') {
				const lane = retryableProbe(lease) ? 'private-probe-retry' : undefined;
				if (!(await withinLimit(env, 'probe', false, lane))) return fail(429);
				const directory = providers(env);
				if (directory.probing === false) return fail(403);
				const selected = candidates(directory, {
					region: regionFor(directory, request.cf),
					meeting: ticket.meetingId,
					pinned: [room.mediaMeta(ticket)?.mediaRoute],
					limit: GLOBAL_PROBES,
				});
				const answers = await startProbes(probeNodes(selected), ticket, lease, body.values, () =>
					room.savePermit(ticket)
				);
				if (!answers || room.activePermit(ticket) !== lease) return fail(403);
				return json({ answers });
			}
			if (!saveMeasurements(lease, body.values)) return fail(400);
			room.savePermit(ticket);
			return json(lease.probeSingle ? { ok: true, recheck: true } : { ok: true });
		}
		const body = await readBody(request, sessionId ? MAX_BODY_BYTES : 256);
		if (renewing) {
			if (!fields(body) || room.activePermit(ticket) !== lease) return fail(403);
			if (lease.until - Date.now() > 12 * 60000) return fail(409);
		} else if (!validBody(action, body)) return fail(400);
		const meta = room.mediaMeta(ticket);
		const plan = meta?.preparing;
		const preparing = plan?.id === ticket.meetingId;
		const standby = preparing && plan.reason === 'standby';
		const shortTurn = request.headers.get('X-VeilRoom-Turn') === 'short';
		const assisted = standby && lease.receiveRelay && shortTurn && !lease.ready && !plan.ready;
		if (
			standby &&
			(renewing ||
				(action === 'ice' && (!assisted || lease.turns)) ||
				(action === 'retire' && (plan.ready || lease.ready)))
		)
			return fail(403);
		const privateSeat = sessionId && (lease.route || room.mediaMeta(ticket)?.mediaRoute);
		if (privateSeat && privateSeat !== 'cloud') {
			if (!localControlLimit(lease)) return fail(429);
		} else if (
			!(await withinLimit(
				env,
				sessionId ? 'control' : action,
				lease.recoveryUntil > Date.now(),
				action === 'session' ? privateLane(meta, lease, ticket) : undefined
			))
		)
			return fail(429);
		const cfg = providers(env);
		const cloud = cloudFeatures(env);
		const routeId = await selectRoute(
			env,
			room,
			ticket,
			ticket.mode.endsWith('sfu') ? cloud.sfu : cloud.relay,
			regionFor(cfg, request.cf)
		);
		if (!routeId || room.activePermit(ticket) !== lease) return fail(503);
		const node = cfg.nodes.find((n) => n.id === routeId);
		if (!node && routeId !== 'cloud') return fail(503);
		// Only a failed allocation at the selected private provider can request
		// a pressure check. No client-controlled flag can trigger a promotion.
		async function allocate(op) {
			try {
				return await nodeRequest(
					node,
					ticket,
					op,
					undefined,
					op === 'turn' && lease.shortTurn ? { shortTurn: true } : undefined
				);
			} catch (error) {
				if (
					!standby &&
					(action === 'ice' || (action === 'session' && lease.retired)) &&
					room.activePermit(ticket) === lease
				)
					room.repairDenied?.(ticket, node.id);
				throw error;
			}
		}
		if (action === 'retire') {
			if (!node?.sfu || !sessionId || room.activePermit(ticket) !== lease) return fail(403);
			// The gateway must acknowledge the exact scope, owner and ID first.
			await nodeRequest(node, ticket, action, sessionId, {});
			if (room.activePermit(ticket) !== lease) return fail(403);
			const index = lease.sessions.indexOf(sessionId);
			if (index >= 0) {
				lease.sessions.splice(index, 1);
				lease.retired = true;
				room.savePermit(ticket);
			}
			return json({});
		}
		// A private SFU seat can request relay assistance only for its own session
		// and only on the same gateway. No cloud spending or route change.
		if (action === 'ice') {
			if (!node?.turn || !node.sfu || !sessionId) return fail(403);
			if (!(await withinLimit(env, 'turn', false, standby ? 'private-spare-ice' : 'private-ice')))
				return fail(429);
		}
		// Enforce the shared budget only at issuance. Existing sessions can always close.
		if (
			!node &&
			monitoringEnabled(env) &&
			(renewing || action === 'turn' || action === 'session' || action === 'tracks/new')
		) {
			try {
				if (Number(env.CALL_STOP_GB) === 0) return json({ error: 'call_budget_reached' }, 429);
				if (!configuredMonitor(env)) return json({ error: 'call_usage_unavailable' }, 503);
				const usage = await budgetSnapshot(env);
				const exhausted =
					usage.blocked ||
					(cfg.mode === 'hybrid' && usage.account.turnBytes + usage.account.sfuBytes >= 900e9);
				if (exhausted) room.enforceLimit(ticket.memberId, true);
				if (exhausted || (usage.videoBlocked && !ticket.mode.startsWith('voice-')))
					return json({ error: 'call_budget_reached' }, 429);
			} catch {
				return json({ error: 'call_usage_unavailable' }, 503);
			}
		}
		if (room.activePermit(ticket) !== lease) return fail(403);
		if (renewing) {
			const until = Date.now() + LEASE_MS;
			if (node && ticket.mode.endsWith('relay')) {
				// TURN has no SFU session to extend. The subsequent /turn request
				// rotates credentials and enforces gateway capacity at issuance.
				const report = await inspectNode(node);
				if (report.maintenance || !eligible(report, 'turn', true)) return fail(503);
			} else if (node) {
				const ack = await nodeRequest(node, ticket, 'renew', undefined, { until });
				if (ack.until !== until) return fail(503);
			}
			if (room.activePermit(ticket) !== lease) return fail(403);
			const token = meetingAccess(env, ticket.objectId).issue(ticket.memberId, ticket, {
				...lease,
				until,
			});
			lease.until = until;
			lease.turns = 0;
			delete lease.turnRefresh;
			delete lease.shortTurn;
			room.savePermit(ticket);
			return json({ token, remaining: until - Date.now() });
		}
		const remaining = Math.ceil((ticket.expires - Date.now()) / 1000);
		if (action === 'turn' || action === 'ice') {
			// A grant may not oscillate between legacy long-lived issuance and
			// short windows. Pin the capability on first use, before provider I/O.
			if (node && lease.shortTurn === undefined) lease.shortTurn = shortTurn && lease.turns === 0;
			if (node && lease.shortTurn && !shortTurn) return fail(403);
			if (node && lease.shortTurn && lease.turnRefresh && Date.now() >= lease.turnRefresh) {
				delete lease.turnRefresh;
				lease.turns = 0;
			}
			if (standby && (lease.turns || lease.ready || plan.ready)) return fail(403);
			if (remaining < 60 || lease.turns >= 3) return fail(429);
			lease.turns++;
			room.savePermit(ticket);
			const grant = node ? await allocate('turn') : undefined;
			if (grant?.shortTurn && shortTurn && room.activePermit(ticket) === lease) {
				lease.turnRefresh ??= Date.now() + 105000;
				room.savePermit(ticket);
			}
			const result = node ? json(grant) : await turnCredentials(env, remaining);
			return room.activePermit(ticket) === lease ? result : fail(403);
		}
		if (action === 'tracks/new' && body.tracks[0].location === 'remote') {
			// A publisher may retire while a 16-person batch is in flight.
			// Reject the request atomically. Only return positions from the
			// caller's own request, never IDs or information about other rooms.
			const invalidTracks = [];
			for (const [index, track] of body.tracks.entries()) {
				if (!room.isRoomSession(ticket, track.sessionId)) invalidTracks.push(index);
			}
			if (invalidTracks.length) return json({ error: 'call_request_failed', invalidTracks }, 403);
		}
		const path =
			'/apps/' + env.SFU_APP_ID + '/sessions/' + (sessionId ? sessionId + '/' + action : 'new');
		if (sessionId) {
			if (node && action === 'tracks/new' && body.tracks[0].location === 'remote')
				body.tracks = bridgeTracks(cfg.nodes, room, ticket, node, body.tracks);
			const result = node
				? await nodeRequest(node, ticket, action, sessionId, body)
				: await upstream(path, method, env.SFU_APP_SECRET, body);
			return room.activePermit(ticket) === lease ? json(result) : fail(403);
		}
		// Reserve before awaiting the provider so parallel requests cannot exceed
		// the per-participant cap. No pending network operation enters an attachment.
		const pending = issuing.get(lease) || 0;
		if (pending + lease.sessions.length >= (standby ? 2 : MAX_SFU_SESSIONS)) return fail(429);
		if (node && !chargeSession(lease, standby)) return fail(429);
		issuing.set(lease, pending + 1);
		try {
			const checkPrimary =
				node?.turn &&
				node.sfu &&
				shortTurn &&
				ticket.mode === 'sfu' &&
				lease.standby &&
				!standby &&
				!lease.retired &&
				lease.sessions.length < 2;
			const data = node
				? await allocate('session')
				: await upstream(path, method, env.SFU_APP_SECRET, undefined);
			if (!isSession(data?.sessionId)) return fail(502);
			// Read after the opening is acknowledged. The report already
			// includes this session: reserve at most its partner and one TURN
			// credential. Sampling concurrently could count this opening twice.
			const primaryRelay = checkPrimary && (await initialTransport(node, lease));
			if (room.activePermit(ticket) !== lease) {
				// A late new session can race revocation of a whole generation.
				if (node) await nodeRequest(node, ticket, 'retire', data.sessionId, {}).catch(() => {});
				return fail(403);
			}
			lease.sessions.push(data.sessionId);
			room.savePermit(ticket);
			return json({
				sessionId: data.sessionId,
				...(node
					? {
							selfHosted: true,
							relayAvailable: node.turn,
							...(primaryRelay ? { primaryRelay: true } : {}),
							// Planned moves have a preparation deadline too. Only a live
							// recovery may request the additional failover relay. Planned
							// transports still use the normal verified primary budget.
							...(node.turn && (assisted || (!preparing && lease.recoveryUntil > Date.now()))
								? {
										receiveRelay: true,
										...(assisted && lease.publishRelay ? { publishRelay: true } : {}),
									}
								: {}),
							cameraLayers: data.cameraLayers,
						}
					: {}),
				ownerToken: ownerMac(env, ticket, data.sessionId).toString('hex'),
			});
		} finally {
			issuing.set(lease, issuing.get(lease) - 1);
		}
	} catch {
		// Provider diagnostics can contain SDP, credentials or deployment details.
		return fail(502);
	}
}
