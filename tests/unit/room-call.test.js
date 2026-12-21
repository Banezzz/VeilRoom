import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeetingDirectory } from '../../shared/meeting.js';
import { createRoomCall } from '../../client/js/room-call.js';
import * as effects from '../../client/js/local-effects.js';
import * as mesh from '../../client/js/call-mesh.js';
import { createSFU } from '../../client/js/call-sfu.js';
vi.mock('../../client/js/call-sfu.js', () => ({ createSFU: vi.fn() }));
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

function example(policy = { connection: 'direct' }, probes = 0) {
	vi.stubGlobal(
		'MediaStream',
		class {
			tracks = [];
			addTrack(track) {
				this.tracks.push(track);
			}
			removeTrack(track) {
				this.tracks = this.tracks.filter((t) => t !== track);
			}
			getTracks() {
				return this.tracks;
			}
			getAudioTracks() {
				return this.tracks.filter((t) => t.kind === 'audio');
			}
			getVideoTracks() {
				return this.tracks.filter((t) => t.kind === 'video');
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
	const call = createRoomCall(room, () => {}, { relay: true, sfu: true, probes });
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

function source(...kinds) {
	const stream = new MediaStream();
	for (const kind of kinds)
		stream.addTrack({
			kind,
			enabled: true,
			readyState: 'live',
			clone: () => source(kind).getTracks()[0],
			stop() {
				this.readyState = 'ended';
			},
		});
	return stream;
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

	it.each([
		['mic', 'mute', 'audio'],
		['camera', 'camera', 'video'],
		['screen', 'share', 'video'],
	])(
		'allows withdrawing a pending %s request before first publication',
		async (kind, action, media) => {
			const { call, capture } = example();
			const grant = Promise.withResolvers();
			const late = source(media);
			navigator.mediaDevices.getDisplayMedia = capture;
			capture.mockReturnValueOnce(grant.promise);
			try {
				await call.actions.join({ ...direct, listenOnly: true });
				const starting = call.actions[action]();
				expect(call.state().pendingStart).toBe(kind);
				await call.actions[action]();
				expect(call.state().pendingStart).toBeNull();
				grant.resolve(late);
				await starting;
				expect(late.getTracks()[0].readyState).toBe('ended');
				expect(call.state()).toMatchObject({
					phase: 'active',
					busy: false,
					screen: false,
					video: false,
					inputLive: false,
					listenOnly: true,
				});
				expect(capture).toHaveBeenCalledOnce();
			} finally {
				call.actions.leave();
			}
		}
	);

	it('revokes a pending camera switch when the browser ends the original camera', async () => {
		const { call, capture } = example();
		const first = source('video');
		const camera = first.getVideoTracks()[0];
		const replacement = source('video');
		const grant = Promise.withResolvers();
		capture.mockResolvedValueOnce(first).mockReturnValueOnce(grant.promise);
		try {
			await call.actions.join({ ...direct, listenOnly: true, video: true });
			const flip = call.actions.device('facing', 'environment');
			camera.stop();
			camera.onended();
			grant.resolve(replacement);
			await flip;
			expect(replacement.getVideoTracks()[0].readyState).toBe('ended');
			expect(call.state()).toMatchObject({ phase: 'active', video: false, busy: false });
		} finally {
			call.actions.leave();
		}
	});

	it('stops the current camera while switching and discards a late permission grant', async () => {
		const { call, capture } = example();
		const first = source('video');
		const camera = first.getVideoTracks()[0];
		const replacement = source('video');
		const grant = Promise.withResolvers();
		capture.mockResolvedValueOnce(first).mockReturnValueOnce(grant.promise);
		try {
			await call.actions.join({ ...direct, listenOnly: true, video: true });
			expect(call.state().video).toBe(true);
			const flip = call.actions.device('facing', 'environment');
			expect(call.state().busy).toBe(true);
			await call.actions.camera();
			expect(camera.readyState).toBe('ended');
			expect(call.state().video).toBe(false);
			grant.resolve(replacement);
			await flip;
			expect(replacement.getVideoTracks()[0].readyState).toBe('ended');
			expect(call.state()).toMatchObject({ phase: 'active', busy: false, video: false });
		} finally {
			call.actions.leave();
		}
	});

	it.each(['browser', 'toolbar'])('honors %s stop during source replacement', async (origin) => {
		const { call } = example();
		const first = source('video');
		const replacement = source('video', 'audio');
		const grant = Promise.withResolvers();
		navigator.mediaDevices.getDisplayMedia = vi
			.fn()
			.mockResolvedValueOnce(first)
			.mockReturnValueOnce(grant.promise);
		try {
			await call.actions.join({ ...direct, listenOnly: true });
			await call.actions.share();
			expect(call.state().screen).toBe(true);
			const change = call.actions.share({ replace: true, audio: true });
			if (origin === 'browser') first.getVideoTracks()[0].onended();
			else await call.actions.share();
			expect(call.state().screen).toBe(false);
			grant.resolve(replacement);
			await change;
			expect(replacement.getTracks().every((t) => t.readyState === 'ended')).toBe(true);
			expect(call.state()).toMatchObject({ phase: 'active', screen: false, busy: false });
			expect(call.state().meeting.presenters).toEqual([]);
		} finally {
			call.actions.leave();
		}
	});

	it('releases a picked screen immediately when stopped before presenter confirmation', async () => {
		const { call, chat } = example();
		const replacement = source('video', 'audio');
		navigator.mediaDevices.getDisplayMedia = vi
			.fn()
			.mockResolvedValueOnce(source('video'))
			.mockResolvedValueOnce(replacement);
		try {
			await call.actions.join({ ...direct, listenOnly: true });
			await call.actions.share();
			let requestId;
			chat.sendMeeting.mockImplementationOnce((op, id) => {
				if (op === 'share') requestId = id;
				return true;
			});
			const change = call.actions.share({ replace: true, audio: true });
			await vi.waitFor(() => expect(requestId).toBeTruthy());
			await call.actions.share();
			expect(replacement.getTracks().every((t) => t.readyState === 'ended')).toBe(true);
			call.update({ requestId, ok: true, state: call.state().meeting });
			await change;
			expect(call.state()).toMatchObject({ phase: 'active', screen: false, busy: false });
		} finally {
			call.actions.leave();
		}
	});

	it('keeps a replacement display and its audio private until explicit resume', async () => {
		const { call } = example();
		const first = source('video');
		const second = source('video', 'audio');
		navigator.mediaDevices.getDisplayMedia = vi
			.fn()
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce(second);
		try {
			await call.actions.join({ ...direct, listenOnly: true });
			await call.actions.share();
			call.actions.sharePause();
			expect(call.state().screenPaused).toBe(true);
			await call.actions.share({ replace: true, audio: true });
			expect(call.state().screenPaused).toBe(true);
			expect(second.getTracks().every((t) => !t.enabled)).toBe(true);
			call.actions.sharePause();
			expect(second.getTracks().every((t) => t.enabled)).toBe(true);
		} finally {
			call.actions.leave();
		}
	});

	it('allows one server-authorized replacement after retiring a working relay pair and never selects direct ICE', async () => {
		const create = vi.spyOn(mesh, 'meshPeer').mockImplementation(() => ({
			close: vi.fn(),
			setQuality: vi.fn(),
			setVisible: vi.fn(),
		}));
		const { call, api, join } = example({ connection: 'relay' });
		api.mockResolvedValue({ ok: true, json: async () => ({ iceServers: [{}] }) });
		try {
			await call.actions.join({ mode: 'relay', accessCode: 'deployment-only', listenOnly: true });
			join('bob');
			const greet = () =>
				call.receive('bob', {
					...hello(),
					mode: 'relay',
					meetingId: call.state().meeting.meetingId,
				});
			greet();
			const first = create.mock.calls[0][0];
			await first.onRelayUnavailable();
			expect(api).toHaveBeenCalledTimes(1);
			first.onState(true);
			call.drop('bob');
			greet();
			const second = create.mock.calls[1][0];
			await second.onRelayUnavailable();
			const replacement = create.mock.calls[2][0];
			expect(replacement.localSession).not.toBe(second.localSession);
			await replacement.onRelayUnavailable();
			expect(api).toHaveBeenCalledTimes(2);
			expect(
				create.mock.calls.every(([options]) => options.config.iceTransportPolicy === 'relay')
			).toBe(true);
		} finally {
			call.actions.leave();
			create.mockRestore();
		}
	});

	it.each([{ retryable: true }, { status: 403 }])(
		'keeps an acknowledged spare bound to the peer when the old publisher fails just before promotion (%o)',
		async (failure) => {
			vi.useFakeTimers();
			const { call, chat, join, directory, api } = example({ connection: 'sfu' }, 2);
			const activate = vi.fn(),
				receive = vi.fn();
			vi.mocked(createSFU)
				.mockClear()
				.mockImplementation(async ({ onAnnouncement }) => ({
					add() {},
					addMany(ids) {
						for (const id of ids) onAnnouncement?.(id);
					},
					activate,
					receive,
					close() {},
					setQuality() {},
					setVisible() {},
					verified: async () => true,
					connected: () => true,
				}));
			try {
				await call.actions.join({
					mode: 'sfu',
					accessCode: 'deployment-only',
					listenOnly: true,
					measure: true,
					standby: true,
				});
				join('bob');
				const r = directory.rooms.get('test'),
					current = r.meta.meetingId;
				const peer = { ...hello(), mode: 'sfu', meetingId: current };
				call.receive('bob', peer);
				const latest = () =>
					chat.sendCallSignal.mock.calls
						.map(([, msg]) => msg)
						.filter((m) => m.type === 'hello')
						.at(-1).session;
				const original = latest();
				r.meta.mediaRoute = 'n1';
				Object.assign(r.members.get('bob').lease, { standby: true, warm: true });
				expect(directory.migrate('test', current, 'n1', 'n2', 'standby')).toBe(true);
				await vi.advanceTimersByTimeAsync(300);
				const next = r.meta.preparing.id;
				directory.command('test', 'bob', {
					op: 'prepared',
					requestId: crypto.randomUUID(),
					next,
					meetingId: current,
					ready: true,
				});
				expect(r.meta.preparing.ready).toBe(true);
				// A path retest can still be waiting for ICE when a standby takes over.
				const delayed = Promise.withResolvers();
				vi.stubGlobal(
					'RTCPeerConnection',
					class {
						createDataChannel() {
							return {};
						}
						async createOffer() {
							return { sdp: '' };
						}
						async setLocalDescription() {}
						close() {}
					}
				);
				api.mockImplementationOnce(() => delayed.promise);
				vi.setSystemTime(Date.now() + 136000);
				createSFU.mock.calls[0][0].onQuality('bob', { quality: 'good', bytes: { audio: 1 } });
				await vi.advanceTimersByTimeAsync(10);
				expect(api.mock.calls.some(([path]) => path === '/api/calls/probe')).toBe(true);
				createSFU.mock.calls[0][0].onError(failure);
				await vi.advanceTimersByTimeAsync(1600);
				expect(directory.migrate('test', current, 'n1', 'n2', 'unreachable')).toBe(true);
				delayed.resolve(Response.json({ answers: [null, null] }));
				await vi.advanceTimersByTimeAsync(5000);
				expect(api.mock.calls.some(([path]) => path === '/api/calls/probe/report')).toBe(false);
				expect(activate).toHaveBeenCalledTimes(1);
				expect(latest()).toBe(original);
				expect(createSFU).toHaveBeenCalledTimes(2);
				call.receive('bob', { ...peer, meetingId: next, type: 'sfu', target: original });
				expect(receive).toHaveBeenCalledOnce();
			} finally {
				call.actions.leave();
			}
		}
	);

	it('never reuses a refused SFU grant when no authenticated move arrives', async () => {
		vi.useFakeTimers();
		const { call } = example({ connection: 'sfu' });
		vi.mocked(createSFU)
			.mockClear()
			.mockImplementation(async () => ({ add() {}, close() {}, setQuality() {}, setVisible() {} }));
		try {
			await call.actions.join({ mode: 'sfu', listenOnly: true, accessCode: 'deployment-only' });
			expect(call.state().phase).toBe('active');
			createSFU.mock.calls[0][0].onError({ status: 403 });
			await vi.advanceTimersByTimeAsync(2500);
			expect(createSFU).toHaveBeenCalledTimes(1);
			expect(call.state().phase).toBe('idle');
		} finally {
			call.actions.leave();
		}
	});

	it('announces a new SFU publishing session to existing peers before accepting fresh tracks', async () => {
		vi.useFakeTimers();
		const { call, chat, join } = example({ connection: 'sfu' });
		const receive = vi.fn();
		vi.mocked(createSFU)
			.mockClear()
			.mockImplementation(async ({ send }) => ({
				add(id) {
					send(id, { tracks: [] });
				},
				setVisible() {},
				setQuality() {},
				close() {},
				receive,
			}));
		try {
			await call.actions.join({ mode: 'sfu', accessCode: 'deployment-only', listenOnly: true });
			expect(call.state().phase).toBe('active');
			join('bob');
			const peer = { ...hello(), mode: 'sfu', meetingId: call.state().meeting.meetingId };
			call.receive('bob', peer);
			const latest = () =>
				chat.sendCallSignal.mock.calls
					.map(([, msg]) => msg)
					.filter((m) => m.type === 'hello')
					.at(-1).session;
			for (const attempt of [0, 1]) {
				const old = latest();
				createSFU.mock.calls[attempt][0].onError({ retryable: true });
				await vi.advanceTimersByTimeAsync(1300);
				const next = latest();
				expect(next).not.toBe(old);
				call.receive('bob', { ...peer, type: 'sfu', target: old });
				expect(receive).toHaveBeenCalledTimes(attempt);
				call.receive('bob', { ...peer, type: 'sfu', target: next });
				expect(receive).toHaveBeenCalledTimes(attempt + 1);
			}
			createSFU.mock.calls[2][0].onError({ retryable: true });
			await vi.advanceTimersByTimeAsync(2500);
			expect(createSFU).toHaveBeenCalledTimes(3);
		} finally {
			call.actions.leave();
		}
	});

	it.each([502, 403, 429])('keeps relay-only recovery bounded after HTTP %i', async (status) => {
		vi.useFakeTimers();
		const { call, api } = example({ connection: 'relay' });
		const ok = { ok: true, json: async () => ({ iceServers: [{}] }) };
		api
			.mockResolvedValueOnce(ok)
			.mockResolvedValueOnce({ ok: false, status })
			.mockResolvedValueOnce(ok);
		try {
			await call.actions.join({ mode: 'relay', listenOnly: true, accessCode: 'deployment-only' });
			expect(call.state().phase).toBe('active');
			call.interrupt();
			call.resume();
			await vi.advanceTimersByTimeAsync(3000);
			expect(api).toHaveBeenCalledTimes(status === 502 ? 3 : 2);
			expect(call.state().phase).toBe(status === 502 ? 'active' : 'idle');
			expect(api.mock.calls.every(([url]) => url === '/api/calls/turn')).toBe(true);
		} finally {
			call.actions.leave();
		}
	});

	it.each(['blur', 'background'])(
		'never republishes an unblurred auto-frame after interrupted %s startup',
		async (kind) => {
			const { call, capture, api } = example({ connection: 'relay' });
			api.mockResolvedValue({ ok: true, json: async () => ({ iceServers: [{}] }) });
			const input = source('video');
			const raw = input.getVideoTracks()[0];
			capture.mockResolvedValueOnce(input);
			const framed = source('video').getVideoTracks()[0];
			const ready = Promise.withResolvers();
			const spy = vi
				.spyOn(effects, 'blurredCamera')
				.mockResolvedValueOnce({ track: framed, close: () => framed.stop() })
				.mockImplementationOnce(
					(_track, signal) =>
						new Promise((_, reject) => {
							signal.addEventListener('abort', () => reject(new Error('cancelled')), {
								once: true,
							});
							ready.resolve();
						})
				);
			try {
				await call.actions.join({
					mode: 'relay',
					listenOnly: true,
					accessCode: 'deployment-only',
					video: true,
					autoFrame: true,
				});
				const published = () => call.state().participants[0].stream.getVideoTracks();
				expect(published()).toEqual([framed]);
				const change =
					kind === 'blur'
						? call.actions.blur()
						: call.actions.videoSettings({
								background: new File(['bg'], 'bg.png', { type: 'image/png' }),
								autoFrame: true,
							});
				await ready.promise;
				const during = published();
				call.interrupt();
				await change;
				call.resume();
				await vi.waitFor(() => expect(call.state().reconnecting).toBe(false));
				expect(call.state()).toMatchObject({ phase: 'active', video: false });
				expect(published()).toEqual([]);
				expect(during).toEqual([]);
				expect(framed.readyState).toBe('ended');
				expect(raw.readyState).toBe('ended');
			} finally {
				call.actions.leave();
				spy.mockRestore();
			}
		}
	);

	it('rejects a late microphone grant and honors mute during relay interruption', async () => {
		const { call, capture, api } = example({ connection: 'relay' });
		api.mockResolvedValue({ ok: true, json: async () => ({ iceServers: [{}] }) });
		const first = source('audio');
		const replacement = source('audio');
		const grant = Promise.withResolvers();
		capture.mockResolvedValueOnce(first).mockReturnValueOnce(grant.promise);
		try {
			await call.actions.join({ mode: 'relay', accessCode: 'deployment-only' });
			expect(call.state().inputLive).toBe(true);
			const change = call.actions.device('audio', 'new-mic');
			call.interrupt();
			expect(call.state()).toMatchObject({ reconnecting: true, inputLive: false, muted: false });
			call.actions.mute();
			grant.resolve(replacement);
			await change;
			expect(replacement.getAudioTracks()[0].readyState).toBe('ended');
			expect(call.state()).toMatchObject({ inputLive: false, muted: true });
			call.resume();
			await vi.waitFor(() => expect(call.state().reconnecting).toBe(false));
			expect(call.state()).toMatchObject({ phase: 'active', inputLive: false, muted: true });
		} finally {
			call.actions.leave();
		}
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

it('exchanges the fresh hello while opening a cold SFU and accepts only the current targeted publication', async () => {
	const { call, chat, join, directory } = example({ connection: 'sfu' });
	const next = Promise.withResolvers();
	const make = () => ({
		add: vi.fn(),
		addMany: vi.fn(),
		receive: vi.fn(),
		close: vi.fn(),
		setQuality() {},
		setVisible() {},
	});
	const old = make(),
		current = make();
	vi.mocked(createSFU).mockClear().mockResolvedValueOnce(old).mockReturnValueOnce(next.promise);
	try {
		await call.actions.join({ mode: 'sfu', accessCode: 'test', listenOnly: true });
		join('bob');
		const r = directory.rooms.get('test'),
			before = r.meta.meetingId;
		const peer = { ...hello(), mode: 'sfu', meetingId: before };
		call.receive('bob', peer);
		createSFU.mock.calls[0][0].onStream('bob', { active: true });
		const previous = chat.sendCallSignal.mock.calls.at(-1)[1].session;
		r.meta.mediaRoute = 'n1';
		expect(directory.migrate('test', before, 'n1', 'n2', 'unreachable')).toBe(true);
		const meetingId = r.meta.meetingId;
		const target = chat.sendCallSignal.mock.calls.find(
			([, m]) => m.type === 'hello' && m.meetingId === meetingId
		)?.[1].session;
		expect(target).toBeTruthy();
		expect(target).not.toBe(previous);
		const remote = { ...peer, session: crypto.randomUUID(), meetingId };
		call.receive('bob', remote);
		const data = { sessionId: 'd'.repeat(64), tracks: [] };
		const msg = { ...remote, type: 'sfu', target, data };
		call.receive('bob', msg);
		for (const invalid of [{ target: previous }, { session: peer.session }, { meetingId: before }])
			call.receive('bob', { ...msg, ...invalid, data: { sessionId: 'e'.repeat(64), tracks: [] } });
		expect(current.receive).not.toHaveBeenCalled();
		next.resolve(current);
		await vi.waitFor(() => expect(current.receive).toHaveBeenCalledTimes(1));
		expect(current.receive).toHaveBeenCalledWith('bob', data);
		expect(current.addMany).toHaveBeenCalledTimes(1);
	} finally {
		next.resolve(current);
		call.actions.leave();
	}
});
