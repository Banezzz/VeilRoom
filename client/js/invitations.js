import QR from 'qrcode';
import { sha256Hex } from '../../shared/relay-crypto.js';
import { getCurrentLanguage } from './util.i18n.js';
import '../css/private-dialog.css';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const encoder = new TextEncoder();
const encode = (bytes) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
const decode = (str) =>
	Uint8Array.from(atob(str.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
async function keyFor(secret, share) {
	const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
	return crypto.subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: encoder.encode(share),
			info: encoder.encode('NodeCrypt/invite/v2'),
		},
		material,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

export async function sealInvite({ room, password, kind, muted, needsPassword }, grant) {
	const channel = sha256Hex(room);
	const secret = crypto.getRandomValues(new Uint8Array(32));
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const prefix = [channel, grant?.i || 'room', kind].join('.');
	const plaintext = encoder.encode(
		JSON.stringify([room, password, !!muted, needsPassword ?? null])
	);
	try {
		const cipher = await crypto.subtle.encrypt(
			{ name: 'AES-GCM', iv, additionalData: encoder.encode(prefix) },
			await keyFor(secret, grant?.k || ''),
			plaintext
		);
		return [prefix, encode(secret), encode(iv), encode(new Uint8Array(cipher))].join('.');
	} finally {
		secret.fill(0);
		plaintext.fill(0);
	}
}
export async function openInvite(fragment, redeem) {
	const [channel, code, kind, raw, iv, cipher, ...extra] = fragment.split('.');
	if (
		extra.length ||
		!/^[a-f0-9]{64}$/.test(channel) ||
		!['chat', 'voice', 'video'].includes(kind) ||
		!(code === 'room' || /^[a-f0-9]{32}$/.test(code)) ||
		raw?.length !== 43 ||
		iv?.length !== 16 ||
		!cipher ||
		cipher.length > 2600
	)
		throw new Error('Invalid invitation');
	const share = code === 'room' ? '' : await redeem(channel, code);
	const secret = decode(raw);
	const plaintext = new Uint8Array(
		await crypto.subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: decode(iv),
				additionalData: encoder.encode([channel, code, kind].join('.')),
			},
			await keyFor(secret, share),
			decode(cipher)
		)
	);
	try {
		const [room, password, muted, needsPassword] = JSON.parse(new TextDecoder().decode(plaintext));
		if (
			typeof room !== 'string' ||
			!room.trim() ||
			room.length > 32 ||
			typeof password !== 'string' ||
			password.length > 64 ||
			sha256Hex(room) !== channel
		)
			throw new Error('Invalid invitation');
		return {
			room,
			password,
			kind,
			muted: muted === true,
			...(typeof needsPassword === 'boolean' ? { needsPassword } : {}),
		};
	} finally {
		secret.fill(0);
		plaintext.fill(0);
	}
}

function modal(html) {
	const el = document.createElement('dialog');
	el.className = 'private-dialog invite-sheet';
	el.innerHTML = html;
	document.body.append(el);
	el.addEventListener(
		'close',
		() => {
			el.replaceChildren();
			el.remove();
		},
		{ once: true }
	);
	el.showModal();
	return el;
}
const openInvites = new WeakMap();

export function refreshInvitation(room) {
	openInvites.get(room)?.();
}

