// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import { breakdown, bytes } from '../../client/usage/operations.js';
import { samples } from '../../media/metrics.mjs';
import { activity, observeRoutes } from '../../worker/activity.js';
import { MeetingDirectory } from '../../shared/meeting.js';
import { inspectNode, eligible } from '../../worker/providers.js';
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
it('counts only participant egress when comparing with site traffic and applies account excess only once', () => {
	const now = Date.UTC(2026, 0, 2);
	const state = {},
		track = samples(state);
	const host = { tx: 200, rx: 100, ramMB: 8192, memory: 30, cpu: 10 };
	track.sample(now, host, [50, 20, 35], false);
	track.sample(now + 5000, { ...host, tx: 90e9 + 200 }, [20e9 + 50, 30e9 + 20, 200], false);
	track.probe(now, host, true, true);
	track.probe(now + 5000, { ...host, tx: 25e9 }, true, true);
	const report = breakdown(
		{
			start: '2026-01-01',
			nodes: [{ ok: true, history: state.history, current: track.current() }],
			site: { turnBytes: 1e9, sfuBytes: 4e9 },
			account: { turnBytes: 20e9, sfuBytes: 950e9 },
			includedGB: 1000,
			pricePerGB: 0.05,
		},
		now
	);
	expect(report).toMatchObject({ own: 50e9, cloud: 5e9, total: 55e9, saved: 1, partial: true });
	expect(bytes(3300000)).toBe('3.3 MB');
	expect(breakdown({ nodes: [], cloudUnavailable: true }, now).total).toBeNull();
});
it('treats interface resets and unmeasured intervals conservatively and ages history out', () => {
	const state = {},
		track = samples(state);
	const sample = (time, n) => track.sample(time, { tx: n, rx: n }, [n, n, n], false);
	sample(0, 100);
	sample(100, 150);
	sample(200, 3);
	expect(state.history.hours[0].tx).toBe(53);
	sample(35 * 86400000, 1000);
	expect(state.history.hours[0]).toBeUndefined();
	expect(state.history.days[0]).toBeUndefined();
});
it('preserves locked room membership, drops stale credentials and logs only aggregate migrations', async () => {
	const store = new Map();
	const counters = activity({
		get: (key) => store.get(key),
		put: (key, v) => store.set(key, structuredClone(v)),
	});
	const d = new MeetingDirectory({ send() {}, publicHosts: true, available: () => true });
	observeRoutes({ CALL_USAGE_CODE: 'configured', localRoutes: counters }, d, () => {});
	d.connect('secret-room', 'secret-name', { meet: 1 });
	const send = (op, a) =>
		d.command('secret-room', 'secret-name', { op, requestId: 'hidden', ...a });
	send('join', { mode: 'sfu' });
	const r = d.rooms.get('secret-room'),
		m = r.meta;
	m.mediaRoute = 'n1';
	d.observe(r);
	send('lock', { locked: true });
	send('share');
	const previous = m.meetingId,
		old = r.members.get('secret-name').lease;
	expect(d.migrate('secret-room', previous, 'n1', 'n2', 'unreachable')).toBe(true);
	expect(d.migrate('secret-room', previous, 'n1', 'n2', 'unreachable')).toBe(false);
	expect(m.presenters).toEqual(['secret-name']);
	expect(m.locked).toBe(true);
	expect(r.members.get('secret-name').lease.epoch).not.toEqual(old.epoch);
	expect(r.members.get('secret-name').lease.until).toBe(old.until);
	const live = await counters();
	expect(live.routes).toEqual([{ kind: 'sfu', path: 'n2', people: 1, rooms: 1 }]);
	expect(live.events[0]).toMatchObject({ from: 'n1', to: 'n2', reason: 'unreachable', count: 1 });
	send('leave');
	expect((await counters()).routes).toEqual([]);
	for (const value of [
		'secret-room',
		'secret-name',
		previous,
		old.epoch,
		m.monitor?.key || 'hidden',
	])
		expect(JSON.stringify([...store])).not.toContain(value);
});
it('separately counts direct starts and elapsed minutes without persisting room identifiers', async () => {
	vi.useFakeTimers();
	vi.setSystemTime(86400000);
	const counters = activity();
	const d = new MeetingDirectory({ send() {} });
	observeRoutes({ CALL_USAGE_CODE: 'configured', localRoutes: counters }, d, () => {});
	d.connect('room', 'alice', { meet: 1 });
	d.command('room', 'alice', { op: 'join', requestId: 'j', mode: 'direct' });
	vi.advanceTimersByTime(65000);
	d.disconnect('room', 'alice');
	expect((await counters()).days[1]).toMatchObject({ direct: 1, seconds: 65 });
});
it('hides unknown counter labels and applies an origin-only drain without draining TURN', async () => {
	const n = {
		id: 'n1',
		key: '1'.repeat(64),
		control: 'https://control.example.com',
		ingress: '192.0.2.1',
		turn: true,
		sfu: true,
	};
	const now = Math.floor(Date.now() / 86400000);
	vi.stubGlobal('fetch', async () =>
		Response.json({
			state: 'active',
			load: 0,
			capacity: 30,
			usedGB: 0,
			limitGB: 0,
			rooms: 0,
			sessions: 0,
			maxSessions: 32,
			weight: 1,
			uptime: 30,
			mbps: 0,
			loss: 0,
			jitter: 0,
			turn: true,
			sfu: true,
			originState: 'drain',
			ingress: n.ingress,
			history: { days: { [now]: { label: 'hidden', turn: 20 }, hidden: { turn: 1 } } },
			current: { cpu: 'hidden', memory: 25 },
		})
	);
	const report = await inspectNode(n, undefined, true);
	expect(JSON.stringify(report)).not.toContain('hidden');
	expect(report.history.days[now]).toEqual({ turn: 20 });
	expect(eligible(report, 'turn')).toBe(true);
	expect(eligible(report, 'sfu')).toBe(false);
	expect(eligible(report, 'sfu', true)).toBe(true);
});
