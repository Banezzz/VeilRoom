// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import {
	reconsider,
	probeNodes,
	saveMeasurements,
	startProbes,
	groupScores,
} from '../../worker/probes.js';
import { groupUpgrade, bestRoute } from '../../worker/providers.js';
import { summarize, measurePaths } from '../../client/js/path-probes.js';
import { probeOffer } from '../../shared/media-gateway.js';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';
const nodes = [1, 2, 3].map((i) => ({
	id: 'n' + i,
	control: 'https://gateway' + i + '.example.com',
	key: String(i).repeat(64),
	ingress: '192.0.2.' + i,
	turn: true,
	sfu: true,
	probe: true,
}));
const reports = nodes.map((n) => ({
	...n,
	ok: true,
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
}));
const offer = ['Ab23', 'y'.repeat(24), Array(32).fill('ff').join(':')];
const slots = nodes.map((n) => n.id);
const env = () => ({
	MEDIA_NODES: JSON.stringify(nodes),
	MEDIA_PROVIDER: 'self-hosted',
	MEDIA_TICKET_KEY: 'c'.repeat(64),
	CALL_HOST_ACCESS: 'public',
	SFU_APP_SECRET: 'x'.repeat(32),
});
const request = (env, url, token, values) =>
	worker.fetch(
		new Request('https://room.example.com/api/calls/probe' + url, {
			method: 'POST',
			headers: {
				Origin: 'https://room.example.com',
				Authorization: 'Bearer ' + token,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ values }),
		}),
		env
	);
afterEach(() => vi.unstubAllGlobals());
it('requires the whole pool to opt in, rejects candidate injection and makes no connections without consented inputs', async () => {
	expect(probeNodes([nodes[0], { ...nodes[1], probe: false }])).toEqual([]);
	const spy = vi.fn();
	vi.stubGlobal('RTCPeerConnection', spy);
	await measurePaths(0, 'token', new AbortController().signal);
	expect(spy).not.toHaveBeenCalled();
	expect(() => probeOffer([offer[0] + '\r\na=candidate:1', ...offer.slice(1)])).toThrow();
	expect(probeOffer(offer).sdp).not.toContain('candidate:');
	expect(await startProbes(nodes, {}, {}, [offer], spy)).toBeNull();
	expect(spy).not.toHaveBeenCalled();
});
it('measures median and jitter without counting missing echoes as zero latency', () => {
	expect(summarize([20, null, 30, 25, null, 20, 30, 30])).toEqual([30, 6, 2]);
	expect(summarize(Array(8).fill(null))).toBeNull();
});
it('requires an active signed seat, bounds attempts and emits only the configured public candidates', async () => {
	const e = env(),
		{ tickets, command } = managedFixture(e);
	const token = tickets.sfu[0];
	const post = vi.fn(async () =>
		Response.json({
			type: 'answer',
			sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
		})
	);
	vi.stubGlobal('fetch', post);
	const list = nodes.map(() => offer);
	expect((await request(e, '', 'invalid', list)).status).toBe(401);
	expect((await request(e, '/report', token, [null, null, null])).status).toBe(400);
	const result = await (await request(e, '', token, list)).json();
	expect(JSON.stringify(result)).not.toContain('10.0.0.2');
	expect(result.answers.map((d) => d.sdp.split(' ')[4])).toEqual(nodes.map((n) => n.ingress));
	expect((await request(e, '', token, list)).status).toBe(403);
	expect(post).toHaveBeenCalledTimes(3);
	const samples = [[24, 1, 0], [110, 3, 1], null];
	expect((await request(e, '/report', token, samples)).ok).toBe(true);
	expect((await request(e, '/report', token, samples)).ok).toBe(false);
	expect(JSON.stringify(command('sfu', 0, 'sync'))).not.toContain('scores');
	command('sfu', 0, 'leave');
	expect((await request(e, '', token, list)).status).toBe(403);
});
it.each([5, 10])(
	'chooses a better group route for %i people while honoring drain and stable assignments',
	(count) => {
		const members = new Map();
		for (let i = 0; i < count; i++) {
			const lease = { probeSlots: slots };
			const values = i
				? [
						[450, 40, 2],
						[45, 1, 0],
						[130, 2, 0],
					]
				: [
						[35, 1, 0],
						[120, 1, 0],
						[150, 1, 0],
					];
			expect(saveMeasurements(lease, values)).toBe(true);
			expect(saveMeasurements(lease, values)).toBe(false);
			members.set(i, { lease });
		}
		const room = { members, meta: { mediaRoute: 'n1', mode: 'sfu' } },
			group = groupScores(room);
		expect(group.count).toBe(count);
		expect(groupUpgrade(reports, room, group)).toBe('n2');
		const drained = reports.map((r) => (r.id === 'n2' ? { ...r, state: 'drain' } : r));
		expect(bestRoute(drained, 'sfu', 0, undefined, group)).toBe('n3');
		room.meta.moves = 3;
		expect(groupUpgrade(reports, room, group)).toBeNull();
	}
);
it('rejects invented slots, out-of-range values and invalid samples', () => {
	for (const values of [
		[[1, 2, 9], null, null],
		[[5000, 1, 0], null, null],
		[[1, -1, 0], null, null],
		[{ url: 'https://example.org' }, null, null],
		[[0, 0, 0]],
	])
		expect(saveMeasurements({ probeSlots: slots }, values)).toBe(false);
});

