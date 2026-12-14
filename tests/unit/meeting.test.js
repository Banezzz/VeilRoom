// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeetingDirectory } from '../../shared/meeting.js';
import { meetingAccess, readMeetingTicket } from '../../worker/calls.js';

const alice = 'a'.repeat(16);
const bob = 'b'.repeat(16);
const carol = 'c'.repeat(16);
const dave = 'd'.repeat(16);
const env = {
	CALL_ACCESS_CODE: 'A'.repeat(32),
	SFU_APP_ID: 'e'.repeat(32),
	SFU_APP_SECRET: 'X'.repeat(32),
};
const objectId = '0'.repeat(64);
function fixture(config = env) {
	const out = new Map();
	const directory = new MeetingDirectory({
		...meetingAccess(config, objectId),
		send: (id, frame) => out.set(id, JSON.parse(JSON.stringify(frame))),
	});
	const connect = (id, fields = {}) => {
		directory.connect('channel', id, { meet: 1, ...fields });
		return out.get(id);
	};
	const cmd = (id, op, fields = {}) => {
		const requestId = crypto.randomUUID();
		directory.command('channel', id, { op, requestId, ...fields });
		const response = out.get(id);
		expect(response.requestId).toBe(requestId);
		return response;
	};
	return { out, connect, cmd, directory };
}

afterEach(() => vi.useRealTimers());

