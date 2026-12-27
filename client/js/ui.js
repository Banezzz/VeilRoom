import { ensureNickname, isRandomNickname, randomNickname, setNickname } from './nickname.js';
import {addCodeCheck, verifiedPeer} from './identity-check.js';
import { installEntryForm, prepareEntry, useJoinMode } from './entry.js';
import {enableInstall} from './install-app.js';
import {showPrivacy} from './privacy-center.js';
import { receiveInvitation, showInvitations } from './invitations.js';
import { installRoomPolicy, roomPolicy } from './meeting-policy.js';
import { bindBackdropClose, confirmDialog } from './util.dialog.js';
// UI logic for VeilRoom web client
// VeilRoom 网页客户端的 UI 逻辑

import {
	createAvatarSVG
} from './util.avatar.js';
import {
	roomsData,
	activeRoomIndex,
	togglePrivateChat,
	exitRoom,
	clearRoomHistory
} from './room.js';
import {
	escapeHTML
} from './util.string.js';
import {
	$id
} from './util.dom.js';
import { bindDrawers, closeMemberDrawer } from './navigation.js';
import {
	t, getCurrentLanguage
} from './util.i18n.js';
import {
	updateChatInputStyle
} from './chat.js';
import {
	decryptShareUrl
} from './util.crypto.js';

// Module-level guard flags to prevent duplicate global event listeners
// 模块级标志位，防止重复注册全局事件监听器

let moreMenuGlobalListenerBound = false;
let moreMenuAnimating = false;

const DEFAULT_CIPHER_SUITE = 'X25519 + ML-KEM-768 · AES-256-GCM';
const DICE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12q3 0 3 3v12q0 3-3 3H6q-3 0-3-3V6q0-3 3-3ZM8 8h.2M16 8h.2M12 12h.2M8 16h.2M16 16h.2"/></svg>';
const PASSWORD_EYE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const PASSWORD_EYE_OFF_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';

// Extract first two groups of an 8-group Safety Number for compact member-list preview
// 提取 8 组安全码的前两组，用于成员列表中的紧凑指纹预览
function formatShortFingerprint(safetyNumber) {
	const groups = String(safetyNumber || '').trim().split(/\s+/).filter(Boolean);
	return groups.slice(0, 2).join(' ');
}

// Normalize connection state and get localized display info
// 规范化连接状态并获取本地化显示信息
function getConnectionStatusInfo(state) {
	switch (state) {
		case 'reconnecting':
			return { state: 'reconnecting', label: t('status.reconnecting', 'Reconnecting...') };
		case 'disconnected':
			return { state: 'disconnected', label: t('status.disconnected', 'Disconnected') };
		case 'connecting':
			return { state: 'connecting', label: t('status.connecting', 'Connecting...') };
		case 'connected':
		default:
			return { state: 'connected', label: t('status.connected', 'Connected') };
	}
}

function roomStats(rd, state) {
	if (navigator.onLine === false) state = 'disconnected';
	const zh = getCurrentLanguage() === 'zh';
	const peers = new Set((rd?.userList || []).map(user => user.clientId));
	peers.delete(rd?.myId);
	peers.delete(rd?.chat?.clientId);
	const online = peers.size + 1;
	const secured = state === 'connected'
		? [...peers].filter(id => rd?.chat?.isPeerSecured?.(id)).length : 0;
	const members = zh ? online + ' 人在线' : online + (online === 1 ? ' Member' : ' Members');
	const info = getConnectionStatusInfo(state);
	const label = zh ? `中继${info.label}${secured ? ' · 已加密 ' + secured : ''}`
		: `Relay ${info.label.toLowerCase()}${secured ? ' · E2EE ' + secured : ''}`;
	return { state: info.state, label, members };
}

// Update the live connection status badge in-place without re-rendering the header
// 原地更新头部连接状态徽章，避免重绘整个标题栏
export function updateConnectionStatusBadge(state) {
	const badge = $id('connection-status-badge');
	if (!badge) return;
	const info = roomStats(roomsData[activeRoomIndex], state);
	badge.className = `connection-status-badge status-${info.state}`;
	badge.dataset.state = info.state;
	const members = $id('main-header')?.querySelector('.main-header-members');
	if (members) members.textContent = info.members;
	const textEl = badge.querySelector('.connection-status-text');
	if (textEl) {
		textEl.textContent = info.label;
	}
}

// Utility functions for security and error handling
// 安全和错误处理工具函数

// Validate room data
// 验证房间数据
function validateRoomData(roomData) {
	if (!roomData) {
		return { valid: false, error: 'No room data available' };
	}
	if (!roomData.roomName || roomData.roomName.trim() === '') {
		return { valid: false, error: 'Room name is required' };
	}
	return { valid: true };
}

function execCommandCopy(text) {
	const ta = document.createElement('textarea');
	ta.value = text;
	ta.setAttribute('readonly', '');
	ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
	document.body.appendChild(ta);
	ta.select();
	let ok = false;
	try {
		ok = typeof document.execCommand === 'function' && document.execCommand('copy');
	} catch {
		ok = false;
	}
	ta.remove();
	return ok;
}

// Copy text to clipboard with fallback and optional inline confirmation callback
function copyToClipboard(
	text,
	successMessage = t('action.copied', 'Copied to clipboard!'),
	errorPrefix = t('action.copy_failed', 'Copy failed, url:'),
	onSuccess = null
) {
	if (!text) {
		window.addSystemMsg && window.addSystemMsg(t('action.nothing_to_copy', 'Nothing to copy'));
		return;
	}

	const handleSuccess = () => {
		if (typeof onSuccess === 'function') {
			onSuccess();
		} else {
			window.addSystemMsg && window.addSystemMsg(successMessage);
		}
	};

	const tryFallback = () => {
		if (execCommandCopy(text)) {
			handleSuccess();
		} else {
			showFallbackCopy(text, errorPrefix);
		}
	};

	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(handleSuccess).catch((error) => {
			console.error('Clipboard write failed:', error);
			tryFallback();
		});
	} else {
		tryFallback();
	}
}

// Show fallback copy method
// 显示降级复制方法
function showFallbackCopy(text, prefix) {
	if (typeof prompt === 'function') {
		prompt(prefix, text);
	} else {
		// For environments where prompt is not available
		window.addSystemMsg && window.addSystemMsg(t('action.copy_not_supported', 'Copy not supported in this environment'));
	}
}

// Execute menu action with error handling
// 执行菜单操作并处理错误
async function executeMenuAction(action) {
	try {
		switch (action) {
			case 'share':
				await handleShareAction();
				break;
			case 'privacy':
				showPrivacy();
				break;
			case 'clear':
				await handleClearChatAction();
				break;
			case 'exit':
				await handleExitAction();
				break;
			default:
				console.warn('Unknown menu action:', action);
		}
	} catch (error) {
		console.error('Menu action failed:', error);
		window.addSystemMsg && window.addSystemMsg(t('action.action_failed', 'Action failed. Please try again.'));
	}
}

function handleShareAction() {
	const rd = roomsData[activeRoomIndex];
	const result = validateRoomData(rd);
	if (!result.valid) return window.addSystemMsg?.(result.error);
	showInvitations(rd);
}

