import { icon, label, setText, tr } from './meeting-view-ui.js';
import '../css/meeting-chat-preview.css';

// A muted, inline view of an existing receiver. The gallery owns audio playback.
// Closing a preview only detaches the player. It must never stop a shared track.
export function chatPreview(chatArea, returnToStage, changed) {
	const dock = document.createElement('div');
	dock.id = 'call-chat-dock';
	dock.className = 'call-ui';
	dock.hidden = true;
	dock.innerHTML = `
		<div id="call-chat-preview">
			<button type="button" id="call-mini">
				<span class="preview-frame">
					<video playsinline autoplay muted disablepictureinpicture></video>
					<span class="preview-initial" aria-hidden="true"></span>
				</span>
				<span class="preview-info">
					<bdi></bdi>
					<span class="preview-status">${icon('wave')}<span></span></span>
				</span>
			</button>
			<button type="button" id="call-chat-source" hidden></button>
			<button type="button" id="call-chat-hide" aria-controls="call-chat-preview">${icon('expand')}</button>
		</div>
		<button type="button" id="call-chat-show" aria-controls="call-chat-preview">${icon('camera')}<span></span></button>`;
	chatArea.before(dock);
	const preview = dock.querySelector('#call-chat-preview');
	const video = dock.querySelector('video');
	video.disableRemotePlayback = true;
	const fallback = dock.querySelector('.preview-initial');
	const name = dock.querySelector('bdi');
	const status = dock.querySelector('.preview-status span');
	const back = dock.querySelector('#call-mini');
	const source = dock.querySelector('#call-chat-source');
	const hide = dock.querySelector('#call-chat-hide');
	const show = dock.querySelector('#call-chat-show');
	let hidden = false;
	let showScreen = false;
	let selected;
	let attached;
	let pending;
	let timer;
	let latest;
	function attach(track) {
		if (track === attached) return;
		attached = track;
		video.srcObject = track ? new MediaStream([track]) : null;
		video.hidden = !track;
		fallback.hidden = !!track;
		if (track) {
			video.muted = true;
			video.play().catch(() => {});
		}
	}
	video.onpause = () => {
		if (attached && !document.hidden && video.paused) video.play().catch(() => {});
	};
	function cancelSwitch() {
		clearTimeout(timer);
		pending = undefined;
	}
	function render(state, open) {
		const presenter =
			state?.participants?.find((p) => p.screen && p.id === state.collab?.selected) ||
			state?.participants?.find((p) => p.screen);
		if (!presenter) showScreen = false;
		const peers = state?.participants?.filter((p) => !p.local) || [];
		dock.hidden = !open || !peers.length;
		preview.hidden = hidden || dock.hidden;
		show.hidden = !hidden || dock.hidden;
		label(hide, tr('hideSpeaker'));
		label(show, tr('showSpeaker'));
		setText(show.querySelector('span'), tr('showSpeaker'));
		if (preview.hidden) {
			cancelSwitch();
			latest = selected = undefined;
			attach(null);
			label(back, tr('meeting'));
			setText(name, '');
			setText(fallback, '');
			setText(status, '');
			return;
		}
		latest = state;
		source.hidden = !presenter;
		const toggleSource = showScreen ? 'focus' : 'share';
		if (source.dataset.icon !== toggleSource) {
			source.dataset.icon = toggleSource;
			source.innerHTML = icon(toggleSource);
		}
		label(source, tr(showScreen ? 'showSpeaker' : 'showPresentation'));
		if (showScreen) {
			cancelSwitch();
			const track = presenter.screenStream?.getVideoTracks()[0];
			attach(track?.readyState === 'live' ? track : null);
			const title = presenter.local ? tr('me') : presenter.name;
			setText(name, title);
			setText(fallback, Array.from(title)[0] || '?');
			setText(status, tr(presenter.sharePaused ? 'paused' : attached ? 'screen' : 'reconnecting'));
			preview.classList.remove('is-speaking');
			label(back, [title, status.textContent, tr('meeting')].join(' '));
			return;
		}
		const speaking = (p) => !!p && p.speaking && !p.muted && !p.listenOnly;
		const current = peers.find((p) => p.id === selected);
		const speaker = speaking(current) ? current : peers.find(speaking);
		// Keep the last speaker across natural pauses. Ignore short interruptions.
		if (current && speaker && speaker !== current && !current.muted && current.connected) {
			if (pending !== speaker.id) {
				cancelSwitch();
				pending = speaker.id;
				timer = setTimeout(() => {
					selected = pending;
					pending = undefined;
					render(latest, true);
				}, 400);
			}
		} else {
			cancelSwitch();
			selected = (
				speaker ||
				(current?.video && current) ||
				peers.find((p) => p.video) ||
				current ||
				peers[0]
			).id;
		}
		const peer = peers.find((p) => p.id === selected);
		const track = peer.video && peer.stream?.getVideoTracks()[0];
		attach(track?.readyState === 'live' ? track : null);
		const title = peer.name || tr('participant');
		setText(name, title);
		setText(fallback, Array.from(title)[0]);
		preview.classList.toggle('is-speaking', speaking(peer));
		setText(
			status,
			tr(
				peer.failed
					? 'routeFailed'
					: !peer.connected
						? 'connecting'
						: speaking(peer)
							? 'speaking'
							: peer.listenOnly
								? 'listener'
								: peer.muted
									? 'muted'
									: 'inMeeting'
			)
		);
		label(back, [title, status.textContent, tr('meeting')].join(' '));
	}
	// The dock moves when mobile composition ends. Keep the pointer target
	// stable through click and leave keyboard navigation unchanged.
	dock.onmousedown = (event) => {
		if (document.activeElement?.isContentEditable) event.preventDefault();
	};
	back.onclick = returnToStage;
	source.onclick = () => {
		showScreen = !showScreen;
		changed();
	};
	document.addEventListener('visibilitychange', () => {
		if (!document.hidden && attached && video.paused) video.play().catch(() => {});
	});
	function toggle(value) {
		const atEnd = chatArea.scrollHeight - chatArea.scrollTop - chatArea.clientHeight < 8;
		hidden = value;
		changed();
		if (atEnd) chatArea.scrollTop = chatArea.scrollHeight;
	}
	hide.onclick = () => toggle(true);
	show.onclick = () => toggle(false);
	return {
		render,
		get visible() {
			return !hidden && !dock.hidden;
		},
		reset() {
			hidden = showScreen = false;
			render(null, false);
		},
	};
}
