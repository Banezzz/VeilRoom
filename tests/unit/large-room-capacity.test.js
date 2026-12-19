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
const call = (token, action = 'new', owner) =>
	worker.fetch(
		new Request('https://room.example.com' + base + action, {
			method: 'POST',
			headers: {
				origin: 'https://room.example.com',
				authorization: 'Bearer ' + token,
				'Content-Type': 'application/json',
				...(owner ? { 'X-Session-Token': owner } : {}),
			},
			body: '{}',
		}),
		config
	);
let config;
function setup(maxSessions) {
	vi.useFakeTimers();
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