// Clear current room's chat history, DOM bubbles, and cached file transfers
async function handleClearChatAction() {
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;

	const zh = getCurrentLanguage() === 'zh';
	const hasContent =
		(rd.messages && rd.messages.length > 0) ||
		Array.from(window.fileTransfers?.values?.() || []).some((item) => item.roomId === rd.roomId);
	if (hasContent) {
		const confirmed = await confirmDialog({
			title: t('action.clear_chat', 'Clear Chat & Cache'),
			message: zh
				? '确认清空当前房间的本地聊天记录和已缓存的文件传输吗？此操作无法撤销。'
				: 'Clear local chat history and cached file transfers for this room? This cannot be undone.',
			confirmLabel: zh ? '清空' : 'Clear',
			danger: true,
		});
		if (!confirmed || roomsData[activeRoomIndex] !== rd) return;
	}

	clearRoomHistory(rd);
	rd._emptyRoomNoticeShown = false;

	if (window.addSystemMsg) {
		window.addSystemMsg(t('system.chat_cleared', 'Chat history and cached transfers cleared.'));
	}
}

// Handle exit action
async function handleExitAction() {
	try {
		const rd = roomsData[activeRoomIndex];
		if (rd?.call?.state?.()?.phase === 'active') {
			const zh = getCurrentLanguage() === 'zh';
			const confirmed = await confirmDialog({
				title: t('action.exit', 'Exit'),
				message: zh
					? '当前仍在通话中，退出房间会立即挂断通话并清除本房间记录。确认退出吗？'
					: 'You are currently in a call. Exiting ends the call and clears this room’s history. Exit anyway?',
				confirmLabel: t('action.exit', 'Exit'),
				danger: true,
			});
			if (!confirmed || roomsData[activeRoomIndex] !== rd) return;
		}
		const result = exitRoom();
		if (!result) {
			location.reload();
		}
	} catch (error) {
		console.error('Exit room failed:', error);
		// Force reload as fallback
		location.reload();
	}
}

// Render the main header
// 渲染主标题栏
export function renderMainHeader() {
	const headerEl = $id('main-header');
	if (!headerEl) return;
	const rd = roomsData[activeRoomIndex];
	const zh = getCurrentLanguage() === 'zh';
	const roomName = rd?.roomName || (zh ? '房间' : 'Room');
	const safeRoomName = escapeHTML(roomName);
	const statusInfo = roomStats(rd, rd?.connectionState || 'connecting');
	const safeStatusLabel = escapeHTML(statusInfo.label);

	headerEl.innerHTML = `<button class="mobile-menu-btn" id="mobile-menu-btn" aria-label="${zh ? '打开侧栏' : 'Open Sidebar'}"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><path fill-rule="evenodd" clip-rule="evenodd" d="M21.4498 10.275L11.9998 3.1875L2.5498 10.275L2.9998 11.625H3.7498V20.25H20.2498V11.625H20.9998L21.4498 10.275ZM5.2498 18.75V10.125L11.9998 5.0625L18.7498 10.125V18.75H14.9999V14.3333L14.2499 13.5833H9.74988L8.99988 14.3333V18.75H5.2498ZM10.4999 18.75H13.4999V15.0833H10.4999V18.75Z" fill="#808080"></path></g></svg></button><div class="main-header-center" id="main-header-center"><div class="main-header-flex"><button type="button" class="group-title group-title-bold" aria-haspopup="dialog" title="${safeRoomName}">#${safeRoomName}</button><span class="main-header-members" title="${zh ? '含自己' : 'Including you'}">${statusInfo.members}</span><span class="connection-status-badge status-${statusInfo.state}" id="connection-status-badge" data-state="${statusInfo.state}" role="status" aria-live="polite"><span class="connection-status-dot"></span><span class="connection-status-text">${safeStatusLabel}</span></span></div></div><div class="main-header-actions"><button class="more-btn" id="more-btn" aria-controls="more-menu" aria-expanded="false" aria-label="${zh ? '更多选项' : 'More Options'}"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><circle cx="12" cy="6" r="1.5" fill="#808080"></circle><circle cx="12" cy="12" r="1.5" fill="#808080"></circle><circle cx="12" cy="18" r="1.5" fill="#808080"></circle></g></svg></button><button class="mobile-info-btn" id="mobile-info-btn" aria-label="${zh ? '打开成员列表' : 'Open Members'}"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><path fill-rule="evenodd" clip-rule="evenodd" d="M16.0603 18.307C14.89 19.0619 13.4962 19.5 12 19.5C10.5038 19.5 9.10996 19.0619 7.93972 18.307C8.66519 16.7938 10.2115 15.75 12 15.75C13.7886 15.75 15.3349 16.794 16.0603 18.307ZM17.2545 17.3516C16.2326 15.5027 14.2632 14.25 12 14.25C9.73663 14.25 7.76733 15.5029 6.74545 17.3516C5.3596 15.9907 4.5 14.0958 4.5 12C4.5 7.85786 7.85786 4.5 12 4.5C16.1421 4.5 19.5 7.85786 19.5 12C19.5 14.0958 18.6404 15.9908 17.2545 17.3516ZM21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12ZM12 12C13.2426 12 14.25 10.9926 14.25 9.75C14.25 8.50736 13.2426 7.5 12 7.5C10.7574 7.5 9.75 8.50736 9.75 9.75C9.75 10.9926 10.7574 12 12 12ZM12 13.5C14.0711 13.5 15.75 11.8211 15.75 9.75C15.75 7.67893 14.0711 6 12 6C9.92893 6 8.25 7.67893 8.25 9.75C8.25 11.8211 9.92893 13.5 12 13.5Z" fill="#808080"></path></g></svg></button><div class="more-menu" id="more-menu"><button type="button" class="more-menu-item" data-action="share">${t('action.share', 'Share')}</button><button type="button" class="more-menu-item" data-action="privacy">${t("action.privacy","Privacy & security")}</button><button type="button" class="more-menu-item" data-action="clear">${t('action.clear_chat', 'Clear Chat & Cache')}</button><button type="button" class="more-menu-item" data-action="exit">${t('action.exit', 'Quit')}</button></div></div>`;
	headerEl.querySelector('.group-title').onclick = () => showRoomName(roomName);
	setupMoreBtnMenu();
	setupMobileUIHandlers();
}

export function setupMobileUIHandlers() {
	bindDrawers();
}

