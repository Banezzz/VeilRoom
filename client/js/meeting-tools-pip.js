import { getCurrentLanguage } from './util.i18n.js';
import { label, setText } from './meeting-view-ui.js';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
function preferred(state) {
	const peers = state.participants;
	const screens = peers.filter((p) => p.screen);
	const source = screens.find((p) => p.id === state.collab?.selected) || screens[0];
	const pinned = peers.find((p) => p.id === state.pinned);
	const shown =
		source ||
		pinned ||
		peers.find((p) => p.video && p.speaking && !p.local) ||
		peers.find((p) => p.video && !p.local) ||
		peers.find((p) => p.speaking && !p.local) ||
		peers.find((p) => !p.local) ||
		peers[0];
	const media = source ? source.screenStream : shown?.video && shown.stream;
	return { shown, source, track: media ? media.getVideoTracks()[0] : undefined };
}

// PiP uses the currently subscribed tracks. Never move the original player,
// request capture, open a second transport, or create a second audio sink.
export function meetingPip(get, actions, notify) {
	let state, win, native, refs;
	const documentMode = !!window.documentPictureInPicture?.requestWindow;
	const error = () =>
		notify(
			t(
				'当前浏览器未能打开系统小窗，可收起会议继续聊天。',
				'Could not open picture-in-picture. Minimize the meeting to continue chatting.'
			)
		);
	function nativeTarget() {
		if (!state || state.phase !== 'active') return;
		const { track } = preferred(state);
		if (!track) return;
		return [...get('panel').querySelectorAll('video')].find(
			(el) => el.srcObject?.getVideoTracks()[0] === track && el.readyState >= 2
		);
	}
	function nativeSupport(el) {
		return !!(
			el &&
			((document.pictureInPictureEnabled && el.requestPictureInPicture) ||
				el.webkitSupportsPresentationMode?.('picture-in-picture'))
		);
	}
	function closeNative() {
		const el = native;
		if (!el) return;
		native = null;
		el.removeEventListener('leavepictureinpicture', leaveNative);
		el.removeEventListener('webkitpresentationmodechanged', leaveNative);
		if (document.pictureInPictureElement === el) document.exitPictureInPicture()?.catch(() => {});
		if (el.webkitPresentationMode === 'picture-in-picture') el.webkitSetPresentationMode('inline');
		el.disablePictureInPicture = true;
	}
	function leaveNative() {
		if (!native || native.webkitPresentationMode === 'picture-in-picture') return;
		closeNative();
		actions.pip(false);
	}
	function close() {
		const current = win;
		const active = !!current || !!native;
		win = null;
		if (refs) refs.video.srcObject = null;
		refs = null;
		current?.close();
		closeNative();
		if (active) actions.pip(false);
	}
	function refresh() {
		if (!win || win.closed || !refs) return;
		const { shown, source, track } = preferred(state);
		const title = shown?.local ? t('我', 'You') : shown?.name || '';
		setText(refs.name, title + (source ? t(' · 共享屏幕', ' · Presenting') : ''));
		setText(refs.initial, Array.from(title)[0] || '•');
		refs.video.hidden = !track;
		refs.initial.hidden = !!track;
		if (refs.video.srcObject?.getVideoTracks()[0] !== track) {
			refs.video.srcObject = track ? new MediaStream([track]) : null;
			if (track) refs.video.play().catch(() => {});
		}
		const cancelCamera = state.pendingStart === 'camera';
		const cancelMic = state.pendingStart === 'mic';
		const cancelScreen = state.pendingStart === 'screen';
		refs.camera.hidden = state.voiceOnly;
		refs.camera.disabled = !state.video && !cancelCamera && (state.busy || state.reconnecting);
		refs.mute.disabled =
			(state.busy && state.listenOnly && !cancelMic) || (state.reconnecting && state.muted);
		refs.share.hidden = !state.screen && !cancelScreen;
		setText(
			refs.mute,
			cancelMic
				? t('取消开麦', 'Cancel mic')
				: state.listenOnly
					? t('开麦', 'Allow mic')
					: state.muted
						? t('开麦', 'Unmute')
						: t('静音', 'Mute')
		);
		setText(
			refs.camera,
			cancelCamera
				? t('取消视频', 'Cancel camera')
				: state.video
					? t('关视频', 'Stop video')
					: t('开视频', 'Camera')
		);
		setText(refs.leave, t('挂断', 'Leave'));
		setText(refs.share, cancelScreen ? t('取消共享', 'Cancel share') : t('停止共享', 'Stop share'));
		setText(refs.back, t('返回', 'Return'));
		refs.mute.setAttribute('aria-pressed', String(state.muted));
		refs.camera.setAttribute('aria-pressed', String(state.video));
	}
	function build(popup) {
		const doc = popup.document;
		doc.title = 'VeilRoom';
		doc.documentElement.lang = document.documentElement.lang;
		for (const sheet of document.querySelectorAll('link[rel=stylesheet],style')) {
			const item = sheet.cloneNode(true);
			if (sheet.href) item.href = sheet.href;
			doc.head.append(item);
		}
		const body = doc.body;
		body.id = 'meeting-pip-window';
		body.innerHTML =
			'<main><video playsinline muted autoplay></video><strong></strong><bdi></bdi></main><footer></footer>';
		const video = body.querySelector('video');
		video.disableRemotePlayback = true;
		function control(handler) {
			const button = doc.createElement('button');
			button.type = 'button';
			button.onclick = handler;
			body.querySelector('footer').append(button);
			return button;
		}
		refs = {
			video,
			name: body.querySelector('bdi'),
			initial: body.querySelector('strong'),
			mute: control(() => actions.mute()),
			camera: control(() => actions.camera()),
			share: control(() => actions.share()),
			back: control(() => {
				window.focus();
				close();
			}),
			leave: control(() => actions.leave()),
		};
		popup.addEventListener(
			'pagehide',
			() => {
				if (popup === win) close();
			},
			{ once: true }
		);
		refresh();
	}

	async function open() {
		if (native || win) {
			close();
			return;
		}
		if (state?.phase !== 'active') return;
		const session = state.collab;
		try {
			if (documentMode) {
				const target = await window.documentPictureInPicture.requestWindow({
					width: 436,
					height: 316,
				});
				if (state?.collab !== session || state.phase !== 'active') {
					target.close();
					return;
				}
				win = target;
				build(target);
			} else {
				const el = nativeTarget();
				if (!nativeSupport(el)) return error();
				native = el;
				el.disablePictureInPicture = false;
				el.addEventListener('leavepictureinpicture', leaveNative);
				el.addEventListener('webkitpresentationmodechanged', leaveNative);
				if (document.pictureInPictureEnabled && el.requestPictureInPicture)
					await el.requestPictureInPicture();
				else el.webkitSetPresentationMode('picture-in-picture');
				if (native !== el || state?.collab !== session || state.phase !== 'active') {
					if (document.pictureInPictureElement === el) await document.exitPictureInPicture();
					return;
				}
			}
			actions.pip(true);
		} catch {
			close();
			error();
		}
	}
	window.addEventListener('pagehide', close);
	return {
		render(next) {
			const previous = state;
			state = next;
			if (next.phase !== 'active' || previous?.collab !== next.collab) close();
			if (native && (!native.srcObject || !native.isConnected)) close();
			refresh();
		},
		updateButton(button) {
			const active = !!win || !!native;
			button.disabled = !active && !documentMode && !nativeSupport(nativeTarget());
			const copy = active
				? t('关闭画中画', 'Close picture-in-picture')
				: t('系统画中画', 'Picture-in-picture');
			label(button, copy);
			setText(button, copy);
			button.setAttribute('aria-pressed', String(active));
		},
		open,
	};
}
