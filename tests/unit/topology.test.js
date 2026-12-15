// @vitest-environment node
import { it, expect, vi } from 'vitest';
import { topology, bridgeTracks, recoveryTarget } from '../../worker/topology.js';
import { MeetingDirectory, mediaSeat } from '../../shared/meeting.js';
import { mac } from '../../shared/media-gateway.js';
const nodes = ['n1', 'n2', 'n3'].map((id, i) => ({
	id,
	control: 'https://' + id + '.example.com',
	links: { n1: 120, n2: 130, n3: 150 },
	key: String(i).repeat(64),
}));
const reports = nodes.map(({ id }) => ({
	id,
	bridgeReady: true,
	ms: 20,
	weight: 1,
	capacity: 100,
	mbps: 1,
	state: 'active',
	sessions: 1,
	maxSessions: 32,
	loss: 0,
	jitter: 0,
	load: 0.2,
	sfu: true,
	ok: true,
}));
function fixture() {
	const out = new Map(),
		release = vi.fn(),
		d = new MeetingDirectory({
			available: () => true,
			issue: (id) => 'seat-' + id,
			publicHosts: true,
			send: (id, msg) => out.set(id, msg),
			release,
		});
	const room = 'demo';
	const get = () => d.rooms.get(room);
	const command = (id, op, opts = {}) =>
		d.command(room, id, {
			requestId: crypto.randomUUID(),
			op,
			meetingId: get().meta.meetingId,
			...opts,
		});
	for (let i = 0; i < 6; i++) {
		const id = String(i);
		d.connect(room, id, { meet: 1 });
		if (i) command('0', 'admit', { target: id });
		command(id, 'join', { mode: 'sfu', warm: true });
		const seat = get().members.get(id).lease;
		seat.sampledAt = Date.now();
		seat.paths = Object.fromEntries(nodes.map((n, k) => [n.id, i % 3 === k ? 15 : 300]));
	}
	const r = get();
	r.meta.mediaRoute = 'n1';
	return { d, r, out, command, room, release };
}
it('orders an all-seat make-before-break only for meaningful measured benefit', () => {
	const { d, r, room, command, out, release } = fixture();
	const plan = topology(nodes, reports, r);
	expect(plan.reason).toBe('cascade');
	expect([...plan.routes.values()]).toEqual(['n1', 'n2', 'n3', 'n1', 'n2', 'n3']);
	const old = r.meta.meetingId;
	d.migrate(room, old, 'n1', plan.primary, plan.reason, plan.routes);
	const next = r.meta.preparing.id;
	const prepared = new Map(out);
	for (let i = 0; i < 6; i++) {
		const memberId = String(i);
		expect(prepared.get(memberId).event.token).toBe('seat-' + memberId);
		expect(out.get(memberId).state).not.toHaveProperty('mediaRoute');
		expect(r.meta.meetingId).toBe(old);
		expect(release).not.toHaveBeenCalled();
		expect(mediaSeat(r, { memberId, mode: 'sfu', meetingId: next }).preparing).toBe(true);
		command(memberId, 'prepared', { next, ready: true });
	}
	expect(r.meta.meetingId).toBe(next);
	expect(release).toHaveBeenCalledTimes(6);
	expect(mediaSeat(r, { memberId: '1', mode: 'sfu', meetingId: old })).toBeUndefined();
	expect(r.members.get('1').lease.route).toBe('n2');
});
it('keeps the old route if preparation fails or the roster changes', () => {
	for (const cancel of ['failed', 'leave', 'timeout']) {
		const { d, r, room, command, release } = fixture();
		const old = r.meta.meetingId;
		d.migrate(room, old, 'n1', 'n2', 'quality');
		const next = r.meta.preparing.id;
		if (cancel === 'failed') command('0', 'prepared', { next, ready: false });
		if (cancel === 'leave') command('3', 'leave');
		if (cancel === 'timeout') {
			r.meta.preparing.until = 0;
			d.planActive(r);
		}
		expect(r.meta.meetingId).toBe(old);
		expect(r.meta.preparing).toBeUndefined();
		expect(release.mock.calls.filter(([m]) => m.meetingId === next)).toHaveLength(6);
		expect(mediaSeat(r, { memberId: '0', mode: 'sfu', meetingId: next })).toBeUndefined();
	}
});
it('rejects a needless split, missing latency data and unreachable peers', () => {
	const { r } = fixture();
	expect(
		topology(
			nodes,
			reports.map((n) => ({ ...n, bridgeReady: false })),
			r
		)
	).toBeUndefined();
	expect(
		topology(
			nodes.map((n) => ({ ...n, links: {} })),
			reports,
			r
		)
	).toBeUndefined();
	for (const m of r.members.values()) m.lease.paths = { n1: 20, n2: 150, n3: 220 };
	expect(topology(nodes, reports, r)).toBeUndefined();
});
it('binds a one-use bridge request to exactly the admitted publication', () => {
	const sourceRoute = () => ({ id: 'n1', until: 1000, owner: 'other' });
	const input = { sessionId: 'session', trackName: 'screen', location: 'remote' };
	const [t] = bridgeTracks(nodes, { sourceRoute }, { meetingId: 'room' }, nodes[1], [input]);
	expect(t.grant.signature).toBe(mac(nodes[0].key, t.grant.body));
	expect(JSON.parse(t.grant.body).payload).toEqual({
		op: 'pipe',
		sessionId: 'session',
		trackName: 'screen',
		scope: 'room',
		owner: 'other',
		expires: 1000,
	});
	expect(JSON.stringify(t.grant)).not.toContain(nodes[0].key);
	expect(() =>
		bridgeTracks(nodes, { sourceRoute }, { meetingId: 'room' }, { ...nodes[1], links: {} }, [input])
	).toThrow();
});

it('keeps the current placement when its baseline is unknown, including a draining path', () => {
	const { r } = fixture();
	for (const m of r.members.values()) m.lease.paths = { n1: 100, n2: 105 };
	const first = r.members.get('0').lease;
	delete first.paths.n1;
	expect(topology(nodes, reports, r)).toBeUndefined();
	first.paths.n1 = 100;
	const drain = reports.map((n) => (n.id === 'n1' ? { ...n, state: 'drain' } : n));
	expect(topology(nodes, drain, r)).toBeUndefined();
	for (const m of r.members.values()) m.lease.paths.n1 = 300;
	delete first.sampledAt;
	expect(topology(nodes, reports, r)).toBeUndefined();
	first.sampledAt = Date.now();
	expect(topology(nodes, reports, r)?.primary).toBe('n2');
});

it('selects a recovery gateway that can accommodate every live seat and respects measured cost', () => {
	const { r } = fixture();
	const crowded = reports.map((n, i) => ({
		...n,
		maxSessions: 32,
		sessions: i === 0 ? 21 : 20,
		ms: i === 2 ? 15 : 300,
	}));
	// Six seats need twelve SFU sessions. The first gateway has only eleven.
	expect(recoveryTarget(r, crowded)).toBe('n3');
	expect(recoveryTarget(r, crowded, 'n3')).toBe('n2');
	expect(recoveryTarget(r, crowded.slice(0, 1))).toBeNull();
	r.meta.mode = 'voice-relay';
	expect(recoveryTarget(r, [{ ...crowded[0], turn: true, sessions: 26 }])).toBe('n1');
	expect(recoveryTarget(r, [{ ...crowded[0], turn: true, sessions: 27 }])).toBeNull();
});
