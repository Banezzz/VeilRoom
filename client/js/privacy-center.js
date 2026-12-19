import { isMemoryOnly, readPreference, writePreference } from './util.storage.js';
import { bindVerification, buildStatus } from './release-dialog.js';
import { getCurrentLanguage, t as translate } from './util.i18n.js';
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
		const v = JSON.parse(readPreference(key));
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
function verificationLabel() {
	const record = buildStatus();
	if (!record) return t('尚未核验', 'Not checked');
	if (record.state === 'checking') return t('核验中…', 'Checking…');
	if (record.state === 'mismatch') return t('不一致，请重新核验', 'Mismatch. Check again.');
	if (record.state !== 'match') return t('核验未完成', 'Check incomplete');
	const time = new Date(record.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	return (
		(record.latest === false
			? t('文件一致，非当前主线', 'Match, not current main')
			: t('文件一致', 'Files match')) +
		' · ' +
		time
	);
}
async function permissionReport(view) {
	const parent = view.querySelector('.device-permissions');
	for (const [name, label] of [
		['camera', t('摄像头', 'Camera')],
		['microphone', t('麦克风', 'Microphone')],
		['notifications', t('通知', 'Notifications')],
	]) {
		const row = document.createElement('p');
		parent.append(row);
		const render = (state) => {
			const status =
				state === 'granted'
					? t('已授予', 'Allowed')
					: state === 'denied'
						? t('已拒绝', 'Denied')
						: state === 'prompt'
							? t('使用时询问', 'Ask first')
							: t('浏览器未提供', 'Unavailable');
			row.textContent = label + ' · ' + status;
		};
		try {
			const permission = await navigator.permissions.query({ name });
			if (!view.open) return;
			render(permission.state);
			const refresh = () => render(permission.state);
			permission.addEventListener('change', refresh);
			view.addEventListener('close', () => permission.removeEventListener('change', refresh), {
				once: true,
			});
		} catch {
			render('unknown');
		}
	}
}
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
	const identity = current.identity?.() || { total: peerCount, matched: 0 };
	const verified = identity.total > 0 && identity.matched === identity.total;
	const header = dialog.querySelector('.trust-overview');
	header.dataset.active = String(peerCount > 0);
	const summary = peerCount
		? t('混合后量子连接', 'Hybrid post-quantum connections') + ' · ' + peerCount
		: t('等待对端完成密钥协商', 'Waiting for a peer handshake');
	if (header.textContent !== summary) header.textContent = summary;
	const rows = [
		[
			t('聊天加密', 'Chat encryption'),
			peerCount
				? t('后量子加密 · ', 'Post-quantum · ') +
					peerCount +
					t(' 个连接', peerCount === 1 ? ' peer' : ' peers')
				: t('等待加密连接', 'Waiting for peers'),
		],
		[
			t('身份核对', 'Identity checks'),
			identity.total
				? identity.matched +
					' / ' +
					identity.total +
					(verified ? t(' 已核对', ' matched') : t(' · 待核对', ' · pending'))
				: '—',
		],
		[t('前端版本', 'Client build'), verificationLabel()],
		[
			t('通话连接', 'Transport'),
			live
				? route +
					(current.standbyReady === 2
						? t(' · 两条备用线路已就绪', ' · Two standby routes ready')
						: current.standbyReady
							? t(' · 备用线路已就绪', ' · Standby ready')
							: '')
				: t('未加入', 'Not joined'),
		],
		[
			t('媒体保护', 'Media protection'),
			!live
				? '—'
				: current.participants.some((p) => !p.local && p.connected)
					? 'AES-256-GCM · ML-KEM-768'
					: t('等待媒体连接', 'Waiting for media'),
		],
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
	const devices = dialog.querySelector('.capture-status');
	devices.hidden = !live;
	const key = JSON.stringify(rows);
	if (table._rows === key) {
		dialog.querySelector('.last-change').textContent = current.securityNotice?.message || '';
		return;
	}
	table._rows = key;
	table.replaceChildren();
	devices.querySelector('dl').replaceChildren();
	for (const [index, [name, value]] of rows.entries()) {
		const dt = document.createElement('dt'),
			dd = document.createElement('dd');
		dt.textContent = name;
		dd.textContent = value;
		if (name === t('向房友公开 IP', 'IP exposed to peers') && live && current.mode === 'direct')
			dd.className = 'warning';
		if (name === t('前端版本', 'Client build') && buildStatus()?.state === 'mismatch')
			dd.className = 'warning';
		if (name === t('身份核对', 'Identity checks') && identity.total && !verified)
			dd.className = 'pending';
		(index < 7 ? table : devices.querySelector('dl')).append(dt, dd);
	}
	dialog.querySelector('.last-change').textContent = current.securityNotice?.message || '';
}
window.addEventListener('veilroom:build-check', showState);
window.addEventListener('veilroom:identity', showState);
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
		<div class="trust-overview"></div>
		<p class="storage-warning warning" role="status" ${isMemoryOnly() ? '' : 'hidden'}>${translate('storage.memory_only')}</p>
		<dl></dl><button type="button" class="verify-release"></button><p class="last-change" role="status"></p>
		<p>${t('可在成员列表核对身份验证码。通话状态不包含入会前设备测试。本应用无法阻止对方自行录制。', 'Compare verification codes in People. Call indicators exclude preflight checks. Participants may still record independently.')}</p>
		<details class="capture-status" open><summary>${t('当前采集与处理', 'Active capture and effects')}</summary><dl></dl></details>
		<details><summary>${t('设备权限', 'Device permissions')}</summary><div class="device-permissions"></div><p>${t('仅查询授权，未开启设备。', 'Permission checks do not activate devices.')}</p></details>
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
		writePreference(key, JSON.stringify(keys));
		view.close();
	};
	view.querySelector('.dismiss').onclick = () => view.close();
	view.querySelector('#panic-exit').onclick = emergencyExit;
	view.onclose = () => {
		view.remove();
		if (dialog === view) dialog = null;
	};
	view.showModal();
	permissionReport(view);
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
