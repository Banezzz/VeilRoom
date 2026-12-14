import { afterEach, describe, expect, it, vi } from 'vitest';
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

function example() {
	const capture = vi.fn();
	const api = vi.fn();
	vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: capture } });
	vi.stubGlobal('fetch', api);
	const chat = {
		clientId: 'alice',
		isPeerSecured: (id) => id !== 'unknown',
		sendCallSignal: vi.fn(() => true),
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
	return { call, capture, api, chat };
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
		expect(call.state().inviteCount).toBe(1);
		await call.actions.join({ mode: 'direct' });
		expect(capture).not.toHaveBeenCalled();
		vi.mocked(supportsMedia).mockReturnValueOnce(false);
		const blocked = example();
		await blocked.call.actions.join(direct);
		expect(blocked.capture).not.toHaveBeenCalled();
		expect(blocked.call.state().phase).toBe('idle');
	});

	it('does not send room passwords or switch to direct when a relay fails', async () => {
		const { call, capture, api } = example();
		await call.actions.join({ mode: 'relay', accessCode: 'never-send' });
		expect(api).not.toHaveBeenCalled();
		api.mockResolvedValueOnce({ ok: false });
		await call.actions.join({ mode: 'relay', accessCode: 'access' });
		expect(api).toHaveBeenCalledOnce();
		expect(capture).not.toHaveBeenCalled();
		expect(call.state()).toMatchObject({ phase: 'idle', mode: null });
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
		const { call, capture, api } = example();
		const message = () => ({ ...hello(), mode: 'voice-' + mode });
		const join = { mode, directConsent: true, accessCode: 'deployment-only' };
		call.receive('first', message());
		expect(call.state()).toMatchObject({ voiceOnly: true, mode, limit });
		await call.actions.join(join);
		expect(capture).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
		for (let i = 1; i < limit; i++) call.receive('peer' + i, message());
		await call.actions.join({ ...join, voiceOnly: true });
		expect(call.state()).toMatchObject({ phase: 'idle', inviteCount: limit });
		expect(capture).not.toHaveBeenCalled();
		expect(api).not.toHaveBeenCalled();
	});

	it('requests only the microphone, ignores camera and share actions, and isolates legacy modes', async () => {
		const { call, capture, chat } = example();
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
		const { call, capture, chat } = example();
		await call.actions.join({ mode: 'direct', voiceOnly: true });
		await call.actions.join({ mode: 'voice-direct' });
		expect(capture).not.toHaveBeenCalled();
		expect(chat.sendCallSignal).not.toHaveBeenCalled();
	});
});
