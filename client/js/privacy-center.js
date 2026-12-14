import { bindVerification } from './release-dialog.js';
import { getCurrentLanguage } from './util.i18n.js';
import { emergencyExit } from './chat-expiry.js';
import '../css/private-dialog.css';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const defaults = { mute: 'a', camera: 'v', share: 's', hand: 'h', chat: 'c', privacy: 'p' };
const key = 'nodecrypt.shortcuts.v1';
function valid(values) {
	return (
		Object.keys(defaults).every((name) => /^[a-z]$/.test(values && Reflect.get(values, name))) &&
		new Set(Object.keys(defaults).map((name) => Reflect.get(values, name))).size ===
			Object.keys(defaults).length
	);
}
function load() {
	try {
		const v = JSON.parse(localStorage.getItem(key));
		if (valid(v)) return v;
	} catch {
		/* Preferences may be disabled. */
	}
	return { ...defaults };
}
let keys = load();
export function shortcutFor(code) {
	const letter = code.replace(/^Key/, '').toLowerCase();
	return Object.keys(defaults).find((name) => Reflect.get(keys, name) === letter);
}
let current;
let dialog;
function showState() {
	if (!dialog?.open || !current) return;
	const live = current.phase === 'active';
	const route =
		current.mode === 'direct'
			? t('免费直连', 'Direct')
			: current.mode === 'relay'
				? t('隐私中继', 'Relay')
				: t('多人会议', 'Group');
	const on = (v) => (v ? t('使用中', 'On') : t('关闭', 'Off'));
	const local = current.participants.find((p) => p.local);
	const peerCount = current.protectedPeers || 0;
	const rows = [
		[
			t('聊天加密', 'Chat encryption'),
			peerCount
				? t('后量子加密 · ', 'Post-quantum · ') + peerCount + t(' 个连接', ' peers')
				: t('等待加密连接', 'Waiting for peers'),
		],
		[t('通话连接', 'Transport'), live ? route : t('未加入', 'Not joined')],
		[t('媒体保护', 'Media protection'), live ? 'AES-256-GCM · ML-KEM-768' : '—'],
		[
			t('向房友公开 IP', 'IP exposed to peers'),
			live ? (current.mode === 'direct' ? t('可能公开', 'Possible') : t('已隐藏', 'Hidden')) : '—',
		],
		[t('应用录制', 'Recording by app'), t('不录制', 'Never')],
		[
			t('麦克风', 'Microphone'),
			live
				? current.muted
					? current.mutedDetection && !current.listenOnly
						? t('静音 · 本地检测', 'Muted · Local meter')
						: t('静音', 'Muted')
					: on(current.inputLive)
				: '—',
		],
		[t('摄像头', 'Camera'), on(live && current.video)],
		[
			t('共享屏幕', 'Presentation'),
			current.screenPaused ? t('已暂停', 'Paused') : on(current.screen),
		],
		[
			t('共享声音', 'Shared audio'),
			on(
				local?.screenStream
					?.getAudioTracks()
					.some((track) => track.enabled && track.readyState === 'live')
			),
		],
		[t('遮罩', 'Redaction'), on(current.mask)],
		[t('本机语音识别', 'Local transcription'), on(current.captions)],
		[t('本地降噪', 'On-device denoising'), on(current.noise && !current.listenOnly)],
		[
			t('背景保护', 'Background protection'),
			!current.video ? '—' : current.hasBackground ? t('虚拟背景', 'Image') : on(current.blur),
		],
	];
	const table = dialog.querySelector('dl');
	table.replaceChildren();
	for (const [name, value] of rows) {
		const dt = document.createElement('dt'),
			dd = document.createElement('dd');
		dt.textContent = name;
		dd.textContent = value;
		if (name === rows[3][0] && live && current.mode === 'direct') dd.className = 'warning';
		table.append(dt, dd);
	}
	dialog.querySelector('.last-change').textContent = current.securityNotice?.message || '';
}
export function updatePrivacy(state) {
	if (dialog?.open && (current?.roomId !== state.roomId || !state.roomId)) dialog.close();
	current = state;
	showState();
}
export function showPrivacy() {
	if (dialog?.open) return;
	dialog = document.createElement('dialog');
	const view = dialog;
	view.className = 'private-dialog privacy-center';
	view.innerHTML = `<header><h2>${t('隐私与安全', 'Privacy & security')}</h2><button type="button" class="dismiss" aria-label="${t('关闭', 'Close')}">×</button></header>
		<button type="button" class="verify-release"></button>
		<dl></dl><p class="last-change" role="status"></p>
		<p>${t('可在成员列表核对身份验证码。通话状态不包含入会前设备测试。本应用无法阻止对方自行录制。', 'Compare verification codes in People. Call indicators exclude preflight checks. Participants may still record independently.')}</p>
		<details><summary>${t('自定义快捷键', 'Keyboard shortcuts')}</summary><form><div class="key-grid"></div>
		<p role="alert"></p><footer><button type="button" class="reset">${t('恢复默认', 'Reset')}</button><button class="primary">${t('保存', 'Save')}</button></footer></form></details>
		<button type="button" id="panic-exit">${t('紧急退出所有房间', 'Emergency exit all rooms')} · Alt + Shift + X</button>
		<p>${t('立即停止采集、断开连接并清空本页消息与草稿。', 'Immediately stop capture, disconnect and discard messages and drafts on this page.')}</p>`;
	document.body.append(view);
	bindVerification(view.querySelector('.verify-release'));
	const form = view.querySelector('form');
	const names = [
		t('麦克风', 'Mute'),
		t('摄像头', 'Camera'),
		t('屏幕共享', 'Share screen'),
		t('举手', 'Raise hand'),
		t('聊天', 'Chat'),
		t('隐私中心', 'Privacy'),
	];
	const controls = new Map();
	Object.keys(defaults).forEach((id, i) => {
		const label = document.createElement('label');
		label.textContent = names.at(i) + ' · Alt + ';
		const select = document.createElement('select');
		select.name = id;
		for (const ch of 'abcdefghijklmnopqrstuvwxyz') select.add(new Option(ch.toUpperCase(), ch));
		select.value = Reflect.get(keys, id);
		controls.set(id, select);
		label.append(select);
		form.querySelector('.key-grid').append(label);
	});
	view.querySelector('.reset').onclick = () => {
		for (const [name, select] of controls) select.value = Reflect.get(defaults, name);
	};
	form.onsubmit = (e) => {
		e.preventDefault();
		const next = Object.fromEntries(new FormData(form));
		if (!valid(next)) {
			view.querySelector('[role=alert]').textContent = t(
				'快捷键不能重复。',
				'Choose distinct keys.'
			);
			return;
		}
		keys = next;
		try {
			localStorage.setItem(key, JSON.stringify(keys));
		} catch {
			/* In-memory preferences still work. */
		}
		view.close();
	};
	view.querySelector('.dismiss').onclick = () => view.close();
	view.querySelector('#panic-exit').onclick = emergencyExit;
	view.onclose = () => {
		view.remove();
		if (dialog === view) dialog = null;
	};
	view.showModal();
	showState();
}
export function privacyHotkey(e) {
	if (e.repeat || !current?.roomId || !e.altKey || e.metaKey || e.ctrlKey) return;
	if (e.shiftKey && e.code === 'KeyX') {
		e.preventDefault();
		e.stopImmediatePropagation();
		emergencyExit();
		return;
	}
	if (
		!e.shiftKey &&
		!document.querySelector('dialog[open]') &&
		!e.target.closest?.('input,textarea,select,[contenteditable]') &&
		shortcutFor(e.code) === 'privacy'
	) {
		e.preventDefault();
		showPrivacy();
	}
}
