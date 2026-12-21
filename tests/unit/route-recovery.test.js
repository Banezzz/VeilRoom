// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { MeetingDirectory, mediaSeat } from '../../shared/meeting.js';
import { meetingAccess, readMeetingTicket } from '../../worker/calls.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { mac } from '../../shared/media-gateway.js';
import {
	cascadeStandby,
	reserveStandby,
	checkInterruption,
	standbyTarget,
	retryStandby,
} from '../../worker/route-recovery.js';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
const a = 'a'.repeat(16),
	b = 'b'.repeat(16),
	spectator = 'c'.repeat(16);
function fixture(mode = 'sfu', options = {}) {
	vi.useFakeTimers();
	const nodes = [1, 2, 3].map((i) => ({
		id: 'n' + i,
		ingress: '192.0.2.' + i,
		control: 'https://test' + i + '.example.org',
		key: String(i).repeat(64),
		turn: true,
		sfu: true,
	}));
	const env = {
		MEDIA_PROVIDER: 'self-hosted',
		MEDIA_NODES: JSON.stringify(nodes),
		MEDIA_TICKET_KEY: 'd'.repeat(64),
		CALL_HOST_ACCESS: 'public',
		CALL_USAGE_CODE: 'e'.repeat(48),
	};
	const frames = new Map();
	const meetings = new MeetingDirectory({
		...meetingAccess(env, '0'.repeat(64)),
		send: (id, f) => frames.set(id, f),
	});
	const send = (id, op, fields = {}) =>
		meetings.command('room', id, { op, requestId: crypto.randomUUID(), ...fields });
	for (const id of [a, b, spectator])
		meetings.connect('room', id, { meet: 1, policy: { connection: mode } });
	send(a, 'join', { mode });
	const room = meetings.rooms.get('room');
	const { meetingId } = room.meta;
	expect(meetingId).toBeTruthy();
	send(a, 'admit', { target: b });
	send(b, 'join', { mode, meetingId });
	expect(room.members.get(b).lease).toBeTruthy();
	room.meta.mediaRoute = 'n1';
	const log = [];
	const probes = [];
	vi.stubGlobal('fetch', async (url, { body, signal }) => {
		const n = nodes.find((n) => url === n.control + '/v1/control');
		const { nonce, payload } = JSON.parse(body);
		expect(payload.op).toBe('health');
		log.push(n.id);
		const probe = { node: n.id, nonce, scope: payload.scope, at: Date.now() };
		probes.push(probe);
		if (options.trip) {
			await new Promise((resolve) => setTimeout(resolve, options.trip[n.id]));
			probe.end = Date.now();
		}
		if (options.lag && n.id === 'n1') {
			const first = log.filter((id) => id === 'n1').length === 1;
			await new Promise((resolve) => setTimeout(resolve, first ? 1000 : 830));
			if (first || !options.recovered) return new Response(null, { status: 503 });
		}
		if (options.slowSpare && n.id === 'n3') {
			await new Promise((resolve) => setTimeout(resolve, 1250));
			signal.throwIfAborted();
		}
		if (
			(options.secondDown && n.id === 'n2') ||
			(n.id === 'n1' && !options.healthy && (!options.transient || log.length === 1))
		)
			return new Response(null, { status: 503 });
		const raw = JSON.stringify({
			ingress: n.ingress,
			state: 'active',
			weight: 1,
			capacity: 100,
			limitGB: 0,
			maxSessions: 32,
			mbps: 0,
			loss: 0,
			jitter: 0,
			usedGB: 0,
			uptime: 10,
			load: 0,
			rooms: 0,
			sessions: n.id === 'n2' ? 31 : 0,
			turn: true,
			sfu: true,
			artifact: MEDIA_DIGEST,
			originArtifact: MEDIA_DIGEST,
		});
		return new Response(raw, {
			headers: {
				'x-veil-response':
					options.unsigned || options.unsignedNode === n.id
						? 'x'
						: mac(n.key, 'reply:' + nonce + ':' + raw),
			},
		});
	});
	return {
		room,
		env,
		frames,
		meetings,
		log,
		probes,
		send,
		alarm: (id = a, gen = meetingId) => checkInterruption(meetings, env, 'room', id, gen),
	};
}
it.each(['sfu', 'relay'])(
	'confirms loss once per room, issues private replacement grants and preserves mode (%s)',
	async (mode) => {
		const { room, env, alarm, log, frames } = fixture(mode);
		const old = room.meta.meetingId;
		const checks = Promise.all([alarm(), alarm(b), alarm(), alarm(spectator)]);
		await vi.advanceTimersByTimeAsync(2500);
		await checks;
		expect(log.filter((id) => id === 'n1')).toHaveLength(2);
		expect(log).toHaveLength(4);
		expect(room.meta.mediaRoute).toBe('n3');
		expect(room.meta.meetingId).not.toBe(old);
		for (const memberId of [a, b]) {
			const msg = frames.get(memberId);
			expect(msg.event.type).toBe('reroute');
			expect(readMeetingTicket(env, 'Bearer ' + msg.event.token)).toMatchObject({
				meetingId: room.meta.meetingId,
				memberId,
				mode,
				epoch: room.members.get(memberId).lease.epoch,
			});
			expect(msg.state.mediaRoute).toBeUndefined();
		}
		expect(frames.get(spectator).event.token).toBeUndefined();
	}
);
it('ignores chat-only, stale and revoked alarms', async () => {
	const { room, alarm, log, send } = fixture();
	await alarm(spectator);
	await alarm(a, 'obsolete');
	expect(log).toEqual([]);
	const check = alarm();
	await vi.advanceTimersByTimeAsync(30);
	send(a, 'leave');
	await vi.advanceTimersByTimeAsync(3000);
	await check;
	expect(room.meta.mediaRoute).toBe('n1');
});
it.each(['healthy', 'transient', 'unsigned'])(
	'does not reroute on %s observations',
	async (key) => {
		const { room, alarm } = fixture('sfu', { [key]: true });
		const check = alarm();
		await vi.advanceTimersByTimeAsync(3000);
		await check;
		expect(room.meta.mediaRoute).toBe('n1');
	}
);
function spareRoom(options) {
	const state = fixture('sfu', options);
	for (const id of [a, b]) {
		const lease = state.room.members.get(id).lease;
		Object.assign(lease, {
			warm: true,
			standby: true,
			sampledAt: Date.now(),
			scores: { n1: 1, n2: 30, n3: 40 },
		});
	}
	const { room } = state;
	const arm = () => {
		const ok = state.meetings.migrate('room', room.meta.meetingId, 'n1', 'n3', 'standby');
		expect(ok).toBe(true);
		const next = room.meta.preparing.id;
		const prepare = (member, ready = true) =>
			state.send(member, 'prepared', { meetingId: room.meta.meetingId, next, ready });
		return { next, prepare };
	};
	return { ...state, arm };
}

