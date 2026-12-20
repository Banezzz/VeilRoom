// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';
import { standbySeats } from '../../shared/standby.js';
import { reserveStandby, standbyTarget } from '../../worker/route-recovery.js';
import { recoveryTarget } from '../../worker/topology.js';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
const nodes = [1, 2, 3].map((i) => ({
	id: 'n' + i,
	control: 'https://gw' + i + '.example.com',
	ingress: '192.0.2.' + i,
	key: String(i).repeat(64),
	sfu: true,
	turn: true,
}));
const channel = 'room-sfu',
	base = '/api/calls/sfu/sessions/';
const call = (token, action = 'new', owner, body = {}, short = false) =>
	worker.fetch(
		new Request('https://room.example.com' + base + action, {
			method: 'POST',
			headers: {
				origin: 'https://room.example.com',
				authorization: 'Bearer ' + token,
				'Content-Type': 'application/json',
				...(short ? { 'X-VeilRoom-Turn': 'short' } : {}),
				...(owner ? { 'X-Session-Token': owner } : {}),
			},
			body: JSON.stringify(body),
		}),
		config
	);
let config,
	fixtureMinute = 0;
function setup(maxSessions) {
	vi.useFakeTimers();
	// Each scenario has its own minute. No resets between waves of a scenario.
	vi.setSystemTime(Date.UTC(2026, 0, 1, 12, fixtureMinute++));
	config = {
		MEDIA_PROVIDER: 'self-hosted',
		MEDIA_NODES: JSON.stringify(nodes),
		MEDIA_TICKET_KEY: 'f'.repeat(64),
		CALL_HOST_ACCESS: 'public',
		CALL_USAGE_CODE: 'b'.repeat(48),
		SFU_APP_SECRET: 's'.repeat(48),
	};
	const env = managedFixture(config);
	const { room } = env,
		r = room.meetings.rooms.get(channel);
	const sent = new Map();
	room._sendEncryptedToClient = (id, frame) => sent.set(id, frame);
	r.release = vi.fn();
	r.meta.mediaRoute = 'n1';
	for (const m of r.members.values())
		Object.assign(m.lease, {
			warm: true,
			standby: true,
			dual: true,
			scores: { n1: 5, n2: 10, n3: 15 },
			sampledAt: Date.now(),
		});
	const reports = nodes.map((n) => ({
		...n,
		load: 0.1,
		verified: true,
		ok: true,
		weight: 1,
		sessions: 0,
		ms: 40,
		mbps: 0,
		capacity: 150,
		maxSessions,
		current: { measured: true },
		state: 'active',
		jitter: 0,
		loss: 0,
	}));
	const ops = [];
	vi.stubGlobal('fetch', async (url, { body }) => {
		const { payload } = JSON.parse(body);
		ops.push([url, payload.op]);
		if (payload.op === 'retire') return Response.json({});
		if (payload.op !== 'session') return new Response(null, { status: 400 });
		return Response.json({ sessionId: ops.length.toString(16).padStart(64, '0') });
	});
	const move = (to, reason = 'unreachable') =>
		room.meetings.migrate(channel, r.meta.meetingId, r.meta.mediaRoute, to, reason);
	const tokens = (key = 'token') => [...r.members.keys()].map((id) => sent.get(id)?.event?.[key]);
	return { ...env, r, reports, ops, move, tokens };
}
async function openAll(tokens) {
	expect(tokens).toHaveLength(16);
	const results = await Promise.all(tokens.flatMap((t) => [call(t), call(t)]));
	expect(results.map((r) => r.status)).toEqual(Array(32).fill(200));
	return Promise.all(results.map((r) => r.json()));
}
it('protects two consecutive 16-person failovers even after two standby waves in the same minute', async () => {
	const { r, room, reports, tokens, tickets, move } = setup(64);
	await openAll(tickets.sfu);
	const first = standbyTarget(r, reports);
	expect(first).toBe('n2');
	reserveStandby(room.meetings, channel, r, reports, first);
	await openAll(tokens());
	await openAll(tokens('alternateToken'));
	// Losing both unacknowledged reservations still permits a complete cold move.
	expect(move('n2')).toBe(true);
	await openAll(tokens());
	expect(move('n3')).toBe(true);
	await openAll(tokens());
});
it.each([
	[32, 0],
	[48, 1],
	[64, 2],
])('uses headroom to select bounded standbys at %i sessions', (max, expected) => {
	const { r, room, reports } = setup(max);
	const first = standbyTarget(r, reports);
	if (first) reserveStandby(room.meetings, channel, r, reports, first);
	expect([r.meta.preparing, r.meta.alternate].filter(Boolean)).toHaveLength(expected);
});
it('routes periodic checks to a verified ready standby without double-counting 32 reserved sessions', () => {
	const { r, room, reports, command } = setup(48);
	reserveStandby(room.meetings, channel, r, reports, 'n2');
	const { meetingId, preparing } = r.meta;
	for (let i = 0; i < 16; i++)
		command('sfu', i, 'prepared', { meetingId, next: preparing.id, ready: true });
	const report = { ...reports[1], sessions: 32 };
	expect(standbySeats(report)).toBe(2);
	expect(recoveryTarget(r, [report], 'n1')).toBe('n2');
	expect(recoveryTarget(r, [{ ...report, verified: false }], 'n1')).toBeFalsy();
});
it('retires only the authenticated private session and revokes control immediately', async () => {
	const { tickets, ops, r } = setup(64);
	const [a, b] = tickets.sfu;
	const first = await (await call(a)).json();
	const second = await (await call(a)).json();
	const path = first.sessionId + '/retire';
	expect((await call(b, path, first.ownerToken)).status).toBe(403);
	expect((await call(a, path, second.ownerToken)).status).toBe(403);
	expect(ops).toHaveLength(2);
	expect((await call(a, path, first.ownerToken)).status).toBe(200);
	expect((await call(a, path, first.ownerToken)).status).toBe(403);
	expect([...r.members.values()][0].lease.sessions).toEqual([second.sessionId]);
	expect(ops.at(-1)[1]).toBe('retire');
});