it('waits for a stable roster and issued media sessions before a quality move', () => {
	const m = { lease: { sessions: [], turns: 0 } },
		room = { meta: {}, members: new Map([['m', m]]) };
	const group = { count: 2, last: Date.now() };
	expect(reconsider(room, group)).toBe(false);
	group.last -= 15000;
	expect(reconsider(room, group)).toBe(false);
	m.lease.turns++;
	expect(reconsider(room, group)).toBe(true);
	expect(reconsider(room, group)).toBe(false);
});

it('rechecks a growing roster after cooldown and moves every seat in the same revision', () => {
	vi.useFakeTimers();
	try {
		const { room, command } = managedFixture(env());
		const r = room.meetings.rooms.get('room-sfu');
		r.release = vi.fn();
		for (let i = 4; i < 16; i++) command('sfu', i, 'leave');
		const active = () => [...r.members.values()].filter((m) => m.lease);
		expect(active()).toHaveLength(4);
		r.meta.mediaRoute = 'n1';
		for (const { lease } of active()) {
			lease.sampledAt = Date.now();
			lease.scores = { n1: 40, n2: 28 };
			lease.sessions = ['one'];
		}
		vi.advanceTimersByTime(11000);
		expect(reconsider(r, groupScores(r))).toBe(true);
		expect(groupUpgrade(reports.slice(0, 2), r, groupScores(r))).toBeNull();
		const original = r.meta.meetingId;
		for (let i = 4; i < 6; i++)
			expect(command('sfu', i, 'join', { mode: 'voice-sfu', meetingId: original }).ok).toBe(true);
		expect(active()).toHaveLength(6);
		for (const { lease } of active().slice(4)) {
			lease.sampledAt = Date.now();
			lease.scores = { n1: 100, n2: 0 };
			lease.sessions = ['two'];
		}
		vi.advanceTimersByTime(11000);
		const group = groupScores(r);
		expect(reconsider(r, group)).toBe(true);
		const preferred = groupUpgrade(reports.slice(0, 2), r, group);
		expect(preferred).toBe('n2');
		expect(room.meetings.migrate('room-sfu', original, 'n1', preferred, 'quality')).toBe(true);
		for (let i = 0; i < 6; i++) {
			const result = command('sfu', i, 'sync');
			expect(result.state.meetingId).toBe(r.meta.meetingId);
			expect(result.state.participants).toHaveLength(6);
		}
		expect(r.meta.meetingId).not.toBe(original);
		expect(r.release).toHaveBeenCalledTimes(6);
		expect(groupScores(r).count).toBe(6);
		command('sfu', 5, 'leave');
		for (const { lease } of active()) lease.sessions = ['new'];
		vi.advanceTimersByTime(12000);
		expect(reconsider(r, groupScores(r))).toBe(false);
		vi.advanceTimersByTime(90000);
		expect(reconsider(r, groupScores(r))).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

it('reserves admission for rotated seats without raising the normal session burst or bypassing the operator limiter', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(new Date('2026-01-10T00:00:01Z'));
		const e = env(),
			{ room, command, tickets } = managedFixture(e);
		const r = room.meetings.rooms.get('room-sfu');
		r.meta.mediaRoute = 'n1';
		r.release = vi.fn();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json({ sessionId: 'a'.repeat(64) }))
		);
		const open = (token) =>
			worker.fetch(
				new Request('https://room.example.com/api/calls/sfu/sessions/new', {
					method: 'POST',
					headers: { Origin: 'https://room.example.com', Authorization: 'Bearer ' + token },
				}),
				e
			);
		for (let i = 0; i < 40; i++) expect((await open(tickets.sfu[i % 16])).status).toBe(200);
		expect((await open(tickets.sfu[0])).status).toBe(429);
		expect(room.meetings.migrate('room-sfu', r.meta.meetingId, 'n1', 'n2', 'off')).toBe(true);
		const seat = command('sfu', 0, 'join', { mode: r.meta.mode, meetingId: r.meta.meetingId });
		expect((await open(seat.token)).status).toBe(200);
		e.CALL_LIMITER = { limit: async () => ({ success: false }) };
		expect((await open(seat.token)).status).toBe(429);
	} finally {
		vi.useRealTimers();
	}
});

