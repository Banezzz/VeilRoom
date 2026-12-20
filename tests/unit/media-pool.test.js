// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';
import {
	providers,
	chooseRoute,
	selectRoute,
	eligible,
	releaseSeat,
} from '../../worker/providers.js';
import { edgeSDP, mac } from '../../shared/media-gateway.js';
import { serve } from '../../media/control.mjs';
import { once } from 'node:events';

const entry = {
	id: 'n1',
	control: 'https://control.example.com',
	ingress: '192.0.2.15',
	key: '1'.repeat(64),
	turn: true,
	sfu: true,
};
const other = {
	...entry,
	id: 'n2',
	ingress: '192.0.2.16',
	key: '2'.repeat(64),
	control: 'https://backup.example.com',
};
const config = () => ({
	MEDIA_PROVIDER: 'self-hosted',
	MEDIA_NODES: JSON.stringify([entry, other]),
	MEDIA_TICKET_KEY: '3'.repeat(64),
	CALL_HOST_ACCESS: 'public',
	CALL_USAGE_CODE: 'a'.repeat(48),
});
const metrics = (n, overrides = {}) => ({
	state: 'active',
	ingress: n.ingress,
	turn: true,
	sfu: true,
	weight: 1,
	usedGB: 5,
	limitGB: 500,
	rooms: 0,
	sessions: 1,
	maxSessions: 32,
	uptime: 42,
	capacity: 100,
	mbps: 10,
	load: 0.1,
	loss: 1,
	jitter: 2,
	...overrides,
});
const call = (env, path, token, body, owner) =>
	worker.fetch(
		new Request('https://room.example.com' + path, {
			method: 'POST',
			headers: {
				Origin: 'https://room.example.com',
				Authorization: 'Bearer ' + token,
				...(owner ? { 'X-Session-Token': owner } : {}),
				'Content-Type': 'application/json',
			},
			body: body && JSON.stringify(body),
		}),
		env
	);
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
it('never publishes deployment secrets, locations, or private candidates in discovery or diagnostics', async () => {
	const env = config();
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) => {
			const n = url.startsWith(entry.control) ? entry : other;
			return Response.json(metrics(n, { location: 'hidden', privateUrl: n.control, key: n.key }));
		})
	);
	const result = await worker.fetch(new Request('https://room.example.com/api/calls'), env);
	expect(await result.json()).toEqual({ relay: true, sfu: true });
	expect((await call(env, '/stats/api/nodes', 'unknown')).status).toBe(401);
	const info = await (await call(env, '/stats/api/usage', env.CALL_USAGE_CODE)).json();
	expect(info.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);
	for (const hidden of [entry.control, entry.ingress, entry.key, 'hidden'])
		expect(JSON.stringify(info)).not.toContain(hidden);
	const sdp =
		'v=0\r\no=- 22 0 IN IP4 10.0.0.4\r\nc=IN IP4 10.0.0.4\r\na=candidate:1 1 udp 100 10.0.0.4 51003 typ host\r\na=candidate:2 1 udp 101 10.0.0.5 53000 typ srflx raddr 10.0.0.4 rport 22\r\n';
	const desc = edgeSDP({ type: 'offer', sdp }, entry.ingress, 51000, 51127);
	expect(desc.sdp).not.toContain('10.0.');
	expect(desc.sdp).toContain('192.0.2.15 51003 typ host');
	expect(() =>
		edgeSDP({ type: 'offer', sdp: sdp + 'a=unexpected:10.0.0.2\r\n' }, entry.ingress, 51000, 51127)
	).toThrow();
	expect(() => edgeSDP({ type: 'answer', sdp: 'v=0' }, entry.ingress, 51000, 51127)).toThrow();
});
it('rejects invalid pools and prevents self-hosted deployments from silently enabling cloud routes', () => {
	for (const nodes of [
		[],
		[entry, entry],
		[{ ...entry, id: 'city' }],
		[{ ...entry, control: 'http://example.com' }],
		[{ ...entry, control: 'https://u:p@example.com' }],
	]) {
		expect(providers({ ...config(), MEDIA_NODES: JSON.stringify(nodes) }).mode).toBe('direct');
	}
	expect(eligible({ ...metrics(entry), ok: true, state: 'drain' }, 'turn')).toBe(false);
	expect(eligible({ ...metrics(entry), ok: true, state: 'drain' }, 'turn', true)).toBe(true);
});
it('keeps one backend for racing seats, never mixes sessions and forgets the pin on stop', async () => {
	const env = {
		...config(),
		TURN_KEY_API_TOKEN: 'test'.repeat(10),
		SFU_APP_SECRET: 'test'.repeat(10),
	};
	const { tickets, room, command, background } = managedFixture(env);
	const selected = [];
	const released = [];
	let retired = false;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, { body }) => {
			const n = url.startsWith(entry.control) ? entry : other;
			const { payload } = JSON.parse(body);
			if (payload.op === 'health')
				return Response.json(metrics(n, { state: (n === entry) === retired ? 'off' : 'active' }));
			if (payload.op === 'release' && payload.turnOnly) {
				released.push(n.id);
				return Response.json({});
			}
			if (payload.op === 'turn') {
				selected.push(n.id);
				return Response.json({
					username: '100:' + 'b'.repeat(32),
					credential: 'ephemeral',
					ttl: 100,
				});
			}
			throw Error();
		})
	);
	const responses = await Promise.all(
		tickets.relay.slice(0, 3).map((t) => call(env, '/api/calls/turn', t))
	);
	expect(responses.every((r) => r.ok)).toBe(true);
	expect(selected).toEqual(['n1', 'n1', 'n1']);
	const value = await responses[0].json();
	expect(value.iceServers[0].urls.every((url) => url.includes(entry.ingress))).toBe(true);
	const meta = room.meetings.rooms.get('room-relay').meta;
	expect(meta.mediaRoute).toBe('n1');
	expect(JSON.stringify(command('relay', 0, 'sync'))).not.toContain('mediaRoute');
	retired = true;
	expect(await chooseRoute(env, 'relay', false)).toBe('n2');
	await room.checkLimit('room-relay');
	await Promise.all(background);
	expect(released).toEqual(Array(12).fill('n1'));
	expect(meta.meetingId).toBeTruthy();
	expect(meta.mediaRoute).toBe('n2');
	const resumed = command('relay', 0, 'join', { meetingId: meta.meetingId, mode: meta.mode });
	expect(resumed.state.participants).toHaveLength(12);
	expect(resumed.token).not.toEqual(tickets.relay[0]);
	expect((await call(env, '/api/calls/turn', resumed.token)).ok).toBe(true);
	expect(selected.at(-1)).toBe('n2');
	expect((await call(env, '/api/calls/turn', tickets.relay[0])).status).toBe(403);
});
it('will not attach an old asynchronous choice to a replacement meeting', async () => {
	const meta = { meetingId: 'one' };
	const room = { mediaMeta: () => meta, activePermit: () => true, persistMedia: vi.fn() };
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json(metrics(entry)))
	);
	const pending = selectRoute(config(), room, { meetingId: 'one', mode: 'sfu' }, false);
	meta.meetingId = 'two';
	expect(await pending).toBeNull();
	expect(room.persistMedia).not.toHaveBeenCalled();
});
it('withholds fallback on analytics failure or exhausted funds, even when no gateway is healthy', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date('2026-03-01T12:30:00Z'));
	let used = 0;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) => {
			if (!url.startsWith('https://api.cloudflare.com/')) return Response.json({}, { status: 503 });
			if (used === null) throw Error('no data');
			return Response.json({
				data: {
					viewer: {
						accounts: [
							{
								turn: [{ dimensions: { date: '2026-03-01' }, sum: { egressBytes: used * 1e9 } }],
								siteTurn: [],
								sfu: [],
								siteSfu: [],
							},
						],
					},
				},
			});
		})
	);
	for (const [amount, result] of [
		[14, 'cloud'],
		[899, 'cloud'],
		[900, null],
		[null, null],
	]) {
		used = amount;
		const env = {
			...config(),
			MEDIA_PROVIDER: 'hybrid',
			CALL_ACCOUNT_ID: 'a'.repeat(32),
			CALL_ANALYTICS_TOKEN: 't'.repeat(40),
		};
		expect(await chooseRoute(env, 'sfu', true)).toBe(result);
		expect(await chooseRoute(env, 'sfu', false)).toBeNull();
	}
});
it('authenticates control requests once and rejects replays and tampering', async () => {
	const key = entry.key,
		handler = vi.fn(async () => ({ ok: true }));
	const server = serve({ key, port: 0, processRequest: handler });
	await once(server, 'listening');
	try {
		const body = JSON.stringify({
			ts: Date.now(),
			nonce: 'a'.repeat(32),
			payload: { op: 'health' },
		});
		const send = (b) =>
			fetch('http://127.0.0.1:' + server.address().port + '/v1/control', {
				method: 'POST',
				body: b,
				headers: { 'x-veil-mac': mac(key, body) },
			});
		expect((await send(body + ' ')).status).toBe(403);
		expect((await send(body)).status).toBe(200);
		expect((await send(body)).status).toBe(403);
		expect(handler).toHaveBeenCalledTimes(1);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it('requires explicit direct consent after pool exhaustion and restores managed options after recovery', async () => {
	const env = { ...config(), TURN_KEY_API_TOKEN: 'x'.repeat(40) };
	const { room, tickets, command } = managedFixture(env);
	let quota = 500;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) =>
			Response.json(metrics(url.startsWith(entry.control) ? entry : other, { usedGB: quota }))
		)
	);
	expect((await call(env, '/api/calls/turn', tickets.relay[0])).status).toBe(503);
	const frame = command('relay', 0, 'sync');
	expect(frame.state.directOnly).toBe(true);
	expect(frame.state.meetingId).toBeNull();
	expect(frame.state.participants).toHaveLength(0);
	expect((await call(env, '/api/calls/turn', tickets.relay[0])).status).toBe(403);
	quota = 1;
	await room.checkLimit('room-relay');
	expect(command('relay', 0, 'sync').state.directOnly).toBe(false);
});