function showRoomName(name) {
	const zh = getCurrentLanguage() === 'zh';
	const rd = roomsData[activeRoomIndex];
	const roomPassword = rd?.roomName === name ? (rd.password || '') : '';
	const dialog = document.createElement('dialog');
	dialog.className = 'room-name-dialog';
	dialog.setAttribute('aria-label', t('ui.node_name', 'Room Name'));
	const title = document.createElement('strong');
	title.textContent = name;
	title.dir = 'auto';
	dialog.append(title);

	let pwdResetTimer = null;
	let pwdInput = null;
	if (roomPassword) {
		const pwdBox = document.createElement('div');
		pwdBox.className = 'room-secret-box';
		const pwdLabel = document.createElement('span');
		pwdLabel.className = 'room-secret-label';
		pwdLabel.textContent = t('ui.node_password', 'Room Password');
		const pwdRow = document.createElement('div');
		pwdRow.className = 'room-secret-row';
		pwdInput = document.createElement('input');
		pwdInput.type = 'password';
		pwdInput.readOnly = true;
		pwdInput.value = roomPassword;
		pwdInput.setAttribute('aria-label', t('ui.node_password', 'Room Password'));
		const toggleBtn = document.createElement('button');
		toggleBtn.type = 'button';
		toggleBtn.className = 'room-secret-toggle';
		setPasswordVisibility(pwdInput, toggleBtn, false);
		toggleBtn.onclick = () =>
			setPasswordVisibility(pwdInput, toggleBtn, pwdInput.type === 'password');
		const copyPwdLabel = zh ? '复制密码' : 'Copy password';
		const copyPwdBtn = document.createElement('button');
		copyPwdBtn.type = 'button';
		copyPwdBtn.className = 'room-secret-copy';
		copyPwdBtn.textContent = copyPwdLabel;
		copyPwdBtn.onclick = () => {
			copyToClipboard(
				roomPassword,
				t('action.copied', 'Copied to clipboard!'),
				t('action.copy_failed', 'Copy failed, text:'),
				() => {
					clearTimeout(pwdResetTimer);
					copyPwdBtn.textContent = zh ? '✓ 已复制' : '✓ Copied';
					copyPwdBtn.classList.add('copied');
					pwdResetTimer = setTimeout(() => {
						copyPwdBtn.textContent = copyPwdLabel;
						copyPwdBtn.classList.remove('copied');
					}, 1800);
				}
			);
		};
		pwdRow.append(pwdInput, toggleBtn, copyPwdBtn);
		pwdBox.append(pwdLabel, pwdRow);
		dialog.append(pwdBox);
	}

	const actions = document.createElement('div');
	actions.className = 'room-name-actions';
	const copyLabel = zh ? '复制房间名' : 'Copy room name';
	const copyBtn = document.createElement('button');
	copyBtn.type = 'button';
	copyBtn.className = 'room-name-copy';
	copyBtn.textContent = copyLabel;
	let resetTimer = null;
	copyBtn.onclick = () => {
		copyToClipboard(
			name,
			t('action.copied', 'Copied to clipboard!'),
			t('action.copy_failed', 'Copy failed, text:'),
			() => {
				clearTimeout(resetTimer);
				copyBtn.textContent = zh ? '✓ 已复制' : '✓ Copied';
				copyBtn.classList.add('copied');
				resetTimer = setTimeout(() => {
					copyBtn.textContent = copyLabel;
					copyBtn.classList.remove('copied');
				}, 1800);
			}
		);
	};
	const close = document.createElement('button');
	close.type = 'button';
	close.textContent = t('security.close', 'Close');
	close.onclick = () => dialog.close();
	actions.append(copyBtn, close);
	dialog.append(actions);
	bindBackdropClose(dialog);
	dialog.addEventListener(
		'close',
		() => {
			clearTimeout(resetTimer);
			clearTimeout(pwdResetTimer);
			if (pwdInput) pwdInput.value = '';
			dialog.remove();
		},
		{ once: true }
	);
	document.body.append(dialog);
	dialog.showModal();
}

function refreshSelfRole() {
	const role = document.querySelector('#member-list .me .self-role');
	if (!role) return;
	const state = roomsData[activeRoomIndex]?.call?.state?.();
	const zh = getCurrentLanguage() === 'zh';
	role.textContent = state?.isOwner ? (zh ? '房主' : 'Host') : (zh ? '成员' : 'Member');
}

// Ownership can change independently of the chat roster.
let roleObserver;

// Render the user/member list
// 渲染用户/成员列表
export function renderUserList(updateHeader = false) {
	const userListEl = $id('member-list');
	if (!userListEl) return;
	userListEl.innerHTML = '';
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;
	const selfId = rd.myId || rd.chat?.clientId;
	const me = rd.userList.find(u => u.clientId === selfId) || { clientId: selfId, userName: rd.myUserName };
	const others = rd.userList.filter(u => u.clientId !== selfId);
	const zh = getCurrentLanguage() === 'zh';
	const target = rd.privateChatTargetName;
	document.querySelector('.input-message-input[role="textbox"]')?.setAttribute('aria-label',
		target ? (zh ? '私聊 ' : 'Private message to ') + target : (zh ? '发送给全房间' : 'Message everyone'));
	roleObserver?.disconnect();
	if (others.length > 0) {
		rd._emptyRoomNoticeShown = false;
	}
	// 新增：如有其他成员，顶部插入简洁提示
	if (others.length > 0) {
		const tip = document.createElement('div');
		tip.className = 'member-tip member-tip-center';
		tip.textContent = t('ui.start_private_chat', '选择用户开始私信');
		userListEl.appendChild(tip);
	}
	const self = createUserItem(me, true);
	userListEl.appendChild(self);
	if (!others.length) {
		const role = document.createElement('span');
		role.className = 'self-role';
		self.querySelector('.member-info').append(role);
		refreshSelfRole();
		const host = $id('call-host-actions');
		if (host) {
			roleObserver ??= new MutationObserver(refreshSelfRole);
			roleObserver.observe(host, { attributeFilter: ['hidden'] });
		}
		const invite = document.createElement('button');
		invite.type = 'button';
		invite.className = 'member-invite';
		const empty = document.createElement('p');
		empty.className = 'member-wait';
		empty.textContent = zh ? '其他成员尚未加入' : 'Waiting for others to join';
		userListEl.append(empty);
		invite.textContent = zh ? '邀请成员' : 'Invite members';
		invite.onclick = () => { closeMemberDrawer(); executeMenuAction('share'); };
		userListEl.append(invite);
	}
	others.forEach(u => userListEl.appendChild(createUserItem(u, false)));
	// Presence updates must not replace an open menu or its focused action.
	if (updateHeader) updateConnectionStatusBadge(rd.connectionState);
}

// Create a user list item
// 创建一个用户列表项
export function createUserItem(user, isMe) {
	const div = document.createElement('div');
	const rd = roomsData[activeRoomIndex];
	const isPrivateTarget = rd && user.clientId === rd.privateChatTargetId;
	div.className = 'member' + (isMe ? ' me' : '') + (isPrivateTarget ? ' private-chat-active' : '');
	div.dataset.clientId = String(user.clientId || '');

	const rawName = user.userName || user.username || user.name || '';
	const safeUserName = escapeHTML(rawName);
	const rawSafetyNumber = !isMe
		? (user.safetyNumber || rd?.chat?.getPeerSafetyNumber?.(user.clientId) || '')
		: '';
	const safetyNumber = typeof rawSafetyNumber === 'string' ? rawSafetyNumber.trim() : '';
	const cipherSuite = (typeof user.cipherSuite === 'string' && user.cipherSuite.trim())
		? user.cipherSuite.trim()
		: t('security.default_cipher_suite', DEFAULT_CIPHER_SUITE);

	let fingerprintHtml = '';
	let verifyBtnHtml = '';
	if (!isMe && safetyNumber) {
		div.dataset.safetyNumber = safetyNumber;
		const safeSafetyNumber = escapeHTML(safetyNumber);
		const safeShortFp = escapeHTML(formatShortFingerprint(safetyNumber));
		const safePqBadge = escapeHTML(t('security.pq_badge', 'PQ'));
		const safeVerifyTitle = escapeHTML(t('security.verify_safety_number', 'Verify Safety Number'));
		const safeVerifyAriaLabel = escapeHTML(
			t('security.verify_peer_label', 'Verify Safety Number for {name}').replace(
				'{name}',
				rawName || t('ui.anonymous', 'Anonymous')
			)
		);
		fingerprintHtml = `<div class="member-fingerprint" title="${safeVerifyTitle}"><span class="member-pq-badge">${safePqBadge}</span> · ${safeShortFp}</div>`;
		verifyBtnHtml = `<button type="button" class="member-verify-btn" aria-label="${safeVerifyAriaLabel}" title="${safeVerifyTitle}" data-safety-number="${safeSafetyNumber}"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg></button>`;
	}

	div.innerHTML = `<span class="avatar"></span><div class="member-info"><div class="member-name">${safeUserName}${isMe ? t('ui.me', ' (me)') : ''}</div>${fingerprintHtml}</div>${verifyBtnHtml}`;
	const avatarEl = div.querySelector('.avatar');
	if (avatarEl) {
		const svg = createAvatarSVG(rawName);
		const cleanSvg = svg.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
		avatarEl.innerHTML = cleanSvg;
	}
	if (!isMe) {
		const verifyBtn = div.querySelector('.member-verify-btn');
		if (verifyBtn) {
			verifyBtn.classList.toggle('peer-checked',verifiedPeer(rd,user.clientId));
			verifyBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				showSafetyNumberModal({
					userName: rawName,
					room: rd, peerId: user.clientId,
					safetyNumber,
					cipherSuite
				});
			});
		}
		const info = div.querySelector('.member-info');
		info.tabIndex = 0;
		info.setAttribute('role', 'button');
		info.setAttribute('aria-pressed', String(!!isPrivateTarget));
		info.setAttribute('aria-label', t('ui.private_message_to', 'Private message to') + ' ' + rawName);
		info.onkeydown = (event) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				info.click();
			}
		};
		div.onclick = () => {
			togglePrivateChat(user.clientId, rawName);
			closeMemberDrawer();
		};
	}
	return div;
}

