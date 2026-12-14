import { installRoomPolicy, roomPolicy } from './meeting-policy.js';
// UI logic for NodeCrypt web client
// NodeCrypt 网页客户端的 UI 逻辑

import {
	createAvatarSVG
} from './util.avatar.js';
import {
	roomsData,
	activeRoomIndex,
	togglePrivateChat,
	exitRoom,
	clearRoomFileTransfers
} from './room.js';
import {
	escapeHTML
} from './util.string.js';
import {
	$id
} from './util.dom.js';
import {
	closeSettingsPanel
} from './util.settings.js';
import {
	t
} from './util.i18n.js';
import {
	updateChatInputStyle
} from './chat.js';
import {
	encryptShareData,
	decryptShareUrl
} from './util.crypto.js';

// Module-level guard flags to prevent duplicate global event listeners
// 模块级标志位，防止重复注册全局事件监听器
let mobileGlobalListenersBound = false;
let moreMenuGlobalListenerBound = false;
let moreMenuAnimating = false;

const DEFAULT_CIPHER_SUITE = 'X25519 + ML-KEM-768 · AES-256-GCM';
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

// Update the live connection status badge in-place without re-rendering the header
// 原地更新头部连接状态徽章，避免重绘整个标题栏
export function updateConnectionStatusBadge(state) {
	const badge = $id('connection-status-badge');
	if (!badge) return;
	const info = getConnectionStatusInfo(state);
	badge.className = `connection-status-badge status-${info.state}`;
	badge.dataset.state = info.state;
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

// Copy text to clipboard with fallback
// 复制文本到剪贴板（含降级处理）
function copyToClipboard(text, successMessage = t('action.copied', 'Copied to clipboard!'), errorPrefix = t('action.copy_failed', 'Copy failed, url:')) {
	if (!text) {
		window.addSystemMsg && window.addSystemMsg(t('action.nothing_to_copy', 'Nothing to copy'));
		return;
	}

	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(() => {
			window.addSystemMsg && window.addSystemMsg(successMessage);
		}).catch((error) => {
			console.error('Clipboard write failed:', error);
			showFallbackCopy(text, errorPrefix);
		});
	} else {
		showFallbackCopy(text, errorPrefix);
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
async function executeMenuAction(action, closeMenuCallback) {
	try {
		switch (action) {
			case 'share':
				await handleShareAction();
				break;
			case 'clear':
				handleClearChatAction();
				break;
			case 'exit':
				handleExitAction();
				break;
			default:
				console.warn('Unknown menu action:', action);
		}
	} catch (error) {
		console.error('Menu action failed:', error);
		window.addSystemMsg && window.addSystemMsg(t('action.action_failed', 'Action failed. Please try again.'));
	} finally {
		closeMenuCallback && closeMenuCallback();
	}
}

// Handle share action with AES-GCM encryption using URL hash fragment
// 使用AES-GCM加密和 URL Hash 片段处理分享操作（凭证不会发送到服务器）
async function handleShareAction() {
	const validation = validateRoomData(roomsData[activeRoomIndex]);
	if (!validation.valid) {
		window.addSystemMsg && window.addSystemMsg(`${t('action.cannot_share', 'Cannot share:')} ${validation.error}`);
		return;
	}

	const rd = roomsData[activeRoomIndex];
	const roomName = rd.roomName.trim();
	const password = rd.password || '';

	try {
		// Encrypt room name and password with AES-GCM
		const encryptedRoom = await encryptShareData(roomName);
		const encryptedPwd = password ? await encryptShareData(password) : '';

		// Put encrypted credentials in URL fragment (#...) so they are never sent in HTTP requests or server logs
		let url = `${location.origin}${location.pathname}#r=${encodeURIComponent(encryptedRoom)}`;
		if (encryptedPwd) {
			url += `&p=${encodeURIComponent(encryptedPwd)}`;
		}

		copyToClipboard(url, t('action.share_copied', 'Share link copied!'), t('action.copy_url_failed', 'Copy failed, url:'));
	} catch (error) {
		console.error('Share encryption failed:', error);
		window.addSystemMsg && window.addSystemMsg(t('action.share_failed', 'Failed to generate share link'));
	}
}

// Clear current room's chat history, DOM bubbles, and cached file transfers
// 一键清空当前房间的聊天记录与文件传输缓存
function handleClearChatAction() {
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;

	if (Array.isArray(rd.messages)) {
		rd.messages.length = 0;
	} else {
		rd.messages = [];
	}
	rd._emptyRoomNoticeShown = false;

	const chatArea = $id('chat-area');
	if (chatArea) {
		chatArea.innerHTML = '';
	}

	const clearKey = rd.roomId !== undefined && rd.roomId !== null ? rd.roomId : activeRoomIndex;
	clearRoomFileTransfers(clearKey);

	if (window.addSystemMsg) {
		window.addSystemMsg(t('system.chat_cleared', 'Chat history and cached transfers cleared.'));
	}
}

// Handle exit action
// 处理退出操作
function handleExitAction() {
	try {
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
	let roomName = rd ? rd.roomName : 'Room';
	let onlineCount = rd && rd.userList ? rd.userList.length : 0;
	if (rd && rd.userList && !rd.userList.some(u => u.clientId === rd.myId)) {
		onlineCount += 1;
	}
	const safeRoomName = escapeHTML(roomName);
	const statusInfo = getConnectionStatusInfo(rd ? rd.connectionState : 'connected');
	const safeStatusLabel = escapeHTML(statusInfo.label);

	headerEl.innerHTML = `<button class="mobile-menu-btn" id="mobile-menu-btn" aria-label="Open Sidebar"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><path fill-rule="evenodd" clip-rule="evenodd" d="M21.4498 10.275L11.9998 3.1875L2.5498 10.275L2.9998 11.625H3.7498V20.25H20.2498V11.625H20.9998L21.4498 10.275ZM5.2498 18.75V10.125L11.9998 5.0625L18.7498 10.125V18.75H14.9999V14.3333L14.2499 13.5833H9.74988L8.99988 14.3333V18.75H5.2498ZM10.4999 18.75H13.4999V15.0833H10.4999V18.75Z" fill="#808080"></path></g></svg></button><div class="main-header-center" id="main-header-center"><div class="main-header-flex"><div class="group-title group-title-bold">#${safeRoomName}</div><span class="main-header-members">${onlineCount} ${t('ui.members', 'members')}</span><span class="connection-status-badge status-${statusInfo.state}" id="connection-status-badge" data-state="${statusInfo.state}" role="status" aria-live="polite"><span class="connection-status-dot"></span><span class="connection-status-text">${safeStatusLabel}</span></span></div></div><div class="main-header-actions"><button class="more-btn" id="more-btn" aria-label="More Options"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><circle cx="12" cy="6" r="1.5" fill="#808080"></circle><circle cx="12" cy="12" r="1.5" fill="#808080"></circle><circle cx="12" cy="18" r="1.5" fill="#808080"></circle></g></svg></button><button class="mobile-info-btn" id="mobile-info-btn" aria-label="Open Members"><svg width="35px" height="35px" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g id="SVGRepo_bgCarrier" stroke-width="0"></g><g id="SVGRepo_tracerCarrier" stroke-linecap="round" stroke-linejoin="round"></g><g id="SVGRepo_iconCarrier"><path fill-rule="evenodd" clip-rule="evenodd" d="M16.0603 18.307C14.89 19.0619 13.4962 19.5 12 19.5C10.5038 19.5 9.10996 19.0619 7.93972 18.307C8.66519 16.7938 10.2115 15.75 12 15.75C13.7886 15.75 15.3349 16.794 16.0603 18.307ZM17.2545 17.3516C16.2326 15.5027 14.2632 14.25 12 14.25C9.73663 14.25 7.76733 15.5029 6.74545 17.3516C5.3596 15.9907 4.5 14.0958 4.5 12C4.5 7.85786 7.85786 4.5 12 4.5C16.1421 4.5 19.5 7.85786 19.5 12C19.5 14.0958 18.6404 15.9908 17.2545 17.3516ZM21 12C21 16.9706 16.9706 21 12 21C7.02944 21 3 16.9706 3 12C3 7.02944 7.02944 3 12 3C16.9706 3 21 7.02944 21 12ZM12 12C13.2426 12 14.25 10.9926 14.25 9.75C14.25 8.50736 13.2426 7.5 12 7.5C10.7574 7.5 9.75 8.50736 9.75 9.75C9.75 10.9926 10.7574 12 12 12ZM12 13.5C14.0711 13.5 15.75 11.8211 15.75 9.75C15.75 7.67893 14.0711 6 12 6C9.92893 6 8.25 7.67893 8.25 9.75C8.25 11.8211 9.92893 13.5 12 13.5Z" fill="#808080"></path></g></svg></button><div class="more-menu" id="more-menu"><div class="more-menu-item" data-action="share">${t('action.share', 'Share')}</div><div class="more-menu-item" data-action="clear">${t('action.clear_chat', 'Clear Chat & Cache')}</div><div class="more-menu-item" data-action="exit">${t('action.exit', 'Quit')}</div></div></div>`;
	setupMoreBtnMenu();
	setupMobileUIHandlers();
}

// Check if current viewport is mobile
function isMobileViewport() {
	return window.innerWidth <= 768;
}

// Update mobile header buttons and drawer visibility using current DOM elements
function updateMobileBtnDisplay() {
	const sidebar = document.getElementById('sidebar');
	const rightbar = document.getElementById('rightbar');
	const mobileMenuBtn = document.getElementById('mobile-menu-btn');
	const mobileInfoBtn = document.getElementById('mobile-info-btn');
	const sidebarMask = document.getElementById('mobile-sidebar-mask');
	const rightbarMask = document.getElementById('mobile-rightbar-mask');

	if (isMobileViewport()) {
		if (mobileMenuBtn) mobileMenuBtn.style.display = 'flex';
		if (mobileInfoBtn) mobileInfoBtn.style.display = 'flex';
	} else {
		if (mobileMenuBtn) mobileMenuBtn.style.display = 'none';
		if (mobileInfoBtn) mobileInfoBtn.style.display = 'none';
		if (sidebar) sidebar.classList.remove('mobile-open');
		if (rightbar) rightbar.classList.remove('mobile-open');
		if (sidebarMask) sidebarMask.classList.remove('active');
		if (rightbarMask) rightbarMask.classList.remove('active');
	}
}

// Global document click handler for closing sidebars (registered once)
function handleGlobalSidebarClick(ev) {
	const sidebar = document.getElementById('sidebar');
	const rightbar = document.getElementById('rightbar');
	const settingsSidebar = document.getElementById('settings-sidebar');
	const mobileMenuBtn = document.getElementById('mobile-menu-btn');
	const mobileInfoBtn = document.getElementById('mobile-info-btn');
	const sidebarMask = document.getElementById('mobile-sidebar-mask');
	const rightbarMask = document.getElementById('mobile-rightbar-mask');
	const settingsBtn = $id('settings-btn');
	const settingsBackBtn = $id('settings-back-btn');

	const isSettingsButtonClick = settingsBtn && settingsBtn.contains(ev.target);
	const isSettingsBackButtonClick = settingsBackBtn && settingsBackBtn.contains(ev.target);

	if (settingsSidebar && (settingsSidebar.classList.contains('open') || settingsSidebar.classList.contains('mobile-open'))) {
		if (!settingsSidebar.contains(ev.target) && !isSettingsButtonClick && !isSettingsBackButtonClick) {
			closeSettingsPanel();
		}
	}

	if (isMobileViewport()) {
		if (sidebar && sidebar.classList.contains('mobile-open')) {
			const isMenuBtnClick = mobileMenuBtn && mobileMenuBtn.contains(ev.target);
			if (!sidebar.contains(ev.target) && !isMenuBtnClick) {
				sidebar.classList.remove('mobile-open');
				if (sidebarMask) sidebarMask.classList.remove('active');
			}
		}
		if (rightbar && rightbar.classList.contains('mobile-open')) {
			const isInfoBtnClick = mobileInfoBtn && mobileInfoBtn.contains(ev.target);
			if (!rightbar.contains(ev.target) && !isInfoBtnClick) {
				rightbar.classList.remove('mobile-open');
				if (rightbarMask) rightbarMask.classList.remove('active');
			}
		}
	}
}

// Setup mobile UI event handlers
// 设置移动端 UI 事件处理
export function setupMobileUIHandlers() {
	const sidebar = document.getElementById('sidebar');
	const rightbar = document.getElementById('rightbar');
	const settingsSidebar = document.getElementById('settings-sidebar');
	const mobileMenuBtn = document.getElementById('mobile-menu-btn');
	const mobileInfoBtn = document.getElementById('mobile-info-btn');
	const sidebarMask = document.getElementById('mobile-sidebar-mask');
	const rightbarMask = document.getElementById('mobile-rightbar-mask');

	updateMobileBtnDisplay();

	if (mobileMenuBtn && sidebar && sidebarMask) {
		mobileMenuBtn.onclick = function(e) {
			e.stopPropagation();
			sidebar.classList.add('mobile-open');
			sidebarMask.classList.add('active');
		};
		sidebarMask.onclick = function() {
			if (settingsSidebar && settingsSidebar.classList.contains('mobile-open')) {
				closeSettingsPanel();
			} else {
				sidebar.classList.remove('mobile-open');
				sidebarMask.classList.remove('active');
			}
		};
	}

	if (mobileInfoBtn && rightbar && rightbarMask) {
		mobileInfoBtn.onclick = function(e) {
			e.stopPropagation();
			rightbar.classList.add('mobile-open');
			rightbarMask.classList.add('active');
		};
		rightbarMask.onclick = function() {
			rightbar.classList.remove('mobile-open');
			rightbarMask.classList.remove('active');
		};
	}

	// Register window/document listeners ONCE to prevent memory/handler leaks across re-renders
	if (!mobileGlobalListenersBound) {
		mobileGlobalListenersBound = true;
		window.addEventListener('resize', updateMobileBtnDisplay);
		document.addEventListener('click', handleGlobalSidebarClick);
	}
}

// Render the user/member list
// 渲染用户/成员列表
export function renderUserList(updateHeader = false) {
	const userListEl = $id('member-list');
	if (!userListEl) return;
	userListEl.innerHTML = '';
	const rd = roomsData[activeRoomIndex];
	if (!rd) return;
	const me = rd.userList.find(u => u.clientId === rd.myId);
	const others = rd.userList.filter(u => u.clientId !== rd.myId);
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
	if (me) userListEl.appendChild(createUserItem(me, true));
	others.forEach(u => userListEl.appendChild(createUserItem(u, false)));
	if (updateHeader) {
		renderMainHeader()
	}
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
			verifyBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				showSafetyNumberModal({
					userName: rawName,
					safetyNumber,
					cipherSuite
				});
			});
		}
		div.onclick = () => togglePrivateChat(user.clientId, rawName);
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
}

