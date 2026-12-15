import { getCurrentLanguage, setLanguage } from './util.i18n.js';
import { toggleColorMode, resetColorModeToSystem } from './util.colorMode.js';
import { receiveInvitation } from './invitations.js';
import { roomPolicy, selectScenario } from './meeting-policy.js';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const paths = {
	shield: 'M12 2 3.5 5.5V11c0 5 3.7 9 8.5 11 4.8-2 8.5-6 8.5-11V5.5Z M8 12l3 3 5-6',
	person: 'M15 21H3v-2a6 6 0 0 1 12 0ZM13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 9l5 5m0-5-5 5',
	clock: 'M3 8a9 9 0 1 1 0 8M3 4v5h5M12 7v5l3 2',
	code: 'm7 7-5 5 5 5m10-10 5 5-5 5M14 4l-4 16',
	globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18',
	help: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 9a3 3 0 1 1 4 3c-1 .4-1 1-1 2m0 2.7v.1',
	moon: 'M20.5 14A9 9 0 0 1 10 3.5 9 9 0 1 0 20.5 14Z',
	sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
	plus: 'M5 12h14M12 5v14',
	enter: 'M14 3h5a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5M3 12h13m-5-5 5 5-5 5',
	chat: 'M4 20V7q0-3 3-3h10q3 0 3 3v8q0 3-3 3H8Zm4-11h8m-8 4h5',
	call: 'M5 5h9q2 0 2 2v10q0 2-2 2H5q-2 0-2-2V7q0-2 2-2Zm11 5 6-3v10l-6-3',
	group: 'M15 21H3v-2a6 6 0 0 1 12 0ZM13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 4q6 3 0 6m1 4q4 1 4 6',
	voice: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0ZM5 10v2a7 7 0 0 0 14 0v-2M12 19v3',
	dice: 'M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM8 8h.2M16 8h.2M12 12h.2M8 16h.2M16 16h.2',
	tune: 'M3 7h4m5 0h9m-18 10h10m5 0h3M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
	arrow: 'M4 12h16m-6-6 6 6-6 6',
	link: 'M10 14l4-4M8 10l-3 3a4.2 4.2 0 0 0 6 6l3-3M10 8l3-3a4.2 4.2 0 0 1 6 6l-3 3',
};
function icon(name) {
	const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	el.setAttribute('viewBox', '0 0 24 24');
	el.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(el.namespaceURI, 'path');
	path.setAttribute('d', Reflect.get(paths, name));
	el.append(path);
	el.classList.add('door-icon');
	return el;
}
function decorate() {
	const theme = document.getElementById('door-theme');
	if (!theme) return;
	theme.dataset.icon = document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon';
	for (const node of document.querySelectorAll('.door-shell [data-zh]')) {
		const label = t(node.dataset.zh, node.dataset.en);
		node.textContent = label;
		if (node.dataset.icon) node.prepend(icon(node.dataset.icon));
		if (node === theme || node.id === 'help-btn') {
			node.title = label;
			node.setAttribute('aria-label', label);
		}
	}
}
function drawVeil() {
	const art = document.querySelector('.veil-art');
	if (!art) return;
	const lines = [];
	// Interpolate two families of cubic curves to draw the woven veil.
	for (let i = 0; i < 90; i++) {
		const f = i / 89;
		lines.push(
			'<path d="M-20 ' +
				Math.round(72 + 222 * f) +
				' C 210 ' +
				Math.round(36 + 300 * f) +
				' 255 ' +
				Math.round(428 - 248 * f) +
				' 531 ' +
				Math.round(174 + 135 * f) +
				' S 965 ' +
				Math.round(145 + 339 * f) +
				' 1470 ' +
				Math.round(140 - 100 * f) +
				'"/>'
		);
	}
	for (let i = 0; i < 58; i++) {
		const f = i / 57;
		lines.push(
			'<path opacity="0.48" d="M-20 ' +
				Math.round(210 + 87 * f) +
				' C 150 ' +
				Math.round(280 - 130 * f) +
				' 360 ' +
				Math.round(26 + 347 * f) +
				' 649 ' +
				Math.round(245 + 136 * f) +
				' S 1130 ' +
				Math.round(140 - 86 * f) +
				' 1460 ' +
				Math.round(310 - 148 * f) +
				'"/>'
		);
	}
	art.innerHTML =
		'<svg viewBox="0 0 1440 400" preserveAspectRatio="none"><defs><linearGradient id="thread"><stop stop-color="#ff6022"/><stop offset=".29" stop-color="#ff8240"/><stop offset=".57" stop-color="#ffa374"/><stop offset="1" stop-color="#ff6724"/></linearGradient></defs><g fill="none" stroke="url(#thread)" stroke-width=".85">' +
		lines.join('') +
		'</g></svg>';
}
const choices = [
	['chat', '文字聊天', 'Chat'],
	['call', '私密通话', 'Call'],
	['group', '多人会议', 'Meeting'],
	['voice', '语音会议', 'Voice'],
];
function randomName() {
	const n = crypto.getRandomValues(new Uint16Array(2));
	return (
		[t('松鼠', 'Squirrel'), t('云雀', 'Lark'), t('海獭', 'Otter'), t('飞鱼', 'Fin')].at(n[0] % 4) +
		((n[1] % 900) + 100)
	);
}
function setMode(form, mode) {
	form.dataset.mode = mode;
	document
		.querySelectorAll('.door-switch button')
		.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tab === mode)));
	const enter = form.querySelector('.login-btn');
	enter.textContent = mode === 'join' ? t('加入房间', 'Join room') : t('创建房间', 'Create room');
	enter.dataset.action = enter.textContent;
	enter.append(icon('arrow'));
	const invitation = form.querySelector('.invite-paste');
	if (invitation) invitation.value = '';
	form.querySelector('.invite-problem').textContent = '';
	form.querySelector('#roomName').required = mode === 'join';
	form.querySelector('#roomName').placeholder =
		mode === 'join'
			? t('填写收到的房间名', 'Enter the room name')
			: t('留空自动生成', 'Leave blank to generate');
	form.querySelector('#password').placeholder =
		mode === 'join'
			? t('按邀请填写', 'If required')
			: t('留空自动生成强密码', 'Leave blank for a strong password');
}
export function installEntryForm(form) {
	if (!form?.closest('.door-card')) return;
	const name = form.querySelector('#userName'),
		room = form.querySelector('#roomName');
	const btn = (label, key, fn) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.setAttribute('aria-label', label);
		b.title = label;
		b.className = 'field-action';
		b.append(icon(key));
		b.onclick = fn;
		return b;
	};
	name.required = false;
	name.nextElementSibling.textContent = t('你的昵称', 'Your nickname');
	name.autocomplete = 'off';
	name.placeholder = t('留空使用随机昵称', 'Random if empty');
	name.parentElement.append(
		btn(t('生成昵称', 'Generate nickname'), 'dice', () => {
			name.value = randomName();
		})
	);
	const random = form.querySelector('#randomNodeBtn');
	random.textContent = t('随机生成', 'Generate');
	random.title = t('随机生成房间名和密码', 'Generate room name and password');
	random.prepend(icon('dice'));
	room.parentElement.append(random);
	const scenes = document.createElement('div');
	scenes.className = 'door-scenes';
	scenes.setAttribute('role', 'group');
	scenes.setAttribute('aria-label', t('房间用途', 'Room type'));
	for (const [key, zh, en] of choices) {
		const b = btn(t(zh, en), key, () => {
			selectScenario(form, key);
			update();
		});
		b.className = 'scene';
		b.append(t(zh, en));
		b.dataset.scene = key;
		scenes.append(b);
	}
	const policy = form.querySelector('.room-policy-open');
	function update() {
		const p = roomPolicy(form);
		const scene = p?.chatOnly
			? 'chat'
			: p?.voiceOnly
				? 'voice'
				: form.dataset.scenario === 'group'
					? 'group'
					: 'call';
		for (const b of scenes.children)
			b.setAttribute('aria-pressed', String(b.dataset.scene === scene));
		const label = t('高级设置', 'Room settings');
		policy.replaceChildren(icon('tune'), label);
		const mode = p?.chatOnly
			? t('纯文字', 'Chat only')
			: {
					auto: t('自动连接', 'Auto'),
					direct: t('免费直连', 'Direct'),
					relay: t('隐私中继', 'Relay'),
					sfu: t('多人转发', 'SFU'),
				}[p?.connection || 'auto'];
		const small = document.createElement('span');
		small.textContent =
			mode + (p?.muted && !p?.chatOnly ? t(' · 入会静音', ' · Start muted') : '') + '  ›';
		policy.append(small);
	}
	form.prepend(scenes);
	form.onpolicychange = update;
	update();
	const link = document.createElement('div');
	link.className = 'door-invite';
	const input = document.createElement('input');
	input.type = 'password';
	input.autocomplete = 'off';
	input.maxLength = 3200;
	input.className = 'invite-paste';
	input.placeholder = t('粘贴邀请链接', 'Paste invitation link');
	input.setAttribute('aria-label', input.placeholder);
	const problem = document.createElement('small');
	problem.className = 'invite-problem';
	problem.setAttribute('role', 'alert');
	const open = () => {
		if (!input.value.trim()) return false;
		try {
			const url = new URL(input.value.trim());
			const value = new URLSearchParams(url.hash.slice(1)).get('invite');
			if (
				url.origin !== location.origin ||
				url.pathname !== '/' ||
				!value ||
				value.split('.').length !== 6
			)
				throw Error();
			input.value = '';
			problem.textContent = '';
			receiveInvitation(value, name.value.trim());
		} catch {
			problem.textContent = t(
				'请使用本站的完整邀请链接。',
				'Use a complete invitation link from this site.'
			);
		}
		return true;
	};
	const go = btn(t('打开邀请', 'Open invitation'), 'arrow', () => {
		if (!open()) input.focus();
	});
	input.oninput = () => {
		problem.textContent = '';
		room.required = !input.value.trim();
	};
	link.append(icon('link'), input, go);
	const divider = document.createElement('div');
	divider.className = 'door-divider';
	divider.textContent = t('或填写房间信息', 'Or enter room details');
	form.prepend(link, problem, divider);
	form.onOpenInvitation = open;
	setMode(form, form.dataset.mode || 'create');
}
export function prepareEntry(form) {
	if (!form?.closest('.door-card')) return true;
	if (form.dataset.mode === 'join' && form.onOpenInvitation?.()) return false;
	const name = form.querySelector('#userName');
	if (!name.value.trim()) name.value = randomName();
	return true;
}
export function setupEntry() {
	drawVeil();
	decorate();
	const form = document.getElementById('login-form');
	document.querySelectorAll('.door-switch button').forEach(
		(b) =>
			(b.onclick = () => {
				if (form.dataset.mode === b.dataset.tab) return;
				for (const input of form.querySelectorAll('#roomName,#password')) {
					input.readOnly = false;
					input.value = '';
					input.style.cssText = '';
				}
				const toggle = form.querySelector('#togglePasswordBtn');
				toggle.style.display = '';
				if (form.querySelector('#password').type === 'text') toggle.click();
				setMode(form, b.dataset.tab);
			})
	);
	document.getElementById('door-lang').onclick = () => {
		const lang = t('en', 'zh');
		setLanguage(lang);
		try {
			const prefs = JSON.parse(localStorage.getItem('settings') || '{}');
			prefs.language = lang;
			localStorage.setItem('settings', JSON.stringify(prefs));
		} catch {
			/* Session only. */
		}
	};
	document.getElementById('door-theme').onclick = (e) =>
		e.shiftKey ? resetColorModeToSystem() : toggleColorMode();
	window.addEventListener('languageChange', decorate);
	window.addEventListener('colorModeChange', decorate);
}
export function useJoinMode(form) {
	if (form?.closest('.door-card')) setMode(form, 'join');
}
