// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import worker from '../../worker/index.js';
import { meetingAccess } from '../../worker/calls.js';
import { managedFixture } from '../helpers/meeting.js';
import { mac } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
let minute = 0;
it.each([
	'ok',
	'lastSeat',
	'plannedAtCapacity',
	'coldAtCapacity',
	'overBoundary',
	'old',
	'unsigned',
	'full',
	'stale',
	'small',
	'unmeasured',
	'disabled',
	'maintenance',
	'busy',
	'voice',
	'noTurn',
])('gates first private video transport on verified capacity (%s)', async (scenario) => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(Date.UTC(2026, 10, 1, 14, minute++));
	const n = {
		id: 'n1',
		control: 'https://one.example.org',
		ingress: '192.0.2.4',
		key: 'a'.repeat(64),
		turn: scenario !== 'noTurn',
		sfu: true,
		probe: true,
	};
	const env = {
		MEDIA_PROVIDER: 'self-hosted',
		MEDIA_NODES: JSON.stringify([n]),
		MEDIA_TICKET_KEY: 'f'.repeat(64),
		CALL_HOST_ACCESS: 'public',
		CALL_USAGE_CODE: 'b'.repeat(48),
		SFU_APP_SECRET: 's'.repeat(48),
	};
	const { room } = managedFixture(env);
	const r = room.meetings.rooms.get('room-sfu');
	const [id, m] = [...r.members][0];
	r.meta.mediaRoute = 'n1';
	if (scenario !== 'voice') r.meta.mode = 'sfu';
	Object.assign(m.lease, {
		warm: true,
		standby: scenario !== 'disabled',
		sampledAt: Date.now(),
		scores: { n1: 14 },
	});
	let target = r.meta,
		seat = m.lease;
	if (scenario === 'plannedAtCapacity') {
		for (const { lease } of r.members.values()) if (lease) lease.warm = true;
		const routes = new Map([...r.members.keys()].map((member) => [member, 'n1']));
		expect(room.meetings.migrate('room-sfu', r.meta.meetingId, 'n1', 'n1', 'cascade', routes)).toBe(
			true
		);
		target = { ...r.meta, meetingId: r.meta.preparing.id };
		seat = m.next;
	}
	if (scenario === 'coldAtCapacity') seat.recoveryUntil = Date.now() + 30000;
	const token = meetingAccess(env, room.objectId).issue(id, target, seat);
	const ops = [];
	vi.stubGlobal('fetch', async (url, { body }) => {
		const { payload, nonce } = JSON.parse(body);
		ops.push(payload.op);
		if (payload.op === 'session') return Response.json({ sessionId: 'b'.repeat(64) });
		if (payload.op !== 'health') return new Response(null, { status: 400 });
		const report = JSON.stringify({
			ingress: n.ingress,
			turn: true,
			sfu: true,
			artifact: MEDIA_DIGEST,
			originArtifact: scenario === 'stale' ? '' : MEDIA_DIGEST,
			current: { measured: scenario !== 'unmeasured' },
			weight: 1,
			uptime: 1,
			load: scenario === 'busy' ? 1 : 0.12,
			turnLoad: 0.12,
			usedGB: 0,
			limitGB: 0,
			rooms: 1,
			capacity: 180,
			mbps: 10,
			loss: 0,
			jitter: 1,
			state: 'active',
			maintenance: scenario === 'maintenance',
			maxSessions: 64,
			sessions: scenario.endsWith('AtCapacity')
				? 63
				: scenario === 'full'
					? 48
					: scenario === 'lastSeat'
						? 46
						: scenario === 'overBoundary'
							? 47
							: 10,
			turnSlots: scenario === 'small' ? 20 : 96,
			turnLeases: 3,
		});
		return new Response(report, {
			headers: {
				'x-veil-response':
					scenario === 'unsigned' ? 'x' : mac(n.key, 'reply:' + nonce + ':' + report),
			},
		});
	});
	const res = await worker.fetch(
		new Request('https://room.example.org/api/calls/sfu/sessions/new', {
			method: 'POST',
			headers: {
				Origin: 'https://room.example.org',
				Authorization: 'Bearer ' + token,
				'Content-Type': 'application/json',
				...(scenario === 'old' ? {} : { 'X-VeilRoom-Turn': 'short' }),
			},
			body: '{}',
		}),
		env
	);
	expect(res.status).toBe(200);
	const ticket = await res.json();
	expect(!!ticket.receiveRelay).toBe(scenario === 'coldAtCapacity');
	expect(!!ticket.primaryRelay).toBe(scenario === 'ok' || scenario === 'lastSeat');
	expect(ops).not.toContain('turn');
});