// Open the current 'more' menu
function openMoreMenu() {
	const menu = $id('more-menu');
	if (!menu) return;
	moreMenuAnimating = false;
	menu.style.display = 'block';
	menu.classList.remove('close');
	menu.offsetHeight; // Force reflow for transition
	menu.classList.add('open');
	menu.removeAttribute('inert');
	$id('more-btn')?.setAttribute('aria-expanded', 'true');
	menu.querySelector('button')?.focus({preventScroll: true});
}

// Close the current 'more' menu
function closeMoreMenu() {
	const menu = $id('more-menu');
	if (!menu || !menu.classList.contains('open') || moreMenuAnimating) return;
	moreMenuAnimating = true;
	menu.classList.remove('open');
	menu.classList.add('close');
	menu.setAttribute('inert', '');
	$id('more-btn')?.setAttribute('aria-expanded', 'false');
	setTimeout(() => {
		const currentMenu = $id('more-menu');
		if (currentMenu === menu && currentMenu.classList.contains('close')) {
			currentMenu.style.display = 'none';
		}
		moreMenuAnimating = false;
	}, 300);
}

// Global document click listener for hiding 'more' menu (registered once)
function handleGlobalMoreMenuClick(ev) {
	const menu = $id('more-menu');
	const btn = $id('more-btn');
	if (!menu || !menu.classList.contains('open')) return;
	if (!menu.contains(ev.target) && !(btn && btn.contains(ev.target))) {
		closeMoreMenu();
	}
}

// Setup the 'more' button menu
// 设置"更多"按钮菜单
export function setupMoreBtnMenu() {
	const btn = $id('more-btn');
	const menu = $id('more-menu');
	if (!btn || !menu) return;
	moreMenuAnimating = false;

	btn.onclick = function(e) {
		e.stopPropagation();
		if (menu.classList.contains('open')) {
			closeMoreMenu();
		} else {
			openMoreMenu();
		}
	};

	menu.onclick = function(e) {
		const item = e.target.closest('.more-menu-item');
		if (item) {
			const action = item.dataset.action;
			closeMoreMenu();
			btn.focus();
			executeMenuAction(action);
		}
	};

	menu.addEventListener('animationend', function(_e) {
		moreMenuAnimating = false;
	});

	menu.addEventListener('transitionend', function(_e) {
		moreMenuAnimating = false;
	});

	if (!moreMenuGlobalListenerBound) {
		moreMenuGlobalListenerBound = true;
		document.addEventListener('click', handleGlobalMoreMenuClick);
	}
}

// Disallow leading/trailing whitespace on password inputs while preserving all symbols/punctuation
// 密码输入框仅禁止首尾空白，保留标点和符号以支持强密码
export function preventPasswordSpaces(input) {
	if (!input || input._passwordSpaceGuardBound) return;
	input._passwordSpaceGuardBound = true;

	input.addEventListener('keydown', function(e) {
		if (input.readOnly) return;
		if (e.key === ' ' && input.selectionStart === 0) {
			e.preventDefault();
		}
	});

	input.addEventListener('paste', function(e) {
		if (input.readOnly || !e.clipboardData) return;
		const pasted = e.clipboardData.getData('text');
		if (typeof pasted === 'string' && pasted !== pasted.trim()) {
			e.preventDefault();
			const trimmed = pasted.trim();
			const start = input.selectionStart ?? input.value.length;
			const end = input.selectionEnd ?? input.value.length;
			const nextVal = input.value.slice(0, start) + trimmed + input.value.slice(end);
			input.value = nextVal.trim();
		}
	});

	input.addEventListener('input', function(e) {
		if (input.readOnly) return;
		const cleaned = e?.inputType === 'insertFromPaste'
			? input.value.trim()
			: input.value.replace(/^\s+/, '');
		if (cleaned !== input.value) {
			input.value = cleaned;
		}
	});

	input.addEventListener('blur', function() {
		if (input.readOnly) return;
		const trimmed = input.value.trim();
		if (trimmed !== input.value) {
			input.value = trimmed;
		}
	});
}

// Prevent whitespace and unsafe special characters in username / room name fields (allowing '-', '_', '.', "'")
// 禁止用户名和房间名输入空白及不安全字符（允许 '-'、'_'、'.' 和 "'"）
export function preventSpaceInput(input) {
	if (!input) return;
	if (input.type === 'password') {
		preventPasswordSpaces(input);
		return;
	}
	if (input._spaceGuardBound) return;
	input._spaceGuardBound = true;

	const allowedPunct = new Set(['-', '_', '.', "'"]);

	input.addEventListener('keydown', function(e) {
		if (e.ctrlKey || e.metaKey || e.altKey || !e.key || e.key.length > 1) {
			return;
		}
		if (/\s/.test(e.key) || (/[\u0000-\u007f]/.test(e.key) && /[\p{P}\p{S}]/u.test(e.key) && !allowedPunct.has(e.key))) {
			e.preventDefault();
		}
	});
	input.addEventListener('input', function(_e) {
		const cleaned = input.value.replace(/[\s\u0000-\u001f\u007f\p{P}\p{S}]/gu, function(match) {
			return allowedPunct.has(match) ? match : '';
		});
		if (cleaned !== input.value) {
			input.value = cleaned;
		}
	});
}

// Cryptographically strong random character picker using rejection sampling
function pickRandomChars(length, alphabet) {
	const result = [];
	const maxValid = Math.floor(256 / alphabet.length) * alphabet.length;
	const buf = new Uint8Array(Math.max(16, length * 2));
	while (result.length < length) {
		crypto.getRandomValues(buf);
		for (let i = 0; i < buf.length && result.length < length; i++) {
			const byte = buf.at(i);
			if (byte < maxValid) {
				result.push(alphabet.charAt(byte % alphabet.length));
			}
		}
	}
	return result.join('');
}

// Generate a random room name like "room-a7x9k2"
export function generateRandomRoomName() {
	return 'room-' + pickRandomChars(6, 'abcdefghijklmnopqrstuvwxyz0123456789');
}

