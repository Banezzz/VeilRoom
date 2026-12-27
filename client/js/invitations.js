import QR from 'qrcode';
import { ensureNickname, isRandomNickname, randomNickname, setNickname } from './nickname.js';
import {
	collectInvite,
	publishInvite,
	refreshSharing,
	shortKind,
	stopSharing,
} from './online-invite.js';
import { inviteKind, openInvite, sealInvite } from './invite-codec.js';
export { openInvite, sealInvite };
import { getCurrentLanguage } from './util.i18n.js';
import '../css/private-dialog.css';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const DICE_ICON =
	'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM8 8h.2M16 8h.2M12 12h.2M8 16h.2M16 16h.2"/></svg>';
const EYE_ICON =
	'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON =
	'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61M2 2l20 20"/></svg>';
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
	refreshSharing(room);
	openInvites.get(room)?.();
}

// Keep the temporary sender independent of the dialog's lifetime.
function publisherClosed(room, token) {
	openInvites.get(room)?.(token);
}

export function showInvitations(rd) {
	const call = rd.call;
	const { isOwner, meeting } = call.state();
	const canLimit = isOwner && !!meeting;
	const copyLabel = t('复制链接', 'Copy link');
	const el = modal(`
		<header><h2>${t('邀请成员', 'Invite people')}</h2><button type="button" class="dismiss" aria-label="${t('关闭', 'Close')}">×</button></header>
		<form>
			<label>${t('有效期', 'Expires')}
				<select name="ttl">${canLimit ? `<option value="600">${t('10 分钟', '10 minutes')}</option><option value="3600" selected>${t('1 小时', '1 hour')}</option>` : `<option value="0">${t('仅分享房间名', 'Room name only')}</option>`}</select>
			</label>
			<label><input type="checkbox" name="once"> ${t('仅可兑换一次', 'One use')}</label>
			<label><input type="checkbox" name="include"> ${t('加密包含房间密码', 'Include the encrypted room password')}</label>
			<p>${canLimit ? t('新建时会替换上一个邀请。撤销无法收回已经获得的房间密码。仅向可信成员发送。', 'A new link replaces the previous one. Revoking cannot recall a password already received. Share privately.') : t('访客只能分享房间名，密码请通过可信渠道另行提供。', 'Guests can share the room name only. Share the password separately.')}</p>
			<footer><button type="button" id="revoke-invite">${t('撤销邀请', 'Revoke')}</button><button class="primary" id="create-invite">${t('生成邀请', 'Create link')}</button></footer>
		</form>
		<button type="button" id="invite-reveal" hidden>${t('重新显示邀请链接和二维码', 'Reveal link and QR code')}</button>
		<div class="invite-result" hidden>
			<label>${t('链接格式', 'Link format')}
				<select id="invite-format">
					<option value="short">${t('短链接 · 需留在房间', 'Short link · Stay in the room')}</option>
					<option value="full">${t('完整链接', 'Full link')}</option>
				</select>
			</label>
			<p id="invite-availability"></p>
			<p id="invite-sharing" role="status" hidden>${t('屏幕共享期间仅可复制，已隐藏网址和二维码。请勿粘贴到共享画面中。', 'Copy only while presenting. The URL and QR code are hidden. Paste outside the shared screen.')}</p>
			<canvas></canvas><input readonly aria-label="${t('邀请链接', 'Invite link')}" id="invite-url">
		<button type="button" class="primary" id="copy-invite">${copyLabel}</button></div>
		<p id="invite-status" role="status" aria-live="polite"></p>`);
	const form = el.querySelector('form'),
		{ include, once, ttl } = form.elements;
	const output = el.querySelector('.invite-result'),
		status = el.querySelector('#invite-status');
	const link = el.querySelector('#invite-url'),
		copyBtn = el.querySelector('#copy-invite'),
		revoke = el.querySelector('#revoke-invite'),
		submit = el.querySelector('#create-invite');
	const format = el.querySelector('#invite-format');
	const availability = el.querySelector('#invite-availability');
	let full = '',
		short = '',
		publishing = false,
		copyFeedbackTimer = null;
	const resetCopyFeedback = () => {
		clearTimeout(copyFeedbackTimer);
		copyFeedbackTimer = null;
		copyBtn.textContent = copyLabel;
		copyBtn.classList.remove('copied');
		status.classList.remove('success');
	};
	const setStatus = (message, success = false) => {
		status.textContent = message;
		status.classList.toggle('success', success);
	};
	const showCopyFeedback = () => {
		clearTimeout(copyFeedbackTimer);
		copyBtn.textContent = t('✓ 已复制链接', '✓ Link copied');
		copyBtn.classList.add('copied');
		setStatus(t('邀请链接已复制。', 'Link copied.'), true);
		copyFeedbackTimer = setTimeout(() => {
			copyFeedbackTimer = null;
			copyBtn.textContent = copyLabel;
			copyBtn.classList.remove('copied');
		}, 2000);
	};
	const reveal = el.querySelector('#invite-reveal');
	const canvas = el.querySelector('canvas');
	// A body-level overlay cannot cover a modal in the browser's top layer.
	// Clear the actual pixels and URL, even when no private messages exist.
	const conceal = () => {
		if (!el.open || !full) return;
		resetCopyFeedback();
		output.hidden = true;
		link.value = '';
		canvas.width = 0;
		reveal.hidden = false;
		setStatus(t('已隐藏邀请内容。', 'Invitation hidden.'));
	};
	const onVisibility = () => {
		if (document.hidden) conceal();
	};
	document.addEventListener('visibilitychange', onVisibility);
	window.addEventListener('pagehide', conceal);
	window.addEventListener('beforeprint', conceal);
	const sharing = el.querySelector('#invite-sharing');
	const presenting = () => {
		const state = call.state();
		return state.screen || state.pendingStart === 'screen';
	};
	const selectedUrl = () =>
		location.origin + (short && format.value === 'short' ? '/#i=' + short : '/#invite=' + full);
	const displayLink = () => {
		if (document.hidden || !reveal.hidden) return conceal();
		resetCopyFeedback();
		const compact = !!short && format.value === 'short';
		const value = selectedUrl();
		const copyOnly = !!presenting();
		sharing.hidden = !copyOnly;
		link.hidden = canvas.hidden = copyOnly;
		link.value = copyOnly ? '' : value;
		output.hidden = false;
		availability.textContent = compact
			? t(
					'可关闭弹窗，请保持本页在线。刷新、离房或断线后短链接失效。',
					'You can close this dialog. Keep this tab online. Reloading, leaving or disconnecting ends the short link.'
				)
			: t(
					'完整链接可独立传递邀请，原有有效期和兑换限制不变。',
					'The full link carries the invitation. Existing time and redemption limits still apply.'
				);
		if (compact && !canLimit)
			availability.textContent += t(' 最长有效 1 小时。', ' Valid for up to one hour.');
		setStatus(
			t(
				'持有链接即可使用此邀请。请勿公开二维码。',
				'The link grants access. Keep the QR code private.'
			)
		);
		canvas.width = 0;
		if (copyOnly) return;
		QR.toCanvas(canvas, value, { errorCorrectionLevel: 'M', margin: 4, scale: 5 }).catch(() => {
			if (el.open && link.value === value)
				setStatus(
					t(
						'二维码不可用，请复制链接。',
						'QR unavailable. Copy the link instead.'
					)
				);
		});
	};
	format.onchange = () => {
		if (full && !output.hidden) displayLink();
	};
	let revision = 0;
	let deadline, timer;
	const clear = () => {
		revision++;
		resetCopyFeedback();
		if (publishing) stopSharing(rd);
		full = short = '';
		clearTimeout(timer);
		deadline = null;
		output.hidden = true;
		link.value = '';
		canvas.width = 0;
		reveal.hidden = true;
	};
	const update = () => {
		clear();
		setStatus('');
		ttl.parentElement.hidden = !canLimit;
		once.parentElement.hidden = !canLimit;
		include.parentElement.hidden = !canLimit || !rd.password;
		revoke.hidden = !canLimit || !(call.state().meeting?.inviteUntil > Date.now());
	};
	// Redeeming a one-use link changes the authoritative meeting state even
	// while this dialog is open. Never leave its QR or copy action available.
	const refresh = (stopped) => {
		if (!el.open) return;
		const current = call.state().meeting?.inviteUntil || 0;
		revoke.hidden = !canLimit || current <= Date.now();
		if (deadline && (deadline !== current || deadline <= Date.now())) {
			clear();
			setStatus(
				t(
					'此邀请已失效，请重新生成。',
					'This link is no longer valid. Create a new one.'
				)
			);
			return;
		}
		if (full && !output.hidden && presenting() && !link.hidden) displayLink();
		if (full && !output.hidden && !presenting() && link.hidden) conceal();
		if (stopped && stopped === short && full) {
			short = '';
			format.value = 'full';
			format.disabled = true;
			if (!reveal.hidden) return;
			displayLink();
			setStatus(
				t(
					'短链接已离线，当前为完整链接。',
					'Short link offline. Showing the full link.'
				)
			);
		}
	};
	reveal.onclick = () => {
		refresh();
		if (!full || document.hidden || !el.open) return;
		reveal.hidden = true;
		displayLink();
		format.focus();
		output.scrollIntoView?.({ block: 'nearest' });
	};
	openInvites.set(rd, refresh);
	el.addEventListener(
		'close',
		() => {
			clearTimeout(timer);
			clearTimeout(copyFeedbackTimer);
			if (publishing) stopSharing(rd);
			full = short = '';
			link.value = '';
			canvas.width = 0;
			document.removeEventListener('visibilitychange', onVisibility);
			window.removeEventListener('pagehide', conceal);
			window.removeEventListener('beforeprint', conceal);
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
			stopSharing(rd);
			if (!el.open) return;
			update();
			setStatus(t('旧邀请已失效。', 'Link revoked.'));
		} catch {
			if (el.open)
				setStatus(t('无法撤销，请确认房主身份。', 'Host permission required.'));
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
				kind: 'chat',
				muted: false,
			};
			const grant = canLimit
				? (await call.invite('invite', { ttl: Number(ttl.value), once: once.checked })).grant
				: null;
			if (!el.open || requested !== revision) return;
			if (canLimit && !grant) throw new Error('Invitation unavailable');
			const sealed = await sealInvite(payload, grant);
			if (!el.open || requested !== revision) return;
			if (grant?.e) {
				deadline = grant.e;
				refresh();
				if (!deadline) return;
				timer = setTimeout(refresh, Math.max(0, deadline - Date.now()));
			}
			stopSharing(rd);
			if (rd.chat && window.config?.wsAddress) {
				publishing = true;
				setStatus(t('正在准备加密短链接…', 'Preparing encrypted short link…'));
				try {
					short = await publishInvite(rd, sealed, deadline, publisherClosed);
				} catch {
					short = '';
				} finally {
					publishing = false;
				}
			}
			if (!el.open || requested !== revision) return;
			refresh();
			if (requested !== revision) return;
			full = sealed;
			format.value = short ? 'short' : 'full';
			format.disabled = !short;
			revoke.hidden = !grant;
			displayLink();
			output.scrollIntoView?.({ block: 'nearest' });
			if (!short)
				setStatus(
					t(
						'短链接不可用，已生成完整链接。',
						'Short link unavailable. Full link ready.'
					)
				);
		} catch {
			if (!el.open || requested !== revision) return;
			setStatus(
				t(
					'邀请或二维码生成失败，请重试。',
					'Could not create the link or QR. Try again.'
				)
			);
		} finally {
			submit.disabled = revoke.disabled = false;
			if (el.open && requested !== revision) {
				update();
				setStatus(
					t(
						'选项已更改，请重新生成邀请。',
						'Settings changed. Create a new link.'
					)
				);
			}
		}
	};
	copyBtn.onclick = async () => {
		refresh();
		if (output.hidden || !full) return;
		const requested = revision;
		const value = selectedUrl();
		const current = () =>
			el.open && requested === revision && !output.hidden && selectedUrl() === value;
		let copied = false;
		try {
			// Rich-text destinations can show a short, recognizable invitation.
			// Keep the complete URL for plain-text apps and the join form.
			if (navigator.clipboard?.write && window.ClipboardItem) {
				const anchor = document.createElement('a');
				anchor.href = value;
				anchor.textContent =
					'VeilRoom · ' + t('房间邀请', 'Room invitation') + ' · ' + location.host;
				try {
					await navigator.clipboard.write([
						new ClipboardItem({
							'text/html': new Blob([anchor.outerHTML], { type: 'text/html' }),
							'text/plain': new Blob([value], { type: 'text/plain' }),
						}),
					]);
					copied = true;
				} catch {
					if (!current()) return;
					await navigator.clipboard.writeText(value);
					copied = true;
				}
			} else if (navigator.clipboard?.writeText) {
				await navigator.clipboard.writeText(value);
				copied = true;
			}
		} catch {
			copied = false;
		}
		if (!current()) return;
		if (copied) {
			showCopyFeedback();
			return;
		}
		if (link.hidden || presenting()) {
			setStatus(
				t(
					'无法复制。请先停止共享再查看邀请。',
					'Could not copy. Stop presenting to view the invitation.'
				)
			);
			return;
		}
		link.focus();
		link.select();
		try {
			if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
				showCopyFeedback();
				return;
			}
		} catch {
			// Fall back to manual selection when execCommand is unavailable.
		}
		setStatus(t('请手动复制链接。', 'Copy the selected link.'));
	};
}

