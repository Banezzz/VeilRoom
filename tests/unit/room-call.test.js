import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeetingDirectory } from '../../shared/meeting.js';
import { createRoomCall } from '../../client/js/room-call.js';
import { supportsMedia } from '../../client/js/call-media.js';

vi.mock('../../client/js/call-media.js', async (importOriginal) => ({
	...(await importOriginal()),
	supportsMedia: vi.fn(() => true),
}));

const direct = { mode: 'direct', directConsent: true };
const hello = () => ({
	mode: 'direct',
	type: 'hello',
	session: crypto.randomUUID(),
	data: { video: false, screen: false, muted: false },
});

function example(policy = { connection: 'direct' }) {
	vi.stubGlobal(
		'MediaStream',
		class {
			getTracks() {
				return [];
			}
		}
	);
	const directory = new MeetingDirectory({
		send(id, msg) {
			if (id === 'alice') call.update(msg);
		},
		available: () => true,
		authorize: () => true,
		issue: () => 'ticket-for-alice',
	});
	const capture = vi.fn();
	const api = vi.fn();
	vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: capture } });
	vi.stubGlobal('fetch', api);
	const chat = {
		clientId: 'alice',
		isPeerSecured: (id) => id !== 'unknown',
		sendCallSignal: vi.fn(() => true),
		sendMeeting: vi.fn((op, requestId, fields) => {
			directory.command('test', 'alice', { op, requestId, ...fields });
			return true;
		}),
	};
	const room = {
		roomId: 'open',
		myUserName: 'Alice',
		password: 'never-send',
		chat,
		connectionState: 'connected',
		userList: [{ clientId: 'bob' }],
	};
	const call = createRoomCall(room, () => {}, { relay: true, sfu: true });
	directory.connect('test', 'alice', { meet: 1, policy });
	function add(id) {
		directory.connect('test', id, { meet: 1 });
		call.announce(id);
	}
	add('bob');
	function join(id) {
		directory.command('test', id, {
			op: 'join',
			requestId: crypto.randomUUID(),
			meetingId: call.state().meeting.meetingId,
		});
	}
	return { call, capture, api, chat, add, join, directory };
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('room call privacy boundaries', () => {
	it('never captures on invitations, implicit direct mode, or unsupported browsers', async () => {
		const { call, capture } = example();
		call.receive('unknown', hello());
		expect(call.state().inviteCount).toBe(0);
		call.receive('bob', hello());
		// Peer invitations cannot create a meeting or change its policy.
		expect(call.state().inviteCount).toBe(0);
		await call.actions.join({ mode: 'direct' });
		expect(capture).not.toHaveBeenCalled();
		vi.mocked(supportsMedia).mockReturnValueOnce(false);
		const blocked = example();
		await blocked.call.actions.join(direct);
		expect(blocked.capture).not.toHaveBeenCalled();
		expect(blocked.call.state().phase).toBe('idle');
	});

	it('does not send room passwords or switch to direct when a relay fails', async () => {
		const { call, capture, api } = example({ connection: 'relay' });
		await call.actions.join({ mode: 'relay', accessCode: 'never-send' });
		expect(api).not.toHaveBeenCalled();
		api.mockResolvedValueOnce({ ok: false });
		await call.actions.join({ mode: 'relay', accessCode: 'access' });
		expect(api).toHaveBeenCalledOnce();
		expect(capture).not.toHaveBeenCalled();
		expect(call.state()).toMatchObject({ phase: 'idle', mode: 'relay' });
		expect(api.mock.calls[0][1].headers.Authorization).toBe('Bearer ticket-for-alice');
	});

	it('stops a late microphone grant after cancel without publishing', async () => {
		const { call, capture, chat } = example();
		const track = { stop: vi.fn() };
		let grant;
		capture.mockImplementation(
			() =>
				new Promise((resolve) => {
					grant = resolve;
				})
		);
		const joining = call.actions.join(direct);
		await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
		call.actions.leave();
		grant({ getTracks: () => [track] });
		await joining;
		expect(track.stop).toHaveBeenCalledOnce();
		expect(chat.sendCallSignal).not.toHaveBeenCalled();
		expect(call.state().phase).toBe('idle');
	});

	it('ignores stale hangups, blocks over-capacity joins and clears invites on disconnect', async () => {
		const { call, capture } = example();
		const old = hello();
		call.update({
			state: {
				...call.state().meeting,
				revision: 50,
				meetingId: 'first',
				mode: 'direct',
				participants: ['bob', 'carol', 'dave', 'eve'],
			},
		});
		call.receive('bob', old);
		for (const id of ['bob', 'carol', 'dave', 'eve']) call.receive(id, hello());
		call.receive('bob', { ...old, type: 'bye' });
		await call.actions.join(direct);
		expect(capture).not.toHaveBeenCalled();
		expect(call.state().inviteCount).toBe(4);
		call.reset();
		expect(call.state().inviteCount).toBe(0);
	});
});

describe('audio-only meeting boundaries', () => {
	it.each([
		['direct', 12],
		['relay', 12],
		['sfu', 16],
	])('locks %s invitations and rejects joins at capacity', async (mode, limit) => {
		const { call, capture, api } = example({ connection: mode, voiceOnly: true });
		const message = () => ({ ...hello(), mode: 'voice-' + mode });
		const join = { mode, directConsent: true, accessCode: 'deployment-only' };
		call.receive('first', message());
		expect(call.state()).toMatchObject({ voiceOnly: true, mode, limit });
		await call.actions.join(join);
		expect(capture).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
		call.update({
			state: {
				...call.state().meeting,
				revision: 50,
				meetingId: 'full',
				mode: 'voice-' + mode,
				participants: Array.from({ length: limit }, (_, i) => 'peer' + i),
			},
		});
		await call.actions.join({ ...join, voiceOnly: true });
		expect(call.state()).toMatchObject({ phase: 'idle', inviteCount: limit });
		expect(capture).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it('requests only the microphone, ignores camera and share actions, and isolates legacy modes', async () => {
		const { call, capture, chat, join } = example({ connection: 'direct', voiceOnly: true });
		const track = { kind: 'audio', enabled: true, stop: vi.fn() };
		const share = vi.fn();
		navigator.mediaDevices.getDisplayMedia = share;
		capture.mockResolvedValue({
			getTracks: () => [track],
			getAudioTracks: () => [track],
			getVideoTracks: () => [],
		});
		try {
			await call.actions.join({ ...direct, voiceOnly: true, video: true });
			expect(call.state().phase).toBe('active');
			expect(capture).toHaveBeenCalledWith(expect.objectContaining({ video: false }));
			join('bob');
			expect(chat.sendCallSignal).toHaveBeenCalledWith(
				'bob',
				expect.objectContaining({ mode: 'voice-direct', type: 'hello' })
			);
			call.receive('bob', hello());
			expect(call.state().participants).toHaveLength(1);
			await call.actions.camera();
			await call.actions.share();
			expect(capture).toHaveBeenCalledOnce();
			expect(share).not.toHaveBeenCalled();
			call.actions.mute();
			expect(track.enabled).toBe(false);
		} finally {
			call.actions.leave();
		}
		expect(track.stop).toHaveBeenCalledOnce();
	});

	it('rejects implicit consent even for large direct meetings', async () => {
		const { call, capture, chat } = example({ connection: 'direct', voiceOnly: true });
		await call.actions.join({ mode: 'direct', voiceOnly: true });
		await call.actions.join({ mode: 'voice-direct' });
		expect(capture).not.toHaveBeenCalled();
		expect(chat.sendCallSignal).not.toHaveBeenCalled();
	});
});
