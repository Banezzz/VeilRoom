// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';

const site = 'https://chat.example';
const base = '/api/calls';
const env = {
	CALL_ACCESS_CODE: 'a'.repeat(64),
	TURN_KEY_ID: '1'.repeat(32),
	TURN_KEY_API_TOKEN: 'turn'.repeat(8),
	SFU_APP_ID: '2'.repeat(32),
	SFU_APP_SECRET: 'secret'.repeat(8),
};
const sessions = '/sfu/sessions/';
const id = '3'.repeat(64);
const stream = { location: 'local', mid: '0', trackName: 'send-audio' };
const offer = { type: 'offer', sdp: 'v=0\r\n' };
const publish = { tracks: [stream], sessionDescription: offer };
const relay = {
	urls: ['turns:turn.cloudflare.com:443?transport=tcp'],
	username: 'short-lived',
	credential: 'temporary',
};
const provider = vi.fn();
let meeting;

function call(path, { member = 0, method = 'POST', body, token, headers, config = env } = {}) {
	meeting ??= managedFixture(env);
	meeting.room.env = config;
	const list = path.startsWith('/turn') ? meeting.tickets.relay : meeting.tickets.sfu;
	const request = new Request(site + base + path, {
		method,
		headers: {
			Origin: site,
			'Content-Type': 'application/json',
			Authorization: 'Bearer ' + list.at(member),
			...(token ? { 'X-Session-Token': token } : {}),
			...headers,
		},
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
	return worker.fetch(request, config === env ? env : { ...config, CHAT_ROOM: env.CHAT_ROOM });
}

async function session() {
	provider.mockResolvedValueOnce(Response.json({ sessionId: id }, { status: 201 }));
	const res = await call(sessions + 'new');
	expect(res.status).toBe(200);
	const data = await res.json();
	expect(data.sessionId).toBe(id);
	return data.ownerToken;
}

describe('Realtime gateway', () => {
	beforeEach(() => {
		meeting = null;
		vi.stubGlobal('fetch', provider);
	});
	afterEach(() => {
		provider.mockReset();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('requires complete, separate deployment secrets and never exposes them in discovery', async () => {
		const discover = async (config) => (await call('', { method: 'GET', config })).json();
		for (const config of [
			{},
			{ ...env, CALL_ACCESS_CODE: 'short' },
			{ ...env, CALL_ACCESS_CODE: env.SFU_APP_SECRET },
		]) {
			expect(await discover(config)).toEqual({ relay: false, sfu: false });
			expect((await call('/turn', { config })).status).toBe(404);
			expect((await call(sessions + 'new', { config })).status).toBe(404);
		}
		expect(await discover({ ...env, SFU_APP_SECRET: undefined })).toEqual({
			relay: true,
			sfu: false,
		});
		expect(await discover(env)).toEqual({ relay: true, sfu: true });
		expect(await (await worker.fetch(new Request(site + '/api/health'), {})).json()).toEqual({
			ok: true,
		});
		expect(provider).not.toHaveBeenCalled();
	});

	it('rejects foreign origins, invalid bearer codes, unexpected endpoints and oversized bodies before egress', async () => {
		for (const Origin of ['null', 'https://chat.example.org']) {
			expect((await call('/turn', { headers: { Origin } })).status).toBe(403);
		}
		const noOrigin = new Request(site + base + '/turn', { method: 'POST' });
		expect((await worker.fetch(noOrigin, env)).status).toBe(403);
		expect(
			(await call('/turn', { headers: { Authorization: 'Bearer ' + 'x'.repeat(64) } })).status
		).toBe(401);
		expect((await call('/turn', { method: 'GET' })).status).toBe(405);
		expect((await call('/turn?ttl=9000')).status).toBe(400);
		expect((await call('/turn', { body: { ttl: 9000 } })).status).toBe(400);
		expect((await call('/turn', { body: ' '.repeat(257) + '{}' })).status).toBe(400);
		expect((await call('/sfu/adapters/websocket/new')).status).toBe(404);
		expect((await call(sessions + id + '/datachannels/new')).status).toBe(404);
		expect((await call(sessions + id + '/tracks/close')).status).toBe(405);
		expect(provider).not.toHaveBeenCalled();
	});

	it('returns short-lived TURN endpoints without the provider key, STUN or untrusted URLs', async () => {
		provider.mockResolvedValueOnce(
			Response.json({
				iceServers: [
					{ urls: ['stun:stun.cloudflare.com:3478'] },
					{ ...relay, urls: [...relay.urls, 'turn:example.net:3478?transport=udp'] },
				],
				internal: env.TURN_KEY_API_TOKEN,
			})
		);
		const response = await call('/turn');
		expect(provider).toHaveBeenCalledWith(
			'https://rtc.live.cloudflare.com/v1/turn/keys/' +
				env.TURN_KEY_ID +
				'/credentials/generate-ice-servers',
			expect.objectContaining({
				headers: {
					Authorization: 'Bearer ' + env.TURN_KEY_API_TOKEN,
					'Content-Type': 'application/json',
				},
				body: JSON.stringify({ ttl: 3300 }),
				redirect: 'manual',
			})
		);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(await response.json()).toEqual({ iceServers: [relay], ttl: 3300 });
	});

	it('binds mutations to one session, one deployment and the expiry time', async () => {
		vi.useFakeTimers();
		const token = await session();
		expect(provider.mock.calls[0][1].body).toBeUndefined();
		const endpoint = sessions + id + '/tracks/new';
		const other = sessions + '4'.repeat(32) + '/tracks/new';
		expect((await call(endpoint, { body: publish })).status).toBe(403);
		expect((await call(other, { body: publish, token })).status).toBe(403);
		expect(
			(
				await call(endpoint, {
					body: publish,
					token,
					config: { ...env, SFU_APP_SECRET: 'new'.repeat(16) },
				})
			).status
		).toBe(401);
		vi.advanceTimersByTime(3300 * 1000);
		expect((await call(endpoint, { body: publish, token })).status).toBe(401);
		expect(provider).toHaveBeenCalledTimes(1);
	});

	it('forwards only supported SDP and track operations and never sends the owner token upstream', async () => {
		const token = await session();
		const path = sessions + id + '/';
		const remote = { location: 'remote', sessionId: '4'.repeat(64), trackName: 'recv-audio' };
		for (const body of [
			{ tracks: [remote, stream] },
			{ tracks: Array(41).fill(remote) },
			{ tracks: [] },
			{ ...publish, sessionDescription: { ...offer, type: 'answer' } },
			{ ...publish, unknown: true },
			{ tracks: [{ ...remote, endpoint: 'https://example.org' }] },
		]) {
			expect((await call(path + 'tracks/new', { body, token })).status).toBe(400);
		}
		expect(provider).toHaveBeenCalledTimes(1);
		expect((await call(path + 'tracks/new', { body: { tracks: [remote] }, token })).status).toBe(
			403
		);
		provider.mockResolvedValueOnce(Response.json({ sessionId: remote.sessionId }));
		expect((await call(sessions + 'new', { member: 1 })).status).toBe(200);
		for (const [method, resource, body] of [
			['POST', 'tracks/new', publish],
			['POST', 'tracks/new', { tracks: [remote] }],
			['PUT', 'renegotiate', { sessionDescription: { ...offer, type: 'answer' } }],
			['PUT', 'tracks/close', { tracks: [{ mid: '0' }], sessionDescription: offer, force: false }],
		]) {
			provider.mockResolvedValueOnce(Response.json({ requiresImmediateRenegotiation: false }));
			const response = await call(path + resource, { method, body, token });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ requiresImmediateRenegotiation: false });
			const [url, args] = provider.mock.lastCall;
			expect(url).toBe(
				'https://rtc.live.cloudflare.com/v1/apps/' +
					env.SFU_APP_ID +
					'/sessions/' +
					id +
					'/' +
					resource
			);
			expect(args.method).toBe(method);
			expect(args.headers).toEqual({
				Authorization: 'Bearer ' + env.SFU_APP_SECRET,
				'Content-Type': 'application/json',
			});
			expect(JSON.parse(args.body)).toEqual(body);
		}
	});

	it('rejects raw deployment codes, tickets for another mode and stale seats before egress', async () => {
		for (const path of ['/turn', sessions + 'new']) {
			expect(
				(await call(path, { headers: { Authorization: 'Bearer ' + env.CALL_ACCESS_CODE } })).status
			).toBe(401);
		}
		const token = meeting.tickets.sfu[0];
		expect((await call('/turn', { headers: { Authorization: 'Bearer ' + token } })).status).toBe(
			403
		);
		const forged = token.replace('voice-sfu', 'sfu');
		expect(
			(await call(sessions + 'new', { headers: { Authorization: 'Bearer ' + forged } })).status
		).toBe(401);
		const current = meeting.command('sfu', 0, 'leave').state;
		expect((await call(sessions + 'new')).status).toBe(403);
		const fresh = meeting.command('sfu', 0, 'join', { meetingId: current.meetingId });
		expect(fresh.ok).toBe(true);
		expect(fresh.token).not.toBe(token);
		expect((await call(sessions + 'new')).status).toBe(403);
		expect(provider).not.toHaveBeenCalled();
	});

	it('checks live membership for remote subscriptions and never mutates another seat', async () => {
		const token = await session();
		const target = '2'.repeat(32);
		const path = sessions + id + '/tracks/new';
		const body = { tracks: [{ location: 'remote', sessionId: target, trackName: 'audio' }] };
		provider.mockResolvedValueOnce(Response.json({ sessionId: target }));
		expect((await call(sessions + 'new', { member: 1 })).status).toBe(200);
		expect((await call(path, { body, token, member: 1 })).status).toBe(403);
		// Both sockets remain connected to chat but this publisher has been kicked.
		expect(meeting.command('sfu', 0, 'kick', { target: '0000000000000002' }).ok).toBe(true);
		expect((await call(path, { body, token })).status).toBe(403);
		expect((await call(sessions + 'new', { member: 1 })).status).toBe(403);
		expect(provider).toHaveBeenCalledTimes(2);
	});

	it('bounds concurrent session reservations even before the provider responds', async () => {
		provider.mockImplementation(async () => Response.json({ sessionId: id }));
		const responses = await Promise.all(Array.from({ length: 12 }, () => call(sessions + 'new')));
		expect(responses.filter((r) => r.status === 200)).toHaveLength(6);
		expect(responses.filter((r) => r.status === 429)).toHaveLength(6);
		expect(provider).toHaveBeenCalledTimes(6);
	});

	it('fails closed on redirects, unavailable providers or a denied per-location limit', async () => {
		const limit = vi.fn(async () => ({ success: false }));
		const config = { ...env, CALL_LIMITER: { limit } };
		expect((await call('/turn', { config })).status).toBe(429);
		expect((await call(sessions + 'new', { config })).status).toBe(429);
		expect(provider).not.toHaveBeenCalled();
		for (const status of [302, 503]) {
			provider.mockResolvedValueOnce(new Response(env.TURN_KEY_API_TOKEN, { status }));
			const response = await call('/turn');
			expect(response.status).toBe(502);
			expect(await response.text()).not.toContain(env.TURN_KEY_API_TOKEN);
		}
	});

	it('admits 16 simultaneous SFU publishers and subscribers within a guarded window', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2035-03-01T00:00:00Z'));
		provider.mockImplementation(async () => Response.json({ sessionId: id }));
		for (let i = 0; i < 40; i++)
			expect((await call(sessions + 'new', { member: i % 16 })).status).toBe(200);
		expect((await call(sessions + 'new')).status).toBe(429);
	});

	it('bounds credential bursts without an external limiter and allows a fresh window', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2035-01-01T00:00:00Z'));
		provider.mockImplementation(async () => Response.json({ iceServers: [relay] }));
		for (let i = 0; i < 20; i++) expect((await call('/turn', { member: i % 12 })).status).toBe(200);
		expect((await call('/turn')).status).toBe(429);
		expect(provider).toHaveBeenCalledTimes(20);
		vi.advanceTimersByTime(60000);
		expect((await call('/turn')).status).toBe(200);
	});
});
