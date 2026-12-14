import { monitoringEnabled, usageReport } from './usage.js';
import { Buffer } from 'node:buffer';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const REALTIME = 'https://rtc.live.cloudflare.com/v1';
const TTL_SECONDS = 3600;
const MAX_BODY_BYTES = 256 * 1024;
const SESSION_PATH =
	/^\/api\/calls\/sfu\/sessions\/([a-fA-F0-9]{32}(?:[a-fA-F0-9]{32})?)\/(tracks\/new|renegotiate|tracks\/close)$/;
const isId = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id);
const isSession = (id) => typeof id === 'string' && /^(?:[a-f0-9]{32}){1,2}$/i.test(id);
const isSecret = (value) => typeof value === 'string' && /^[!-~]{16,512}$/.test(value);
const digest = (value) => createHash('sha256').update(value).digest();

function validCode(env, code) {
	return (
		typeof code === 'string' &&
		/^[a-zA-Z0-9_-]{32,128}$/.test(code) &&
		![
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

function features(env) {
	const enabled =
		validCode(env, env.CALL_ACCESS_CODE) && env.CALL_ACCESS_CODE !== env.CALL_USAGE_CODE;
	return {
		relay: enabled && isId(env.TURN_KEY_ID) && isSecret(env.TURN_KEY_API_TOKEN),
		sfu: enabled && isId(env.SFU_APP_ID) && isSecret(env.SFU_APP_SECRET),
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
async function withinLimit(env, bucket) {
	const minute = Math.floor(Date.now() / 60000);
	if (bursts.get(bucket)?.minute !== minute) bursts.set(bucket, { minute, count: 0 });
	const current = bursts.get(bucket);
	// Each SFU member creates a publisher and a subscriber.
	const limit = bucket === 'control' ? 600 : bucket === 'session' ? 40 : 20;
	if (++current.count > limit) return false;
	if (bucket !== 'control' && env.CALL_LIMITER) {
		return (await env.CALL_LIMITER.limit({ key: bucket })).success === true;
	}
	return true;
}

// A deployment's access code is shared. Session mutation needs a separate
// capability that can only be minted using the server-side app secret.
function ownerMac(env, sessionId, expiry) {
	const key = createHmac('sha256', env.SFU_APP_SECRET)
		.update('NodeCrypt.sfu.owner.v1:' + env.SFU_APP_ID)
		.digest();
	return createHmac('sha256', key)
		.update(sessionId + ':' + expiry + ':' + env.CALL_ACCESS_CODE)
		.digest();
}

function ownsSession(env, sessionId, token) {
	const match = /^(\d{10})\.([a-f0-9]{64})$/.exec(token);
	return Boolean(
		match &&
		Number(match[1]) * 1000 > Date.now() &&
		timingSafeEqual(ownerMac(env, sessionId, match[1]), Buffer.from(match[2], 'hex'))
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
	if (action === 'session' || action === 'turn') return fields(body);
	if (action === 'renegotiate') {
		return fields(body, 'sessionDescription') && sdp(body.sessionDescription, 'answer');
	}
	const tracks = body?.tracks;
	if (!Array.isArray(tracks) || !tracks.length || tracks.length > 32) return false;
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
	if (path === '/api/calls/turn') return { action: 'turn', method: 'POST' };
	if (path === '/api/calls/sfu/sessions/new') return { action: 'session', method: 'POST' };
	const match = SESSION_PATH.exec(path);
	if (!match) return null;
	return {
		sessionId: match[1],
		action: match[2],
		method: match[2] === 'tracks/new' ? 'POST' : 'PUT',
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

async function turnCredentials(env) {
	const result = await upstream(
		'/turn/keys/' + env.TURN_KEY_ID + '/credentials/generate-ice-servers',
		'POST',
		env.TURN_KEY_API_TOKEN,
		{ ttl: TTL_SECONDS }
	);
	const iceServers = [];
	for (const { urls, username, credential } of result.iceServers) {
		if (!Array.isArray(urls) || !username || !credential) continue;
		const relayURLs = urls.filter((url) =>
			/^turns?:turn\.cloudflare\.com:\d+\?transport=(tcp|udp)$/.test(url)
		);
		if (relayURLs.length) iceServers.push({ urls: relayURLs, username, credential });
	}
	return iceServers.length ? json({ iceServers, ttl: TTL_SECONDS }) : fail(502);
}

function configuredMonitor(env) {
	return (
		validCode(env, env.CALL_USAGE_CODE) &&
		env.CALL_USAGE_CODE !== env.CALL_ACCESS_CODE &&
		typeof env.CALL_STATS_HOST === 'string' &&
		env.CALL_STATS_HOST.length > 0
	);
}

async function handleUsage(request, env) {
	if (request.method !== 'POST') return fail(405);
	const code = env.CALL_USAGE_CODE;
	if (!configuredMonitor(env)) return fail(404);
	if (!authorized(request, code)) return fail(401);
	if (!fields(await readBody(request, 0))) return fail(400);
	try {
		if (!(await withinLimit(env, 'report'))) return fail(429);
		return json(await usageReport(env));
	} catch {
		return fail(503);
	}
}

export async function handleCallRequest(request, env, url) {
	const origin = request.headers.get('Origin');
	if ((origin !== null || request.method !== 'GET') && origin !== url.origin) return fail(403);
	if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
		return fail(403);
	if (url.search || request.headers.has('Upgrade')) return fail(400);
	if (url.pathname === '/api/calls/usage') {
		if (!env.CALL_STATS_HOST || url.hostname !== env.CALL_STATS_HOST) return fail(404);
		return handleUsage(request, env);
	}
	const available = features(env);
	if (url.pathname === '/api/calls') return request.method === 'GET' ? json(available) : fail(405);
	const target = route(url.pathname);
	if (!target) return fail(404);
	const { action, method, sessionId } = target;
	if (request.method !== method) return fail(405);
	if (!(action === 'turn' ? available.relay : available.sfu)) return fail(404);
	if (!authorized(request, env.CALL_ACCESS_CODE)) return fail(401);
	if (sessionId && !ownsSession(env, sessionId, request.headers.get('X-Session-Token')))
		return fail(403);

	try {
		const body = await readBody(request, sessionId ? MAX_BODY_BYTES : 256);
		if (!validBody(action, body)) return fail(400);
		if (!(await withinLimit(env, sessionId ? 'control' : action))) return fail(429);
		// Enforce the shared budget only at issuance. Existing sessions can always close.
		if (!sessionId && monitoringEnabled(env)) {
			try {
				if (Number(env.CALL_STOP_GB) === 0) return json({ error: 'call_budget_reached' }, 429);
				if (!configuredMonitor(env)) return json({ error: 'call_usage_unavailable' }, 503);
				if ((await usageReport(env)).blocked) return json({ error: 'call_budget_reached' }, 429);
			} catch {
				return json({ error: 'call_usage_unavailable' }, 503);
			}
		}
		if (action === 'turn') return await turnCredentials(env);

		const path =
			'/apps/' + env.SFU_APP_ID + '/sessions/' + (sessionId ? sessionId + '/' + action : 'new');
		// Cloudflare requires an absent body when creating a session without an SDP offer.
		const data = await upstream(path, method, env.SFU_APP_SECRET, sessionId ? body : undefined);
		if (!sessionId) {
			if (!isSession(data?.sessionId)) return fail(502);
			const expiry = Math.floor(Date.now() / 1000) + TTL_SECONDS;
			data.ownerToken = expiry + '.' + ownerMac(env, data.sessionId, expiry).toString('hex');
		}
		return json(data);
	} catch {
		// Provider diagnostics can contain SDP, credentials or deployment details.
		return fail(502);
	}
}