it('keeps a draining route for a live meeting but excludes it from the next election', async () => {
	const env = config();
	const token = { mode: 'sfu', meetingId: 'one' };
	const meta = { meetingId: 'one' };
	const scope = { activePermit: () => true, persistMedia: vi.fn(), mediaMeta: () => meta };
	let draining = false;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) => {
			const n = url.startsWith(entry.control) ? entry : other;
			return Response.json(
				metrics(n, {
					state: n === entry && draining ? 'drain' : 'active',
					weight: n === entry ? 10 : 1,
				})
			);
		})
	);
	expect(await selectRoute(env, scope, token, false)).toBe('n1');
	draining = true;
	expect(await selectRoute(env, scope, token, false)).toBe('n1');
	expect(await chooseRoute(env, 'sfu', false)).toBe('n2');
	expect(scope.persistMedia).toHaveBeenCalledTimes(1);
});

it('accepts operator-only policy changes without allowing browser-selected URLs', async () => {
	const env = config();
	const post = vi.fn(async (url) =>
		Response.json(metrics(url.startsWith(entry.control) ? entry : other))
	);
	vi.stubGlobal('fetch', post);
	const edit = { id: 'n1', state: 'drain', weight: 2, maxSessions: 16, limitGB: 100, capacity: 50 };
	for (const invalid of [
		{ ...edit, control: entry.control },
		{ ...edit, weight: 0 },
		{ ...edit, id: 'n3' },
		{ ...edit, state: 'unknown' },
	]) {
		expect((await call(env, '/stats/api/nodes', env.CALL_USAGE_CODE, invalid)).status).toBe(400);
	}
	expect(post).not.toHaveBeenCalled();
	expect((await call(env, '/stats/api/nodes', env.CALL_USAGE_CODE, edit)).status).toBe(200);
	const [url, request] = post.mock.calls[0];
	expect(url).toEqual(entry.control + '/v1/control');
	expect(request.headers['x-veil-mac']).toBe(mac(entry.key, request.body));
	expect(request.body).not.toContain(env.CALL_USAGE_CODE);
});