it.each(['n2', 'n3'])(
	'keeps the surviving generation after promoting %s for a second outage',
	async (first) => {
		const { room, command, r, reports, tokens, move } = setup(64);
		for (const m of r.members.values()) m.lease.keepSpare = true;
		reserveStandby(room.meetings, channel, r, reports, 'n2');
		await openAll(tokens());
		await openAll(tokens('alternateToken'));
		const { meetingId, preparing, alternate } = r.meta;
		for (const next of [alternate.id, preparing.id])
			for (let i = 0; i < 16; i++) command('sfu', i, 'prepared', { next, meetingId, ready: true });
		const [a, b] = first === 'n2' ? [preparing, alternate] : [alternate, preparing];
		expect(move(first)).toBe(true);
		expect(r.meta.meetingId).toBe(a.id);
		expect(r.meta.preparing.id).toBe(b.id);
		expect(r.release).toHaveBeenCalledTimes(16);
		expect(move(b.to)).toBe(true);
		expect(r.meta.meetingId).toBe(b.id);
		expect(r.meta.preparing).toBeUndefined();
		expect(r.release).toHaveBeenCalledTimes(32);
		expect(
			[...r.members.values()].every(
				(m) => m.lease.sessions.length === 2 && m.lease.route === b.to && !m.next && !m.alternate
			)
		).toBe(true);
	}
);

it('allows a confirmed repair after ordinary exhaustion, still respecting the operator session key', async () => {
	const { tickets } = setup(64);
	const sessions = await openAll(tickets.sfu);
	for (let i = 0; i < 8; i++) expect((await call(tickets.sfu[i])).status).toBe(200);
	const ticket = tickets.sfu[9],
		slot = sessions[18];
	expect((await call(ticket)).status).toBe(429);
	expect((await call(ticket, slot.sessionId + '/retire', slot.ownerToken)).status).toBe(200);
	expect((await call(ticket)).status).toBe(200);
	const limit = vi.fn(async () => ({ success: false }));
	config.CALL_LIMITER = { limit };
	expect((await call(ticket)).status).toBe(429);
	expect(limit).toHaveBeenCalledWith({ key: 'session' });
});

it('rejects stale mixed subscription batches atomically and reveals only the failed positions to the owner', async () => {
	const { tickets, ops } = setup(64);
	const [a, b, c] = tickets.sfu;
	const subscriber = await (await call(a)).json();
	const good = await (await call(b)).json();
	const gone = await (await call(c)).json();
	await call(c, gone.sessionId + '/retire', gone.ownerToken);
	const tracks = [good, gone].map((v) => ({
		location: 'remote',
		trackName: crypto.randomUUID(),
		sessionId: v.sessionId,
	}));
	const path = subscriber.sessionId + '/tracks/new';
	const unknown = await call(b, path, subscriber.ownerToken, { tracks });
	expect(unknown.status).toBe(403);
	expect((await unknown.json()).invalidTracks).toBeUndefined();
	const denied = await call(a, path, subscriber.ownerToken, { tracks });
	expect(denied.status).toBe(403);
	expect(await denied.json()).toEqual({ error: 'call_request_failed', invalidTracks: [1] });
	expect(ops).toHaveLength(4);
});