it('never uses the first-placement missing-probe penalty as evidence for a live upgrade', () => {
	const a = { sampledAt: Date.now(), scores: { n1: 90, n2: 1 } },
		b = { sampledAt: Date.now(), scores: { n2: 1 } };
	const room = {
		members: new Map([
			['a', { lease: a }],
			['b', { lease: b }],
		]),
		meta: { mediaRoute: 'n1', mode: 'sfu' },
	};
	const upgrade = () => groupUpgrade(reports.slice(0, 2), room, groupScores(room));
	expect(upgrade()).toBeNull();
	b.scores = { n1: 90 };
	expect(upgrade()).toBeNull();
	b.scores.n2 = 1;
	expect(upgrade()).toBe('n2');
});

it('does not move a live call using old path scores when refresh probes stop arriving', () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		const a = { probeSlots: slots, sessions: ['media'] };
		const b = { probeSlots: slots, sessions: ['media'] };
		const room = {
			members: new Map([
				['a', { lease: a }],
				['b', { lease: b }],
			]),
			meta: { mediaRoute: 'n1', mode: 'sfu' },
		};
		const samples = [[500, 120, 3], [10, 1, 0], null];
		for (const lease of [a, b]) expect(saveMeasurements(lease, samples)).toBe(true);
		vi.advanceTimersByTime(20000);
		expect(groupUpgrade(reports.slice(0, 2), room, groupScores(room))).toBe('n2');
		vi.advanceTimersByTime(161000);
		expect(groupUpgrade(reports.slice(0, 2), room, groupScores(room))).toBeNull();
		expect(groupScores(room)).toBeNull();
		a.probeSlots = slots;
		expect(saveMeasurements(a, samples)).toBe(true);
		expect(groupScores(room).count).toBe(1);
		expect(reconsider(room, groupScores(room))).toBe(false);
	} finally {
		vi.useRealTimers();
	}
});

it('fills only missing standby measurements once without renewing prior samples', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		const e = env(),
			{ tickets, room } = managedFixture(e),
			token = tickets.sfu[0];
		const lease = [...room.meetings.rooms.get('room-sfu').members.values()][0].lease;
		lease.standby = true;
		const post = vi.fn(async () =>
			Response.json({
				type: 'answer',
				sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
			})
		);
		vi.stubGlobal('fetch', post);
		const list = nodes.map(() => offer);
		expect((await request(e, '', token, list)).ok).toBe(true);
		expect((await request(e, '/report', token, [[24, 1, 0], null, [190, 3, 0]])).ok).toBe(true);
		const initial = lease.sampledAt;
		vi.setSystemTime(initial + 4000);
		const result = await (await request(e, '', token, list)).json();
		expect(result.answers.map(Boolean)).toEqual([false, true, false]);
		expect(post).toHaveBeenCalledTimes(4);
		expect((await request(e, '/report', token, [null, [45, 1, 0], null])).ok).toBe(true);
		expect(Object.keys(lease.scores)).toHaveLength(3);
		expect(lease.sampledAt).toBe(initial);
		expect((await request(e, '', token, list)).status).toBe(403);
	} finally {
		vi.useRealTimers();
	}
});

it('retries an entirely lost measurement only once without inventing scores', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		const e = env(),
			{ tickets, room } = managedFixture(e),
			token = tickets.sfu[0];
		const lease = [...room.meetings.rooms.get('room-sfu').members.values()][0].lease;
		lease.standby = true;
		const post = vi.fn(async () =>
			Response.json({
				type: 'answer',
				sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
			})
		);
		vi.stubGlobal('fetch', post);
		const list = nodes.map(() => offer);
		expect((await request(e, '', token, list)).ok).toBe(true);
		expect((await request(e, '/report', token, [null, null, null])).ok).toBe(true);
		expect(lease.scores).toBeUndefined();
		vi.advanceTimersByTime(4000);
		expect((await request(e, '', token, list)).ok).toBe(true);
		expect((await request(e, '/report', token, [[42, 0, 0], null, null])).ok).toBe(true);
		expect(Object.keys(lease.scores)).toEqual(['n1']);
		vi.advanceTimersByTime(4000);
		expect((await request(e, '', token, list)).status).toBe(403);
	} finally {
		vi.useRealTimers();
	}
});