// Generate a cryptographically strong random password (default 16 chars)
export function generateRandomPassword(length = 16) {
	const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
	const lower = 'abcdefghijkmnopqrstuvwxyz';
	const digits = '23456789';
	const symbols = '!@#$%^&*-_+=';
	const all = upper + lower + digits + symbols;

	const chars = [
		pickRandomChars(1, upper),
		pickRandomChars(1, lower),
		pickRandomChars(1, digits),
		pickRandomChars(1, symbols),
		...pickRandomChars(Math.max(0, length - 4), all).split('')
	].slice(0, length);

	// Cryptographically secure Fisher-Yates shuffle
	const randBytes = new Uint8Array(chars.length);
	crypto.getRandomValues(randBytes);
	for (let i = chars.length - 1; i > 0; i--) {
		const j = randBytes.at(i) % (i + 1);
		const tmp = chars.at(i);
		chars.splice(i, 1, chars.at(j));
		chars.splice(j, 1, tmp);
	}
	return chars.join('');
}

// Update password input visibility and toggle button icon/accessibility state
// 更新密码框显隐状态及切换按钮图标与无障碍状态
export function setPasswordVisibility(pwdInput, toggleBtn, visible) {
	const isVisible = Boolean(visible);
	if (pwdInput) {
		pwdInput.type = isVisible ? 'text' : 'password';
	}
	if (toggleBtn) {
		const label = isVisible
			? t('ui.hide_password', 'Hide password')
			: t('ui.show_password', 'Show password');
		toggleBtn.innerHTML = isVisible ? PASSWORD_EYE_OFF_ICON : PASSWORD_EYE_ICON;
		toggleBtn.setAttribute('aria-pressed', isVisible ? 'true' : 'false');
		toggleBtn.setAttribute('aria-label', label);
		toggleBtn.title = label;
	}
}

// Fill random room credentials into the specified login form
function fillRandomNode(idPrefix = '') {
	const roomInput = document.getElementById('roomName' + idPrefix);
	const pwdInput = document.getElementById('password' + idPrefix);
	const toggleBtn = document.getElementById('togglePasswordBtn' + idPrefix);
	const userInput = document.getElementById('userName' + idPrefix);

	if (roomInput) {
		roomInput.readOnly = false;
		roomInput.style.background = '';
		roomInput.style.border = '';
		if (roomInput._warnTip && roomInput._warnTip.parentNode) {
			roomInput._warnTip.parentNode.removeChild(roomInput._warnTip);
			roomInput._warnTip = null;
		}
		roomInput.value = generateRandomRoomName();
		roomInput.dispatchEvent(new Event('input', { bubbles: true }));
	}

	if (pwdInput) {
		pwdInput.readOnly = false;
		pwdInput.style.background = '';
		pwdInput.style.color = '';
		pwdInput.placeholder = '';
		pwdInput.value = generateRandomPassword(16);
		if (toggleBtn) {
			toggleBtn.style.display = '';
		}
		setPasswordVisibility(pwdInput, toggleBtn, true);
		pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
	}

	if (userInput && !userInput.value.trim()) {
		userInput.focus();
	}
}

// Wire input guards, password visibility toggle, and quick-create button on a login form container
function setupLoginFormControls(container, idPrefix = '') {
	if (!container || container.querySelector('.door-invite')) return;
	preventSpaceInput(container.querySelector('#userName' + idPrefix));
	preventSpaceInput(container.querySelector('#roomName' + idPrefix));
	const pwdInput = container.querySelector('#password' + idPrefix);
	preventPasswordSpaces(pwdInput);

	const toggleBtn = container.querySelector('#togglePasswordBtn' + idPrefix);
	if (pwdInput && toggleBtn) {
		toggleBtn.onclick = () => {
			if (pwdInput.readOnly) return;
			setPasswordVisibility(pwdInput, toggleBtn, pwdInput.type === 'password');
		};
	}

	const randomNameBtn = container.querySelector('#randomNicknameBtn' + idPrefix);
	const userInput = container.querySelector('#userName' + idPrefix);
	if (randomNameBtn && userInput) {
		randomNameBtn.onclick = () => {
			userInput.form?.cancelEntry?.();
			setNickname(userInput, randomNickname(), true);
		};
	}

	installRoomPolicy(container.closest('form') || container.querySelector('form'), container.querySelector('.room-policy-open'));
	const randomBtn = container.querySelector('#randomNodeBtn' + idPrefix);
	if (randomBtn) {
		randomBtn.onclick = () => fillRandomNode(idPrefix);
	}
	if (!idPrefix) installEntryForm(container);
	else container.addEventListener('input', event => event.target.form?.cancelEntry?.());
}

// Login form submit handler
// 登录表单提交处理函数
export function loginFormHandler(modal) {
	let cancelPending;
	if (modal) modal.querySelector('.login-modal-close')?.addEventListener('click', () => cancelPending?.());
	return function(e) {
		e.preventDefault();
		if (e.currentTarget.querySelector('.login-btn')?.disabled) return;
		cancelPending?.();
		cancelPending = null;
		if (!prepareEntry(e.currentTarget)) return;
		const creating = !modal && e.currentTarget.dataset.mode === 'create';
		if (creating) {
			const room = document.getElementById('roomName');
			const pwd = document.getElementById('password');
			if (!room.value.trim()) room.value = generateRandomRoomName();
			if (!pwd.value.trim()) pwd.value = generateRandomPassword(16);
		}
		const nameInput = document.getElementById(modal ? 'userName-modal' : 'userName');
		const userName = ensureNickname(nameInput);
		let roomName, password, btn, roomInput, warnTip;
		if (modal) {
			roomName = document.getElementById('roomName-modal').value.trim();
			password = document.getElementById('password-modal').value.trim();
			btn = modal.querySelector('.login-btn');
			roomInput = document.getElementById('roomName-modal')
		} else {
			roomName = document.getElementById('roomName').value.trim();
			password = document.getElementById('password').value.trim();
			btn = document.querySelector('#login-form .login-btn');
			roomInput = document.getElementById('roomName')
		}
		const exists = roomsData.some(rd => rd.roomName && rd.roomName.toLowerCase() === roomName.toLowerCase());
		if (roomInput) {
			roomInput.style.border = '';
			roomInput.style.background = '';
			if (roomInput._warnTip) {
				roomInput.parentNode.removeChild(roomInput._warnTip);
				roomInput._warnTip = null
			}
		}
		if (exists) {
			if (roomInput) {
				roomInput.style.border = '1.5px solid var(--error, #ef4444)';
				roomInput.style.background = 'rgba(239, 68, 68, 0.12)';
				warnTip = document.createElement('div');
				warnTip.style.color = 'var(--error, #ef4444)';
				warnTip.style.fontSize = '13px';
				warnTip.style.marginTop = '4px';
				warnTip.textContent = t('ui.node_exists', 'Room already exists');
				roomInput.parentNode.appendChild(warnTip);
				roomInput._warnTip = warnTip;
				roomInput.focus()
			}			if (btn) {
				btn.disabled = false;
				btn.innerText = btn.dataset.action || t('ui.enter', 'ENTER')
			}
			return
		}		if (btn) {
			btn.disabled = true;
			btn.innerText = t('ui.connecting', 'Connecting...')
		}
		const policy=e.currentTarget.dataset.mode === 'join' ? undefined : roomPolicy(e.currentTarget);
		// A changed destination must not complete a background connection.
		const submitLabel = btn.dataset.action || t('ui.enter', 'Enter');
		e.currentTarget.cancelEntry = () => {
			if (!cancelPending) return;
			cancelPending();
			cancelPending = null;
			btn.disabled = false;
			btn.textContent = submitLabel;
		};
		cancelPending = window.joinRoom(userName, roomName, password, modal, function(success, reason) {
			if (success) cancelPending = null;
			if(success && !modal) {
				const input=document.getElementById('password');
				input.value='';
				setPasswordVisibility(input,document.getElementById('togglePasswordBtn'),false);
			}
			if (!success && btn) {
				btn.disabled = false;
				if (reason === 'authentication') {
					btn.innerText = getCurrentLanguage() === 'zh'
						? '未切换房间，请核对密码后重试'
						: 'Room unchanged. Check password and retry';
				} else {
					btn.innerText = getCurrentLanguage() === 'zh' ? '连接中断，点击重试' : 'Connection lost · Retry';
				}
			}
		}, policy, null, isRandomNickname(nameInput))
	}
}