export function showInvitations(rd) {
	const call = rd.call;
	const { isOwner, meeting } = call.state();
	const voice = meeting?.policy.voiceOnly;
	const meetingKind = voice ? 'voice' : 'video';
	const canLimit = isOwner && !!meeting;
	const el = modal(`
		<header><h2>${t('邀请成员', 'Invite people')}</h2><button type="button" class="dismiss" aria-label="${t('关闭', 'Close')}">×</button></header>
		<form>
			<label>${t('邀请用途', 'Destination')}
			<select name="kind">
				<option value="chat">${t('加密聊天', 'Private chat')}</option>
				${!canLimit || meeting.policy.chatOnly ? '' : `<option value="${meetingKind}" selected>${voice ? t('纯语音会议', 'Voice meeting') : t('音视频会议', 'Video meeting')}</option>`}
			</select></label>
			<label>${t('有效期', 'Expires')}
				<select name="ttl">${canLimit ? `<option value="600">${t('10 分钟', '10 minutes')}</option><option value="3600" selected>${t('1 小时', '1 hour')}</option>` : `<option value="0">${t('仅分享房间名', 'Room name only')}</option>`}</select>
			</label>
			<label><input type="checkbox" name="once"> ${t('仅可兑换一次', 'One use')}</label>
			<label><input type="checkbox" name="muted" checked> ${t('默认静音入会', 'Start muted')}</label>
			<label><input type="checkbox" name="include"> ${t('加密包含房间密码', 'Include the encrypted room password')}</label>
			<p>${canLimit ? t('新建时会替换上一个邀请。撤销无法收回已经获得的房间密码。仅向可信成员发送。', 'A new link replaces the previous one. Revoking cannot recall a password already received. Share privately.') : t('访客只能分享房间名，密码请通过可信渠道另行提供。', 'Guests can share the room name only. Share the password separately.')}</p>
			<footer><button type="button" id="revoke-invite">${t('撤销邀请', 'Revoke')}</button><button class="primary" id="create-invite">${t('生成邀请', 'Create link')}</button></footer>
		</form>
		<div class="invite-result" hidden><canvas></canvas><input readonly aria-label="${t('邀请链接', 'Invite link')}" id="invite-url">
		<button class="primary" id="copy-invite">${t('复制链接', 'Copy link')}</button></div>
		<p role="status"></p>`);
	const form = el.querySelector('form'),
		{ kind, include, once, muted, ttl } = form.elements;
	const output = el.querySelector('.invite-result'),
		status = el.querySelector('[role=status]');
	const link = el.querySelector('#invite-url'),
		revoke = el.querySelector('#revoke-invite'),
		submit = el.querySelector('#create-invite');
	let revision = 0;
	let deadline, timer;
	const clear = () => {
		revision++;
		clearTimeout(timer);
		deadline = null;
		output.hidden = true;
		link.value = '';
		el.querySelector('canvas').width = 0;
	};
	const update = () => {
		clear();
		status.textContent = '';
		once.parentElement.hidden = !canLimit;
		include.parentElement.hidden = !canLimit || !rd.password;
		muted.parentElement.hidden = kind.value === 'chat';
		revoke.hidden = !canLimit || !(call.state().meeting?.inviteUntil > Date.now());
	};
	// Redeeming a one-use link changes the authoritative meeting state even
	// while this dialog is open. Never leave its QR or copy action available.
	const refresh = () => {
		if (!el.open || !canLimit) return;
		const current = call.state().meeting?.inviteUntil || 0;
		revoke.hidden = current <= Date.now();
		if (deadline && (deadline !== current || deadline <= Date.now())) {
			clear();
			status.textContent = t(
				'此邀请已失效，请重新生成。',
				'This link is no longer valid. Create a new one.'
			);
		}
	};
	openInvites.set(rd, refresh);
	el.addEventListener(
		'close',
		() => {
			clearTimeout(timer);
			if (openInvites.get(rd) === refresh) openInvites.delete(rd);
		},
		{ once: true }
	);
	include.checked = canLimit && !!rd.password;
	form.onchange = update;
	update();
	el.querySelector('.dismiss').onclick = () => el.close();
	revoke.onclick = async () => {
		if (revoke.disabled) return;
		submit.disabled = revoke.disabled = true;
		try {
			await call.invite('revoke');
			if (!el.open) return;
			update();
			status.textContent = t('旧邀请已失效。', 'Link revoked.');
		} catch {
			if (el.open)
				status.textContent = t('无法撤销，请确认房主身份。', 'Host permission required.');
		} finally {
			submit.disabled = revoke.disabled = false;
		}
	};
	form.onsubmit = async (e) => {
		e.preventDefault();
		if (submit.disabled) return;
		clear();
		// Settings can change while awaiting a grant or encrypting the fragment.
		const requested = revision;
		submit.disabled = revoke.disabled = true;
		try {
			const payload = {
				room: rd.roomName,
				password: include.checked ? rd.password : '',
				needsPassword: Boolean(rd.password && !include.checked),
				kind: kind.value,
				muted: muted.checked,
			};
			const grant = canLimit
				? (await call.invite('invite', { ttl: Number(ttl.value), once: once.checked })).grant
				: null;
			if (!el.open || requested !== revision) return;
			if (canLimit && !grant) throw new Error('Invitation unavailable');
			const value = location.origin + '/#invite=' + (await sealInvite(payload, grant));
			if (!el.open || requested !== revision) return;
			if (grant?.e) {
				deadline = grant.e;
				refresh();
				if (!deadline) return;
				timer = setTimeout(refresh, Math.max(0, deadline - Date.now()));
			}
			link.value = value;
			output.hidden = false;
			revoke.hidden = !grant;
			status.textContent = t(
				'持有链接即可使用此邀请。请勿公开二维码。',
				'The link grants access. Keep the QR code private.'
			);
			if (el.open && link.value === value)
				await QR.toCanvas(el.querySelector('canvas'), value, {
					errorCorrectionLevel: 'M',
					margin: 4,
					scale: 5,
				});
		} catch {
			if (!el.open || requested !== revision) return;
			status.textContent = t(
				'邀请或二维码生成失败，请重试。',
				'Could not create the link or QR. Try again.'
			);
		} finally {
			submit.disabled = revoke.disabled = false;
			if (el.open && requested !== revision) {
				update();
				status.textContent = t(
					'选项已更改，请重新生成邀请。',
					'Settings changed. Create a new link.'
				);
			}
		}
	};
	el.querySelector('#copy-invite').onclick = async () => {
		refresh();
		if (output.hidden || !link.value) return;
		const requested = revision;
		try {
			await navigator.clipboard.writeText(link.value);
			if (!el.open || requested !== revision) return;
			status.textContent = t('邀请链接已复制。', 'Link copied.');
		} catch {
			if (!el.open || requested !== revision) return;
			link.select();
			status.textContent = t('请手动复制链接。', 'Copy the selected link.');
		}
	};
}