it('spreads comparable meetings, steers away from load and never buys a better cloud score', async () => {
	const env = {
		...config(),
		MEDIA_PROVIDER: 'hybrid',
		CALL_ACCOUNT_ID: 'a'.repeat(32),
		CALL_ANALYTICS_TOKEN: 'test',
	};
	// Hold probe RTT equal so scheduler jitter cannot change the order under test.
	vi.useFakeTimers({ toFake: ['Date'] });
	let hot = false;
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) => {
			if (url.includes('cloudflare.com')) throw Error('Unexpected cloud read');
			const n = url.startsWith(entry.control) ? entry : other;
			return Response.json(
				metrics(n, { loss: 10, jitter: 100, load: hot && n === entry ? 1 : 0.8 })
			);
		})
	);
	expect(await chooseRoute(env, 'sfu', true, '00000000')).toBe('n1');
	expect(await chooseRoute(env, 'sfu', true, 'ffffffff')).toBe('n2');
	hot = true;
	expect(await chooseRoute(env, 'sfu', true, '00000000')).toBe('n2');
	expect(fetch).toHaveBeenCalledTimes(6);
});

it.each([true, false])(
	'limits SFU rescue to the owning seat and its original gateway (TURN %s)',
	async (turn) => {
		const env = {
			...config(),
			MEDIA_NODES: JSON.stringify([{ ...entry, turn }]),
			SFU_APP_SECRET: 'a'.repeat(40),
		};
		const { tickets } = managedFixture(env);
		const sid = 'e'.repeat(64);
		const issued = [];
		vi.stubGlobal('fetch', async (url, { body }) => {
			if (!url.startsWith(entry.control)) throw Error('Unexpected provider');
			const { payload } = JSON.parse(body);
			if (payload.op === 'health') return Response.json(metrics(entry, { turn }));
			if (payload.op === 'session') return Response.json({ sessionId: sid });
			if (payload.op === 'turn') {
				issued.push(payload.op);
				return Response.json({
					username: '100:' + 'b'.repeat(32),
					credential: 'ephemeral',
					ttl: 100,
				});
			}
			throw Error('Unexpected operation');
		});
		const base = '/api/calls/sfu/sessions/';
		const [seat, otherSeat] = tickets.sfu;
		const created = await call(env, base + 'new', seat, {});
		expect(created.status).toBe(200);
		const { ownerToken, relayAvailable } = await created.json();
		expect(relayAvailable).toBe(turn);
		const rescue = (token = seat, owner = ownerToken) =>
			call(env, base + sid + '/ice', token, {}, owner);
		expect((await rescue(otherSeat)).status).toBe(403);
		expect((await rescue(seat, 'wrong')).status).toBe(403);
		expect((await call(env, '/api/calls/turn', seat, {})).status).toBe(turn ? 403 : 404);
		expect(issued).toHaveLength(0);
		if (!turn) {
			expect((await rescue()).status).toBe(403);
			expect(issued).toHaveLength(0);
			return;
		}
		const first = await rescue();
		expect(first.status).toBe(200);
		expect((await first.json()).iceServers[0].urls).toContain(
			'turn:' + entry.ingress + ':3478?transport=tcp'
		);
		const rest = await Promise.all([rescue(), rescue(), rescue()]);
		expect(rest.map((r) => r.status).sort()).toEqual([200, 200, 429]);
		expect(issued).toHaveLength(3);
	}
);

