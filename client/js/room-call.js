import { callProfile, supportsMedia } from './call-media.js';
import { getCurrentLanguage } from './util.i18n.js';
import { meshConfig, meshPeer } from './call-mesh.js';
import { speakerMeter } from './call-meter.js';

const camera = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 24 } };
const text = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const stop = (stream) => stream?.getTracks().forEach((track) => track.stop());
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const mediaError = () =>
	text(
		'请检查设备、浏览器权限及 HTTPS 连接。',
		'Check your device, browser permissions and HTTPS connection.'
	);
const networkError = () =>
	text(
		'连接失败，已退出通话。请检查网络或使用可用的中继。',
		'Connection failed. Check your network or use a configured relay.'
	);
const accessError = () =>
	text(
		'请检查通话访问码、服务配置及浏览器加密支持。',
		'Check the call access code, service configuration and browser encryption support.'
	);

// Invitations belong to the authenticated room. A session owns all devices and connections;
// replacing it invalidates pending permission prompts, signaling and late callbacks.
export function createRoomCall(room, render, available) {
	const invites = new Map();
	const supported = supportsMedia();
	const voiceSupported = supportsMedia(true);
	let session = null;
	let error = '';

	function invitedMode() {
		return invites.values().next().value?.mode || null;
	}
	function state() {
		const s = session;
		const participants =
			s?.phase === 'active'
				? [s.local, ...s.peers.values()].map((p) => ({
						id: p.id,
						local: p === s.local,
						name: p.name,
						stream: p.stream,
						muted: p.muted,
						speaking: !!p.speaking,
						connected: p.connected,
						failed: !!p.failed,
						video: p.video && (!s.focus || p === s.local || p.id === s.selected),
						screen: p.screen && (!s.focus || p === s.local || p.id === s.selected),
					}))
				: [];
		const mode = s?.mode || invitedMode();
		const profile = callProfile(mode);
		return {
			roomId: room.roomId,
			connected:
				navigator.onLine !== false && room.connectionState === 'connected' && !!room.chat?.clientId,
			supported,
			voiceSupported,
			phase: s?.phase || 'idle',
			mode: profile?.connection || null,
			voiceOnly: profile?.voiceOnly || false,
			limit: profile?.limit,
			available,
			error,
			participants,
			inviteCount: [...invites.values()].filter((v) => v.mode === mode).length,
			muted: !!s?.local?.muted,
			video: !!s?.local?.video,
			screen: !!s?.local?.screen,
			busy: !!s?.busy,
			focus: !!s?.focus,
		};
	}

	function send(s, id, type, data) {
		if (session !== s) return false;
		return room.chat.sendCallSignal(id, {
			type,
			mode: s.mode,
			session: s.nonce,
			target: s.peers.get(id)?.session,
			data,
		});
	}
	function announce(id) {
		const s = session;
		if (s?.phase !== 'active') return;
		const { muted, video, screen } = s.local;
		send(s, id, 'hello', { muted, video, screen });
	}
	function broadcast() {
		for (const user of room.userList) announce(user.clientId);
		render();
	}
	function leave(message = '') {
		const s = session;
		if (s) {
			if (s.phase === 'active') {
				for (const user of room.userList) send(s, user.clientId, 'bye');
			}
			session = null;
			s.abort.abort();
			clearTimeout(s.expiry);
			clearInterval(s.timer);
			stop(s.stream);
			s.meter.close();
			for (const p of s.peers.values()) p.link?.close();
			s.sfu?.close();
		}
		error = message;
		render();
	}
	function reset() {
		invites.clear();
		leave();
	}
	function fail(s, message) {
		if (session === s) leave(message);
	}
	function select(s) {
		if (!s.sfu) return;
		const choices = [...s.peers.values()].filter((p) => p.video);
		const selected = s.focus
			? (
					choices.find((p) => p.screen) ||
					choices.find((p) => p.speaking) ||
					choices.find((p) => p.id === s.selected) ||
					choices[0]
				)?.id || null
			: null;
		if (s.selected === selected) return;
		s.selected = selected;
		s.lastFocus = Date.now();
		Promise.resolve(s.sfu.focus(selected)).catch(() => fail(s, networkError()));
	}
	function monitor(s) {
		if (session !== s) return;
		let changed = false;
		for (const p of [s.local, ...s.peers.values()]) {
			const speaking = !p.muted && s.meter.sample(p.id, p.stream);
			if (speaking) p.lastVoice = Date.now();
			const active = !p.muted && Date.now() - (p.lastVoice || 0) < 450;
			if (!!p.speaking !== active) {
				p.speaking = active;
				changed = true;
			}
		}
		const previous = s.selected;
		if (s.focus && Date.now() - s.lastFocus > 8000) select(s);
		if (changed || previous !== s.selected) render();
	}
	function drop(id) {
		invites.delete(id);
		const s = session;
		const p = s?.peers.get(id);
		if (p) {
			s.peers.delete(id);
			s.meter.forget(id);
			p.link?.close();
			if (s.sfu) Promise.resolve(s.sfu.remove(id)).catch(() => fail(s, networkError()));
			select(s);
		}
		render();
	}
	function attach(s, id, info) {
		if (session !== s || s.phase !== 'active' || info.mode !== s.mode || info.session === s.nonce)
			return;
		let p = s.peers.get(id);
		if (p && p.session !== info.session) {
			drop(id);
			invites.set(id, info);
			p = null;
		}
		if (p) {
			Object.assign(p, info);
			select(s);
			return;
		}
		if (s.peers.size >= s.profile.limit - 1) return;
		p = {
			...info,
			id,
			name: room.userList.find((user) => user.clientId === id)?.username || '',
			stream: null,
			connected: false,
		};
		s.peers.set(id, p);
		const current = () => session === s && s.peers.get(id) === p;
		const failed = () => {
			if (!current()) return;
			// A blocked route between just two browsers must not end the entire meeting.
			if (!s.profile.voiceOnly || s.sfu) return fail(s, networkError());
			s.meter.forget(id);
			p.failed = true;
			p.connected = false;
			p.stream = null;
			p.link?.close();
			render();
		};
		if (s.sfu) {
			Promise.resolve(s.sfu.add(id)).catch(failed);
		} else {
			p.link = meshPeer({
				config: s.config,
				voiceOnly: s.profile.voiceOnly,
				offerer: s.local.id < id,
				localSession: s.nonce,
				remoteSession: info.session,
				stream: s.stream,
				send: (data) => {
					if (current() && !send(s, id, 'mesh', data)) failed();
				},
				onState: (connected) => {
					if (current()) {
						p.connected = connected;
						render();
					}
				},
				onStream: (stream) => {
					if (current()) {
						p.stream = stream;
						render();
					}
				},
				onFailure: failed,
			});
		}
		select(s);
	}
	function receive(id, msg) {
		if (
			!room.chat?.isPeerSecured(id) ||
			!msg ||
			!callProfile(msg.mode) ||
			typeof msg.session !== 'string' ||
			!idPattern.test(msg.session)
		)
			return;
		const { mode, data, type } = msg;
		const s = session;
		if (
			type === 'hello' &&
			data &&
			typeof data.muted === 'boolean' &&
			typeof data.video === 'boolean' &&
			typeof data.screen === 'boolean' &&
			(!callProfile(mode).voiceOnly || (!data.video && !data.screen))
		) {
			const info = {
				mode,
				session: msg.session,
				muted: data.muted,
				video: data.video,
				screen: data.screen,
			};
			invites.set(id, info);
			if (s) {
				try {
					attach(s, id, info);
				} catch {
					fail(s, networkError());
				}
			}
			render();
			return;
		}
		if (type === 'bye') {
			if (invites.get(id)?.session === msg.session) drop(id);
			return;
		}
		const peer = s?.peers.get(id);
		if (!peer || msg.target !== s.nonce || peer.session !== msg.session || s.mode !== mode) return;
		if (type === 'mesh' && !peer.failed) peer.link?.receive(data);
		if (type === 'sfu' && s.sfu) {
			Promise.resolve(s.sfu.receive(id, data)).catch(() => fail(s, networkError()));
		}
	}
	function watch(s, track) {
		track.onended = () => {
			if (session !== s) return;
			if (track.kind === 'audio') fail(s, mediaError());
			else if (s.stream.getVideoTracks().includes(track)) changeVideo(null);
		};
	}

	async function join({ mode: connection, voiceOnly = false, accessCode, video, directConsent }) {
		const profile = callProfile(voiceOnly ? 'voice-' + connection : connection);
		if (session || !state().connected || !profile || profile.connection !== connection) return;
		const { mode, limit } = profile;
		if (connection === 'direct' && directConsent !== true) return;
		const enabled = connection === 'sfu' ? available.sfu : available.relay;
		if (connection !== 'direct' && (!enabled || !accessCode || accessCode === room.password)) {
			leave(accessError());
			return;
		}
		const allowed = () => (!invitedMode() || invitedMode() === mode) && state().inviteCount < limit;
		const full = () =>
			text('通话已满或模式已改变，请重新选择。', 'Call full or mode changed. Please check again.');
		if (!allowed()) return leave(full());
		if (!(voiceOnly ? voiceSupported : supported)) return leave(mediaError());
		const s = {
			phase: 'joining',
			mode,
			profile,
			nonce: crypto.randomUUID(),
			abort: new AbortController(),
			meter: speakerMeter(),
			peers: new Map(),
			selected: null,
			focus: connection === 'sfu' && !voiceOnly,
		};
		session = s;
		error = '';
		render();
		const signal = s.abort.signal;
		let message = accessError;
		try {
			if (connection !== 'direct') {
				s.expiry = setTimeout(
					() =>
						fail(
							s,
							text('已到 55 分钟上限，请重新加入。', '55-minute limit reached. Rejoin to continue.')
						),
					55 * 60000
				);
			}
			let client;
			if (connection === 'sfu') {
				client = await import('./call-sfu.js');
			} else {
				s.config = await meshConfig(connection, accessCode, signal);
			}
			if (signal.aborted) return;
			message = mediaError;
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
				video: !voiceOnly && video ? camera : false,
			});
			if (signal.aborted) return stop(stream);
			s.stream = stream;
			for (const track of stream.getTracks()) watch(s, track);
			s.local = {
				id: room.chat.clientId,
				name: room.myUserName,
				stream,
				connected: true,
				muted: false,
				video: !!stream.getVideoTracks().length,
				screen: false,
			};
			if (client) {
				message = accessError;
				const sfu = await client.createSFU({
					selfId: s.local.id,
					voiceOnly,
					accessCode,
					stream,
					signal,
					send: (id, data) => s.peers.has(id) && send(s, id, 'sfu', data),
					onStream(id, remote) {
						const p = s.peers.get(id);
						if (!p || signal.aborted) return;
						p.stream = remote;
						p.connected = true;
						render();
					},
					onError: () => fail(s, networkError()),
				});
				if (signal.aborted) return sfu.close();
				s.sfu = sfu;
			}
			if (!allowed()) return fail(s, full());
			message = networkError;
			s.phase = 'active';
			broadcast();
			for (const [id, info] of invites) attach(s, id, info);
			s.timer = setInterval(() => monitor(s), 160);
			render();
		} catch {
			fail(s, message());
		}
	}

	async function changeVideo(source) {
		const s = session;
		if (s?.phase !== 'active' || s.busy || s.profile.voiceOnly) return;
		s.busy = true;
		error = '';
		render();
		let next;
		try {
			if (source === 'screen') {
				next = await navigator.mediaDevices.getDisplayMedia({
					video: { width: { ideal: 1280 }, frameRate: { ideal: 10, max: 15 } },
					audio: false,
				});
			} else if (source === 'camera') {
				next = await navigator.mediaDevices.getUserMedia({ video: camera, audio: false });
			}
		} catch {
			if (session !== s) return;
			s.busy = false;
			error = mediaError();
			render();
			if (s.stream.getVideoTracks()[0]?.readyState === 'ended') changeVideo(null);
			return;
		}
		if (session !== s) return stop(next);
		const track = next?.getVideoTracks()[0] || null;
		const previous = s.stream.getVideoTracks()[0];
		if (previous) {
			previous.stop();
			s.stream.removeTrack(previous);
		}
		if (track) {
			s.stream.addTrack(track);
			watch(s, track);
		}
		try {
			if (s.sfu) await s.sfu.setVideo(track);
			else await Promise.all([...s.peers.values()].map((p) => p.link.setVideo(track)));
			if (session !== s) return;
			s.busy = false;
			s.local.screen = source === 'screen';
			s.local.video = !!track;
			broadcast();
			if (track?.readyState === 'ended') changeVideo(null);
		} catch {
			fail(s, networkError());
		}
	}

	const actions = {
		join,
		leave: () => leave(),
		mute() {
			const s = session;
			if (s?.phase !== 'active') return;
			s.local.muted = !s.local.muted;
			for (const track of s.stream.getAudioTracks()) track.enabled = !s.local.muted;
			broadcast();
		},
		camera: () => changeVideo(session?.local?.video && !session.local.screen ? null : 'camera'),
		share: () => changeVideo(session?.local?.screen ? null : 'screen'),
		focus() {
			if (!session?.sfu || session.profile.voiceOnly) return;
			session.focus = !session.focus;
			select(session);
			render();
		},
	};
	return { actions, state, reset, leave, receive, announce, drop, render };
}