it('retains one authorized measurement retry for all 16 seats within the join minute', async () => {
	vi.useFakeTimers({ toFake: ['Date'] });
	try {
		vi.setSystemTime(Date.UTC(2026, 10, 1, 18, 0, 1));
		const e = env(),
			{ tickets, room } = managedFixture(e);
		for (const member of room.meetings.rooms.get('room-sfu').members.values())
			member.lease.standby = true;
		const post = vi.fn(async () =>
			Response.json({
				type: 'answer',
				sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
			})
		);
		vi.stubGlobal('fetch', post);
		const list = nodes.map(() => offer);
		for (const token of tickets.sfu) {
			expect((await request(e, '', token, list)).ok).toBe(true);
			expect((await request(e, '/report', token, [[18, 2, 0], null, [50, 5, 1]])).ok).toBe(true);
		}
		vi.advanceTimersByTime(4200);
		for (const token of tickets.sfu) {
			const result = await request(e, '', token, list);
			expect(result.status).toBe(200);
			expect((await result.json()).answers.map(Boolean)).toEqual([false, true, false]);
		}
		expect(post).toHaveBeenCalledTimes(64);
	} finally {
		vi.useRealTimers();
	}
});

it.each(['active', 'expired', 'left', 'opt-out'])(
	'recovers once from a batch without any gateway answers for an eligible seat (%s)',
	async (state) => {
		vi.useFakeTimers();
		try {
			const config = env(),
				{ room, tickets } = managedFixture(config);
			const lease = [...room.meetings.rooms.get('room-sfu').members.values()][0].lease;
			lease.standby = state !== 'opt-out';
			const controller = new AbortController();
			let gatewayRequests = 0;
			const sdp = ['a=ice-ufrag:', 'a=ice-pwd:', 'a=fingerprint:sha-256 ']
				.map((field, i) => field + offer[i])
				.join('\r\n');
			vi.stubGlobal(
				'RTCPeerConnection',
				class {
					createDataChannel() {
						return (this.dc = {
							readyState: 'open',
							send: (data) => queueMicrotask(() => this.dc.onmessage({ data })),
						});
					}
					async createOffer() {
						return { sdp };
					}
					async setLocalDescription() {}
					async setRemoteDescription() {
						this.dc.onopen();
					}
					close() {}
				}
			);
			const reports = [];
			vi.stubGlobal('fetch', async (url, init) => {
				if (url.startsWith('/api/')) {
					const values = JSON.parse(init.body).values;
					if (url.endsWith('report')) reports.push(values);
					return request(config, url.endsWith('report') ? '/report' : '', tickets.sfu[0], values);
				}
				if (++gatewayRequests <= 3) return new Response(null, { status: 503 });
				return Response.json({
					type: 'answer',
					sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
				});
			});
			await measurePaths(
				3,
				tickets.sfu[0],
				controller.signal,
				lease.standby ? () => state !== 'expired' : undefined
			);
			expect(reports).toEqual([[null, null, null]]);
			expect(lease.scores).toBeUndefined();
			if (state === 'left') controller.abort();
			await vi.advanceTimersByTimeAsync(16000);
			expect(gatewayRequests).toBe(state === 'active' ? 6 : 3);
			if (state === 'active') {
				expect(Object.keys(lease.scores)).toEqual(slots);
				expect(reports).toHaveLength(2);
			} else expect(lease.scores).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	}
);

it.each([true, false])(
	'limits a terminal ICE retry to one missing route for dual seats (dual %s)',
	async (dual) => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const e = env(),
				{ tickets, room } = managedFixture(e),
				token = tickets.sfu[0];
			const lease = [...room.meetings.rooms.get('room-sfu').members.values()][0].lease;
			Object.assign(lease, { standby: true, dual });
			const post = vi.fn(async () =>
				Response.json({
					type: 'answer',
					sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
				})
			);
			vi.stubGlobal('fetch', post);
			const list = nodes.map(() => offer);
			const start = () => request(e, '', token, list);
			const report = (x) => request(e, '/report', token, x);
			expect((await start()).ok).toBe(true);
			expect((await report([null, [80, 0, 0], [90, 0, 0]])).ok).toBe(true);
			const original = lease.sampledAt;
			vi.advanceTimersByTime(7000);
			expect((await (await start()).json()).answers.map(Boolean)).toEqual([true, false, false]);
			const receipt = await (await report([null, null, null])).json();
			expect(!!receipt.recheck).toBe(dual);
			vi.advanceTimersByTime(4000);
			if (dual) {
				expect((await (await start()).json()).answers.map(Boolean)).toEqual([true, false, false]);
				expect((await report([null, null, null])).ok).toBe(true);
				vi.advanceTimersByTime(4000);
			}
			expect((await start()).status).toBe(403);
			expect(post).toHaveBeenCalledTimes(dual ? 5 : 4);
			expect(lease.sampledAt).toBe(original);
			expect(Object.keys(lease.scores)).toEqual(['n2', 'n3']);
		} finally {
			vi.useRealTimers();
		}
	}
);
