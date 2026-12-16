import { getCurrentLanguage } from './util.i18n.js';
import '../css/media-health.css';

const tr = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const trackOf = (video) => video?.srcObject?.getVideoTracks()?.[0];
const copy = (node, value) => {
	if (node.textContent !== value) node.textContent = value;
};

export function receiptFor(session, data) {
	return (
		!!session.shareRevision &&
		data?.revision === session.shareRevision &&
		data.state === (session.screenPaused ? 'suppressed' : 'frame')
	);
}

// All receipt data stays in the pairwise channel. Only acknowledge a displayed
// frame after this revision, or that the receiver detached both player sources.
function observeReceipt(session, peer, video, audio, receipt) {
	const revision = peer.shareRevision;
	if (!revision || peer.acknowledged === revision) return;
	const current = () =>
		!session.abort.signal.aborted &&
		peer.shareRevision === revision &&
		peer.screen &&
		session.peers.get(peer.id) === peer;
	const respond = (state) => {
		if (current() && peer.acknowledged !== revision && receipt(peer, { revision, state }))
			peer.acknowledged = revision;
	};
	const stream = peer.screenStream;
	if (peer.sharePaused) {
		if (
			!stream
				?.getTracks()
				.some(
					(track) =>
						video?.srcObject?.getTracks().includes(track) ||
						audio?.srcObject?.getTracks().includes(track)
				)
		)
			respond('suppressed');
		return;
	}
	const track = stream?.getVideoTracks()[0];
	if (
		!track ||
		track !== trackOf(video) ||
		track.readyState !== 'live' ||
		document.hidden ||
		!session.visible
	)
		return;
	if (peer.observation?.revision === revision && peer.observation.track === track) return;
	peer.observation?.cancel();
	const start = performance.now();
	const watcher = { revision, track, cancel: () => {} };
	peer.observation = watcher;
	let frameId;
	function cancel() {
		if (frameId !== undefined) video.cancelVideoFrameCallback?.(frameId);
		session.abort.signal.removeEventListener('abort', cancel);
		if (peer.observation === watcher) peer.observation = null;
	}
	watcher.cancel = cancel;
	if (!video.requestVideoFrameCallback) {
		// A browser without a presentation callback cannot verify delivery.
		cancel();
		return;
	}
	const presented = (_now, meta) => {
		if (
			!current() ||
			!video.isConnected ||
			document.hidden ||
			!session.visible ||
			peer.observation !== watcher ||
			trackOf(video) !== track ||
			peer.sharePaused
		) {
			cancel();
			return;
		}
		if (
			video.readyState < 2 ||
			!video.videoWidth ||
			!video.videoHeight ||
			video.paused ||
			(Number.isFinite(meta.receiveTime) && meta.receiveTime < start)
		) {
			frameId = video.requestVideoFrameCallback(presented);
			return;
		}
		cancel();
		respond('frame');
	};
	session.abort.signal.addEventListener('abort', cancel, { once: true });
	frameId = video.requestVideoFrameCallback(presented);
}