// 生成登录表单HTML
// Generate login form HTML
export function generateLoginForm(isModal = false) {
	const idPrefix = isModal ? '-modal' : '';
	const showPwdLabel = escapeHTML(t('ui.show_password', 'Show password'));
	const randomNameLabel = escapeHTML(getCurrentLanguage() === 'zh' ? '生成昵称' : 'Generate nickname');
	const randomNameBtn = isModal
		? `<button type="button" class="password-toggle-btn nickname-random-btn" id="randomNicknameBtn${idPrefix}" aria-label="${randomNameLabel}" title="${randomNameLabel}">${DICE_ICON}</button>`
		: '';
	return `		<div class="input-group${isModal ? ' nickname-input-group' : ''}">
			<input id="userName${idPrefix}" type="text" autocomplete="off" minlength="1" maxlength="32" placeholder="">
			<label for="userName${idPrefix}" class="floating-label">${t('ui.username', 'Username')}${isModal ? (getCurrentLanguage() === 'zh' ? '（留空随机）' : ' (random if empty)') : ''}</label>
			${randomNameBtn}
		</div>
		<div class="input-group">
			<input id="roomName${idPrefix}" type="text" required minlength="1" maxlength="32" placeholder="">
			<label for="roomName${idPrefix}" class="floating-label">${t('ui.node_name', 'Room Name')}</label>
		</div>
		<div class="input-group password-input-group">
			<input id="password${idPrefix}" type="password" autocomplete="${isModal ? 'off' : 'current-password'}" minlength="1" maxlength="64" placeholder="">
			<label for="password${idPrefix}" class="floating-label">${t('ui.node_password', 'Room Password')} <span class="optional">${t('ui.optional', '(optional)')}</span></label>
			<button type="button" class="password-toggle-btn" id="togglePasswordBtn${idPrefix}" aria-label="${showPwdLabel}" aria-pressed="false" title="${showPwdLabel}">${PASSWORD_EYE_ICON}</button>
		</div>
		<button class="room-policy-open" type="button" aria-haspopup="dialog"></button>
		<div class="login-btn-group">
			<button type="button" class="random-node-btn" id="randomNodeBtn${idPrefix}">${t('ui.random_node', 'Generate Random Room')}</button>
			<button type="submit" class="login-btn">${t('ui.enter', 'ENTER')}</button>
		</div>
	`;
}
export function openLoginModal() {
	if (document.querySelector('.login-modal[open]')) return;
	const modal = document.createElement('dialog');
	modal.className = 'login-modal';
	modal.setAttribute('aria-labelledby', 'add-room-title');
	modal.innerHTML = `<div class="login-modal-bg"></div><div class="login-modal-card"><button class="login-modal-close login-modal-close-abs" aria-label="${t('security.close', 'Close')}">&times;</button><h1 id="add-room-title">${t('ui.enter_node', 'Enter a Room')}</h1><form id="login-form-modal">${generateLoginForm(true)}</form></div>`;
	document.body.appendChild(modal);
	const close = modal.querySelector('.login-modal-close');
	close.onclick = () => {
		modal.close();
		modal.remove();
	};
	modal.addEventListener('cancel', event => {
		event.preventDefault();
		close.click();
	});
	modal.querySelector('.login-modal-bg').onclick = () => close.click();
	modal.querySelector('input').autofocus = true;
	modal.showModal();
	setupLoginFormControls(modal, '-modal');
	const form = modal.querySelector('#login-form-modal');
	form.onpolicychange = () => form.cancelEntry?.();
	const current = activeRoomIndex >= 0 ? roomsData.at(activeRoomIndex)?.call?.state() : null;
	if (current?.phase === 'active') {
		const message = document.createElement('p');
		message.className = 'room-switch-warning';
		message.textContent = getCurrentLanguage() === 'zh'
			? '成功切换房间后将退出当前通话。若启用了离会清空，当前记录也会清除。'
			: 'Switching rooms ends the current call. Leave-expiry rules apply when the switch succeeds.';
		form.before(message);
	}
	form.addEventListener('submit', loginFormHandler(modal));
	autofillRoomPwd('-modal');
}

// Setup member list tabs
// 设置成员列表标签页
export function setupTabs() {
	const tabs = document.getElementById("member-tabs").children;
	for (let i = 0; i < tabs.length; i++) {
		tabs[i].onclick = function() {
			for (let j = 0; j < tabs.length; j++) tabs[j].classList.remove("active");
			this.classList.add("active")
		}
	}
}

