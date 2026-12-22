import { selectSpeaker } from './call-insights.js';
import { manageLease } from './call-renewal.js';
import { measurePaths } from './path-probes.js';
import { identitySummary } from './identity-check.js';
import { renderMediaHealth, receiptFor } from './media-health.js';
import { maskShare } from './share-mask.js';
import { createCollaboration } from './meeting-tools-session.js';
import { clearOnMeetingLeave, dismissChatNotifications } from './chat-expiry.js';
import { showInvitations } from './invitations.js';
import { createLocalAudio } from './local-audio.js';
import { supportsDisplayCapture, supportsMedia } from './call-media.js';
import { getCurrentLanguage } from './util.i18n.js';
import { freshRelay, meshConfig, meshPeer } from './call-mesh.js';
// A room can outlive a deployment. Load its SFU code with the checked entry
// instead of fetching a retired chunk when someone starts the first call.
import { createSFU } from './call-sfu.js';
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
const cameraConstraint = (id, facing) =>
	facing ? { ...camera, facingMode: { exact: facing } } : constraint(camera, id);
const mediaError = () =>
	text('请检查设备、浏览器权限及 HTTPS 连接。', 'Check devices, browser permissions and HTTPS.');
function displayError(name) {
	switch (name) {
		case 'NotSupportedError':
			return text('此浏览器只能观看他人共享的屏幕。', 'This browser can only view shared screens.');
		case 'AbortError':
			return text('已取消选择共享来源。', 'Screen selection cancelled.');
		case 'NotAllowedError':
		case 'SecurityError':
			// Some browsers use NotAllowedError for closing the picker as well.
			return text(
				'未授权屏幕共享。若未主动取消，请检查浏览器和系统权限。',
				'Screen sharing was not granted. If you did not cancel, check browser and system permissions.'
			);
		default:
			return text(
				'无法捕获屏幕，请重新选择共享来源。',
				'Cannot capture the screen. Choose a source again.'
			);
	}
}
const networkError = () =>
	text(
		'无法建立加密通话，请检查网络后重试。',
		'Encrypted call failed. Check your network and retry.'
	);
const noiseError = () =>
	text(
		'本地降噪不可用。请检查设备或手动关闭降噪。',
		'Local noise reduction unavailable. Check the device or explicitly turn the filter off.'
	);
const effectError = () =>
	text(
		'摄像头效果已中断，画面已关闭。请检查设备或手动关闭效果后重试。',
		'Camera effect unavailable. Video stopped. Check the device or turn off the effect before retrying.'
	);