describe('one authoritative meeting per encrypted channel', () => {
	it('prevents guests from starting a competing mode and enforces a single presenter', () => {
		const { connect, cmd, out } = fixture();
		const initial = connect(alice, { policy: { connection: 'direct', muted: true } });
		const guest = connect(bob, { policy: { connection: 'sfu' } });
		expect(initial.resume).toHaveLength(64);
		expect(guest.resume).toBeUndefined();
		expect(guest.state.policy).toMatchObject({ connection: 'direct', muted: true });
		const forged = { owner: alice, clientId: alice };
		expect(cmd(bob, 'authorize', { ...forged, accessCode: env.CALL_ACCESS_CODE }).error).toBe(
			'owner'
		);
		expect(cmd(bob, 'configure', { ...forged, policy: { connection: 'relay' } }).error).toBe(
			'owner'
		);
		expect(cmd(alice, 'admit', { target: bob }).ok).toBe(true);
		expect(cmd(bob, 'join', { ...forged, mode: 'sfu' }).error).toBe('policy');
		expect(cmd(alice, 'join', { mode: 'voice-direct' }).error).toBe('policy');
		expect(cmd(alice, 'join', { mode: 'sfu' }).error).toBe('policy');
		const { meetingId } = cmd(alice, 'join', { mode: 'direct' }).state;
		expect(cmd(alice, 'configure', { policy: { connection: 'sfu' } }).error).toBe('active');
		expect(cmd(bob, 'join', { meetingId, mode: 'sfu' }).error).toBe('stale');
		expect(cmd(bob, 'join', { meetingId }).state.participants).toEqual([alice, bob]);
		expect(out.get(alice).state).toEqual(out.get(bob).state);
		expect(cmd(bob, 'share', { meetingId }).state.presenter).toBe(bob);
		expect(cmd(alice, 'share', { meetingId }).error).toBe('presenter');
		expect(cmd(alice, 'mute', { target: bob }).ok).toBe(true);
		expect(out.get(bob).event).toEqual({ type: 'mute' });
		expect(cmd(bob, 'leave').state.presenter).toBeNull();
		expect(cmd(alice, 'leave').state.meetingId).toBeNull();
		const next = cmd(alice, 'join', { mode: 'direct' });
		expect(next.state.meetingId).not.toBe(meetingId);
		expect(cmd(bob, 'join', { meetingId }).error).toBe('stale');
	});

	it('requires approval, honors rejection/lock/kick and preserves chat membership', () => {
		const { connect, cmd, out, directory } = fixture();
		connect(alice, { policy: { approval: true, allowShare: false } });
		connect(bob);
		const { meetingId } = cmd(alice, 'join', { mode: 'direct' }).state;
		expect(cmd(bob, 'join', { meetingId }).error).toBe('approval');
		expect(cmd(alice, 'admit', { target: bob }).error).toBe('approval');
		expect(cmd(bob, 'request').state.waiting).toEqual([bob]);
		expect(cmd(alice, 'deny', { target: bob }).ok).toBe(true);
		expect(out.get(bob).event.type).toBe('deny');
		expect(cmd(bob, 'request').ok).toBe(true);
		expect(cmd(alice, 'admit', { target: bob }).ok).toBe(true);
		expect(cmd(alice, 'lock', { locked: true }).state.locked).toBe(true);
		expect(cmd(bob, 'join', { meetingId }).error).toBe('locked');
		cmd(alice, 'lock', { locked: false });
		expect(cmd(bob, 'join', { meetingId }).ok).toBe(true);
		expect(cmd(bob, 'share').error).toBe('forbidden');
		expect(cmd(alice, 'kick', { target: bob }).state.participants).toEqual([alice]);
		expect(out.get(bob).event.type).toBe('kick');
		expect(cmd(bob, 'request').error).toBe('forbidden');
		expect(directory.attachment('channel', bob).member.lease).toBeNull();
		expect(cmd(alice, 'end').state.meetingId).toBeNull();
		expect(out.get(bob).event.type).toBe('end');
		cmd(alice, 'configure', { policy: { chatOnly: true } });
		expect(cmd(alice, 'join', { mode: 'direct' }).error).toBe('policy');
	});

	it.each([
		['direct', 4],
		['voice-direct', 12],
		['voice-sfu', 16],
	])('serializes the final seat for %s', async (mode, capacity) => {
		const { connect, cmd } = fixture();
		connect(alice, { policy: { voiceOnly: mode.startsWith('voice-') } });
		if (mode.endsWith('sfu')) cmd(alice, 'authorize', { accessCode: env.CALL_ACCESS_CODE });
		const { meetingId } = cmd(alice, 'join', { mode }).state;
		const guests = Array.from({ length: capacity }, (_, i) => i.toString().padStart(16, '0'));
		const results = await Promise.all(
			guests.map(async (id) => {
				connect(id);
				cmd(alice, 'admit', { target: id });
				return cmd(id, 'join', { meetingId });
			})
		);
		expect(results.filter((r) => r.ok)).toHaveLength(capacity - 1);
		expect(results.at(-1).error).toBe('full');
		expect(results.at(-1).state.participants).toHaveLength(capacity);
		if (mode.startsWith('voice-')) expect(cmd(alice, 'share').error).toBe('forbidden');
	});

	it('rotates recovery proof on takeover, ignores late close and rejects replay across transfers', () => {
		const { connect, cmd, directory, out } = fixture();
		const { resume } = connect(alice);
		connect(bob);
		cmd(alice, 'admit', { target: bob });
		const replacement = connect(carol, { resume });
		expect(replacement.state.owner).toBe(carol);
		expect(replacement.resume).not.toBe(resume);
		expect(cmd(alice, 'lock', { locked: true }).error).toBe('owner');
		directory.disconnect('channel', alice);
		expect(connect(dave, { resume }).state.owner).toBe(carol);
		expect(cmd(carol, 'transfer', { target: bob }).state.owner).toBe(bob);
		expect(out.get(bob).resume).toHaveLength(64);
		expect(out.get(carol).resume).toBeUndefined();
		directory.disconnect('channel', bob);
		expect(connect(alice, { resume: replacement.resume }).state.owner).toBeNull();
	});

	it('resumes during a grace window, transfers on expiry or depart, and forgets the empty room', () => {
		vi.useFakeTimers();
		const { connect, cmd, directory } = fixture();
		const { resume } = connect(alice);
		connect(bob);
		cmd(alice, 'admit', { target: bob });
		directory.disconnect('channel', alice);
		vi.advanceTimersByTime(19000);
		expect(connect(carol, { resume }).state.owner).toBe(carol);
		directory.disconnect('channel', carol);
		vi.advanceTimersByTime(20000);
		const inherited = cmd(bob, 'sync');
		expect(inherited.state.owner).toBe(bob);
		expect(inherited.resume).toHaveLength(64);
		connect(carol);
		cmd(bob, 'admit', { target: carol });
		cmd(bob, 'depart');
		expect(cmd(carol, 'sync').state.owner).toBe(carol);
		directory.disconnect('channel', carol);
		expect(directory.rooms.size).toBe(0);
		expect(connect(dave, { resume }).state.owner).toBe(dave);
	});

	it('does not expose authorization codes or transfer active seats to unknown guests', () => {
		vi.useFakeTimers();
		const { connect, cmd, directory, out } = fixture();
		connect(alice);
		connect(bob);
		expect(cmd(alice, 'join', { mode: 'sfu' }).error).toBe('access_code');
		expect(cmd(alice, 'authorize', { accessCode: 'invalid' }).ok).toBe(false);
		expect(cmd(alice, 'authorize', { accessCode: env.CALL_ACCESS_CODE }).state.authorized).toBe(
			true
		);
		const start = cmd(alice, 'join', { mode: 'sfu' });
		expect(out.get(bob).token).toBeUndefined();
		const auth = 'Bearer ' + start.token;
		expect(readMeetingTicket(env, auth)).toMatchObject({ mode: 'sfu', objectId, memberId: alice });
		expect(JSON.stringify(directory.attachment('channel', alice))).not.toContain(
			env.CALL_ACCESS_CODE
		);
		expect(cmd(bob, 'join', { meetingId: start.state.meetingId }).error).toBe('approval');
		directory.disconnect('channel', alice);
		vi.advanceTimersByTime(55000 * 60);
		expect(readMeetingTicket(env, auth)).toBeNull();
		const fresh = cmd(bob, 'sync').state;
		expect(fresh.authorized).toBe(false);
		expect(fresh.meetingId).toBeNull();
	});
});