// Safe URI component decoding helper
function safeDecodeParam(value) {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

// Autofill room and password from URL hash (#r=...&p=...) with search fallback
// 优先从 URL Hash 解密自动填充房间和密码，兼容旧版查询参数链接
export async function autofillRoomPwd(formPrefix = '') {
	const hashStr = window.location.hash ? window.location.hash.slice(1) : '';
	const hashParams = new URLSearchParams(hashStr);
	const searchParams = new URLSearchParams(window.location.search);

	if (!formPrefix && (hashParams.has('invite') || hashParams.has('i'))) {
		const short = hashParams.has('i');
		const value = hashParams.get(short ? 'i' : 'invite');
		window.history.replaceState({}, '', location.pathname);
		receiveInvitation(value, '', short);
		return;
	}
	const hasHashShare = hashParams.has('r') || hashParams.has('node');
	const params = hasHashShare ? hashParams : searchParams;

	// Check for new encrypted format first
	const encryptedRoom = params.get('r');
	const encryptedPwd = params.get('p');

	// Check for old plaintext format (for backward compatibility)
	const plaintextRoom = params.get('node');
	const plaintextPwd = params.get('pwd');

	let roomValue = '';
	let pwdValue = '';
	let isPlaintext = false;

	if (encryptedRoom) {
		// New encrypted format - supports both AES-GCM and legacy Caesar cipher
		try {
			roomValue = await decryptShareUrl(safeDecodeParam(encryptedRoom));
			if (encryptedPwd) {
				pwdValue = await decryptShareUrl(safeDecodeParam(encryptedPwd));
			}
		} catch (error) {
			console.error('Share link decryption failed:', error);
		}
	} else if (plaintextRoom) {
		// Old plaintext format - show security warning
		roomValue = safeDecodeParam(plaintextRoom);
		if (plaintextPwd) {
			pwdValue = safeDecodeParam(plaintextPwd);
		}
		isPlaintext = true;

		// Show security warning for plaintext URLs
		if (window.addSystemMsg) {
			window.addSystemMsg(t('system.security_warning', '⚠️ This link uses an old format. Room data is not encrypted.'), true);
		}
	}

	// Fill in the form fields (IDs are roomName / roomName-modal, password / password-modal)
	if (roomValue) {
		if (!formPrefix) useJoinMode(document.getElementById('login-form'));
		const lockedBg = isPlaintext ? 'rgba(234, 179, 8, 0.14)' : 'var(--bg-tertiary)';
		const roomInput = document.getElementById('roomName' + formPrefix);
		if (roomInput) {
			roomInput.value = roomValue;
			roomInput.readOnly = true;
			roomInput.style.background = lockedBg;
		}

		// Always lock password field when coming from a share link
		const pwdInput = document.getElementById('password' + formPrefix);
		const toggleBtn = document.getElementById('togglePasswordBtn' + formPrefix);
		if (pwdInput) {
			pwdInput.value = pwdValue;
			pwdInput.readOnly = true;
			pwdInput.style.background = lockedBg;
			setPasswordVisibility(pwdInput, toggleBtn, false);
			if (toggleBtn) {
				toggleBtn.style.display = 'none';
			}

			// Add visual indicator for no password and keep label floating
			if (!pwdValue) {
				pwdInput.placeholder = t('file.no_password_required', 'No password required');
				pwdInput.value = ' ';
				pwdInput.style.color = 'transparent';
			}
		}
	}

	// Clear both URL hash and query string for security
	if (roomValue || pwdValue) {
		window.history.replaceState({}, '', location.pathname);
	}
}

// 初始化登录表单
// Initialize login form
export function initLoginForm() {
	enableInstall();
	const loginFormContainer = document.getElementById('login-form');
	if (loginFormContainer) {
		if (loginFormContainer.children.length === 0) {
			loginFormContainer.innerHTML = generateLoginForm(false);
		}
		setupLoginFormControls(loginFormContainer, '');
	}

	// Add class to login page for mobile adaptation
	document.body.classList.add('login-page');
}

// Listen for live connection state changes from room.js
// 监听来自 room.js 的连接状态变更事件
window.addEventListener('connectionStateChange', (e) => {
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;
	const detail = e?.detail || {};
	if (detail.roomId !== undefined && rd.roomId !== undefined && detail.roomId !== rd.roomId) {
		return;
	}
	updateConnectionStatusBadge(detail.state || rd.connectionState || 'connected');
});

// Listen for language change events to refresh UI
// 监听语言变更事件刷新UI
window.addEventListener('languageChange', () => {
	// Refresh main header and user list
	renderMainHeader();
	renderUserList(false);

	// Refresh chat input placeholder
	updateChatInputStyle();
});

// Listen for regenerate login form event
// 监听重新生成登录表单事件（保留当前已填内容并重新绑定控件）
window.addEventListener('veilroom:identity', () => renderUserList(false));
window.addEventListener('regenerateLoginForm', () => {
	const loginFormContainer = document.getElementById('login-form');
	if (!loginFormContainer) return;

	const paste = loginFormContainer.querySelector('.invite-paste');
	const invitation = paste?.value || '';
	const prevUser = document.getElementById('userName');
	const prevRoom = document.getElementById('roomName');
	const prevPwd = document.getElementById('password');
	const prevToggle = document.getElementById('togglePasswordBtn');
	const snapshot = {
		userVal: prevUser ? prevUser.value : '',
		roomVal: prevRoom ? prevRoom.value : '',
		roomReadOnly: prevRoom ? prevRoom.readOnly : false,
		roomBg: prevRoom ? prevRoom.style.background : '',
		pwdVal: prevPwd ? prevPwd.value : '',
		pwdReadOnly: prevPwd ? prevPwd.readOnly : false,
		pwdType: prevPwd ? prevPwd.type : 'password',
		pwdBg: prevPwd ? prevPwd.style.background : '',
		pwdColor: prevPwd ? prevPwd.style.color : '',
		pwdPlaceholder: prevPwd ? prevPwd.placeholder : '',
		toggleDisplay: prevToggle ? prevToggle.style.display : ''
	};

	loginFormContainer.innerHTML = generateLoginForm(false);

	const nextUser = document.getElementById('userName');
	const nextRoom = document.getElementById('roomName');
	const nextPwd = document.getElementById('password');
	const nextToggle = document.getElementById('togglePasswordBtn');
	if (nextUser && snapshot.userVal) setNickname(nextUser, snapshot.userVal, isRandomNickname(prevUser));
	if (nextRoom && snapshot.roomVal) {
		nextRoom.value = snapshot.roomVal;
		nextRoom.readOnly = snapshot.roomReadOnly;
		nextRoom.style.background = snapshot.roomBg;
	}
	if (nextPwd) {
		if (snapshot.pwdVal || snapshot.pwdReadOnly) {
			nextPwd.value = snapshot.pwdVal;
			nextPwd.readOnly = snapshot.pwdReadOnly;
			nextPwd.style.background = snapshot.pwdBg;
			nextPwd.style.color = snapshot.pwdColor;
			nextPwd.placeholder = snapshot.pwdReadOnly && !snapshot.pwdVal.trim()
				? t('file.no_password_required', 'No password required')
				: snapshot.pwdPlaceholder;
		}
		if (snapshot.pwdReadOnly) {
			setPasswordVisibility(nextPwd, nextToggle, false);
			if (nextToggle) nextToggle.style.display = 'none';
		} else {
			setPasswordVisibility(nextPwd, nextToggle, snapshot.pwdType === 'text');
			if (nextToggle) nextToggle.style.display = snapshot.toggleDisplay;
		}
	}

	setupLoginFormControls(loginFormContainer, '');
	if (invitation && loginFormContainer.dataset.mode === 'join') {
		const next = loginFormContainer.querySelector('.invite-paste');
		next.value = invitation;
		next.dispatchEvent(new Event('input'));
	}
});

export function initFlipCard() {
	const guide = document.getElementById('flip-card');
	if (!guide) return;
	document.getElementById('help-btn').onclick = () => guide.showModal();
	document.getElementById('back-btn').onclick = () => guide.close();
	bindBackdropClose(guide);
}

// Show peer Safety Number verification modal
// 显示对端安全码验证模态框
export function showSafetyNumberModal({ room, peerId, userName = '', safetyNumber = '', cipherSuite = '' } = {}) {
	// Clean up existing modal and its document listeners if present
	const existing = document.querySelector('.safety-number-modal');
	if (existing) {
		existing._cleanup?.();
		existing.remove();
	}

	const normalizedSafetyNumber = typeof safetyNumber === 'string' ? safetyNumber.trim() : '';
	const peerName = (typeof userName === 'string' && userName.trim())
		? userName.trim()
		: t('ui.anonymous', 'Anonymous');
	const suite = (typeof cipherSuite === 'string' && cipherSuite.trim())
		? cipherSuite.trim()
		: t('security.default_cipher_suite', DEFAULT_CIPHER_SUITE);

	const safePeerName = escapeHTML(peerName);
	const safeSafetyNumber = escapeHTML(normalizedSafetyNumber);
	const safeSuite = escapeHTML(suite);
	const safeTitle = escapeHTML(t('security.safety_number_title', 'Safety Number'));
	const safePeerLabel = escapeHTML(t('security.safety_number_peer', 'Peer'));
	const safeCipherLabel = escapeHTML(t('security.cipher_suite_label', 'Cipher Suite'));
	const safePqBadge = escapeHTML(t('security.pq_badge', 'PQ'));
	const safeCloseLabel = escapeHTML(t('security.close', 'Close'));
	const safeCopyLabel = escapeHTML(t('security.copy_fingerprint', 'Copy Fingerprint'));
	const safeInstructions = escapeHTML(
		t(
			'security.safety_number_desc',
			'Compare all 8 groups below with {name} out-of-band (voice call, in person, or a separate trusted channel). An exact match confirms your post-quantum hybrid session has not been intercepted by an active MITM attack.'
		).replace('{name}', peerName)
	);

	const groups = normalizedSafetyNumber.split(/\s+/).filter(Boolean);
	const groupsHtml = groups
		.map((group) => `<span class="safety-number-group">${escapeHTML(group)}</span>`)
		.join('');

	const modal = document.createElement('dialog');
	modal.className = 'safety-number-modal';
	modal.setAttribute('role', 'dialog');
	modal.setAttribute('aria-modal', 'true');
	modal.setAttribute('aria-labelledby', 'safety-number-modal-title');

	modal.innerHTML = `
		<div class="safety-number-bg"></div>
		<div class="safety-number-card">
			<button type="button" class="safety-number-close" aria-label="${safeCloseLabel}">&times;</button>
			<h3 id="safety-number-modal-title" class="safety-number-title">
				<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>
				<span>${safeTitle}</span>
			</h3>
			<div class="safety-number-meta">
				<div class="safety-number-peer">
					<span class="safety-number-meta-label">${safePeerLabel}</span>
					<strong class="safety-number-peer-name">${safePeerName}</strong>
				</div>
				<div class="safety-number-cipher" aria-label="${safeCipherLabel}" data-cipher-suite="${safeSuite}">
					<span class="safety-number-pq-pill">${safePqBadge}</span>
					<span>${safeSuite}</span>
				</div>
			</div>
			<div class="safety-number-grid" data-safety-number="${safeSafetyNumber}" aria-label="${safeTitle}">
				${groupsHtml}
			</div>
			<p class="safety-number-instructions">${safeInstructions}</p>
			<div class="safety-number-actions">
				<button type="button" class="safety-number-copy-btn">${safeCopyLabel}</button>
			</div>
		</div>
	`;

	addCodeCheck(modal,room,peerId,normalizedSafetyNumber);
	let copyResetTimer = null;
	const closeModal = () => {
		clearTimeout(copyResetTimer);
		modal.close?.();
		modal.remove();
	};
	modal._cleanup = closeModal;
	modal.addEventListener(
		'close',
		() => {
			clearTimeout(copyResetTimer);
			modal.remove();
		},
		{ once: true }
	);

	const bgEl = modal.querySelector('.safety-number-bg');
	const closeBtn = modal.querySelector('.safety-number-close');
	const copyBtn = modal.querySelector('.safety-number-copy-btn');

	bgEl?.addEventListener('click', closeModal);
	closeBtn?.addEventListener('click', closeModal);
	copyBtn?.addEventListener('click', () => {
		const zh = getCurrentLanguage() === 'zh';
		const defaultLabel = t('security.copy_fingerprint', 'Copy Fingerprint');
		copyToClipboard(
			normalizedSafetyNumber,
			t('security.fingerprint_copied', 'Safety Number copied to clipboard!'),
			t('security.copy_fingerprint_failed', 'Copy failed, safety number:'),
			() => {
				clearTimeout(copyResetTimer);
				copyBtn.textContent = zh ? '✓ 已复制指纹' : '✓ Fingerprint copied';
				copyBtn.classList.add('copied');
				copyResetTimer = setTimeout(() => {
					copyBtn.textContent = defaultLabel;
					copyBtn.classList.remove('copied');
				}, 1800);
			}
		);
	});

	document.body.appendChild(modal);
	modal.showModal?.();
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => modal.classList.add('show'));
	} else {
		modal.classList.add('show');
	}

	closeBtn?.focus();
	return modal;
}