it('uses the ready spare on the first alarm even when its signed health check takes 1.25s', async () => {
	const { arm, alarm, room, log } = spareRoom({ slowSpare: true });
	vi.useRealTimers();
	const { next, prepare } = arm();
	prepare(a);
	prepare(b);
	await alarm();
	expect(room.meta.meetingId).toBe(next);
	expect(log).not.toContain('n2');
});

it('keeps the old route until confirmed failure, then promotes only the verified reserved seats', async () => {
	const { arm, alarm, room, frames, env } = spareRoom();
	const before = room.meta.meetingId;
	const { next, prepare } = arm();
	const grant = frames.get(a).event;
	expect(grant.standby).toBe(true);
	const reserved = readMeetingTicket(env, 'Bearer ' + grant.token);
	expect(reserved.meetingId).toBe(next);
	expect(frames.get(spectator).event.token).toBeUndefined();
	prepare(a);
	expect(room.meta.preparing.ready).toBeFalsy();
	prepare(b);
	expect(room.meta.preparing.ready).toBe(true);
	expect(room.meta.mediaRoute).toBe('n1');
	expect(room.meta.meetingId).toBe(before);
	const check = alarm();
	await vi.advanceTimersByTimeAsync(3000);
	await check;
	expect(room.meta.meetingId).toBe(next);
	expect(room.members.get(a).lease.epoch).toBe(reserved.epoch);
	expect(room.meta.preparing).toBeUndefined();
	expect(frames.get(a).event.type).toBe('promote');
});

