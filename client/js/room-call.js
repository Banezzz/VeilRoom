import { supportsMedia } from './call-media.js';
import { getCurrentLanguage } from './util.i18n.js';
import { meshConfig, meshPeer } from './call-mesh.js';
import { speakerMeter } from './call-meter.js';
import { meetingControl, messageFor, resolveProfile } from './meeting-control.js';
import { blurredCamera, canBlur, canCaption, startCaptions } from './local-effects.js';
import { meetingBoard } from './meeting-board.js';
import { mediaTotals } from './media-totals.js';

const camera = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 24 } };
const mic = { echoCancellation: true, noiseSuppression: true, channelCount: 1 };
const text = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const stop = (stream) => stream?.getTracks().forEach((track) => track.stop());
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const reactions = ['👍', '👏', '❤️', '😂', '🎉', '🤔'];
const constraint = (base, id) => (id ? { ...base, deviceId: { exact: id } } : base);
const mediaError = () =>
	text('请检查设备、浏览器权限及 HTTPS 连接。', 'Check devices, browser permissions and HTTPS.');
const networkError = () =>
	text(
		'无法建立加密通话，请检查网络后重试。',
		'Encrypted call failed. Check your network and retry.'
	);
const effectError = () =>
	text(
		'本机暂时无法模糊背景。请检查设备是否支持图形加速。',
		'Background blur unavailable. Check hardware acceleration.'
	);