it('keeps a split meeting on the healthy private gateway when only chat spectators fill the room', async () => {
	const { room, command } = managedFixture({ ...config(), SFU_APP_SECRET: 'x'.repeat(40) });
	room.state.waitUntil = vi.fn();
	const channel = 'room-sfu';
	const meeting = room.meetings.rooms.get(channel);
	for (let i = 3; i < 16; i++) command('sfu', i, 'leave');
	expect(meeting.members.size).toBe(16);
	const seats = [...meeting.members.values()].filter(({ lease }) => lease);
	expect(seats).toHaveLength(3);
	meeting.meta.mediaRoute = 'n1';
	seats[0].lease.route = 'n2';
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url) => {
			const primary = url.startsWith(entry.control);
			return Response.json(
				metrics(primary ? entry : other, {
					sfu: primary,
					sessions: primary ? 4 : 0,
					maxSessions: 32,
				})
			);
		})
	);
	for (let i = 0; i < 2; i++) {
		meeting.checkedAt = 0;
		await room.checkLimit(channel);
	}
	expect(meeting.meta.mediaRoute).toBe('n1');
	expect(meeting.meta.cascadeBlocked).toBe(true);
	expect(seats.every(({ lease }) => lease?.route === 'n1')).toBe(true);
});

it('reclaims only the departed SFU seat after a lost release during migration', async () => {
	const meta = { mode: 'sfu', mediaRoute: 'n1', meetingId: 'a'.repeat(32) };
	const lease = { route: 'n2', epoch: 'b'.repeat(32), until: Date.now() + 60000 };
	const old = { op: 'release', scope: meta.meetingId, owner: lease.epoch, expires: lease.until };
	const live = new Set([old.owner, 'c'.repeat(32)]);
	const requests = [];
	const receive = vi.fn(async (url, init) => {
		const { payload, nonce } = JSON.parse(init.body);
		requests.push({
			url,
			payload,
			nonce,
			signed: init.headers['x-veil-mac'] === mac(other.key, init.body),
		});
		if (requests.length === 1) return new Response(null, { status: 503 });
		live.delete(payload.owner);
		return Response.json({});
	});
	vi.useFakeTimers();
	vi.stubGlobal('fetch', receive);
	const cleanup = releaseSeat(config(), meta, lease);
	meta.mediaRoute = 'n1';
	meta.meetingId = 'd'.repeat(32);
	lease.route = 'n1';
	lease.epoch = 'c'.repeat(32);
	await vi.advanceTimersByTimeAsync(29000);
	await cleanup;
	expect([...live]).toEqual(['c'.repeat(32)]);
	expect(requests).toHaveLength(2);
	for (const r of requests)
		expect(r).toMatchObject({ url: other.control + '/v1/control', payload: old, signed: true });
	expect(requests[1].nonce).not.toBe(requests[0].nonce);
});
it('never retries a successful release or extends an expiring seat and skips direct rooms', async () => {
	vi.useFakeTimers();
	const send = vi
		.fn()
		.mockResolvedValueOnce(Response.json({}))
		.mockRejectedValue(new Error('offline'));
	vi.stubGlobal('fetch', send);
	const meta = { mode: 'sfu', mediaRoute: 'n1', meetingId: 'd'.repeat(32) };
	const lease = { epoch: 'a'.repeat(32), until: Date.now() + 60000 };
	const tasks = [
		releaseSeat(config(), meta, lease),
		releaseSeat(config(), meta, { ...lease, until: Date.now() + 200 }),
		releaseSeat(config(), { ...meta, mode: 'direct' }, lease),
	];
	await vi.advanceTimersByTimeAsync(60000);
	await Promise.all(tasks);
	expect(send).toHaveBeenCalledTimes(2);
});