// Do not spend one-use invitations on link previews, crawlers or page reloads.
export function receiveInvitation(fragment, nickname = '', short = false, generated = false) {
	history.replaceState({}, '', location.pathname);
	const kind = short ? shortKind(fragment) : inviteKind(fragment);
	if (!kind) {
		const error =
			modal(`<header><h2>${t('邀请链接不完整或格式错误', 'Invalid invitation link')}</h2></header>
			<p role="alert">${t('请让邀请人重新复制整条链接，或重新扫描二维码。', 'Ask the sender to copy the entire link again, or scan the QR code again.')}</p>
			<button class="primary" type="button">${t('关闭', 'Close')}</button>`);
		error.querySelector('button').onclick = () => error.close();
		return;
	}
	const title =
		kind === 'voice'
			? t('加入语音会议', 'Join voice meeting')
			: kind === 'video'
				? t('加入音视频会议', 'Join video meeting')
				: t('加入房间', 'Join room');
	const randomLabel = t('生成昵称', 'Generate nickname');
	const el =
		modal(`<header><h2>${title}</h2><button type="button" class="dismiss" aria-label="${t('关闭', 'Close')}">×</button></header>
		<p>${t('确认后兑换邀请。入会前仍可选择设备，摄像头和麦克风不会自动开启。', 'Confirm to redeem. Choose devices before joining. No capture starts automatically.')}</p>
		<form><label>${t('昵称', 'Name')}<div class="invite-input-wrap"><input name="nickname" placeholder="${t('留空使用随机昵称', 'Random if empty')}" maxlength="32" autocomplete="off"><button type="button" class="invite-field-btn" id="invite-random-nickname" aria-label="${randomLabel}" title="${randomLabel}">${DICE_ICON}</button></div></label>
		<button type="submit" class="primary">${title}</button></form><p role="status" aria-live="polite"></p>`);
	const form = el.querySelector('form');
	const nicknameInput = form.elements.nickname;
	const randomBtn = form.querySelector('#invite-random-nickname');
	const status = el.querySelector('[role=status]');
	setNickname(nicknameInput, nickname, generated);
	const submit = form.querySelector('button[type="submit"]');
	let invite, secretInput, cancelPending;
	const closing = new AbortController();
	const cancelJoin = () => {
		cancelPending?.();
		cancelPending = null;
	};
	const handlePendingEdit = () => {
		if (!cancelPending) return;
		cancelJoin();
		submit.disabled = false;
		status.textContent = t(
			'信息已变更，请重新确认加入。无需再次兑换。',
			'Details changed. Confirm again without redeeming a second time.'
		);
	};
	const setNicknameLocked = (locked) => {
		nicknameInput.readOnly = locked;
		if (randomBtn) randomBtn.disabled = locked;
	};
	if (randomBtn) {
		randomBtn.onclick = () => {
			if (nicknameInput.readOnly) return;
			handlePendingEdit();
			setNickname(nicknameInput, randomNickname(), true);
		};
	}
	form.addEventListener('input', handlePendingEdit);
	el.querySelector('.dismiss').onclick = () => {
		cancelJoin();
		closing.abort();
		el.close();
	};
	el.addEventListener('cancel', () => {
		closing.abort();
		cancelJoin();
	});
	el.addEventListener(
		'close',
		() => {
			closing.abort();
			cancelJoin();
			invite = null;
			fragment = '';
			if (secretInput) secretInput.value = '';
		},
		{ once: true }
	);
	form.onsubmit = async (e) => {
		e.preventDefault();
		const name = ensureNickname(nicknameInput);
		if (/\s|[<>"'&]/.test(name)) {
			status.textContent = t(
				'请选择不含空格和特殊字符的昵称。',
				'Use a name without spaces or special characters.'
			);
			return;
		}
		if (submit.disabled) return;
		submit.disabled = true;
		try {
			if (!invite) {
				setNicknameLocked(true);
				if (short) {
					status.textContent = t(
						'正在向邀请人加密获取邀请…',
						'Requesting the invitation over an encrypted connection…'
					);
					const sealed = await collectInvite(fragment, closing.signal);
					if (!el.open || closing.signal.aborted) return;
					fragment = sealed;
					short = false;
				}
				const info = await openInvite(fragment, (channel, code) =>
					window.NodeCrypt.redeem(window.config, channel, code)
				);
				if (!el.open || closing.signal.aborted) return;
				setNicknameLocked(false);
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
				const wrap = document.createElement('div');
				wrap.className = 'invite-input-wrap';
				secretInput = document.createElement('input');
				Object.assign(secretInput, {
					type: 'password',
					name: 'password',
					autocomplete: 'off',
					maxLength: 64,
					required: invite.needsPassword === true,
				});
				const togglePwd = document.createElement('button');
				togglePwd.type = 'button';
				togglePwd.className = 'invite-field-btn';
				const syncPwdToggle = (visible) => {
					const labelText = visible ? t('隐藏密码', 'Hide password') : t('显示密码', 'Show password');
					secretInput.type = visible ? 'text' : 'password';
					togglePwd.innerHTML = visible ? EYE_OFF_ICON : EYE_ICON;
					togglePwd.setAttribute('aria-pressed', String(visible));
					togglePwd.setAttribute('aria-label', labelText);
					togglePwd.title = labelText;
				};
				syncPwdToggle(false);
				togglePwd.onclick = () => syncPwdToggle(secretInput.type === 'password');
				wrap.append(secretInput, togglePwd);
				label.append(wrap);
				form.insertBefore(label, submit);
				status.textContent = t(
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
			cancelPending = window.joinRoom(
				name,
				invite.room,
				password,
				null,
				joined,
				undefined,
				{
					kind: invite.kind,
					muted: invite.muted,
				},
				isRandomNickname(nicknameInput)
			);
		} catch {
			if (!el.open) return;
			setNicknameLocked(false);
			status.textContent = short
				? t(
						'短链接已失效或邀请人不在线。请重试或索取完整链接。',
						'Short link unavailable or sender offline. Retry or ask for a full link.'
					)
				: t(
						'邀请不可用，可能已到期、被撤销或已兑换。请联系房主。',
						'Invitation expired, revoked or used. Ask the host for a new link.'
					);
			submit.disabled = false;
		}
	};
}