export function createRoomCall(room, render, available) {
	const controller = meetingControl(room, changed);
	const supported = supportsMedia();
	const voiceSupported = supportsMedia(true);
	const invites = new Map();
	const fingerprints = new Map();
	let securityNotice = null;
	function securityEvent(message) {
		securityNotice = { message, at: Date.now() };
	}
	const presentingNow = (id) =>
		controller.state?.presenters?.includes(id) || controller.state?.presenter === id;
	let session = null;
	let error = '';
	const self = () => room.chat?.clientId;
	const owner = () => !!self() && controller.state?.owner === self();
	const profileForRoom = () => resolveProfile(controller.state, available);
	const isMember = (id) =>
		controller.state?.participants.includes(id) && room.chat?.isPeerSecured(id);
	function state() {
		const s = session,
			meeting = controller.state;
		const profile = s?.profile || profileForRoom();
		// A device switch keeps the live source's stop or mute action.
		// A first activation instead offers cancellation until publication.
		const pending = s?.busy?.pending && !s.busy.pending.signal.aborted ? s.busy.kind : null;
		const pendingStart =
			(pending === 'mic' && s.local.listenOnly) ||
			(pending === 'camera' && !s.local.video) ||
			(pending === 'screen' && !s.local.screen)
				? pending
				: null;
		const participants =
			s?.phase === 'active'
				? [s.local, ...s.peers.values()].map((p) => {
						const presenting = p.screen && presentingNow(p.id);
						const sharePaused = p === s.local ? s.screenPaused || s.suspended : p.sharePaused;
						return {
							id: p.id,
							local: p === s.local,
							generatedName: p === s.local && room.chat?.credentials?.generated,
							name: p.name,
							stream: p.stream,
							screenStream: presenting && !sharePaused ? p.screenStream : null,
							sharePaused: !!(presenting && sharePaused),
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
			renderHealth: (panel) => {
				if (!s || s !== session || s.phase !== 'active') return;
				renderMediaHealth(panel, s, meeting, {
					receipt: (peer, data) =>
						s.peers.get(peer.id) === peer &&
						presentingNow(peer.id) &&
						signal(s, peer.id, 'displayReceipt', data),
					documentMode: () => {
						if (s !== active() || s.busy || !s.local.screen || s.screenPaused) return;
						s.documentMode = !s.documentMode;
						fanout(s, 'setQuality', s.qualityMode, s.documentMode).catch(() =>
							fail(s, networkError())
						);
						render();
					},
				});
			},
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
			standbyReady:
				meeting?.standbyReady && s
					? (meeting.readyPaths || [meeting.preparing]).filter((id) =>
							s.warming.get(id)?.sfu?.connected()
						).length
					: 0,
			isOwner: owner(),
			invitation: room.invitation,
			collab: s?.collab,
			securityNotice,
			identity: () => identitySummary(room),
			protectedPeers: room.userList.filter((u) => room.chat?.isPeerSecured?.(u.clientId)).length,
			mask: !!s?.mask,
			inputLive:
				s?.stream
					?.getAudioTracks()
					?.some((track) => track.enabled && track.readyState === 'live') || false,
			users: room.userList.map((u) => ({
				id: u.clientId,
				name: u.username || u.userName || u.name,
			})),
			supported,
			displayCaptureSupported: supportsDisplayCapture(),
			voiceSupported,
			phase: s?.phase || 'idle',
			tryingRelay: !!s?.tryingRelay,
			mode: profile?.connection || null,
			voiceOnly: !!profile?.voiceOnly,
			limit: profile?.limit,
			available,
			error,
			participants,
			inviteCount: meeting?.participants.length || 0,
			muted: !!s?.local?.muted,
			video: !!s?.local?.video,
			// Local selector values only. Never include hardware IDs in peer announcements.
			micId: s?.micId || '',
			cameraId: s?.cameraId || '',
			cameraFacing: s?.camera?.getSettings?.().facingMode || s?.cameraFacing,
			screen: !!s?.local?.screen,
			busy: !!s?.busy,
			pendingStart,
			focus: !!s?.focus,
			startedAt: s?.startedAt,
			screenPaused: !!s?.screenPaused,
			hand: !!s?.local?.hand,
			blur: !!s?.wantBlur,
			blurLevel: s?.blurLevel || 'strong',
			hasBackground: !!s?.background,
			background: s?.background || null,
			autoFrame: !!s?.autoFrame,
			noise: !!s?.audioPrefs.noise,
			mutedDetection: !!(s?.audio?.mutedDetection ?? s?.audioPrefs.mutedDetection),
			deviceNotice: s?.deviceNotice,
			captions: !!s?.captionStop,
			captionText: s?.captionText || '',
			board: !!s?.boardOpen,
			qualityMode: s?.qualityMode || 'auto',
			blurSupported: canBlur(),
			captionSupported: canCaption(),
			listenOnly: !!s?.local?.listenOnly,
			reconnecting: !!s?.reconnecting,
			suspended: !!s?.suspended,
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
			session: s.peers.get(id)?.localSession || s.nonce,
			meetingId: s.meetingId,
			target: s.peers.get(id)?.session,
			data,
		});
	}
	function announce(id) {
		const user = room.userMap?.[id];
		if (user?.username && user.safetyNumber && room.chat?.isPeerSecured?.(id)) {
			const before = fingerprints.get(user.username);
			if (before && before !== user.safetyNumber) {
				securityEvent(
					text(
						'同昵称成员的身份验证码已变化，请重新核对。',
						'A familiar name has a different verification code. Verify it again.'
					)
				);
				render();
			}
			if (fingerprints.size >= 80) fingerprints.delete(fingerprints.keys().next().value);
			fingerprints.set(user.username, user.safetyNumber);
		}
		controller.admitPeers();
		const s = session;
		if (s?.phase !== 'active' || s.reconnecting || s.suspended) return;
		hello(s, id);
	}
	function hello(s, id) {
		const { muted, video, screen, hand, listenOnly } = s.local;
		signal(s, id, 'hello', {
			muted,
			video,
			screen,
			hand,
			listenOnly,
			openingCamera: !!s.openingCamera,
			shareRevision: screen ? s.shareRevision : undefined,
			sharePaused: screen && !!s.screenPaused,
		});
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
			clearWarm(s);
			s.abort.abort();

			clearInterval(s.timer);
			clearTimeout(s.rejoinDeadline);
			clearTimeout(s.linkTimer);
			clearTimeout(s.retryTimer);
			clearTimeout(s.captionTimer);
			stopCaption(s);
			s.board?.destroy();
			s.collab?.destroy();
			s.mask?.close();
			if (s.seated || s.suspended) clearOnMeetingLeave(room);
			s.effect?.close();
			s.camera?.stop();
			stop(s.screenStream);
			for (const track of s.stream?.getTracks() || []) {
				if (track !== s.audio?.track) track.stop();
			}
			s.meter.close();
			for (const p of s.peers.values()) p.link?.close();
			s.sfu?.close();
		}
		invites.clear();
		error = message;
		render();
	}
	function setupCollaboration(s) {
		s.collab?.destroy();
		s.collab = createCollaboration({
			send: (data, target) =>
				target ? signal(s, target, 'collab', data) : notify(s, 'collab', data),
			selfId: s.local.id,
			hostId: () => controller.state?.owner,
			participants: () => controller.state?.participants || [],
			presenter: () => controller.state?.presenter,
			presenters: () => controller.state?.presenters || [],
			render,
		});
	}
	function interrupt(resetSocket = false) {
		const s = session;
		if (!s || s.phase !== 'active' || s.mode.endsWith('direct')) {
			if (resetSocket) reset();
			else leave();
			return;
		}
		if (!s.suspended) {
			s.suspended = true;
			s.coldOffers = null;
			s.measurement?.abort();
			cancelCapture(s);
			s.reconnecting = true;
			s.seated = false;
			s.savedId = s.local.id;
			s.audio?.setMuted(true);
			for (const t of s.stream.getTracks()) t.enabled = false;
			for (const t of s.screenStream.getTracks()) t.enabled = false;
			stopCaption(s);
			s.board?.close();
			clearWarm(s);
			clearTimeout(s.retryTimer);
			clearTimeout(s.linkTimer);
			s.sfu?.close();
			s.sfu = null;
			for (const p of s.peers.values()) {
				p.link?.close();
				p.observation?.cancel();
				s.meter.forget(p.id);
			}
			s.peers.clear();
			invites.clear();
			s.rejoinDeadline = setTimeout(() => {
				if (session === s && s.suspended) leave(messageFor('timeout'));
			}, 20000);
		}
		if (resetSocket) controller.reset();
		render();
	}
	function resume() {
		if (session?.suspended) controller.command('sync').catch(() => {});
	}
	async function recoverCall(s, next) {
		if (navigator.onLine === false || s.restoring || !self()) return;
		if (
			!next?.meetingId ||
			s.meetingId !== next.meetingId ||
			s.mode !== next.mode ||
			next.blocked.includes(self())
		) {
			leave(messageFor('stale'), false);
			return;
		}
		// A replacement guest socket may authenticate before the old presenter
		// seat disappears. Wait for the authoritative roster within the same
		// suspension deadline, without taking another participant's share slot.
		if (s.local.screen && s.savedId !== self() && next.presenters.includes(s.savedId)) return;
		if (!next.admitted.includes(self())) return;
		s.restoring = true;
		try {
			const ticket = await controller.command('join', {
				mode: s.mode,
				meetingId: s.meetingId,
				warm: true,
				standby: s.standby,
				spareLimit: s.standby ? 2 : 0,
				keepSpare: s.standby,
			});
			if (session !== s || !s.suspended) return;
			if (
				!ticket.token ||
				ticket.state.meetingId !== s.meetingId ||
				!ticket.state.participants.includes(self())
			)
				throw Error();
			s.local.id = self();
			s.seated = true;
			if (s.local.screen && !ticket.state.presenters.includes(self())) {
				try {
					await controller.command('share', { meetingId: s.meetingId });
				} catch {
					await stopShare(s, false);
				}
			}
			if (session !== s || controller.state?.meetingId !== s.meetingId) return;
			s.suspended = false;
			clearTimeout(s.rejoinDeadline);
			s.audio?.setMuted(s.local.muted);
			for (const t of s.stream.getVideoTracks()) t.enabled = s.local.video;
			for (const t of s.screenStream.getTracks()) t.enabled = !s.screenPaused;
			if (s.savedId !== self()) setupCollaboration(s);
			await reroute(s, s.meetingId, ticket);
		} catch {
			if (session === s) leave(messageFor('timeout'));
		} finally {
			s.restoring = false;
		}
	}
	function networkChange() {
		const s = active();
		if (!s || s.suspended || s.reconnecting || moving(s)) return;
		clearTimeout(s.linkTimer);
		s.linkTimer = setTimeout(() => {
			if (session !== s || s.suspended) return;
			for (const p of s.peers.values()) p.link?.restart();
			retest(s);
		}, 1000);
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
		return s.sfu
			? [s.sfu, ...Array.from(s.warming.values(), (w) => w.sfu)].filter(Boolean)
			: [...s.peers.values()].map((p) => p.link).filter(Boolean);
	}
	function fanout(s, method, ...args) {
		return Promise.all(
			transports(s).map((t) => {
				const w = [...s.warming.values()].find((x) => x.sfu === t);
				if (w?.standby) {
					if (method === 'renew') return;
					// A broken spare must never interrupt the live meeting.
					void Promise.resolve(t[method](...args)).catch(() => rejectWarm(s, w));
					return;
				}
				return t[method](...args);
			})
		);
	}
	function visible(s) {
		return !!s.pip || (!document.hidden && s.visible);
	}
	function syncVisibility(s) {
		if (!s) return;
		fanout(s, 'setVisible', visible(s)).catch(() => fail(s, networkError()));
	}
	function measureRound(s) {
		// A probe and its delayed retries belong to the issuing seat. A
		// handoff can invalidate that grant before a data channel responds.
		s.measurement?.abort();
		s.measurement = new AbortController();
		const token = s.token;
		return measurePaths(
			available.probes,
			token,
			AbortSignal.any([s.abort.signal, s.measurement.signal]),
			s.standby ? () => session === s && !s.suspended && s.token === token : undefined
		);
	}
	function retest(s) {
		if (
			!s?.measure ||
			s.retesting ||
			moving(s) ||
			s.reconnecting ||
			s.phase !== 'active' ||
			Date.now() < s.resumeProbesAt ||
			Date.now() - s.lastProbe < 90000
		)
			return;
		s.lastProbe = Date.now();
		s.retesting = true;
		measureRound(s).finally(() => {
			s.retesting = false;
		});
	}
	function qualityReport(s, id, report) {
		if (session !== s) return;
		s.totals?.observe(id, report.bytes);
		const p = s.peers.get(id);
		if (!p) return;
		const degraded = report.quality === 'poor' || report.quality === 'reconnecting';
		if (
			degraded &&
			report.quality !== p.quality?.quality &&
			Date.now() - (s.lastWarning || 0) > 20000
		) {
			s.lastWarning = Date.now();
			notice(
				s,
				report.quality === 'reconnecting'
					? text(
							'连接中断，正在重连。对方可能暂时听不到你。',
							'Reconnecting. Other people may not hear you.'
						)
					: text('网络不稳定，正在优先保障语音。', 'Unstable connection. Prioritizing audio.')
			);
		}
		p.quality = report;
		if (!moving(s) && !s.reconnecting && s.measure) {
			p.badSamples = degraded ? (p.badSamples || 0) + 1 : 0;
			if (p.badSamples >= 3 || Date.now() - s.lastProbe > 135000) retest(s);
		}
		render();
	}
	// A server-authorized change replaces only the WebRTC transports. Keep local
	// tracks, mute state, active screen and chat. Never re-open a capture device.
	async function reroute(s, meetingId, resumed, fast = false) {
		s.measurement?.abort();
		s.resumeProbesAt = Date.now() + 20000;
		fast = fast && [...s.peers.values()].some((p) => p.stream?.active || p.screenStream?.active);
		s.meetingId = meetingId;
		s.reconnecting = true;
		s.nonce = crypto.randomUUID();
		s.retries = 0;
		clearTimeout(s.retryTimer);
		const nonce = s.nonce;
		const valid = () =>
			session === s && s.meetingId === meetingId && s.nonce === nonce && !s.suspended;
		s.sfu?.close();
		s.sfu = null;
		for (const [id, p] of s.peers) {
			p.link?.close();
			p.observation?.cancel();
			s.meter.forget(id);
			s.totals?.forget(id);
		}
		s.peers.clear();
		s.coldOffers = null;
		s.selected = null;
		s.pinned = null;
		resetReceipts(s);
		securityEvent(
			text('媒体线路正在切换，重新协商加密密钥。', 'Changing route and rotating media keys.')
		);
		render();
		try {
			const ticket = resumed || (await controller.command('join', { meetingId, mode: s.mode }));
			if (!valid()) return;
			if (!ticket.token || ticket.state.meetingId !== meetingId || ticket.state.mode !== s.mode)
				throw Error('stale');
			s.token = ticket.token;
			s.renew?.(s.token, ticket.remaining ?? 55 * 60000);
			if (s.mode.endsWith('sfu')) {
				if (fast) {
					// Exchange only fresh identities while the two new transports open.
					// No publication is delivered until the replacement SFU is ready.
					s.coldOffers = new Map();
					for (const id of ticket.state.participants) if (id !== self()) hello(s, id);
				}
				await startSFU(s, undefined, fast);
			} else {
				// The route may still be settling just after the network returns.
				// Retry one upstream outage, never an authorization or quota refusal.
				const cfg = await meshConfig('relay', s.token, s.abort.signal).catch(async (err) => {
					if (!resumed || !err.retryable || !valid()) throw err;
					await new Promise((resolve) => setTimeout(resolve, 1200));
					if (!valid()) throw err;
					return meshConfig('relay', s.token, s.abort.signal);
				});
				if (!valid()) return;
				s.config = cfg;
				s.retiredRelay = false;
				s.refreshedRelay = false;
			}
			if (!valid()) return;
			s.reconnecting = false;
			const offers = s.coldOffers;
			s.coldOffers = null;
			broadcast(s);
			const roster = offers ? [] : null;
			for (const [id, info] of invites) attach(s, id, info, undefined, roster);
			if (offers && roster.length) {
				s.sfu.addMany(roster);
				// Re-enter the normal membership, generation and nonce checks.
				for (const [id, msg] of offers) receive(id, msg);
			}
			s.collab?.sync();
			render();
		} catch {
			if (valid()) fail(s, networkError());
		} finally {
			if (s.nonce === nonce) s.coldOffers = null;
		}
	}
	function moving(s) {
		return [...s.warming.values()].some((w) => !w.standby);
	}
	function clearWarm(s, keep = []) {
		for (const w of s.warming.values()) if (!keep.includes(w.id)) closeWarm(s, w);
	}
	function closeWarm(s, w) {
		s.warming.delete(w.id);
		clearTimeout(w.timer);
		w.sfu?.close();
		w.queue.length = 0;
	}
	function rejectWarm(s, w) {
		if (session !== s || s.warming.get(w.id) !== w) return;
		closeWarm(s, w);
		controller
			.command('prepared', { next: w.id, meetingId: s.meetingId, ready: false })
			.catch(() => {});
	}
	async function warmRoute(s, id, event) {
		if (
			s.warming.has(id) ||
			s.warming.size >= 2 ||
			!event.token ||
			!id ||
			(event.standby && !s.standby)
		)
			return;
		const w = {
			id,
			token: event.token,
			standby: event.standby === true,
			remaining: event.remaining,
			at: Date.now(),
			queue: [],
			streams: new Map(),
			screens: new Map(),
			heard: new Set(),
		};
		s.warming.set(id, w);
		w.timer = setTimeout(() => rejectWarm(s, w), 24000);
		try {
			// Spread simultaneous publisher and subscriber ICE handshakes
			// without extending the reservation deadline.
			if (w.standby && s.peers.size >= 7) {
				const rank = controller.state.participants.indexOf(self());
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						Math.max(0, rank) * 90 + (controller.state.alternate === id ? 650 : 0)
					)
				);
				if (s.warming.get(id) !== w || session !== s) return;
			}
			await startSFU(s, w);
			if (s.warming.get(w.id) !== w) return;
			w.sfu.addMany(s.peers.keys());
			if (s.focus && s.selected) w.sfu.focus(s.selected);
			w.ready = true;
			for (const [key, data] of w.queue.splice(0)) w.sfu.receive(key, data);
			while (s.warming.get(w.id) === w) {
				const participants = controller.state?.participants || [];
				if (
					participants.every((key) => key === self() || w.heard.has(key)) &&
					(await w.sfu.verified())
				) {
					if (s.warming.get(w.id) !== w) return;
					await controller.command('prepared', { next: id, meetingId: s.meetingId, ready: true });
					if (w.standby) clearTimeout(w.timer);
					return;
				}
				await new Promise((r) => setTimeout(r, 250));
			}
		} catch {
			rejectWarm(s, w);
		}
	}
	function promote(s, next) {
		const w = s.warming.get(next.meetingId);
		if (!w?.ready || (w.standby && !w.sfu.connected())) return false;
		const old = s.sfu;
		w.active = true;
		clearTimeout(w.timer);
		s.sfu = w.sfu;
		if (w.standby) w.sfu.activate(s.stream, s.screenStream);
		s.warming.delete(w.id);
		clearWarm(s, [next.preparing]);
		s.measurement?.abort();
		s.meetingId = w.id;
		// Do not create competing ICE probes in the first congestion window.
		// Keep the actual measurement timestamps and normal server rate limits.
		s.resumeProbesAt = Date.now() + 20000;
		// Lost speech samples must not cause a second SDP exchange across
		// every reserve. Explicit layout, pins and withdrawals still win.
		if (w.standby) s.focusHoldUntil = Date.now() + 3200;
		s.lastInterruption = 0;
		clearTimeout(s.retryTimer);
		s.token = w.token;
		s.renew?.(s.token, w.remaining - (Date.now() - w.at));
		s.retries = 0;
		s.reconnecting = false;
		resetReceipts(s);
		for (const [id, p] of s.peers) {
			p.observation?.cancel();
			p.stream = w.streams.get(id) || null;
			p.screenStream = w.screens.get(id) || null;
			p.connected = !!p.stream;
			s.totals?.forget(id);
		}
		w.streams.clear();
		w.screens.clear();
		broadcast(s);
		render();
		old?.close();
		securityEvent(
			text('已切换至验证通过的加密线路。', 'Switched to the verified encrypted route.')
		);
		return true;
	}
	function changed(previous, event, detail) {
		const next = controller.state,
			s = session;
		if (s?.suspended) {
			if (next) void recoverCall(s, next);
			return;
		}
		if (s?.phase === 'active' && s.seated && event === 'prepare' && detail?.token) {
			clearWarm(s, [next.preparing, next.alternate]);
			void warmRoute(s, next.preparing, detail);
			if (next.alternate && detail.standby && detail.alternateToken)
				void warmRoute(s, next.alternate, {
					standby: true,
					token: detail.alternateToken,
					remaining: detail.remaining,
				});
			return;
		}
		if (s && event === 'promote' && next.participants.includes(self()) && promote(s, next)) return;
		if (s?.warming.size) clearWarm(s, [next?.preparing, next?.alternate]);
		if (previous?.meetingId !== next?.meetingId) invites.clear();
		if (
			(event === 'reroute' || event === 'promote') &&
			s?.phase === 'active' &&
			s.seated &&
			next?.participants.includes(self()) &&
			next.mode === s.mode &&
			!s.mode.endsWith('direct') &&
			next.meetingId &&
			s.meetingId !== next.meetingId
		) {
			const grant = detail?.token
				? { token: detail.token, state: next, remaining: detail.remaining }
				: undefined;
			void reroute(s, next.meetingId, grant, detail?.parallel === true);
			return;
		}
		if (s?.seated && (s.meetingId !== next?.meetingId || !next.participants.includes(self()))) {
			leave(
				event === 'kick' || event === 'expired' || event === 'budget' || event === 'route-ended'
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
			s.collab?.sync();
			if (previous?.presenters?.join() !== next.presenters?.join()) {
				if (!presentingNow(self()) && s.local.screen) stopShare(s, false);
				for (const t of transports(s)) t.refreshSubscriptions?.();
			}
			if (previous?.owner !== next.owner) s.board?.close();
		}
		render();
	}
	function select(s) {
		if (!s.sfu) return;
		if (!s.manualLayout)
			s.focus =
				!s.profile.voiceOnly &&
				(s.pinned || s.peers.size >= 4 || [...s.peers.values()].some((p) => p.screen))
					? true
					: false;
		const selected = s.focus
			? selectSpeaker(s.peers.values(), s.selected, s.pinned, Date.now(), s.focusHoldUntil)
			: null;
		if (s.selected === selected) return;
		s.selected = selected;
		s.lastFocus = Date.now();
		fanout(s, 'focus', selected).catch(() => fail(s, networkError()));
	}
	function monitor(s) {
		if (session !== s || s.suspended) return;
		let dirty = false;
		for (const p of [s.local, ...s.peers.values()]) {
			if (!p.muted && s.meter.sample(p.id, p.stream)) p.lastVoice = Date.now();
			const active = !p.muted && Date.now() - (p.lastVoice || 0) < 450;
			if (!!p.speaking !== active) {
				p.speaking = active;
				p.speakingSince = active ? Date.now() : 0;
				dirty = true;
			}
			if (p.reaction && Date.now() > p.reactionUntil) {
				p.reaction = '';
				dirty = true;
			}
		}
		const previous = s.selected;
		if (s.focus && Date.now() - s.lastFocus > 2800) select(s);
		if (dirty || previous !== s.selected) render();
	}
	function drop(id) {
		invites.delete(id);
		const s = session;
		s?.coldOffers?.delete(id);
		const p = s?.peers.get(id);
		if (!p) return;
		if (p.usedRelay) s.retiredRelay = true;
		p.observation?.cancel();
		s.peers.delete(id);
		if (s.pinned === id) s.pinned = null;
		s.meter.forget(id);
		s.totals?.forget(id);
		p.link?.close();
		if (s.sfu)
			securityEvent(
				text('成员离会，正在轮换媒体密钥。', 'A participant left. Rotating media keys.')
			);
		else securityEvent(text('一位成员已离开通话。', 'A participant left the call.'));
		if (s.sfu) Promise.resolve(s.sfu.remove(id)).catch(() => fail(s, networkError()));
		select(s);
		render();
	}
	function attach(s, id, info, localSession = s.peers.get(id)?.localSession || s.nonce, roster) {
		if (
			session !== s ||
			s.phase !== 'active' ||
			s.reconnecting ||
			info.mode !== s.mode ||
			info.session === localSession ||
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
			if (p.shareRevision !== info.shareRevision) p.observation?.cancel();
			Object.assign(p, info);
			select(s);
			return;
		}
		if (s.peers.size >= s.profile.limit - 1) return;
		p = {
			...info,
			localSession,
			id,
			get name() {
				return room.userMap?.[id]?.username || '';
			},
			stream: null,
			screenStream: null,
			connected: false,
		};
		s.peers.set(id, p);
		announce(id);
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
		if (s.sfu)
			securityEvent(
				text('成员加入，正在轮换媒体密钥。', 'A participant joined. Rotating media keys.')
			);
		else
			securityEvent(
				text(
					'新成员加入通话，可在成员列表核对身份。',
					'A participant joined. Check their safety number in People.'
				)
			);
		if (roster) roster.push(id);
		else if (s.sfu) Promise.resolve(s.sfu.add(id)).catch(failed);
		else {
			p.link = meshPeer({
				config: s.config,
				freshConfig: () => freshRelay(s),
				voiceOnly: s.profile.voiceOnly,
				offerer: s.local.id < id,
				localSession,
				remoteSession: info.session,
				remoteId: id,
				stream: s.stream,
				screenStream: s.screenStream,
				send: (data) => {
					if (current() && !signal(s, id, 'mesh', data)) failed();
				},
				onInterruption: s.mode.endsWith('relay')
					? () => current() && requestRouteCheck(s)
					: undefined,
				onRelayUnavailable: async () => {
					// Only replace a previously working relay lease after a member
					// reconnects. Never replace an initial refusal or fall back to P2P.
					if (!current() || !s.retiredRelay || s.refreshedRelay || s.reconnecting) return;
					s.refreshedRelay = true;
					try {
						const config = await meshConfig('relay', s.token, s.abort.signal);
						if (!current() || s.reconnecting || !isMember(id) || !p.link) return;
						s.config = config;
						p.link.close();
						p.observation?.cancel();
						s.peers.delete(id);
						const latest = invites.get(id);
						if (latest?.session === p.session) attach(s, id, latest, crypto.randomUUID());
					} catch {
						failed();
					}
				},
				onState: (connected) => {
					if (current()) {
						if (connected && s.mode.endsWith('relay')) p.usedRelay = true;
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
				canReceiveScreen: () => presentingNow(id),
				onScreen: (stream) => {
					if (current()) {
						p.screenStream = stream;
						render();
					}
				},
				onPublishing: (report) => {
					if (current() && s.local.screen) p.encoding = report;
				},
				onQuality: (report) => {
					if (current()) qualityReport(s, id, report);
				},
				onFailure: failed,
			});
			p.link.setQuality(s.qualityMode, s.documentMode);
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
				openingCamera: !s.profile.voiceOnly && data.openingCamera === true,
				shareRevision:
					data.screen &&
					typeof data.shareRevision === 'string' &&
					idPattern.test(data.shareRevision)
						? data.shareRevision
						: null,
				sharePaused: !!data.screen && data.sharePaused === true,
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
		// Bound the handoff buffer to the latest authenticated offer per seat.
		if (
			s.coldOffers &&
			s.reconnecting &&
			!s.suspended &&
			type === 'sfu' &&
			msg.target === s.nonce &&
			invites.get(id)?.session === msg.session &&
			Array.isArray(data?.tracks) &&
			data.tracks.length <= 4
		) {
			s.coldOffers.set(id, msg);
			return;
		}
		const peer = s.peers.get(id);
		if (!peer || msg.target !== peer.localSession || peer.session !== msg.session) return;
		if (
			type === 'displayReceipt' &&
			s.local?.screen &&
			presentingNow(self()) &&
			receiptFor(s, data) &&
			peer.confirmedRevision !== s.shareRevision
		) {
			peer.confirmedRevision = s.shareRevision;
			render();
		}
		if (type === 'warm' && s.warming.has(data?.id)) {
			const w = s.warming.get(data.id);
			if (!w.ready) {
				if (w.queue.length < 96) w.queue.push([id, data.offer]);
				return;
			}
			try {
				w.sfu.receive(id, data.offer);
			} catch {
				rejectWarm(s, w);
			}
			return;
		}
		if (type === 'mesh' && !peer.failed) peer.link?.receive(data);
		if (type === 'sfu' && s.sfu) {
			const current = s.sfu;
			Promise.resolve(current.receive(id, data)).catch(() => {
				if (current === s.sfu && !s.reconnecting) fail(s, networkError());
			});
		}
		if (type === 'reaction') reaction(peer, data);
		if (type === 'caption' && !peer.muted) caption(s, peer.name, data);
		if (type === 'collab') s.collab?.receive(id, data);
		if (type === 'board') s.board?.receive(data, controller.state?.owner === id);
	}
	function notice(s, message) {
		if (session !== s) return;
		s.deviceNotice = { message };
		render();
	}
	async function prepareAudio(s, raw, prefs, muted, signal = s.abort.signal) {
		const device = await createLocalAudio(raw, {
			...prefs,
			signal,
			muted,
			onNotice: (message) => notice(s, message),
			onFailure() {
				if (session !== s || s.audio !== device) return;
				stopCaption(s);
				s.stream.removeTrack(device.track);
				s.audio = null;
				s.micId = '';
				s.lostMic = Date.now();
				s.local.listenOnly = s.local.muted = true;
				notice(
					s,
					text(
						'麦克风或降噪中断，已停止发送音频。请重新开启。',
						'Microphone or noise filter interrupted. Audio stopped. Enable it to retry.'
					)
				);
				fanout(s, 'setAudio', null).catch(() => fail(s, networkError()));
				broadcast(s);
			},
		});
		return device;
	}
	function watchCamera(s, track) {
		track.onended = () => {
			if (session !== s || track !== s.camera) return;
			s.cameraId = '';
			s.cameraFacing = '';
			s.lostCamera = Date.now();
			notice(s, text('摄像头已断开。', 'Camera disconnected.'));
			cameraOff(s);
		};
	}
	function needsEffect(s) {
		return s.wantBlur || !!s.background || s.autoFrame;
	}
	function prepareVideo(s, raw, signal = s.abort.signal) {
		return blurredCamera(
			raw,
			signal,
			() => {
				if (session !== s || raw !== s.camera) return;
				error = effectError();
				cameraOff(s);
			},
			{
				blur: s.wantBlur,
				blurLevel: s.blurLevel,
				background: s.background,
				autoFrame: s.autoFrame,
			}
		);
	}
	function cameraOff(s) {
		cancelCapture(s, 'camera');
		s.openingCamera = false;
		const published = s.stream.getVideoTracks()[0];
		if (published) {
			s.stream.removeTrack(published);
			published.stop();
		}
		s.effect?.close();
		s.effect = null;
		s.camera?.stop();
		s.camera = null;
		s.local.video = false;
		broadcast(s);
		return fanout(s, 'setVideo', null).catch(() => fail(s, networkError()));
	}
	function requestRouteCheck(s) {
		if (
			session !== s ||
			!s.seated ||
			s.phase !== 'active' ||
			s.suspended ||
			moving(s) ||
			s.mode.endsWith('direct') ||
			navigator.onLine === false ||
			s.meetingId !== controller.state?.meetingId
		)
			return;
		if (s.lastInterruption > Date.now() - 2500) return;
		s.lastInterruption = Date.now();
		if (s.standby && s.warming.size) s.focusHoldUntil = s.lastInterruption + 3000;
		room.chat?.sendMeeting?.('budget', crypto.randomUUID(), { interruption: s.meetingId });
	}
	function waitForRoute(s, generation) {
		if (session !== s || s.meetingId !== generation) return;
		s.reconnecting = true;
		requestRouteCheck(s);
		clearTimeout(s.retryTimer);
		s.retryTimer = setTimeout(() => {
			if (s.meetingId === generation && s.reconnecting) fail(s, networkError());
		}, 28000);
		render();
	}
	async function startSFU(s, w, parallel = false) {
		const generation = w?.id || s.meetingId;
		const current = () =>
			session === s &&
			!s.suspended &&
			(s.meetingId === generation || (!!w && s.warming.get(w.id) === w));
		if (!current()) return;
		const sfu = await createSFU({
			selfId: s.local.id,
			voiceOnly: s.profile.voiceOnly,
			accessCode: w?.token || s.token,
			parallel,
			initialQuality: s.qualityMode,
			initialDocumentMode: s.documentMode,
			rosterSize: () => controller.state?.participants?.length,
			recoveryPeers: parallel ? (controller.state?.participants?.length || 1) - 1 : 0,
			standby: w?.standby === true,
			expectedTrack(id, role) {
				const peer = s.peers.get(id);
				if (!current() || !peer || s.reconnecting || s.suspended) return false;
				if (role === 'mic') return !peer.listenOnly && !peer.muted;
				if (role === 'screen' || role === 'system')
					return peer.screen && !peer.sharePaused && presentingNow(id);
				return peer.video;
			},
			preferTcp: !!s.publisherRequiredRelay,
			onRelay(publisher) {
				if (publisher && current() && !w) s.publisherRequiredRelay = true;
				if (current() && !w && s.phase === 'joining') {
					s.tryingRelay = true;
					render();
				}
			},
			stream: s.stream,
			screenStream: s.screenStream,
			signal: s.abort.signal,
			send: (id, data) =>
				current() &&
				s.peers.has(id) &&
				(w && !w.active
					? signal(s, id, 'warm', { id: w.id, offer: data })
					: signal(s, id, 'sfu', data)),
			onStream(id, stream) {
				if (w && !w.active) {
					w.streams.set(id, stream);
					return;
				}
				const p = s.peers.get(id);
				if (p && current()) {
					p.stream = stream;
					p.connected = true;
					render();
				}
			},
			canReceiveScreen: (id) => presentingNow(id),
			presentationActive: () =>
				!!(controller.state?.presenter || controller.state?.presenters?.length),
			onScreen(id, stream) {
				if (w && !w.active) {
					w.screens.set(id, stream);
					return;
				}
				const p = s.peers.get(id);
				if (p && current()) {
					p.screenStream = stream;
					render();
				}
			},
			onPublishing: (report) => {
				if (current() && s.local.screen) {
					s.encoding = report;
					render();
				}
			},
			onQuality: (id, report) => {
				if (current() && (!w || w.active)) qualityReport(s, id, report);
			},
			onAnnouncement: (id) => w?.heard.add(id),
			onInterruption: () => current() && (!w || w.active) && requestRouteCheck(s),
			onError: (e) => {
				if (!current()) return;
				if (w && !w.active) return rejectWarm(s, w);
				// The SFU has already closed its transports. An HTTP denial on
				// the retiring generation may precede the authenticated room event.
				// Never retry that grant or promote a spare locally.
				if (s.phase === 'active' && e?.status === 403 && !s.reconnecting) {
					s.reconnecting = true;
					clearTimeout(s.retryTimer);
					s.retryTimer = setTimeout(() => {
						if (current() && s.reconnecting) fail(s, networkError());
					}, 2000);
					render();
					return;
				}
				// At most three publish/subscribe pairs including the initial pair.
				// The relay enforces the actual session allowance across all retries.
				if (s.phase === 'active' && e?.retryable && (s.retries || 0) < 2) {
					s.retries = (s.retries || 0) + 1;
					s.reconnecting = true;
					s.sfu = null;
					resetReceipts(s);
					// A broken transport does not mean a new publisher exists.
					// Peers have already authenticated the parked subscriptions using
					// their current signal identities. Keep them until a cold rebuild
					// succeeds, so a concurrent promotion cannot look like 16 rejoins.
					const hasSpare = (controller.state?.readyPaths || []).some((id) => s.warming.has(id));
					for (const p of s.peers.values()) {
						p.connected = false;
						p.acknowledged = null;
						p.observation?.cancel();
						p.stream = p.screenStream = null;
					}
					render();
					s.retryTimer = setTimeout(
						async () => {
							try {
								if (!current()) return;
								await startSFU(s);
								if (!current()) return;
								s.nonce = crypto.randomUUID();
								s.selected = null;
								for (const p of s.peers.values()) p.localSession = s.nonce;
								s.reconnecting = false;
								broadcast(s);
								s.sfu.addMany(s.peers.keys());
								for (const [id, info] of invites) attach(s, id, info);
								select(s);
							} catch {
								if (current()) waitForRoute(s, generation);
							}
						},
						hasSpare ? 4500 : 1200
					);
				} else if (s.phase === 'active' && e?.retryable) waitForRoute(s, generation);
				else fail(s, networkError());
			},
		});
		if (!current()) return sfu.close();
		if (w) w.sfu = sfu;
		else s.sfu = sfu;
		sfu.setQuality(s.qualityMode, s.documentMode);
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
			warming: new Map(),
			meter: speakerMeter(),
			visible: true,
			qualityMode: available.quality || 'auto',
			selected: null,
			focus: mode === 'sfu' && !voiceOnly,
			captionGeneration: 0,
			screenStream: new MediaStream(),
			micId,
			cameraId,
			cameraFacing: options.cameraFacing,
			wantBlur: !voiceOnly && !!blur,
			blurLevel: options.blurLevel === 'light' ? 'light' : 'strong',
			autoFrame: !voiceOnly && !!options.autoFrame,
			background: (!voiceOnly && options.background) || null,
			audioPrefs: { noise: !!options.noise, mutedDetection: !!options.mutedDetection },
			meetingId: m.meetingId,
			standby: mode === 'sfu' && !!options.standby && !!options.measure && !!available.probes,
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
			const ticket = await controller.command('join', {
				mode: s.mode,
				meetingId: m.meetingId,
				warm: true,
				standby: s.standby,
				spareLimit: s.standby ? 2 : 0,
				keepSpare: s.standby,
			});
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
				if (options.measure && available.probes) {
					s.measure = true;
					s.lastProbe = Date.now();
					await measureRound(s);
					if (aborted()) return;
				}
				s.totals = mediaTotals((bytes) => {
					if (s.meetingId === controller.state?.meetingId) {
						room.chat?.sendMeeting('traffic', crypto.randomUUID(), { bytes });
					}
				});
				s.renew = manageLease({
					signal: s.abort.signal,
					current: (token) => session === s && s.token === token,
					expire: () => fail(s, messageFor('expired')),
					recover: () => controller.command('join', { mode: s.mode, meetingId: s.meetingId }),
					install: async (token, valid) => {
						const next = mode === 'relay' ? await meshConfig('relay', token, s.abort.signal) : null;
						if (!valid()) return;
						if (next) {
							s.config = next;
							await fanout(s, 'renew', next);
						} else {
							for (const w of s.warming.values()) if (w.standby) rejectWarm(s, w);
							s.sfu?.renew(token);
						}
						if (valid()) {
							s.measurement?.abort();
							s.token = token;
						}
					},
					notify: () => notice(s, text('续签暂未完成，正在重试。', 'Retrying call authorization.')),
				});
				s.renew(s.token, ticket.remaining ?? 55 * 60000);
			}
			if (mode !== 'sfu') s.config = await meshConfig(mode, s.token, s.abort.signal);
			if (aborted()) return;
			const useCamera = video && !voiceOnly;
			const stream =
				listenOnly && !useCamera
					? new MediaStream()
					: await navigator.mediaDevices.getUserMedia({
							audio: listenOnly
								? false
								: constraint({ ...mic, noiseSuppression: !options.noise }, micId),
							video: useCamera ? cameraConstraint(cameraId, s.cameraFacing) : false,
						});
			if (aborted()) return stop(stream);
			s.stream = stream;
			s.camera = stream.getVideoTracks()[0];
			s.local = {
				id: self(),
				get name() {
					return room.myUserName;
				},
				stream,
				connected: true,
				muted: !!listenOnly || !!(muted ?? m.policy.muted),
				video: !!s.camera,
				screen: false,
				listenOnly: !!listenOnly,
				hand: false,
			};
			const rawMic = stream.getAudioTracks()[0];
			if (rawMic) {
				message = s.audioPrefs.noise ? noiseError : mediaError;
				s.audio = await prepareAudio(s, rawMic, s.audioPrefs, s.local.muted);
				if (aborted()) return;
				if (s.audio.track !== rawMic) {
					stream.removeTrack(rawMic);
					stream.addTrack(s.audio.track);
				}
			}
			if (s.camera) {
				watchCamera(s, s.camera);
				if (needsEffect(s)) {
					message = effectError;
					s.effect = await prepareVideo(s, s.camera);
					if (aborted()) return;
				}
				// Publish a clone so a later privacy transition can immediately
				// stop that sender without stopping the local source.
				stream.removeTrack(s.camera);
				stream.addTrack(s.effect?.track || s.camera.clone());
			}
			message = networkError;
			if (mode === 'sfu') await startSFU(s);
			if (aborted()) return;
			s.phase = 'active';
			setupCollaboration(s);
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
			const connectivity = e?.pathFailure && s.tryingRelay;
			fail(
				s,
				connectivity
					? text(
							'媒体连接和中继重试均失败。请尝试蜂窝网络，或检查代理是否允许 WebRTC 和 TCP 3478。',
							'Media and relay connections failed. Try cellular data or check WebRTC and TCP 3478 on your proxy.'
						)
					: known.includes(e?.message)
						? messageFor(e.message)
						: message()
			);
		}
	}
	function active() {
		return session?.phase === 'active' && !session.reconnecting ? session : null;
	}
	// The browser picker cannot be dismissed programmatically. Keep it serialized
	// but revoke its result if the user stops the source or the call suspends.
	// Clear pending on commit so suspension preserves the installed track.
	function beginCapture(s, kind) {
		const pending = new AbortController();
		s.busy = { kind, pending };
		return AbortSignal.any([s.abort.signal, pending.signal]);
	}
	function cancelCapture(s, kind) {
		if (s.busy && (!kind || s.busy.kind === kind)) s.busy.pending?.abort();
	}
	function refreshCaptureRoute(s) {
		if (s.profile.connection !== 'direct') return;
		// A listener may have exhausted the ICE timeout before granting
		// capture. Closed connections cannot restart. Give only those
		// pairs fresh signaling identities, transforms and sender keys.
		let restored = 0;
		for (const [id, peer] of s.peers) {
			if (!peer.failed) continue;
			const info = invites.get(id);
			if (!info || info.session !== peer.session || !isMember(id)) continue;
			restored++;
			peer.observation?.cancel();
			s.peers.delete(id);
			attach(s, id, info, crypto.randomUUID());
		}
		if (s.peers.size > restored) networkChange();
	}
	async function replaceMic(deviceId, unmute = false, prefs = active()?.audioPrefs) {
		const s = active();
		if (!s || s.busy) return;
		const signal = beginCapture(s, 'mic');
		error = '';
		// Consent withdrawal takes effect immediately, even if requesting the
		// next device fails or the permission prompt remains unanswered.
		if (s.audio?.mutedDetection && !prefs.mutedDetection) {
			s.audio.disableDetection();
			s.audioPrefs.mutedDetection = false;
			if (s.audioPrefs.noise === prefs.noise && deviceId === s.micId && !unmute) {
				s.busy = null;
				render();
				return;
			}
		}
		render();
		let next;
		let committed = false;
		try {
			next = await navigator.mediaDevices.getUserMedia({
				audio: constraint({ ...mic, noiseSuppression: !prefs.noise }, deviceId),
				video: false,
			});
			if (signal.aborted) return stop(next);
			const audio = await prepareAudio(
				s,
				next.getAudioTracks()[0],
				prefs,
				!unmute && s.local.muted,
				signal
			);
			if (signal.aborted) return audio.close();
			s.busy.pending = null;
			stopCaption(s);
			if (s.audio) {
				s.stream.removeTrack(s.audio.track);
				s.audio.close();
			}
			committed = true;
			s.micId = deviceId;
			s.audio = audio;
			s.lostMic = 0;
			s.audioPrefs = prefs;
			s.local.listenOnly = false;
			if (unmute) s.local.muted = false;
			audio.setMuted(s.local.muted);
			s.stream.addTrack(audio.track);
			await fanout(s, 'setAudio', audio.track);
			if (session !== s || s.audio !== audio) return;
			if (unmute && !s.camera) refreshCaptureRoute(s);
			broadcast(s);
		} catch {
			if (committed) fail(s, networkError());
			else if (!signal.aborted) {
				stop(next);
				error = prefs.noise ? noiseError() : mediaError();
			}
		} finally {
			s.busy = null;
			render();
		}
	}
	async function changeCamera(source, deviceId, facing) {
		const s = session;
		if (s?.phase !== 'active' || s.profile.voiceOnly) return;
		if (!source) return cameraOff(s);
		if (s.reconnecting || s.busy) return;
		const firstCapture = source === 'on' && s.local.listenOnly && !s.camera;
		const signal = beginCapture(s, 'camera');
		if (!s.local.video) {
			s.openingCamera = true;
			broadcast(s);
		}
		error = '';
		render();
		let raw,
			fx,
			committed = false;
		try {
			if (source === 'on') {
				const next = await navigator.mediaDevices.getUserMedia({
					audio: false,
					video: cameraConstraint(deviceId, facing),
				});
				raw = next.getVideoTracks()[0];
				if (signal.aborted) return stop(next);
			} else raw = s.camera;
			const previous = s.stream.getVideoTracks()[0];
			// Auto-framing also produces an effect track, but it can show the
			// entire background. Retire it before awaiting the new filter so
			// recovery cannot restore it under the newly selected privacy mode.
			if (source === 'effects' && previous && needsEffect(s)) {
				previous.stop();
				s.stream.removeTrack(previous);
				s.effect?.close();
				s.effect = null;
				s.local.video = false;
				broadcast(s);
				await fanout(s, 'setVideo', null);
			}
			signal.throwIfAborted();
			if (raw && needsEffect(s)) fx = await prepareVideo(s, raw, signal);
			signal.throwIfAborted();
			if (!raw || raw.readyState === 'ended') throw new Error('Camera unavailable');
			const oldTrack = s.stream.getVideoTracks()[0];
			const track = fx?.track || raw.clone();
			if (oldTrack) {
				s.stream.removeTrack(oldTrack);
				oldTrack.stop();
			}
			s.stream.addTrack(track);
			watchCamera(s, raw);
			s.busy.pending = null;
			committed = true;
			s.effect?.close();
			if (s.camera !== raw) s.camera?.stop();
			s.camera = raw;
			s.effect = fx;
			if (deviceId !== undefined) {
				s.cameraId = deviceId;
				s.cameraFacing = facing;
			}
			await fanout(s, 'setVideo', track);
			if (session !== s || s.camera !== raw) return;
			s.local.video = true;
			s.lostCamera = 0;
			s.openingCamera = false;
			if (firstCapture) refreshCaptureRoute(s);
			broadcast(s);
		} catch {
			if (raw !== s.camera) raw?.stop();
			fx?.close();
			if (signal.aborted) {
				if (session === s && s.camera === raw && !s.local.video) await cameraOff(s);
				return;
			}
			if (committed) fail(s, networkError());
			else if (needsEffect(s)) {
				error = effectError();
				await cameraOff(s);
			} else error = mediaError();
		} finally {
			s.busy = null;
			if (s.openingCamera) {
				s.openingCamera = false;
				broadcast(s);
			}
			render();
		}
	}
	function resetReceipts(s) {
		s.shareRevision = s.local.screen ? crypto.randomUUID() : null;
		s.encoding = null;
		for (const p of s.peers.values()) {
			p.encoding = null;
			p.confirmedRevision = null;
		}
	}
	async function stopShare(s, release) {
		cancelCapture(s, 'screen');
		const old = s.screenStream;
		s.screenStream = new MediaStream();
		s.local.screenStream = null;
		s.local.screen = false;
		s.documentMode = false;
		s.surface = null;
		resetReceipts(s);
		s.mask?.close();
		s.mask = null;
		s.collab?.clearScreen();
		s.screenPaused = false;
		stop(old);
		if (release) controller.command('unshare', { meetingId: s.meetingId }).catch(() => {});
		broadcast(s);
		try {
			await fanout(s, 'setScreen', s.screenStream);
			await fanout(s, 'setQuality', s.qualityMode, false);
		} catch {
			fail(s, networkError());
		}
	}
	async function share({ audio = false, preset = 'slides', replace = false, mask = false } = {}) {
		const s = session,
			m = controller.state;
		if (s?.phase !== 'active' || s.profile.voiceOnly) return;
		if (s.local.screen && !replace) return stopShare(s, true);
		if (!replace && s.busy?.kind === 'screen') {
			cancelCapture(s, 'screen');
			error = displayError('AbortError');
			render();
			return;
		}
		if (s.reconnecting || s.busy) return;
		if (!supportsDisplayCapture()) {
			error = displayError('NotSupportedError');
			render();
			return;
		}
		if (!owner() && !m.policy.allowShare) return;
		if (!presentingNow(self()) && (m.presenters?.length || 0) >= (m.policy.multiShare ? 2 : 1)) {
			error = messageFor('presenter');
			render();
			return;
		}
		const signal = beginCapture(s, 'screen');
		error = '';
		render();
		let media,
			redacted,
			granted = false;
		const previous = s.screenStream;
		const resume = replace && s.local.screen && !s.screenPaused;
		if (resume) for (const t of previous.getTracks()) t.enabled = false;
		try {
			const motion = preset === 'motion',
				fps = motion ? 30 : preset === 'text' ? 8 : 15;
			// Capture must start inside the user's gesture. Nothing is published
			// until the authoritative presenter lease has been granted.
			dismissChatNotifications();
			media = await navigator.mediaDevices.getDisplayMedia({
				video: {
					width: { ideal: motion ? 1280 : 1920 },
					height: { ideal: motion ? 720 : 1080 },
					frameRate: { ideal: fps, max: fps },
				},
				audio: !!audio,
				selfBrowserSurface: 'exclude',
				surfaceSwitching: mask ? 'exclude' : 'include',
			});
			if (signal.aborted) return stop(media);
			// Keep only the coarse surface category locally. Never read or signal source titles.
			const surface = media.getVideoTracks()[0]?.getSettings?.()?.displaySurface;
			if (mask) {
				redacted = await maskShare(media, signal, () => {
					if (session === s && redacted && s.mask === redacted) {
						error = text(
							'共享来源或尺寸变化，已停止共享。请重新选择遮罩。',
							'Source changed. Sharing stopped. Choose the redaction area again.'
						);
						stopShare(s, true);
					}
				});
				if (signal.aborted) return redacted.close();
				media = redacted.stream;
			}
			const track = media.getVideoTracks()[0];
			track.contentHint = motion ? 'motion' : 'detail';
			const discard = () => {
				redacted?.close();
				stop(media);
			};
			signal.addEventListener('abort', discard, { once: true });
			try {
				await controller.command('share', { meetingId: s.meetingId });
			} finally {
				signal.removeEventListener('abort', discard);
			}
			granted = true;
			if (signal.aborted) {
				if (session === s && !s.local.screen && presentingNow(self()))
					controller.command('unshare', { meetingId: s.meetingId }).catch(() => {});
				return;
			}
			if (track.readyState !== 'live' || !presentingNow(self())) throw new Error('presenter');
			s.busy.pending = null;
			const old = s.screenStream;
			s.mask?.close();
			s.mask = redacted;
			s.screenStream = media;
			s.local.screenStream = media;
			s.local.screen = true;
			s.surface = surface;
			s.documentMode = preset === 'text';
			resetReceipts(s);
			s.collab?.newScreen();
			if (s.screenPaused) for (const t of media.getTracks()) t.enabled = false;
			stop(old);
			track.onended = () => {
				if (session === s && s.screenStream === media) stopShare(s, true);
			};
			await fanout(s, 'setScreen', media);
			await fanout(s, 'setQuality', s.qualityMode, s.documentMode);
			broadcast(s);
		} catch (e) {
			redacted?.close();
			stop(media);
			if (signal.aborted) return;
			if (resume && !s.screenPaused && s.screenStream === previous)
				for (const t of previous.getTracks()) t.enabled = true;
			if (granted && s.screenStream === media) return fail(s, networkError());
			if (granted && !s.local.screen)
				controller.command('unshare', { meetingId: s.meetingId }).catch(() => {});
			if (!media || e.name === 'AbortError') error = displayError(e.name);
			else error = messageFor(e.message);
		} finally {
			s.busy = null;
			render();
		}
	}
	function mute() {
		const s = session;
		if (s?.phase !== 'active' || (s.reconnecting && s.local.muted)) return;
		s.muteRequested = false;
		if (s.local.listenOnly && s.busy?.kind === 'mic') {
			cancelCapture(s, 'mic');
			render();
			return;
		}
		if (s.local.listenOnly) return replaceMic(s.micId, true);
		s.local.muted = !s.local.muted;
		s.audio?.setMuted(s.local.muted);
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
		invite: () => showInvitations(room),
		pip(value) {
			if (session) {
				session.pip = !!value;
				syncVisibility(session);
			}
		},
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
		camera: () =>
			changeCamera(
				session?.camera || session?.busy?.kind === 'camera' ? null : 'on',
				session?.cameraId,
				session?.cameraFacing
			),
		blur() {
			const s = active();
			if (!s || s.busy || s.profile.voiceOnly || s.background) return;
			s.wantBlur = !s.wantBlur;
			if (s.camera) return changeCamera('effects');
			render();
		},
		videoSettings({ blurLevel, background, autoFrame }) {
			const s = active();
			if (!s || s.busy || s.profile.voiceOnly) return;
			const changed = background !== s.background || autoFrame !== s.autoFrame;
			s.blurLevel = blurLevel === 'light' ? 'light' : 'strong';
			s.background = background || null;
			s.autoFrame = !!autoFrame;
			if (s.camera && changed) return changeCamera('effects');
			s.effect?.setLevel(s.blurLevel);
			render();
		},
		audioSettings(prefs) {
			const s = active();
			if (!s || s.busy || s.local.listenOnly) return;
			return replaceMic(s.micId, false, prefs);
		},
		async hotplug(devices) {
			const s = active();
			if (!s || s.busy || s.reconnecting) return;
			const has = (k) => devices.some((d) => d.kind === k && d.deviceId);
			if (s.lostMic && Date.now() - s.lostMic < 60000 && has('audioinput')) {
				s.lostMic = 0;
				await replaceMic('', false, { ...s.audioPrefs, mutedDetection: false });
				if (s === session && s.audio)
					notice(
						s,
						text('已切换到系统麦克风，仍保持静音。', 'System microphone ready. Still muted.')
					);
			}
			if (session === s && s.lostCamera && has('videoinput')) {
				s.lostCamera = 0;
				notice(
					s,
					text('检测到可用摄像头，点击摄像头按钮恢复。', 'Camera available. Turn it on to resume.')
				);
			}
		},
		device(kind, id) {
			if (kind === 'audio') return replaceMic(id);
			const s = active();
			if (!s || s.profile.voiceOnly || s.busy) return;
			const facing = kind === 'facing' ? id : '';
			const deviceId = facing ? '' : id;
			if (s.camera) return changeCamera('on', deviceId, facing);
			s.cameraId = deviceId;
			s.cameraFacing = facing;
		},
		sharePause() {
			const s = session;
			if (s?.phase !== 'active' || !s.local.screen) return;
			if (s.screenPaused && (s.reconnecting || s.busy)) return;
			s.screenPaused = !s.screenPaused;
			s.collab?.newScreen();
			for (const track of s.screenStream.getTracks()) track.enabled = !s.screenPaused;
			resetReceipts(s);
			broadcast(s);
		},
		focus() {
			const s = active();
			if (!s?.sfu || s.profile.voiceOnly) return;
			s.manualLayout = true;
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
			if (!s || !['auto', 'eco', 'low', 'standard', 'high'].includes(value)) return;
			s.qualityMode = value;
			fanout(s, 'setQuality', value, s.documentMode).catch(() => fail(s, networkError()));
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
		invite: (op, options) => controller.command(op, options),
		update: controller.update,
		interrupt,
		resume,
		networkChange,
		reset,
		depart,
		leave,
		receive,
		announce,
		drop,
		render,
	};
}