// Do not spend one-use invitations on link previews, crawlers or page reloads.
export function receiveInvitation(fragment, nickname = '') {
	history.replaceState({}, '', location.pathname);
	const kind = fragment.split('.')[2];
	const title =
		kind === 'voice'
			? t('加入语音会议', 'Join voice meeting')
			: kind === 'video'
				? t('加入音视频会议', 'Join video meeting')
				: t('加入聊天', 'Join chat');
	const el =
		modal(`<header><h2>${title}</h2><button type="button" class="dismiss">×</button></header>
		<p>${t('确认后兑换邀请。入会前仍可选择设备，摄像头和麦克风不会自动开启。', 'Confirm to redeem. Choose devices before joining. No capture starts automatically.')}</p>
		<form><label>${t('昵称', 'Name')}<input name="nickname" required maxlength="32" autocomplete="off"></label>
		<button class="primary">${title}</button></form><p role="status"></p>`);
	const form = el.querySelector('form');
	form.elements.nickname.value = nickname;
	const submit = form.querySelector('button');
	let invite, secretInput, cancelPending;
	const cancelJoin = () => {
		cancelPending?.();
		cancelPending = null;
	};
	el.querySelector('.dismiss').onclick = () => {
		cancelJoin();
		el.close();
	};
	el.addEventListener('cancel', cancelJoin);
	el.addEventListener(
		'close',
		() => {
			cancelJoin();
			invite = null;
			fragment = '';
			if (secretInput) secretInput.value = '';
		},
		{ once: true }
	);
	form.onsubmit = async (e) => {
		e.preventDefault();
		const name = form.elements.nickname.value.trim();
		if (!name || /\s|[<>"'&]/.test(name)) {
			el.querySelector('[role=status]').textContent = t(
				'请选择不含空格和特殊字符的昵称。',
				'Use a name without spaces or special characters.'
			);
			return;
		}
		if (submit.disabled) return;
		submit.disabled = true;
		try {
			if (!invite) {
				const info = await openInvite(fragment, (channel, code) =>
					window.NodeCrypt.redeem(window.config, channel, code)
				);
				if (!el.open) return;
				invite = info;
				fragment = '';
			}
			// Only the authenticated payload can say whether a password was omitted.
			// Older links do not distinguish a passwordless room from a name-only invite.
			if (!invite.password && invite.needsPassword !== false && !secretInput) {
				const label = document.createElement('label');
				label.textContent = invite.needsPassword
					? t('房间密码', 'Room password')
					: t('房间密码（无密码可留空）', 'Room password (leave blank if none)');
				secretInput = document.createElement('input');
				Object.assign(secretInput, {
					type: 'password',
					name: 'password',
					autocomplete: 'off',
					maxLength: 64,
					required: invite.needsPassword === true,
				});
				label.append(secretInput);
				form.insertBefore(label, submit);
				el.querySelector('[role=status]').textContent = t(
					'此邀请未附带密码。',
					'This invitation does not include a password.'
				);
				submit.disabled = false;
				secretInput.focus();
				return;
			}
			const password = invite.password || secretInput?.value.trim() || '';
			if (invite.needsPassword && !password) {
				submit.disabled = false;
				secretInput.focus();
				return;
			}
			// Keep the redeemed invitation in this dialog only. Retrying a failed
			// room connection must not spend the invitation a second time.
			cancelJoin();
			const status = el.querySelector('[role=status]');
			status.textContent = t('正在连接房间…', 'Connecting to room…');
			const joined = (success) => {
				if (!el.open) return;
				if (success) {
					cancelPending = null;
					el.close();
					return;
				}
				status.textContent = t(
					'房间连接中断，可重试，无需再次兑换邀请。',
					'Room connection interrupted. Retry without redeeming again.'
				);
				submit.disabled = false;
			};
			cancelPending = window.joinRoom(name, invite.room, password, null, joined, undefined, {
				kind: invite.kind,
				muted: invite.muted,
			});
		} catch {
			if (!el.open) return;
			el.querySelector('[role=status]').textContent = t(
				'邀请不可用，可能已到期、被撤销或已兑换。请联系房主。',
				'Invitation expired, revoked or used. Ask the host for a new link.'
			);
			form.querySelector('button').disabled = false;
		}
	};
}