it('does not park an unused SFU without unanimous consent, reliable probes and capacity', () => {
	const { room } = spareRoom();
	const health = {
		id: 'n3',
		ok: true,
		state: 'active',
		verified: true,
		weight: 1,
		capacity: 100,
		sessions: 0,
		maxSessions: 32,
		load: 0.1,
		mbps: 0,
		sfu: true,
		ms: 5,
		jitter: 0,
		loss: 0,
		current: { measured: true },
	};
	expect(standbyTarget(room, [health])).toBe('n3');
	for (const overrides of [
		{ verified: false },
		{ current: {} },
		{ load: 0.8 },
		{ sessions: 23 },
		{ mbps: 72 },
		{ maintenance: true },
		{ id: 'n1' },
		{ state: 'drain' },
		{ originExhausted: true },
	]) {
		expect(standbyTarget(room, [{ ...health, ...overrides }])).toBeFalsy();
	}
	room.members.get(b).lease.standby = false;
	expect(standbyTarget(room, [health])).toBeFalsy();
	room.members.get(b).lease.standby = true;
	room.members.get(a).lease.sampledAt -= 181000;
	expect(standbyTarget(room, [health])).toBeFalsy();
});
it('consumes only one extra opportunity after a slow probe', () => {
	const { room } = spareRoom();
	const reports = [{ id: 'n3', ok: false }];
	standbyTarget(room, reports);
	expect(retryStandby(room)).toBe(false);
	vi.advanceTimersByTime(21000);
	expect(retryStandby(room)).toBe(true);
	standbyTarget(room, reports, true);
	vi.advanceTimersByTime(60000);
	expect(retryStandby(room)).toBe(false);
});
it.each(['leave', 'reject', 'timeout'])(
	'revokes standby authority on %s without moving remaining callers',
	(action) => {
		const { room, meetings, arm, send } = spareRoom(),
			current = room.meta.meetingId;
		const { prepare, next } = arm();
		prepare(a);
		prepare(b);
		if (action === 'leave') send(b, 'leave');
		if (action === 'reject') prepare(a, false);
		if (action === 'timeout') {
			room.meta.preparing.until = 0;
			meetings.planActive(room);
		}
		expect(room.meta.preparing).toBeUndefined();
		expect(mediaSeat(room, { memberId: a, meetingId: next, mode: 'sfu' })).toBeUndefined();
		expect(room.meta.meetingId).toBe(current);
		expect(room.members.get(a).lease).toBeTruthy();
	}
);
it('keeps the active route when a single seat opts out and revokes an interrupted spare', () => {
	const { meetings, room, frames } = spareRoom();
	const id = room.meta.meetingId;
	room.members.get(b).lease.standby = false;
	expect(meetings.migrate('room', id, 'n1', 'n3', 'standby')).toBe(false);
	expect(room.meta.mediaRoute).toBe('n1');
	expect(frames.get(a).event?.token).toBeUndefined();
	room.members.get(b).lease.standby = true;
	expect(meetings.migrate('room', id, 'n1', 'cloud', 'standby')).toBe(false);
	expect(meetings.migrate('room', id, 'n1', 'n3', 'standby')).toBe(true);
	const cold = room.meta.preparing.id;
	expect(meetings.migrate('room', id, 'n1', 'n2', 'unreachable')).toBe(true);
	expect(room.meta.mediaRoute).toBe('n2');
	expect(room.meta.meetingId).not.toBe(cold);
	expect(mediaSeat(room, { memberId: a, meetingId: cold, mode: 'sfu' })).toBeUndefined();
});