export function createRoomCall(room, render, available) {
	const controller = meetingControl(room, changed);
	const supported = supportsMedia();
	const voiceSupported = supportsMedia(true);
	const invites = new Map();
	let session = null;
	let error = '';
	const self = () => room.chat?.clientId;
	const owner = () => !!self() && controller.state?.owner === self();
	const profileForRoom = () =>
		resolveProfile(controller.state, available, 1 + room.userList.length);
	const isMember = (id) =>
		controller.state?.participants.includes(id) && room.chat?.isPeerSecured(id);
	function state() {
		const s = session,
			meeting = controller.state;
		const profile = s?.profile || profileForRoom();
		const participants =
			s?.phase === 'active'
				? [s.local, ...s.peers.values()].map((p) => {
						const presenting = p.screen && meeting?.presenter === p.id;
						return {
							id: p.id,
							local: p === s.local,
							name: p.name,
							stream: p.stream,
							screenStream: presenting ? p.screenStream : null,
							muted: p.muted,
							speaking: !!p.speaking,
							connected: p.connected,
							failed: !!p.failed,
							video: p.video && (!s.focus || p === s.local || p.id === s.selected),
							screen: presenting,
							listenOnly: !!p.listenOnly,
							quality: p.quality || null,
							hand: !!p.hand,
							reaction: p.reaction || '',
						};
					})
				: [];
		return {
			connected:
				navigator.onLine !== false &&
				room.connectionState === 'connected' &&
				!!self() &&
				!!meeting &&
				available.ready !== false,
			roomId: room.roomId,
			roomName: room.roomName,
			selfId: self(),
			meeting,
			isOwner: owner(),
			users: room.userList.map((u) => ({
				id: u.clientId,
				name: u.username || u.userName || u.name,
			})),
			supported,
			voiceSupported,
			phase: s?.phase || 'idle',
			mode: profile?.connection || null,
			voiceOnly: !!profile?.voiceOnly,
			limit: profile?.limit,
			available,
			error,
			participants,
			inviteCount: meeting?.participants.length || 0,
			muted: !!s?.local?.muted,
			video: !!s?.local?.video,
			screen: !!s?.local?.screen,
			busy: !!s?.busy,
			focus: !!s?.focus,
			startedAt: s?.startedAt,
			screenPaused: !!s?.screenPaused,
			hand: !!s?.local?.hand,
			blur: !!s?.effect,
			captions: !!s?.captionStop,
			captionText: s?.captionText || '',
			board: !!s?.boardOpen,
			qualityMode: s?.qualityMode || 'auto',
			blurSupported: canBlur(),
			captionSupported: canCaption(),
			listenOnly: !!s?.local?.listenOnly,
			reconnecting: !!s?.reconnecting,
			pinned: s?.pinned || null,
			muteRequested: !!s?.muteRequested,
		};
	}
	async function control(op, fields = {}) {
		const allowed = [
			'configure',
			'request',
			'admit',
			'deny',
			'kick',
			'end',
			'transfer',
			'lock',
			'mute',
			'unshare',
		];
		if (!allowed.includes(op)) return false;
		if (fields.target && !room.chat?.isPeerSecured(fields.target)) return false;
		error = '';
		try {
			await controller.command(op, { ...fields, meetingId: controller.state?.meetingId });
			return true;
		} catch (e) {
			error = messageFor(e.message);
			render();
			return false;
		}
	}
	function signal(s, id, type, data) {
		if (
			session !== s ||
			!isMember(id) ||
			!s.meetingId ||
			s.meetingId !== controller.state.meetingId
		)
			return false;
		return room.chat.sendCallSignal(id, {
			type,
			mode: s.mode,
			session: s.nonce,
			meetingId: s.meetingId,
			target: s.peers.get(id)?.session,
			data,
		});
	}
	function announce(id) {
		controller.admitPeers();
		const s = session;
		if (s?.phase !== 'active' || s.reconnecting) return;
		const { muted, video, screen, hand, listenOnly } = s.local;
		signal(s, id, 'hello', { muted, video, screen, hand, listenOnly });
	}
	function broadcast(s) {
		if (session !== s) return;
		for (const user of room.userList) announce(user.clientId);
		render();
	}
	function notify(s, type, data) {
		for (const id of s.peers.keys()) signal(s, id, type, data);
	}
	function stopCaption(s) {
		++s.captionGeneration;
		s.captionStop?.();
		s.captionStop = null;
	}
	function leave(message = '', release = true) {
		const s = session;
		if (s) {
			if (s.phase === 'active') notify(s, 'bye');
			session = null;
			s.totals?.close();
			if (release && (s.seated || s.requested))
				controller.command('leave', { meetingId: s.meetingId }).catch(() => {});
			s.abort.abort();
			clearTimeout(s.expiry);
			clearInterval(s.timer);
			clearTimeout(s.retryTimer);
			clearTimeout(s.captionTimer);
			stopCaption(s);
			s.board?.destroy();
			s.effect?.close();
			s.camera?.stop();
			stop(s.screenStream);
			stop(s.stream);
			s.meter.close();
			for (const p of s.peers.values()) p.link?.close();
			s.sfu?.close();
		}
		invites.clear();
		error = message;
		render();
	}
	function reset() {
		controller.reset();
		leave('', false);
	}
	function depart() {
		if (controller.state) controller.command('depart').catch(() => {});
		reset();
	}
	function fail(s, message) {
		if (session === s) leave(message);
	}
	function transports(s) {
		return s.sfu ? [s.sfu] : [...s.peers.values()].map((p) => p.link).filter(Boolean);
	}
	function fanout(s, method, ...args) {
		return Promise.all(transports(s).map((t) => t[method](...args)));
	}
	function visible(s) {
		return !document.hidden && s.visible;
	}
	function syncVisibility(s) {
		if (!s) return;
		fanout(s, 'setVisible', visible(s)).catch(() => fail(s, networkError()));
	}
	function qualityReport(s, id, report) {
		if (session !== s) return;
		s.totals?.observe(id, report.bytes);
		const p = s.peers.get(id);
		if (!p) return;
		p.quality = report;
		render();
	}
	function changed(previous, event) {
		const next = controller.state,
			s = session;
		if (previous?.meetingId !== next?.meetingId) invites.clear();
		if (s?.seated && (s.meetingId !== next?.meetingId || !next.participants.includes(self()))) {
			leave(
				event === 'kick' || event === 'expired'
					? messageFor(event)
					: text('本次会议已结束。', 'Meeting ended.'),
				false
			);
			return;
		}
		if (event === 'mute' && s?.local && !s.local.muted) s.muteRequested = true;
		if (event === 'deny' || event === 'kick') error = messageFor(event);
		if (s?.phase === 'active') {
			for (const id of s.peers.keys()) if (!next.participants.includes(id)) drop(id);
			for (const id of next.participants)
				if (!previous?.participants.includes(id) && id !== self()) announce(id);
			if (previous?.presenter !== next.presenter) {
				if (next.presenter !== self() && s.local.screen) stopShare(s, false);
				for (const t of transports(s)) t.refreshSubscriptions?.();
			}
			if (previous?.owner !== next.owner) s.board?.close();
		}
		render();
	}
	function select(s) {
		if (!s.sfu) return;
		const choices = [...s.peers.values()].filter((p) => p.video);
		const selected = s.focus
			? (
					choices.find((p) => p.id === s.pinned) ||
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
		let dirty = false;
		for (const p of [s.local, ...s.peers.values()]) {
			if (!p.muted && s.meter.sample(p.id, p.stream)) p.lastVoice = Date.now();
			const active = !p.muted && Date.now() - (p.lastVoice || 0) < 450;
			if (!!p.speaking !== active) {
				p.speaking = active;
				dirty = true;
			}
			if (p.reaction && Date.now() > p.reactionUntil) {
				p.reaction = '';
				dirty = true;
			}
		}
		const previous = s.selected;
		if (s.focus && Date.now() - s.lastFocus > 8000) select(s);
		if (dirty || previous !== s.selected) render();
	}
	function drop(id) {
		invites.delete(id);
		const s = session;
		const p = s?.peers.get(id);
		if (!p) return;
		s.peers.delete(id);
		if (s.pinned === id) s.pinned = null;
		s.meter.forget(id);
		s.totals?.forget(id);
		p.link?.close();
		if (s.sfu) Promise.resolve(s.sfu.remove(id)).catch(() => fail(s, networkError()));
		select(s);
		render();
	}
	function attach(s, id, info) {
		if (
			session !== s ||
			s.phase !== 'active' ||
			s.reconnecting ||
			info.mode !== s.mode ||
			info.session === s.nonce ||
			!isMember(id)
		)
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
			name: room.userMap?.[id]?.username || '',
			stream: null,
			screenStream: null,
			connected: false,
		};
		s.peers.set(id, p);
		const current = () => session === s && s.peers.get(id) === p;
		const failed = () => {
			if (!current()) return;
			s.meter.forget(id);
			p.failed = true;
			p.connected = false;
			p.stream = p.screenStream = null;
			p.link?.close();
			p.link = null;
			render();
		};
		if (s.sfu) Promise.resolve(s.sfu.add(id)).catch(failed);
		else {
			p.link = meshPeer({
				config: s.config,
				voiceOnly: s.profile.voiceOnly,
				offerer: s.local.id < id,
				localSession: s.nonce,
				remoteSession: info.session,
				remoteId: id,
				stream: s.stream,
				screenStream: s.screenStream,
				send: (data) => {
					if (current() && !signal(s, id, 'mesh', data)) failed();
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
				canReceiveScreen: () => controller.state?.presenter === id,
				onScreen: (stream) => {
					if (current()) {
						p.screenStream = stream;
						render();
					}
				},
				onQuality: (report) => {
					if (current()) qualityReport(s, id, report);
				},
				onFailure: failed,
			});
			p.link.setQuality(s.qualityMode);
			p.link.setVisible(visible(s));
		}
		select(s);
	}
	function caption(s, name, words) {
		if (typeof words !== 'string' || words.length > 320) return;
		s.captionText = name + ' · ' + words;
		clearTimeout(s.captionTimer);
		s.captionTimer = setTimeout(() => {
			s.captionText = '';
			render();
		}, 6500);
		render();
	}
	function reaction(p, value) {
		if (!reactions.includes(value)) return;
		p.reaction = value;
		p.reactionUntil = Date.now() + 3200;
		render();
	}
	function receive(id, msg) {
		const s = session;
		if (
			!s?.seated ||
			!isMember(id) ||
			!msg ||
			msg.meetingId !== s.meetingId ||
			msg.mode !== s.mode ||
			typeof msg.session !== 'string' ||
			!idPattern.test(msg.session)
		)
			return;
		const { type, data } = msg;
		if (
			type === 'hello' &&
			data &&
			typeof data.muted === 'boolean' &&
			typeof data.video === 'boolean' &&
			typeof data.screen === 'boolean' &&
			(!s.profile.voiceOnly || (!data.video && !data.screen))
		) {
			const info = {
				session: msg.session,
				mode: msg.mode,
				muted: data.muted,
				video: data.video,
				screen: data.screen,
				hand: data.hand === true,
				listenOnly: data.listenOnly === true,
			};
			invites.set(id, info);
			try {
				attach(s, id, info);
			} catch {
				fail(s, networkError());
			}
			render();
			return;
		}
		if (type === 'bye') {
			if (invites.get(id)?.session === msg.session) drop(id);
			return;
		}
		const peer = s.peers.get(id);
		if (!peer || msg.target !== s.nonce || peer.session !== msg.session) return;
		if (type === 'mesh' && !peer.failed) peer.link?.receive(data);
		if (type === 'sfu' && s.sfu)
			Promise.resolve(s.sfu.receive(id, data)).catch(() => fail(s, networkError()));
		if (type === 'reaction') reaction(peer, data);
		if (type === 'caption' && !peer.muted) caption(s, peer.name, data);
		if (type === 'board') s.board?.receive(data, controller.state?.owner === id);
	}
	function watch(s, track) {
		track.onended = () => {
			if (session !== s) return;
			if (track.kind === 'audio') {
				stopCaption(s);
				s.local.listenOnly = true;
				s.local.muted = true;
				error = mediaError();
				broadcast(s);
			} else if (s.camera === track) changeCamera(null);
		};
	}
	async function startSFU(s) {
		const { createSFU } = await import('./call-sfu.js');
		const current = () => session === s;
		const sfu = await createSFU({
			selfId: s.local.id,
			voiceOnly: s.profile.voiceOnly,
			accessCode: s.token,
			stream: s.stream,
			screenStream: s.screenStream,
			signal: s.abort.signal,
			send: (id, data) => s.peers.has(id) && signal(s, id, 'sfu', data),
			onStream(id, stream) {
				const p = s.peers.get(id);
				if (p && current()) {
					p.stream = stream;
					p.connected = true;
					render();
				}
			},
			canReceiveScreen: (id) => controller.state?.presenter === id,
			onScreen(id, stream) {
				const p = s.peers.get(id);
				if (p && current()) {
					p.screenStream = stream;
					render();
				}
			},
			onQuality: (id, report) => qualityReport(s, id, report),
			onError: (e) => {
				if (!current()) return;
				if (s.phase === 'active' && e?.retryable && !s.retries) {
					s.retries = 1;
					s.reconnecting = true;
					s.sfu = null;
					s.nonce = crypto.randomUUID();
					s.selected = null;
					for (const p of s.peers.values()) {
						p.connected = false;
						p.stream = p.screenStream = null;
					}
					render();
					s.retryTimer = setTimeout(async () => {
						try {
							await startSFU(s);
							if (!current()) return;
							s.reconnecting = false;
							broadcast(s);
							for (const id of s.peers.keys()) s.sfu.add(id);
							for (const [id, info] of invites) attach(s, id, info);
							select(s);
						} catch {
							fail(s, networkError());
						}
					}, 1200);
				} else fail(s, networkError());
			},
		});
		if (!current()) return sfu.close();
		s.sfu = sfu;
		sfu.setQuality(s.qualityMode);
		sfu.setVisible(visible(s));
	}
	async function join(options) {
		const {
			mode,
			voiceOnly = false,
			directConsent,
			accessCode,
			video,
			listenOnly,
			muted,
			micId,
			cameraId,
			blur,
		} = options;
		const m = controller.state;
		if (session || !state().connected || !m) return;
		const profile = profileForRoom();
		if (
			!profile ||
			m.policy.chatOnly ||
			profile.connection !== mode ||
			profile.voiceOnly !== voiceOnly
		)
			return leave(messageFor('stale'));
		if (!owner() && !m.meetingId) return leave(messageFor('not_started'));
		if (!m.admitted.includes(self())) return leave(messageFor('approval'));
		if (m.locked && !owner()) return leave(messageFor('locked'));
		if (m.participants.length >= profile.limit) return leave(messageFor('full'));
		if (mode === 'direct' && directConsent !== true) return;
		const managed = mode !== 'direct';
		if (managed && !(mode === 'sfu' ? available.sfu : available.relay))
			return leave(messageFor('unavailable'));
		if (!(voiceOnly ? voiceSupported : supported)) return leave(mediaError());
		const s = {
			phase: 'joining',
			mode: profile.mode,
			profile,
			nonce: crypto.randomUUID(),
			abort: new AbortController(),
			peers: new Map(),
			meter: speakerMeter(),
			visible: true,
			qualityMode: available.quality || 'auto',
			selected: null,
			focus: mode === 'sfu' && !voiceOnly,
			captionGeneration: 0,
			screenStream: new MediaStream(),
			micId,
			cameraId,
			wantBlur: !!blur,
			meetingId: m.meetingId,
		};
		session = s;
		error = '';
		render();
		const aborted = () => s.abort.signal.aborted;
		let message = mediaError;
		try {
			if (managed && !m.authorized) {
				if (!owner() || !accessCode || accessCode === room.password)
					return fail(s, messageFor('access_code'));
				await controller.command('authorize', { accessCode });
				if (aborted()) return;
			}
			s.requested = true;
			const ticket = await controller.command('join', { mode: s.mode, meetingId: m.meetingId });
			if (aborted()) return;
			s.meetingId = ticket.state.meetingId;
			s.seated = true;
			if (
				!s.meetingId ||
				ticket.state.mode !== s.mode ||
				!ticket.state.participants.includes(self())
			)
				throw new Error('stale');
			if (managed) {
				if (!ticket.token) throw new Error('access_code');
				s.token = ticket.token;
				s.totals = mediaTotals((bytes) => {
					if (s.meetingId === controller.state?.meetingId) {
						room.chat?.sendMeeting('traffic',crypto.randomUUID(),{bytes});
					}
				});
				s.expiry = setTimeout(() => fail(s, messageFor('expired')), 55 * 60000);
			}
			if (mode !== 'sfu') s.config = await meshConfig(mode, s.token, s.abort.signal);
			if (aborted()) return;
			const useCamera = video && !voiceOnly;
			const stream =
				listenOnly && !useCamera
					? new MediaStream()
					: await navigator.mediaDevices.getUserMedia({
							audio: listenOnly ? false : constraint(mic, micId),
							video: useCamera ? constraint(camera, cameraId) : false,
						});
			if (aborted()) return stop(stream);
			s.stream = stream;
			s.camera = stream.getVideoTracks()[0];
			s.local = {
				id: self(),
				name: room.myUserName,
				stream,
				connected: true,
				muted: !!listenOnly || !!(muted ?? m.policy.muted),
				video: !!s.camera,
				screen: false,
				listenOnly: !!listenOnly,
				hand: false,
			};
			for (const track of stream.getTracks()) {
				if (track.kind === 'audio') track.enabled = !s.local.muted;
				watch(s, track);
			}
			if (s.camera && s.wantBlur) {
				message = effectError;
				s.effect = await blurredCamera(s.camera, s.abort.signal, () => fail(s, effectError()));
				if (aborted()) return;
				stream.removeTrack(s.camera);
				stream.addTrack(s.effect.track);
			}
			message = networkError;
			if (mode === 'sfu') await startSFU(s);
			if (aborted()) return;
			s.phase = 'active';
			s.startedAt = Date.now();
			s.board = meetingBoard({
				send: (data) => notify(s, 'board', data),
				isHost: owner,
				onChange: (open) => {
					s.boardOpen = open;
					render();
				},
			});
			broadcast(s);
			for (const [id, info] of invites) attach(s, id, info);
			s.timer = setInterval(() => monitor(s), 160);
			render();
		} catch (e) {
			const known = [
				'owner',
				'access_code',
				'unavailable',
				'stale',
				'full',
				'locked',
				'approval',
				'expired',
				'not_started',
				'policy',
				'timeout',
				'forbidden',
			];
			fail(s, known.includes(e?.message) ? messageFor(e.message) : message());
		}
	}
	function active() {
		return session?.phase === 'active' && !session.reconnecting ? session : null;
	}
	async function replaceMic(deviceId, unmute = false) {
		const s = active();
		if (!s || s.busy) return;
		s.busy = true;
		error = '';
		render();
		let next;
		try {
			next = await navigator.mediaDevices.getUserMedia({
				audio: constraint(mic, deviceId),
				video: false,
			});
			if (session !== s) return stop(next);
			const track = next.getAudioTracks()[0];
			const previous = s.stream.getAudioTracks()[0];
			stopCaption(s);
			if (previous) {
				s.stream.removeTrack(previous);
				previous.stop();
			}
			s.micId = deviceId;
			s.local.listenOnly = false;
			if (unmute) s.local.muted = false;
			track.enabled = !s.local.muted;
			watch(s, track);
			s.stream.addTrack(track);
			await fanout(s, 'setAudio', track);
			broadcast(s);
		} catch {
			if (next) {
				stop(next);
				fail(s, networkError());
			} else if (session === s) error = mediaError();
		} finally {
			s.busy = false;
			render();
		}
	}
	async function changeCamera(source, deviceId) {
		const s = active();
		if (!s || s.profile.voiceOnly || s.busy) return;
		s.busy = true;
		error = '';
		render();
		let raw,
			fx,
			committed = false;
		const useBlur = source === 'toggle' ? !s.effect : s.wantBlur;
		try {
			if (source === 'toggle') raw = s.camera;
			else if (source === 'on') {
				const next = await navigator.mediaDevices.getUserMedia({
					audio: false,
					video: constraint(camera, deviceId),
				});
				raw = next.getVideoTracks()[0];
				if (session !== s) return stop(next);
			}
			if (raw && useBlur)
				fx = await blurredCamera(raw, s.abort.signal, () => fail(s, effectError()));
			if (session !== s) {
				fx?.close();
				raw?.stop();
				return;
			}
			const previous = s.stream.getVideoTracks()[0];
			const track = fx?.track || raw || null;
			if (previous) s.stream.removeTrack(previous);
			if (track) s.stream.addTrack(track);
			if (raw) watch(s, raw);
			committed = true;
			s.effect?.close();
			if (s.camera !== raw) s.camera?.stop();
			s.camera = raw;
			s.effect = fx;
			s.wantBlur = useBlur;
			if (deviceId) s.cameraId = deviceId;
			await fanout(s, 'setVideo', track);
			s.local.video = !!track;
			broadcast(s);
		} catch {
			if (raw !== s.camera) raw?.stop();
			fx?.close();
			if (committed) fail(s, networkError());
			else if (session === s) error = useBlur ? effectError() : mediaError();
		} finally {
			s.busy = false;
			render();
			if (session === s && s.camera?.readyState === 'ended') changeCamera(null);
		}
	}
	async function stopShare(s, release) {
		const old = s.screenStream;
		s.screenStream = new MediaStream();
		s.local.screenStream = null;
		s.local.screen = false;
		s.screenPaused = false;
		stop(old);
		if (release) controller.command('unshare', { meetingId: s.meetingId }).catch(() => {});
		broadcast(s);
		try {
			await fanout(s, 'setScreen', s.screenStream);
		} catch {
			fail(s, networkError());
		}
	}
	async function share({ audio = false, preset = 'slides', replace = false } = {}) {
		const s = active(),
			m = controller.state;
		if (!s || s.busy || s.profile.voiceOnly) return;
		if (s.local.screen && !replace) return stopShare(s, true);
		if (!owner() && !m.policy.allowShare) return;
		if (m.presenter && m.presenter !== self()) {
			error = messageFor('presenter');
			render();
			return;
		}
		s.busy = true;
		error = '';
		render();
		let media,
			granted = false;
		try {
			const motion = preset === 'motion',
				fps = motion ? 30 : preset === 'text' ? 8 : 15;
			// Capture must start inside the user's gesture. Nothing is published
			// until the authoritative presenter lease has been granted.
			media = await navigator.mediaDevices.getDisplayMedia({
				video: {
					width: { ideal: motion ? 1280 : 1920 },
					height: { ideal: motion ? 720 : 1080 },
					frameRate: { ideal: fps, max: fps },
				},
				audio: !!audio,
				selfBrowserSurface: 'exclude',
				surfaceSwitching: 'include',
			});
			if (session !== s) return stop(media);
			const track = media.getVideoTracks()[0];
			track.contentHint = motion ? 'motion' : 'detail';
			await controller.command('share', { meetingId: s.meetingId });
			granted = true;
			if (session !== s) return stop(media);
			if (track.readyState !== 'live' || controller.state.presenter !== self())
				throw new Error('presenter');
			const old = s.screenStream;
			s.screenStream = media;
			s.local.screenStream = media;
			s.local.screen = true;
			s.screenPaused = false;
			stop(old);
			track.onended = () => {
				if (session === s && s.screenStream === media) stopShare(s, true);
			};
			await fanout(s, 'setScreen', media);
			broadcast(s);
		} catch (e) {
			stop(media);
			if (session !== s) return;
			if (granted && s.screenStream === media) return fail(s, networkError());
			if (granted && !s.local.screen)
				controller.command('unshare', { meetingId: s.meetingId }).catch(() => {});
			error = media ? messageFor(e.message) : mediaError();
		} finally {
			s.busy = false;
			render();
		}
	}
	function mute() {
		const s = active();
		if (!s) return;
		s.muteRequested = false;
		if (s.local.listenOnly) return replaceMic(s.micId, true);
		s.local.muted = !s.local.muted;
		for (const track of s.stream.getAudioTracks()) track.enabled = !s.local.muted;
		if (s.local.muted) stopCaption(s);
		broadcast(s);
	}
	async function captions(lang) {
		const s = active();
		if (!s) return;
		if (s.captionStop) {
			stopCaption(s);
			render();
			return;
		}
		const generation = ++s.captionGeneration;
		error = '';
		try {
			const dispose = await startCaptions(
				s.stream.getAudioTracks()[0],
				lang || navigator.language,
				s.abort.signal,
				(words) => {
					if (session !== s || s.captionGeneration !== generation || s.local.muted) return;
					caption(s, s.local.name, words);
					notify(s, 'caption', words);
				},
				() => {
					if (session === s && s.captionGeneration === generation) {
						s.captionStop = null;
						render();
					}
				}
			);
			if (session !== s || s.captionGeneration !== generation) return dispose?.();
			s.captionStop = dispose;
		} catch (e) {
			if (session === s)
				error =
					e.message === 'pack'
						? text(
								'该语言的本地语音包尚未就绪。未使用云端识别。',
								'Local speech pack unavailable. Cloud recognition is disabled.'
							)
						: text(
								'请先打开麦克风并确认浏览器支持端侧字幕。',
								'Unmute and use a browser with on-device speech recognition.'
							);
		}
		render();
	}
	const actions = {
		join,
		control,
		mute,
		leave: () => leave(),
		captions,
		share,
		respondMute(yes) {
			const s = active();
			if (!s) return;
			s.muteRequested = false;
			if (yes && !s.local.muted) mute();
			render();
		},
		camera: () => changeCamera(session?.camera ? null : 'on', session?.cameraId),
		blur: () => {
			if (session?.camera) return changeCamera('toggle');
		},
		device(kind, id) {
			if (kind === 'audio') return replaceMic(id);
			if (kind === 'video' && session?.camera) return changeCamera('on', id);
			if (session) session.cameraId = id;
		},
		sharePause() {
			const s = active();
			if (!s?.local.screen) return;
			s.screenPaused = !s.screenPaused;
			for (const track of s.screenStream.getTracks()) track.enabled = !s.screenPaused;
			render();
		},
		focus() {
			const s = active();
			if (!s?.sfu || s.profile.voiceOnly) return;
			s.focus = !s.focus;
			select(s);
			render();
		},
		pin(id) {
			const s = active();
			if (!s) return;
			s.pinned = id;
			select(s);
			render();
		},
		visible(value) {
			if (!session || session.visible === !!value) return;
			session.visible = !!value;
			syncVisibility(session);
		},
		visibilityChanged: () => syncVisibility(session),
		quality(value) {
			const s = active();
			if (!s || !['auto', 'low', 'standard', 'high'].includes(value)) return;
			s.qualityMode = value;
			fanout(s, 'setQuality', value).catch(() => fail(s, networkError()));
			render();
		},
		hand() {
			const s = active();
			if (s) {
				s.local.hand = !s.local.hand;
				broadcast(s);
			}
		},
		react(value) {
			const s = active();
			if (!s || !reactions.includes(value)) return;
			reaction(s.local, value);
			notify(s, 'reaction', value);
		},
		board() {
			active()?.board?.toggle();
		},
	};
	return {
		actions,
		state,
		update: controller.update,
		reset,
		depart,
		leave,
		receive,
		announce,
		drop,
		render,
	};
}