it('replaces failed private handshakes without a third simultaneous spare or consuming handoff capacity', async () => {
	const { r, room, tokens, reports, move, command } = setup(64);
	reserveStandby(room.meetings, channel, r, reports, 'n2');
	const initial = tokens(),
		alt = tokens('alternateToken');
	const first = await openAll(initial);
	await openAll(alt);
	const ticket = initial[0];
	const retire = (s) => call(ticket, s.sessionId + '/retire', s.ownerToken);
	expect((await retire(first[0])).ok).toBe(true);
	const attempts = await Promise.all([call(ticket), call(ticket)]);
	expect(attempts.map((x) => x.status).sort()).toEqual([200, 429]);
	const replacement = await attempts.find((x) => x.ok).json();
	expect((await call(ticket, replacement.sessionId + '/ice', replacement.ownerToken)).status).toBe(
		403
	);
	command('sfu', 0, 'prepared', {
		meetingId: r.meta.meetingId,
		next: r.meta.preparing.id,
		ready: true,
	});
	expect((await retire(replacement)).status).toBe(403);
	expect(move('n3')).toBe(true);
	await openAll(tokens());
});

it.each(['sustained', 'transient', 'healthy', 'unsigned'])(
	'checks %s gateway pressure after a real repair refusal',
	async (scenario) => {
		const { mac } = await import('../../shared/media-gateway.js');
		const { MEDIA_DIGEST } = await import('../../shared/media-release.js');
		const { room, r, reports, command, tickets } = setup(64);
		const sessions = await openAll(tickets.sfu);
		reserveStandby(room.meetings, channel, r, reports, 'n2');
		const { meetingId, preparing } = r.meta;
		for (let i = 0; i < 16; i++)
			command('sfu', i, 'prepared', { meetingId, next: preparing.id, ready: true });
		expect(preparing.ready).toBe(true);
		let reads = 0;
		const tasks = [];
		room.state.waitUntil = (task) => tasks.push(task);
		vi.stubGlobal('fetch', async (url, { body }) => {
			const { nonce, payload } = JSON.parse(body);
			if (payload.op !== 'health') return new Response(null, { status: 503 });
			const n = nodes.find((x) => url === x.control + '/v1/control');
			if (n.id === 'n1') reads++;
			const load =
				n.id === 'n1' && scenario !== 'healthy' && (scenario !== 'transient' || reads === 1)
					? 1
					: 0;
			const raw = JSON.stringify({
				...reports.find((x) => x.id === n.id),
				usedGB: 0,
				rooms: 1,
				limitGB: 0,
				uptime: 10,
				load,
				artifact: MEDIA_DIGEST,
				originArtifact: MEDIA_DIGEST,
			});
			return new Response(raw, {
				headers: {
					'x-veil-response':
						scenario === 'unsigned' ? 'invalid' : mac(n.key, 'reply:' + nonce + ':' + raw),
				},
			});
		});
		const result = await Promise.all(
			[0, 1, 2].map((i) =>
				call(tickets.sfu[i], sessions[2 * i].sessionId + '/ice', sessions[2 * i].ownerToken)
			)
		);
		expect(result.map((x) => x.status)).toEqual([502, 502, 502]);
		await vi.advanceTimersByTimeAsync(3000);
		await Promise.all(tasks);
		expect(r.meta.mediaRoute).toBe(scenario === 'sustained' ? 'n2' : 'n1');
		if (scenario === 'sustained') expect(reads).toBe(2);
	}
);

it('keeps same-node ICE repair available after two private route losses in one minute', async () => {
	const { tickets, move, tokens } = setup(64);
	let grants = tickets.sfu;
	let sequence = 0;
	vi.stubGlobal('fetch', async (url, { body }) => {
		const { payload } = JSON.parse(body);
		if (payload.op === 'session')
			return Response.json({ sessionId: (++sequence).toString(16).padStart(64, '0') });
		if (payload.op === 'turn' && url.startsWith(nodes[2].control))
			return Response.json({ username: '1:' + 'c'.repeat(32), credential: 'fixture', ttl: 60 });
		return new Response(null, { status: 503 });
	});
	for (let j = 0; j < 3; j++) {
		if (j) {
			expect(move(nodes[j].id)).toBe(true);
			grants = tokens();
		}
		const pairs = await openAll(grants);
		const repair = (i) =>
			call(grants[i], pairs[i * 2 + 1].sessionId + '/ice', pairs[i * 2 + 1].ownerToken);
		const results = await Promise.all(grants.map((_, i) => repair(i)));
		expect(results.map((x) => x.status)).toEqual(Array(16).fill(j === 2 ? 200 : 502));
		if (j === 2) {
			expect((await repair(0)).status).toBe(200);
			expect((await repair(0)).status).toBe(200);
			expect((await repair(0)).status).toBe(429);
			const limit = vi.fn(async () => ({ success: false }));
			config.CALL_LIMITER = { limit };
			expect((await repair(1)).status).toBe(429);
			expect(limit).toHaveBeenCalledWith({ key: 'turn' });
		}
	}
});