it('promotes a measured standby hosted on a surviving ingress after a split loses its primary', async () => {
	const { room, meetings, alarm, frames, send } = spareRoom();
	const id = room.meta.meetingId;
	room.members.get(b).lease.route = 'n3';
	room.meta.lastMove = Date.now();
	const health = {
		id: 'n3',
		ok: true,
		state: 'active',
		verified: true,
		weight: 1,
		capacity: 100,
		sessions: 2,
		maxSessions: 32,
		load: 0.1,
		mbps: 3,
		sfu: true,
		ms: 5,
		jitter: 0,
		loss: 0,
		current: { measured: true },
	};
	expect(cascadeStandby(room, [health])).toBeUndefined();
	vi.advanceTimersByTime(8000);
	expect(cascadeStandby(room, [health])).toBe('n3');
	expect(cascadeStandby(room, [health])).toBeUndefined();
	expect(standbyTarget(room, [health, { ...health, id: 'n2' }])).toBe('n2');
	expect(meetings.migrate('room', id, 'n1', 'n3', 'standby')).toBe(true);
	const next = room.meta.preparing.id;
	for (const member of [a, b]) send(member, 'prepared', { meetingId: id, next, ready: true });
	const check = alarm();
	await vi.advanceTimersByTimeAsync(4000);
	await check;
	expect(room.meta.mediaRoute).toBe('n3');
	expect(room.meta.meetingId).toBe(next);
	expect(frames.get(a).event.type).toBe('promote');
	expect(room.meta.cascadeBlocked).toBe(true);
});

function reservePair(options = {}) {
	const state = spareRoom(options);
	const { room, meetings, send } = state;
	const id = room.meta.meetingId;
	room.release = vi.fn((meta) => meta.meetingId);
	for (const m of [a, b]) room.members.get(m).lease.dual = m === a || !options.old;
	const reports = ['n1', 'n2', 'n3'].map((node) => ({
		id: node,
		ok: true,
		state: 'active',
		verified: true,
		weight: 1,
		capacity: 100,
		sessions: node === 'n3' && options.full ? 22 : 2,
		maxSessions: 32,
		load: 0.1,
		mbps: 3,
		sfu: true,
		ms: 5,
		jitter: 0,
		loss: 0,
		current: { measured: true },
	}));
	expect(reserveStandby(meetings, 'room', room, reports, 'n2')).toBe(true);
	const prepare = (next, ready = true) => {
		for (const m of [a, b]) send(m, 'prepared', { next, ready, meetingId: id });
	};
	return { ...state, prepare, first: room.meta.preparing.id, second: room.meta.alternate?.id };
}
it.each(['old', 'full'])(
	'retains one standby if a client is old or the second path is full (%s)',
	(key) => {
		const { second, frames } = reservePair({ [key]: true });
		expect(second).toBeUndefined();
		expect(frames.get(a).event.token).toBeTruthy();
		expect(frames.get(a).event.alternateToken).toBeUndefined();
	}
);
it('keeps independent authority when losing both the main SFU and the first spare', async () => {
	const { room, frames, first, second, prepare, env, alarm } = reservePair({ secondDown: true });
	const grant = readMeetingTicket(env, 'Bearer ' + frames.get(a).event.alternateToken);
	expect(grant.meetingId).toBe(second);
	expect(frames.get(spectator).event.alternateToken).toBeUndefined();
	expect(grant.epoch).not.toBe(room.members.get(a).next.epoch);
	expect(mediaSeat(room, grant).lease.route).toBe('n3');
	prepare(first);
	prepare(second);
	expect(frames.get(a).state.readyPaths).toEqual([first, second]);
	const check = alarm();
	await vi.advanceTimersByTimeAsync(3000);
	await check;
	expect(frames.get(a).event.type).toBe('promote');
	expect(room.meta.meetingId).toBe(second);
	expect(room.members.get(a).lease.epoch).toBe(grant.epoch);
	expect(room.meta.alternate).toBeUndefined();
	expect(room.release).toHaveBeenCalledTimes(4);
	expect(room.release.mock.results.map((result) => result.value)).not.toContain(second);
});
it.each(['reject', 'timeout', 'alternate'])(
	'preserves the other ready standby on %s and releases both on departure',
	(loss) => {
		const { room, frames, first, second, prepare, meetings, send } = reservePair();
		const good = loss === 'alternate' ? first : second;
		const bad = loss === 'alternate' ? second : first;
		prepare(good);
		if (loss === 'timeout') {
			vi.advanceTimersByTime(30000);
			meetings.planActive(room);
		} else send(a, 'prepared', { next: bad, meetingId: room.meta.meetingId, ready: false });
		expect(frames.get(b).state.readyPaths).toEqual([good]);
		expect(room.meta.preparing.id).toBe(good);
		expect(room.meta.alternate).toBeUndefined();
		expect(mediaSeat(room, { mode: 'sfu', meetingId: bad, memberId: b })).toBeUndefined();
		expect(room.release).toHaveBeenCalledTimes(2);
		send(b, 'leave');
		expect(room.meta.preparing).toBeUndefined();
		expect(room.release).toHaveBeenCalledTimes(5);
	}
);

