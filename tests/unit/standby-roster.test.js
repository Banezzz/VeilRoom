// @vitest-environment node
import { afterEach, it, vi, expect } from 'vitest';
import worker from '../../worker/index.js';
import { readMeetingTicket } from '../../worker/calls.js';
import { managedFixture } from '../helpers/meeting.js';
import { mac } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { readyTarget } from '../../worker/topology.js';
import { saveMeasurements } from '../../worker/probes.js';
import { checkInterruption } from '../../worker/route-recovery.js';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const channel = 'room-sfu';
function scenario({ split = false, missing = false } = {}) {
	vi.useFakeTimers();
	const nodes = (split ? [1, 2, 3] : [1, 2]).map((i) => ({
		id: 'n' + i,
		control: 'https://test' + i + '.example.org',
		ingress: '192.0.2.' + i,
		key: String(i).repeat(64),
		turn: true,
		sfu: true,
		probe: true,
	}));
	const env = {
		MEDIA_NODES: JSON.stringify(nodes),
		MEDIA_PROVIDER: 'self-hosted',
		MEDIA_TICKET_KEY: 'e'.repeat(64),
		CALL_HOST_ACCESS: 'public',
		SFU_APP_SECRET: 'z'.repeat(48),
	};
	const { room, command, tickets } = managedFixture(env);
	const meeting = room.meetings.rooms.get(channel);
	const ids = [...meeting.members.keys()];
	const { meetingId } = meeting.meta;
	meeting.meta.mediaRoute = 'n1';
	if (split) meeting.meta.lastMove = Date.now();
	meeting.release = vi.fn();
	const init = (index, late = false) => {
		const lease = meeting.members.get(ids[index]).lease;
		Object.assign(lease, {
			warm: true,
			standby: true,
			route: split && index % 2 ? 'n2' : 'n1',
			sessions: [index.toString(16).padStart(64, '0')],
			probeAt: Date.now() - 1000,
			probeSlots: nodes.map((n) => n.id),
		});
		expect(
			saveMeasurements(
				lease,
				nodes.map((n) => (late && n.id === 'n2' ? null : [35, 1, 0]))
			)
		).toBe(true);
		return lease;
	};
	const leases = ids.map((_, i) => init(i, missing && i === 0));
	let failed;
	const ask = vi.fn(async (url, { body }) => {
		const n = nodes.find((x) => url === x.control + '/v1/control');
		if (n.id === failed) return new Response(null, { status: 503 });
		const { nonce, payload } = JSON.parse(body);
		if (payload.op === 'renew') return Response.json({ until: payload.body.until });
		const raw = JSON.stringify({
			ingress: n.ingress,
			state: 'active',
			weight: 1,
			capacity: 150,
			limitGB: 0,
			maxSessions: 64,
			mbps: 2,
			loss: 0,
			jitter: 0,
			usedGB: 0,
			uptime: 400,
			load: 0.12,
			rooms: 1,
			sessions: n.id === 'n1' ? 16 : 0,
			turn: true,
			sfu: true,
			artifact: MEDIA_DIGEST,
			originArtifact: MEDIA_DIGEST,
			current: { measured: true },
		});
		return new Response(raw, {
			headers: { 'x-veil-response': mac(n.key, 'reply:' + nonce + ':' + raw) },
		});
	});
	vi.stubGlobal('fetch', ask);
	const poll = async (ms = 12000) => {
		vi.advanceTimersByTime(ms);
		await room.checkLimit(channel);
	};
	const alarm = (i) => checkInterruption(room.meetings, env, channel, ids[i], meetingId);
	return {
		room,
		env,
		tickets,
		command,
		meeting,
		ids,
		leases,
		poll,
		alarm,
		fail: () => {
			failed = 'n1';
		},
		init,
		ask,
	};
}

it('prepares a standby after a late gap result without refreshing the first measurements', async () => {
	const { meeting, poll, leases } = scenario({ missing: true });
	await poll();
	expect(meeting.meta.preparing).toBeUndefined();
	const first = leases[0],
		time = first.sampledAt;
	expect(first.probeRetryUntil).toBeGreaterThan(Date.now());
	first.probeSlots = [null, 'n2'];
	first.fillingGaps = true;
	expect(saveMeasurements(first, [null, [38, 2, 0]])).toBe(true);
	expect(first.sampledAt).toBe(time);
	await poll(8100);
	expect(meeting.meta.preparing).toMatchObject({ reason: 'standby', to: 'n2' });
});

it('replaces a revoked split standby once the remaining roster settles', async () => {
	const { meeting, command, poll } = scenario({ split: true });
	await poll();
	const pending = meeting.meta.preparing;
	expect(pending).toMatchObject({ reason: 'standby', to: 'n3' });
	const { meetingId } = meeting.meta;
	for (let i = 0; i < 16; i++)
		command('sfu', i, 'prepared', { meetingId, next: pending.id, ready: true });
	expect(pending.ready).toBe(true);
	command('sfu', 15, 'leave', { meetingId });
	expect(meeting.meta.preparing).toBeUndefined();
	await poll();
	expect(meeting.meta.meetingId).toBe(meetingId);
	expect(meeting.meta.preparing).toMatchObject({ reason: 'standby', to: 'n3' });
	expect(meeting.meta.preparing.id).not.toBe(pending.id);
});