it.each(['primary', 'alternate'])(
	'limits each %s spare to two private sessions, even in a race, and refuses TURN',
	async (slot) => {
		const third = {
			...entry,
			id: 'n3',
			control: 'https://third.example.com',
			ingress: '192.0.2.17',
			key: '4'.repeat(64),
		};
		const env = {
			...config(),
			MEDIA_NODES: JSON.stringify([entry, other, third]),
			SFU_APP_SECRET: 'test'.repeat(10),
		};
		const { room } = managedFixture(env);
		const channel = 'room-sfu',
			r = room.meetings.rooms.get(channel);
		r.meta.mediaRoute = entry.id;
		for (const m of r.members.values())
			Object.assign(m.lease, { warm: true, standby: true, dual: true });
		let token;
		room._sendEncryptedToClient = (_id, frame) => {
			token ||= slot === 'primary' ? frame.event?.token : frame.event?.alternateToken;
		};
		expect(
			room.meetings.migrate(
				channel,
				r.meta.meetingId,
				entry.id,
				other.id,
				'standby',
				undefined,
				third.id
			)
		).toBe(true);
		expect(token).toBeTruthy();
		const ops = [];
		vi.stubGlobal('fetch', async (url, { body }) => {
			const { payload } = JSON.parse(body);
			ops.push([url, payload.op]);
			return Response.json({ sessionId: String(ops.length).repeat(64) });
		});
		const base = '/api/calls/sfu/sessions/';
		const replies = await Promise.all(
			Array.from({ length: 3 }, () => call(env, base + 'new', token, {}))
		);
		expect(replies.map((r) => r.status).sort()).toEqual([200, 200, 429]);
		const seat = await replies.find((r) => r.ok).json();
		expect(
			(await call(env, base + seat.sessionId + '/ice', token, {}, seat.ownerToken)).status
		).toBe(403);
		expect(ops).toEqual(
			Array(2).fill([(slot === 'primary' ? other : third).control + '/v1/control', 'session'])
		);
	}
);

it('releases a private relay seat through its signed owner and room without opening an SFU', async () => {
	const meta = { meetingId: 'a'.repeat(32), mediaRoute: 'n1', mode: 'voice-relay' };
	const lease = { epoch: 'b'.repeat(32), until: Date.now() + 60000 };
	const messages = [];
	vi.stubGlobal('fetch', async (url, { body, headers }) => {
		messages.push([url, headers['x-veil-mac'] === mac(entry.key, body), JSON.parse(body).payload]);
		return Response.json({});
	});
	await releaseSeat(config(), meta, lease);
	await releaseSeat(config(), { ...meta, mediaRoute: 'cloud' }, lease);
	expect(messages).toEqual([
		[
			entry.control + '/v1/control',
			true,
			{
				op: 'release',
				owner: lease.epoch,
				expires: lease.until,
				scope: meta.meetingId,
				turnOnly: true,
			},
		],
	]);
});