it('offers one standby pass after a quality move without another measurement or a second quality move', () => {
	const { room, meetings, send } = spareRoom();
	const { meetingId } = room.meta;
	expect(meetings.migrate('room', meetingId, 'n1', 'n2', 'quality')).toBe(true);
	const next = room.meta.preparing.id;
	for (const member of [a, b]) send(member, 'prepared', { meetingId, next, ready: true });
	expect(room.meta.mediaRoute).toBe('n2');
	expect(retryStandby(room)).toBe(false);
	vi.advanceTimersByTime(5500);
	expect(retryStandby(room)).toBe(true);
	expect(retryStandby(room)).toBe(false);
});

it.each([false, true])(
	'overlaps slow independent checks for a ready spare without promoting on recovery (%s)',
	async (recovered) => {
		const { arm, room, alarm, log } = spareRoom({ lag: true, healthy: true, recovered });
		const { prepare } = arm();
		prepare(a);
		prepare(b);
		const run = alarm();
		await vi.advanceTimersByTimeAsync(1010);
		expect(room.meta.mediaRoute).toBe('n1');
		await vi.advanceTimersByTimeAsync(250);
		expect(log.filter((id) => id === 'n1')).toHaveLength(2);
		expect(room.meta.mediaRoute).toBe(recovered ? 'n1' : 'n3');
		await run;
	}
);

it.each([true, false])(
	'bounds dual reservation waiting when a late score arrives (%s)',
	(arrives) => {
		const { room, meetings } = spareRoom();
		const reports = ['n2', 'n3'].map((id) => ({
			id,
			verified: true,
			current: { measured: true },
			ok: true,
			sfu: true,
			state: 'active',
			load: 0.1,
			capacity: 200,
			mbps: 0,
			maxSessions: 64,
			sessions: 0,
			ms: 20,
			weight: 1,
			loss: 0,
			jitter: 0,
		}));
		for (const id of [a, b]) room.members.get(id).lease.dual = true;
		const seat = room.members.get(a).lease;
		delete seat.scores.n2;
		seat.probeAt = Date.now() - 18000;
		seat.probeRetryUntil = Date.now() + 4000;
		expect(standbyTarget(room, reports)).toBeUndefined();
		expect(retryStandby(room)).toBe(false);
		vi.advanceTimersByTime(3200);
		if (arrives) seat.scores.n2 = 32;
		expect(retryStandby(room)).toBe(true);
		const first = standbyTarget(room, reports, true);
		expect(first).toBeTruthy();
		expect(reserveStandby(meetings, 'room', room, reports, first)).toBe(true);
		expect(Boolean(room.meta.alternate)).toBe(arrives);
		if (!arrives) expect(room.meta.preparing.to).toBe('n3');
	}
);

it('does not restart an ongoing outage check when a repair is denied on the same failed node', async () => {
	const { room, meetings, env, arm, alarm, log } = spareRoom({ slowSpare: true });
	const { prepare } = arm();
	prepare(a);
	prepare(b);
	const check = alarm();
	await vi.advanceTimersByTimeAsync(400);
	const failure = checkInterruption(meetings, env, 'room', b, room.meta.meetingId, 'n1');
	await vi.advanceTimersByTimeAsync(1500);
	expect(room.meta.mediaRoute).toBe('n3');
	expect(log.filter((id) => id === 'n1')).toHaveLength(2);
	await Promise.all([check, failure]);
});

it.each([false, true])(
	'checks a slow failed primary without serializing a cold start (recovered %s)',
	async (recovered) => {
		const { room, log, alarm, frames } = fixture('sfu', { lag: true, healthy: true, recovered });
		const run = alarm();
		await vi.advanceTimersByTimeAsync(1010);
		expect(room.meta.mediaRoute).toBe('n1');
		await vi.advanceTimersByTimeAsync(230);
		expect(room.meta.mediaRoute).toBe(recovered ? 'n1' : 'n3');
		expect(log.filter((n) => n === 'n1')).toHaveLength(2);
		if (!recovered) expect(frames.get(a).event).toMatchObject({ type: 'reroute', parallel: true });
		await run;
	}
);