it.each([
	[48, 96, false],
	[64, undefined, false],
	[64, 20, false],
	[64, 96, true],
])(
	'only authorizes a bounded standby with %i sessions and %s TURN slots',
	async (max, turnSlots, duplex) => {
		const { r, room, reports, tokens } = setup(max);
		r.meta.mode = 'sfu';
		Object.assign(reports[1], { turnSlots, turnLeases: 0 });
		reserveStandby(room.meetings, channel, r, reports, 'n2');
		const ticket = tokens()[0];
		const entry = await (await call(ticket, 'new', undefined, {}, true)).json();
		expect(!!entry.receiveRelay).toBe(max === 64);
		expect(!!entry.publishRelay).toBe(duplex);
		vi.stubGlobal('fetch', async () =>
			Response.json({ username: '1:' + 'c'.repeat(32), credential: 'fixture', ttl: 119 })
		);
		const ice = () => call(ticket, entry.sessionId + '/ice', entry.ownerToken, {}, true);
		const results = await Promise.all([ice(), ice()]);
		expect(results.map((x) => x.status).sort()).toEqual(max === 64 ? [200, 403] : [403, 403]);
	}
);
it('only replenishes the bounded short admission window after a short gateway response', async () => {
	const { tickets } = setup(64);
	const token = tickets.sfu[0];
	const { sessionId, ownerToken } = await (await call(token)).json();
	vi.stubGlobal('fetch', async (_, { body }) => {
		const { payload } = JSON.parse(body);
		expect(payload.body.shortTurn).toBe(true);
		return Response.json({
			shortTurn: true,
			ttl: 120,
			username: '1:' + 'f'.repeat(32),
			credential: 'fixture',
		});
	});
	const request = (short = true) => call(token, sessionId + '/ice', ownerToken, {}, short);
	for (let i = 0; i < 3; i++) expect((await request()).status).toBe(200);
	vi.advanceTimersByTime(100000);
	expect((await request()).status).toBe(429);
	vi.advanceTimersByTime(9000);
	expect((await request(false)).status).toBe(403);
	expect((await request()).status).toBe(200);
});

it('uses already reserved transports during isolated host pressure only on failure, never for a new grant', async () => {
	const { r, room, reports, command, tokens } = setup(64);
	reserveStandby(room.meetings, channel, r, reports, 'n2');
	await openAll(tokens());
	const { meetingId, preparing } = r.meta;
	for (let i = 0; i < 16; i++)
		command('sfu', i, 'prepared', { meetingId, next: preparing.id, ready: true });
	const { readyTarget } = await import('../../worker/topology.js');
	const { eligible } = await import('../../worker/providers.js');
	const current = {
		measured: true,
		edgeScoped: true,
		sfuScoped: true,
		edgeCpu: 1,
		sfuCpu: 2,
		edgeLoop: 1,
		sfuLoop: 2,
		cpu: 96,
		sfuHostCpu: 97,
	};
	const n = { ...reports[1], sessions: 48, turnLeases: 16, load: 1, current };
	expect(eligible(n, 'sfu')).toBe(false);
	expect(readyTarget(r, [n], 'n1')).toBeUndefined();
	expect(readyTarget(r, [n], 'n1', true)).toBe('n2');
	for (const patch of [
		{ current: { ...current, sfuLoop: 85 } },
		{ current: { ...current, edgeScoped: false } },
		{ current: { ...current, sfuCpu: 95 } },
		{ sessions: 47 },
		{ verified: false },
		{ maintenance: true },
		{ mbps: 145 },
		{ originExhausted: true },
		{ current: { ...current, cpu: 15, sfuHostCpu: 15 } },
	])
		expect(readyTarget(r, [{ ...n, ...patch }], 'n1', true)).toBeUndefined();
});