function ensure(parent, selector, tag = 'span') {
	let node = parent.querySelector('.' + selector);
	if (!node) {
		node = document.createElement(tag);
		node.className = selector;
		parent.append(node);
	}
	return node;
}
function badge(parent, message, warn = false) {
	const node = ensure(parent, 'media-health');
	node.hidden = !message;
	node.dataset.warn = String(warn);
	copy(node, message);
}
// Retry muted rendering only once per attachment. Audio playback stays gesture-gated.
const attempted = new WeakMap();
function streamStatus(peer, session, video, screen) {
	const q = peer.quality;
	const stalled = screen ? q?.screenStalled : q?.cameraStalled;
	const direct = session.profile.connection === 'direct';
	if (peer.failed)
		return direct
			? tr('直连失败 · 可尝试 TURN', 'P2P failed · Try TURN')
			: tr('连接失败，请重新入会', 'Connection failed · Rejoin');
	if (session.reconnecting || q?.quality === 'reconnecting')
		return tr('连接中断 · 正在重连', 'Reconnecting…');
	if (!peer.connected) return tr('正在建立加密连接', 'Connecting securely…');
	if (!screen) {
		const microphone = peer.stream?.getAudioTracks()[0];
		if (!peer.muted && !peer.listenOnly && microphone?.muted) {
			peer.quietSince ??= performance.now();
			if (performance.now() - peer.quietSince > 5000)
				return direct
					? tr('直连无声音 · 可尝试 TURN', 'No P2P audio · Try TURN')
					: tr('语音传输中断', 'Audio interrupted');
		} else peer.quietSince = null;
		if (session.profile.voiceOnly) return '';
		if (peer.openingCamera) return tr('正在开启摄像头', 'Starting camera…');
		if (!peer.video) return tr('摄像头已关闭', 'Camera off');
		if (session.focus && peer.id !== session.selected)
			return tr('仅接收发言人画面', 'Speaker view only');
	}
	if (!session.visible || document.hidden) return '';
	if (stalled) return tr('画面解码受阻 · 等待更新', 'Video stalled · Waiting for frames');
	if (!trackOf(video) || video.readyState < 2 || !video.videoWidth)
		return tr('等待视频首帧', 'Waiting for video…');
	if (video.paused) {
		if (video.muted && attempted.get(video) !== video.srcObject) {
			attempted.set(video, video.srcObject);
			video.play().catch(() => {});
		}
		return tr('等待播放 · 请点恢复', 'Playback paused · Resume');
	}
	attempted.delete(video);
	if (q?.quality === 'poor') return tr('网络较差 · 语音优先', 'Weak network · Voice first');
	return '';
}
function surface(type) {
	if (type === 'browser') return tr('标签页', 'Tab');
	if (type === 'window') return tr('窗口', 'Window');
	if (type === 'monitor') return tr('整个屏幕', 'Entire screen');
	return tr('屏幕', 'Display');
}
function delivery(panel, session, meeting, actions) {
	const bar = panel.querySelector('#call-share-bar');
	if (!bar) return;
	let row = bar.querySelector('#call-delivery');
	if (!row) {
		row = document.createElement('div');
		row.id = 'call-delivery';
		bar.append(row);
	}
	if (!session.local.screen || session.suspended || !meeting) {
		if (row.childNodes.length) row.replaceChildren();
		row.hidden = true;
		return;
	}
	row.hidden = false;
	if (session.deliveryRow !== row) {
		session.deliveryRow = row;
		session.abort.signal.addEventListener(
			'abort',
			() => {
				row.replaceChildren();
				row.hidden = true;
			},
			{ once: true }
		);
	}
	const others = meeting.participants.filter((id) => id !== session.local.id);
	const count = others.filter(
		(id) => session.peers.get(id)?.confirmedRevision === session.shareRevision
	).length;
	const paused = session.screenPaused;
	const info = [surface(session.surface)];
	if (session.mask) info.push(tr('已遮罩', 'Masked'));
	if (session.screenStream.getAudioTracks().length)
		info.push(paused ? tr('共享声音暂停', 'Shared audio paused') : tr('含声音', 'With audio'));
	const reports = session.sfu
		? [session.encoding]
		: [...session.peers.values()].map((p) => p.encoding);
	const encoded = reports
		.filter(Boolean)
		.sort((a, b) => a.width * a.height - b.width * b.height)[0];
	if (!paused && encoded) {
		info.push(
			(reports.length > 1 ? tr('最低发送 ', 'Min sent ') : tr('发送 ', 'Sent ')) +
				encoded.width +
				'×' +
				encoded.height +
				(encoded.fps === null ? '' : ' · ' + Math.round(encoded.fps) + ' fps')
		);
	}
	copy(ensure(row, 'delivery-source'), info.join(' · '));
	const ack = ensure(row, 'delivery-receipt');
	ack.setAttribute('role', 'status');
	ack.title = tr(
		'接收端回执仅代表已显示一帧或已移除播放源，未确认可能是未打开共享或版本不兼容。',
		'A receipt confirms frame presentation or player detachment. Hidden displays and older clients may not respond.'
	);
	ack.dataset.complete = String(others.length > 0 && count === others.length);
	copy(
		ack,
		others.length
			? (paused ? tr('暂停确认 ', 'Pause confirmed ') : tr('画面确认 ', 'Frame confirmed ')) +
					count +
					'/' +
					others.length
			: tr('等待其他成员', 'No other attendees')
	);
	const priority = ensure(row, 'delivery-document', 'button');
	priority.type = 'button';
	priority.disabled = !!(session.busy || paused);
	priority.setAttribute('aria-pressed', String(!!session.documentMode));
	copy(priority, tr('文档优先', 'Prioritize text'));
	priority.title = tr(
		'保持共享清晰度，降低摄像头码率和帧率。',
		'Prefer display resolution and reduce camera bitrate and FPS.'
	);
	priority.onclick = actions.documentMode;
}
export function renderMediaHealth(panel, session, meeting, actions) {
	const quality = panel.querySelector('#call-quality');
	if (quality) {
		let option = quality.querySelector('option[value=eco]');
		if (!option) {
			option = document.createElement('option');
			option.value = 'eco';
			quality.append(option);
		}
		copy(option, tr('省流省电 · 5 帧/秒', 'Data saver · 5 fps'));
		quality.value = session.qualityMode;
	}
	const dialog = panel.querySelector('#call-sharing-dialog');
	if (dialog) {
		const check = ensure(dialog, 'sharing-check', 'p');
		const select = dialog.querySelector('#call-preset');
		if (select && check.nextElementSibling !== select.parentElement)
			select.parentElement.before(check);
		copy(
			check,
			tr(
				'共享前检查 · 关闭敏感窗口与系统通知。仅在需要时启用标签页声音。',
				'Before sharing · Close private windows and silence notifications. Enable tab audio only when needed.'
			)
		);
	}
	delivery(panel, session, meeting, actions);
	const shared = panel.querySelector('#call-presentation');
	if (!shared || !meeting || session.suspended) return;
	const screen = shared.querySelector('video'),
		audio = shared.querySelector('audio');
	let screenMessage = '';
	for (const tile of panel.querySelectorAll('.call-tile[data-peer]')) {
		const p = session.peers.get(tile.dataset.peer);
		if (!p) continue;
		const video = tile.querySelector('video');
		const status = streamStatus(p, session, video, false);
		badge(
			tile,
			status,
			!!p.failed || p.quality?.quality === 'poor' || p.quality?.quality === 'reconnecting'
		);
		if (!p.screen || !(meeting.presenters?.includes(p.id) || meeting.presenter === p.id)) continue;
		observeReceipt(session, p, screen, audio, actions.receipt);
		const showing =
			p.screenStream?.getVideoTracks()[0] && trackOf(screen) === p.screenStream.getVideoTracks()[0];
		if (showing) screenMessage = streamStatus(p, session, screen, true);
		if (
			p.sharePaused &&
			!trackOf(screen) &&
			!shared.hidden &&
			(!session.collab?.selected || session.collab.selected === p.id)
		)
			screenMessage = tr('演示者已暂停共享', 'Presenter paused');
	}
	badge(shared, screenMessage, !!screenMessage);
}