// Show security info modal
export function showSecurityInfoModal() {
	// Remove existing modal if present
	const existing = document.querySelector('.security-info-modal');
	if (existing) {
		existing._cleanup?.();
		existing.remove();
	}

	const modal = document.createElement('dialog');
	modal.className = 'security-info-modal';
	modal.setAttribute('aria-labelledby', 'security-modal-title');

	modal.innerHTML = `
		<div class="security-info-bg"></div>
		<div class="security-info-card">
			<button type="button" class="security-info-close" aria-label="${escapeHTML(t('security.close', 'Close'))}">&times;</button>
			<h3 id="security-modal-title">🛡️ ${escapeHTML(t('security.framework_title', 'Security Architecture'))}</h3>
			<p>${escapeHTML(t('security.framework_intro', 'VeilRoom protects messages and media end to end. A separate encrypted channel carries relay signaling.'))}</p>
			<div class="security-architecture-layers">
				<div class="security-layer-card">
					<div class="security-layer-header">
						<span class="security-layer-tag security-layer-tag-pq">${escapeHTML(t('security.p2p_layer_badge', 'PQ E2EE'))}</span>
						<strong>${escapeHTML(t('security.p2p_layer_title', 'Peer-to-Peer E2EE (Post-Quantum Hybrid)'))}</strong>
					</div>
					<small>${escapeHTML(t('security.p2p_layer_desc', 'X25519 + ML-KEM-768 (FIPS 203) + PBKDF2-SHA256 (210k) + HKDF-SHA256 + AES-256-GCM AEAD with directional anti-replay counters and 128-bit Safety Number verification.'))}</small>
				</div>
				<div class="security-layer-card">
					<div class="security-layer-header">
						<span class="security-layer-tag security-layer-tag-relay">${escapeHTML(t('security.relay_layer_badge', 'RELAY'))}</span>
						<strong>${escapeHTML(t('security.relay_layer_title', 'Relay Signaling Layer (Post-Quantum Hybrid)'))}</strong>
					</div>
					<small>${escapeHTML(t('security.relay_layer_desc', 'ML-DSA-65 (FIPS 204), X25519 + ML-KEM-768 and AES-256-GCM protect signaling. Cloudflare deployments use per-room Durable Objects with WebSocket Hibernation.'))}</small>
				</div>
			</div>
			<div class="security-highlights">
				<div class="security-highlight">
					<span>🔒 ${escapeHTML(t('security.zero_knowledge', 'What the relay sees'))}</span>
					<small>${escapeHTML(t('security.zero_knowledge_desc', 'The relay processes routing and meeting controls. It cannot read chat messages or decrypt media.'))}</small>
				</div>
				<div class="security-highlight">
					<span>💾 ${escapeHTML(t('security.no_storage', 'No chat archive'))}</span>
					<small>${escapeHTML(t('security.no_storage_desc', 'Messages exist only in memory, rooms disappear when empty'))}</small>
				</div>
				<div class="security-highlight">
					<span>🔐 ${escapeHTML(t('security.forward_secrecy', 'Ephemeral Forward Secrecy'))}</span>
					<small>${escapeHTML(t('security.forward_secrecy_desc', 'Fresh per-session hybrid keys and zero message history — offline users cannot retrieve past messages'))}</small>
				</div>
			</div>
		</div>
	`;

	const closeModal = () => {
		modal.close?.();
		modal.remove();
	};
	modal._cleanup = closeModal;
	modal.addEventListener('close', () => modal.remove(), { once: true });

	modal.querySelector('.security-info-bg')?.addEventListener('click', closeModal);
	modal.querySelector('.security-info-close')?.addEventListener('click', closeModal);

	document.body.appendChild(modal);
	modal.showModal?.();
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => modal.classList.add('show'));
	} else {
		modal.classList.add('show');
	}

	modal.querySelector('.security-info-close')?.focus();
	return modal;
}

// 设置侧边栏安全按钮点击事件
// Setup sidebar security info button click handler
export function setupSecurityInfoButton() {
	document.getElementById('sidebar-security-btn')?.addEventListener('click', showSecurityInfoModal);
}