// Close the current 'more' menu
function closeMoreMenu() {
	const menu = $id('more-menu');
	if (!menu || !menu.classList.contains('open') || moreMenuAnimating) return;
	moreMenuAnimating = true;
	menu.classList.remove('open');
	menu.classList.add('close');
	setTimeout(() => {
		const currentMenu = $id('more-menu');
		if (currentMenu && currentMenu.classList.contains('close')) {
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
			executeMenuAction(action, closeMoreMenu);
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
	if (!container) return;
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

	installRoomPolicy(container.closest('form') || container.querySelector('form'), container.querySelector('.room-policy-open'));
	const randomBtn = container.querySelector('#randomNodeBtn' + idPrefix);
	if (randomBtn) {
		randomBtn.onclick = () => fillRandomNode(idPrefix);
	}
}

// Login form submit handler
// 登录表单提交处理函数
export function loginFormHandler(modal) {
	return function(e) {
		e.preventDefault();
		let userName, roomName, password, btn, roomInput, warnTip;
		if (modal) {
			userName = document.getElementById('userName-modal').value.trim();
			roomName = document.getElementById('roomName-modal').value.trim();
			password = document.getElementById('password-modal').value.trim();
			btn = modal.querySelector('.login-btn');
			roomInput = document.getElementById('roomName-modal')
		} else {
			userName = document.getElementById('userName').value.trim();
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
				roomInput.style.border = '1.5px solid #e74c3c';
				roomInput.style.background = '#fff6f6';
				warnTip = document.createElement('div');
				warnTip.style.color = '#e74c3c';
				warnTip.style.fontSize = '13px';
				warnTip.style.marginTop = '4px';
				warnTip.textContent = t('ui.node_exists', 'Room already exists');
				roomInput.parentNode.appendChild(warnTip);
				roomInput._warnTip = warnTip;
				roomInput.focus()
			}			if (btn) {
				btn.disabled = false;
				btn.innerText = t('ui.enter', 'ENTER')
			}
			return
		}		if (btn) {
			btn.disabled = true;
			btn.innerText = t('ui.connecting', 'Connecting...')
		}
		window.joinRoom(userName, roomName, password, modal, function(success) {
			if (!success && btn) {
				btn.disabled = false;
				btn.innerText = t('ui.enter', 'ENTER');
			}
		}, roomPolicy(e.currentTarget))
	}
}

// 生成登录表单HTML
// Generate login form HTML
export function generateLoginForm(isModal = false) {
	const idPrefix = isModal ? '-modal' : '';
	const showPwdLabel = escapeHTML(t('ui.show_password', 'Show password'));
	return `		<div class="input-group">
			<input id="userName${idPrefix}" type="text" autocomplete="username" required minlength="1" maxlength="32" placeholder="">
			<label for="userName${idPrefix}" class="floating-label">${t('ui.username', 'Username')}</label>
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
	const modal = document.createElement('div');
	modal.className = 'login-modal';
	modal.innerHTML = `<div class="login-modal-bg"></div><div class="login-modal-card"><button class="login-modal-close login-modal-close-abs">&times;</button><h1>${t('ui.enter_node', 'Enter a Room')}</h1><form id="login-form-modal">${generateLoginForm(true)}</form></div>`;
	document.body.appendChild(modal);
	modal.querySelector('.login-modal-close').onclick = () => modal.remove();
	setupLoginFormControls(modal, '-modal');
	const form = modal.querySelector('#login-form-modal');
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
		const roomInput = document.getElementById('roomName' + formPrefix);
		if (roomInput) {
			roomInput.value = roomValue;
			roomInput.readOnly = true;
			roomInput.style.background = isPlaintext ? '#fff9e6' : '#f5f5f5';
		}

		// Always lock password field when coming from a share link
		const pwdInput = document.getElementById('password' + formPrefix);
		const toggleBtn = document.getElementById('togglePasswordBtn' + formPrefix);
		if (pwdInput) {
			pwdInput.value = pwdValue;
			pwdInput.readOnly = true;
			pwdInput.style.background = isPlaintext ? '#fff9e6' : '#f5f5f5';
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
window.addEventListener('regenerateLoginForm', () => {
	const loginFormContainer = document.getElementById('login-form');
	if (!loginFormContainer) return;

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
	if (nextUser && snapshot.userVal) nextUser.value = snapshot.userVal;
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
});

// 初始化翻转卡片功能
// Initialize flip card functionality
export function initFlipCard() {
	const flipCard = document.getElementById('flip-card');
	const helpBtn = document.getElementById('help-btn');
	const backBtn = document.getElementById('back-btn');

	if (!flipCard || !helpBtn || !backBtn) return;

	const flipCardInner = flipCard.querySelector('.flip-card-inner');
	if (!flipCardInner) return;

	// 翻转状态
	let isFlipped = false;

	// 简单的翻转函数
	function toggleFlip() {
		isFlipped = !isFlipped;
		if (isFlipped) {
			flipCardInner.classList.add('flipped');
		} else {
			flipCardInner.classList.remove('flipped');
		}
	}

	// 帮助按钮点击事件
	helpBtn.addEventListener('click', (e) => {
		e.preventDefault();
		e.stopPropagation();
		toggleFlip();
	});

	// 返回按钮点击事件
	backBtn.addEventListener('click', (e) => {
		e.preventDefault();
		e.stopPropagation();
		toggleFlip();
	});
}

// Show peer Safety Number verification modal
// 显示对端安全码验证模态框
export function showSafetyNumberModal({ userName = '', safetyNumber = '', cipherSuite = '' } = {}) {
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

	const modal = document.createElement('div');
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

	let isClosing = false;
	let closeTimer = null;

	const handleEsc = (e) => {
		if (e.key === 'Escape') closeModal();
	};

	const cleanup = () => {
		document.removeEventListener('keydown', handleEsc);
		if (closeTimer !== null) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
	};

	const closeModal = () => {
		if (isClosing) return;
		isClosing = true;
		cleanup();
		modal.classList.add('closing');
		closeTimer = setTimeout(() => {
			closeTimer = null;
			modal.remove();
		}, 300);
	};

	modal._cleanup = cleanup;
	document.addEventListener('keydown', handleEsc);

	const bgEl = modal.querySelector('.safety-number-bg');
	const closeBtn = modal.querySelector('.safety-number-close');
	const copyBtn = modal.querySelector('.safety-number-copy-btn');

	bgEl?.addEventListener('click', closeModal);
	closeBtn?.addEventListener('click', closeModal);
	copyBtn?.addEventListener('click', () => {
		copyToClipboard(
			normalizedSafetyNumber,
			t('security.fingerprint_copied', 'Safety Number copied to clipboard!'),
			t('security.copy_fingerprint_failed', 'Copy failed, safety number:')
		);
	});

	document.body.appendChild(modal);
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => modal.classList.add('show'));
	} else {
		modal.classList.add('show');
	}

	closeBtn?.focus();
	return modal;
}

// 显示安全信息模态框
// Show security info modal
export function showSecurityInfoModal() {
	// Remove existing modal and its document listeners if present
	const existing = document.querySelector('.security-info-modal');
	if (existing) {
		existing._cleanup?.();
		existing.remove();
	}

	const modal = document.createElement('div');
	modal.className = 'security-info-modal';
	modal.setAttribute('role', 'dialog');
	modal.setAttribute('aria-modal', 'true');
	modal.setAttribute('aria-labelledby', 'security-modal-title');

	modal.innerHTML = `
		<div class="security-info-bg"></div>
		<div class="security-info-card">
			<button type="button" class="security-info-close" aria-label="${escapeHTML(t('security.close', 'Close'))}">&times;</button>
			<h3 id="security-modal-title">🛡️ ${escapeHTML(t('security.framework_title', 'Security Architecture'))}</h3>
			<p>${escapeHTML(t('security.framework_intro', 'NodeCrypt uses full-stack Post-Quantum Hybrid cryptography, separating peer-to-peer E2EE from the zero-knowledge relay signaling layer:'))}</p>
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
					<small>${escapeHTML(t('security.relay_layer_desc', 'TLS 1.3 + ML-DSA-65 (FIPS 204) + X25519 + ML-KEM-768 + AES-256-GCM over per-room sharded Durable Objects (with WebSocket Hibernation), carrying only routing metadata and E2EE ciphertexts; the server remains zero-knowledge.'))}</small>
				</div>
			</div>
			<div class="security-highlights">
				<div class="security-highlight">
					<span>🔒 ${escapeHTML(t('security.zero_knowledge', 'Zero Knowledge'))}</span>
					<small>${escapeHTML(t('security.zero_knowledge_desc', 'Server only relays routing metadata and E2EE ciphertexts — never plaintext or peer session keys'))}</small>
				</div>
				<div class="security-highlight">
					<span>💾 ${escapeHTML(t('security.no_storage', 'No Storage'))}</span>
					<small>${escapeHTML(t('security.no_storage_desc', 'Messages exist only in memory, rooms disappear when empty'))}</small>
				</div>
				<div class="security-highlight">
					<span>🔐 ${escapeHTML(t('security.forward_secrecy', 'Ephemeral Forward Secrecy'))}</span>
					<small>${escapeHTML(t('security.forward_secrecy_desc', 'Fresh per-session hybrid keys and zero message history — offline users cannot retrieve past messages'))}</small>
				</div>
			</div>
		</div>
	`;

	let isClosing = false;
	let closeTimer = null;

	// ESC listener (define before closeModal)
	const handleEsc = (e) => {
		if (e.key === 'Escape') closeModal();
	};

	const cleanup = () => {
		document.removeEventListener('keydown', handleEsc);
		if (closeTimer !== null) {
			clearTimeout(closeTimer);
			closeTimer = null;
		}
	};

	// Close function (unified cleanup for ESC listener)
	const closeModal = () => {
		if (isClosing) return;
		isClosing = true;
		cleanup();
		modal.classList.add('closing');
		closeTimer = setTimeout(() => {
			closeTimer = null;
			modal.remove();
		}, 300);
	};

	modal._cleanup = cleanup;
	document.addEventListener('keydown', handleEsc);

	// Event bindings
	modal.querySelector('.security-info-bg')?.addEventListener('click', closeModal);
	modal.querySelector('.security-info-close')?.addEventListener('click', closeModal);

	document.body.appendChild(modal);
	if (typeof requestAnimationFrame === 'function') {
		requestAnimationFrame(() => modal.classList.add('show'));
	} else {
		modal.classList.add('show');
	}

	// Focus management
	modal.querySelector('.security-info-close')?.focus();
	return modal;
}

// 设置侧边栏安全按钮点击事件
// Setup sidebar security info button click handler
export function setupSecurityInfoButton() {
	document.getElementById('sidebar-security-btn')?.addEventListener('click', showSecurityInfoModal);
}