it('uses the next ordinary capacity sample after a busy split and never doubles an issued standby', () => {
	const { room } = spareRoom();
	room.members.get(b).lease.route = 'n3';
	room.meta.lastMove = Date.now();
	const node = {
		id: 'n3',
		ok: true,
		state: 'active',
		verified: true,
		weight: 1,
		capacity: 180,
		sessions: 6,
		maxSessions: 64,
		load: 0.75,
		mbps: 3,
		sfu: true,
		ms: 230,
		jitter: 0,
		loss: 0,
		current: { measured: true },
	};
	vi.advanceTimersByTime(8000);
	expect(cascadeStandby(room, [node])).toBeFalsy();
	vi.advanceTimersByTime(8000);
	expect(cascadeStandby(room, [{ ...node, load: 0.67 }])).toBe('n3');
	vi.advanceTimersByTime(8000);
	expect(cascadeStandby(room, [node])).toBeUndefined();
	vi.advanceTimersByTime(8000);
	expect(cascadeStandby(room, [{ ...node, load: 0.5 }])).toBeUndefined();
});

function regionalRoom(options = {}) {
	const state = spareRoom({ trip: { n1: 240, n2: 980, n3: 200 }, ...options });
	const { room, arm } = state;
	room.members.get(a).lease.route = 'n2';
	room.members.get(b).lease.route = 'n3';
	const { prepare, next } = arm();
	prepare(a);
	prepare(b);
	return { ...state, next };
}
it('promotes a signed active standby on two scoped failures without stalling on the third ingress', async () => {
	const { alarm, room, next, frames, probes } = regionalRoom();
	const before = room.meta.meetingId;
	const run = alarm();
	await vi.advanceTimersByTimeAsync(450);
	expect(room.meta.meetingId).toBe(before);
	await vi.advanceTimersByTimeAsync(80);
	expect(room.meta.meetingId).toBe(next);
	expect(frames.get(a).event.type).toBe('promote');
	expect(room.meta.cascadeBlocked).toBe(true);
	await vi.advanceTimersByTimeAsync(2500);
	await run;
	expect(room.meta.moves).toBe(1);
	const failed = probes.filter((p) => p.node === 'n1');
	expect(failed).toHaveLength(2);
	expect(failed[1].at - failed[0].at).toBeGreaterThanOrEqual(220);
	expect(failed[1].nonce).not.toBe(failed[0].nonce);
	expect(probes.every((p) => p.scope === before)).toBe(true);
});
it('limits concurrent checks to five and skips late unsigned standby responses', async () => {
	const { alarm, room, next, probes } = regionalRoom({
		trip: { n1: 520, n2: 850, n3: 330 },
		unsignedNode: 'n3',
	});
	const before = room.meta.meetingId;
	const run = alarm();
	await vi.advanceTimersByTimeAsync(3200);
	await run;
	expect(room.meta.meetingId).toBe(before);
	expect(room.meta.meetingId).not.toBe(next);
	for (const { at } of probes)
		expect(probes.filter((p) => p.at <= at && p.end > at).length).toBeLessThanOrEqual(5);
});
it('does not promote while another ingress is slow if the reported path recovers', async () => {
	const { alarm, room } = regionalRoom({ transient: true });
	const before = room.meta.meetingId;
	const run = alarm();
	await vi.advanceTimersByTimeAsync(3500);
	await run;
	expect(room.meta.meetingId).toBe(before);
});
it('does not block a healthy acknowledged spare behind a slow second reserve', async () => {
	const { alarm, room, first, second, prepare } = reservePair({ slowSpare: true });
	prepare(first);
	prepare(second);
	const run = alarm();
	await vi.advanceTimersByTimeAsync(360);
	expect(room.meta.meetingId).toBe(first);
	await vi.advanceTimersByTimeAsync(2000);
	await run;
	expect(room.meta.moves).toBe(1);
});