it('does not consume a new split roster standby while a replacement seat is still unmeasured', async () => {
	const { meeting, command, poll, init } = scenario({ split: true });
	await poll();
	const initial = meeting.meta.preparing;
	const { meetingId } = meeting.meta;
	command('sfu', 15, 'leave', { meetingId });
	expect(
		command('sfu', 15, 'join', { meetingId, mode: 'voice-sfu', standby: true, warm: true }).ok
	).toBe(true);
	await poll();
	expect(meeting.meta.preparing).toBeUndefined();
	init(15);
	await poll();
	expect(meeting.meta.preparing).toMatchObject({ reason: 'standby', to: 'n3' });
	expect(meeting.meta.preparing.id).not.toBe(initial.id);
});

it.each([true, false])(
	'uses a second live interruption report when the first member leaves (coalesced %s)',
	async (coalesced) => {
		const { meeting, command, alarm, fail, ask } = scenario();
		fail();
		const before = meeting.meta.meetingId;
		const first = alarm(0);
		await vi.advanceTimersByTimeAsync(30);
		const second = coalesced ? alarm(1) : undefined;
		command('sfu', 0, 'leave', { meetingId: before });
		const retry = second || alarm(1);
		await vi.advanceTimersByTimeAsync(2500);
		await Promise.all([first, retry]);
		if (coalesced) expect(ask).toHaveBeenCalledTimes(3);
		expect(meeting.meta.mediaRoute).toBe('n2');
		expect(meeting.meta.meetingId).not.toBe(before);
	}
);

it('retires stale pre-renewal reserves before they can be selected as ready', async () => {
	const { env, room, meeting, command, poll, tickets, ids } = scenario();
	let grant;
	const send = room._sendEncryptedToClient;
	room._sendEncryptedToClient = (id, msg) => {
		if (id === ids[0] && msg.event?.type === 'prepare') grant = msg.event.token;
		send(id, msg);
	};
	await poll();
	const { meetingId, preparing } = meeting.meta;
	for (let i = 0; i < 16; i++)
		command('sfu', i, 'prepared', { meetingId, next: preparing.id, ready: true });
	const reserve = meeting.members.get(ids[0]).next;
	const stale = readMeetingTicket(env, 'Bearer ' + grant);
	const healthy = [
		{
			id: 'n2',
			sfu: true,
			ok: true,
			verified: true,
			state: 'active',
			load: 0.1,
			mbps: 2,
			capacity: 150,
		},
	];
	expect(readyTarget(meeting, healthy, 'n1')).toBe('n2');
	expect(room.activePermit(stale)).toBe(reserve);
	vi.advanceTimersByTime(46 * 60000);
	const renew = await worker.fetch(
		new Request('https://room.example.com/api/calls/renew', {
			method: 'POST',
			headers: { Origin: 'https://room.example.com', Authorization: 'Bearer ' + tickets.sfu[0] },
		}),
		env
	);
	expect(renew.status).toBe(200);
	const token = (await renew.json()).token;
	expect(room.activePermit(readMeetingTicket(env, 'Bearer ' + token))).toBeTruthy();
	expect(room.activePermit(stale)).toBeNull();
	expect(readyTarget(meeting, healthy, 'n1')).toBeUndefined();
	expect(command('sfu', 1, 'sync').state.readyPaths).toEqual([]);
	await poll(8100);
	expect(meeting.meta.preparing).toBeUndefined();
	expect(meeting.release).toHaveBeenCalledTimes(16);
	expect(meeting.meta.meetingId).toBe(meetingId);
});

it('restores both measured spare paths after consolidating 16 seats onto a faster primary', async () => {
	const { room, meeting, leases, command, ids, poll } = scenario({ split: true });
	for (const seat of leases) {
		seat.dual = true;
		seat.route = 'n1';
	}
	const { meetingId } = meeting.meta;
	meeting.meta.checkedSamples = 16;
	expect(
		room.meetings.migrate(
			channel,
			meetingId,
			'n1',
			'n2',
			'consolidate',
			new Map(ids.map((id) => [id, 'n2']))
		)
	).toBe(true);
	const next = meeting.meta.preparing.id;
	for (let i = 0; i < 16; i++) command('sfu', i, 'prepared', { meetingId, next, ready: true });
	expect(meeting.meta.mediaRoute).toBe('n2');
	await poll(8500);
	expect(meeting.meta.preparing).toMatchObject({ reason: 'standby', to: 'n1' });
	expect(meeting.meta.alternate?.to).toBe('n3');
});