it('admits public hosts without receiving any room password or second site code', () => {
	const config = { ...env, CALL_HOST_ACCESS: 'public', CALL_ACCESS_CODE: undefined };
	const { connect, cmd, directory } = fixture(config);
	expect(connect(alice).state.authorized).toBe(true);
	connect(bob);
	expect(cmd(bob, 'join', { mode: 'sfu' }).error).toBe('approval');
	cmd(alice, 'admit', { target: bob });
	expect(cmd(bob, 'configure', { policy: { voiceOnly: true } }).error).toBe('owner');
	const { token, state } = cmd(alice, 'join', { mode: 'sfu' });
	expect(readMeetingTicket(config, 'Bearer ' + token).memberId).toBe(alice);
	const guest = cmd(bob, 'join', { meetingId: state.meetingId });
	expect(readMeetingTicket(config, 'Bearer ' + guest.token).memberId).toBe(bob);
	expect(directory.attachment('channel', alice).meta.authorized).toBe(false);
	const restricted = fixture();
	restricted.connect(alice);
	expect(restricted.cmd(alice, 'join', { mode: 'sfu' }).error).toBe('access_code');
});

it('redeems an expiring invite at most once and hides its secret from other members', () => {
	vi.useFakeTimers();
	const { connect, cmd, directory, out } = fixture();
	connect(alice);
	connect(bob);
	expect(cmd(bob, 'invite', { ttl: 600, once: false }).ok).toBe(false);
	const issue = (once) => cmd(alice, 'invite', { ttl: 600, once }).grant;
	const redeem = (inv) => {
		directory.redeem(carol, { channel: 'channel', code: inv.i });
		return out.get(carol).share;
	};
	const single = issue(true);
	expect(JSON.stringify(out.get(bob))).not.toContain(single.k);
	expect(redeem(single)).toBe(single.k);
	expect(redeem(single)).toBeNull();
	const first = issue(false),
		second = issue(false);
	expect(redeem(first)).toBeNull();
	expect(redeem(second)).toBe(second.k);
	cmd(alice, 'revoke');
	expect(redeem(second)).toBeNull();
	const last = issue(false);
	vi.advanceTimersByTime(600001);
	expect(redeem(last)).toBeNull();
});

it('allows two independent presentations only by host policy and removes a departed sharer', () => {
	const { connect, cmd } = fixture();
	connect(alice, { policy: { multiShare: true, expiry: 'read60' } });
	const { meetingId } = cmd(alice, 'join', { mode: 'direct' }).state;
	for (const id of [bob, carol]) {
		connect(id);
		cmd(alice, 'admit', { target: id });
		cmd(id, 'join', { meetingId });
	}
	expect(cmd(bob, 'share').state.presenters).toEqual([bob]);
	expect(cmd(carol, 'share').state.presenters).toEqual([bob, carol]);
	expect(cmd(alice, 'share').error).toBe('presenter');
	expect(cmd(bob, 'leave').state.presenters).toEqual([carol]);
	expect(cmd(alice, 'share').state.presenters).toEqual([carol, alice]);
	expect(cmd(alice, 'unshare').state.presenters).toEqual([carol]);
});

it('lets an admitted guest start exactly one meeting and retires managed seats on a budget stop', () => {
	const { connect, cmd, directory } = fixture({ ...env, CALL_HOST_ACCESS: 'public' });
	connect(alice, { policy: { connection: 'sfu' } });
	connect(bob);
	expect(cmd(bob, 'join', { mode: 'sfu' }).error).toBe('approval');
	cmd(alice, 'admit', { target: bob });
	const start = cmd(bob, 'join', { mode: 'sfu' });
	expect(start.ok).toBe(true);
	expect(cmd(alice, 'join', { mode: 'direct' }).error).toBe('stale');
	expect(cmd(alice, 'join', { mode: 'sfu', meetingId: start.state.meetingId }).ok).toBe(true);
	directory.setDirectOnly('channel', true);
	const after = cmd(bob, 'sync').state;
	expect(after).toMatchObject({
		meetingId: null,
		directOnly: true,
		owner: alice,
		participants: [],
	});
	expect(cmd(bob, 'join', { mode: 'sfu' }).ok).toBe(false);
	expect(cmd(bob, 'join', { mode: 'direct' }).ok).toBe(true);
	directory.setDirectOnly('channel', false);
	expect(cmd(bob, 'sync').state.mode).toBe('direct');
});
