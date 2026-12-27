import { hasRecipients, nextNote, storedNote } from './chat-actions.js';
// 导入 NodeCrypt 模块（加密功能模块）
// Import the NodeCrypt module (used for encryption)
import './NodeCrypt.js';
import { bindVerification } from './release-dialog.js';

// 导入全局错误处理（自动注册全局监听器）
// Import global error handling (auto-registers global listeners)
import './util.error.js';

// 导入用户和消息工具模块（确保被打包）
// Import user and message utilities (ensure they're bundled)
import './util.user.js';
import './util.message.js';

// 从 util.file.js 中导入设置文件发送的函数
// Import setupFileSend function from util.file.js
import {
	setupFileSend,
	handleFileMessage,
	downloadFile
} from './util.file.js';

// 从 util.image.js 中导入图片处理功能
// Import image processing functions from util.image.js
import {
	setupImagePaste,
	MAX_IMAGE_DATA_URL_CHARS
} from './util.image.js';

// 从 util.emoji.js 中导入设置表情选择器的函数
// Import setupEmojiPicker function from util.emoji.js
import {
	setupEmojiPicker
} from './util.emoji.js';

// 从 util.settings.js 中导入设置面板的功能函数
// Import functions for settings panel from util.settings.js
import {
	openSettingsPanel,   // 打开设置面板 / Open settings panel
	closeSettingsPanel,  // 关闭设置面板 / Close settings panel
	initSettings,         // 初始化设置 / Initialize settings
	notifyMessage         // 通知信息提示 / Display notification message
} from './util.settings.js';
import { getCurrentLanguage, t, updateStaticTexts } from './util.i18n.js';

// 从 util.theme.js 中导入主题功能函数
// Import theme functions from util.theme.js
import {
	initTheme            // 初始化主题 / Initialize theme
} from './util.theme.js';

// 从 util.colorMode.js 中导入颜色模式功能函数
// Import color mode functions from util.colorMode.js
import {
	initColorMode        // 初始化颜色模式 / Initialize color mode
} from './util.colorMode.js';

// 从 util.security.js 中导入安全功能函数
// Import security functions from util.security.js
import {
	initScreenshotProtection  // 初始化截图保护 / Initialize screenshot protection
} from './util.security.js';

import { setupEntry } from './entry.js';


// 从 util.dom.js 中导入常用 DOM 操作函数
// Import common DOM manipulation functions from util.dom.js
import {
	$,         // 简化的 document.querySelector / Simplified selector
	$id,       // document.getElementById 的简写 / Shortcut for getElementById
	removeClass // 移除类名 / Remove a CSS class
} from './util.dom.js';

// 从 room.js 中导入房间管理相关变量和函数
// Import room-related variables and functions from room.js
import {
	setupRoomCalls,
	appendRoomSystemMsg,
	roomsData,         // 当前所有房间的数据 / Data of all rooms
	activeRoomIndex,   // 当前激活的房间索引 / Index of the active room
	joinRoom,          // 加入房间的函数 / Function to join a room
	pushMessage        // 推送消息到房间历史 / Push message to room history
} from './room.js';

// 从 chat.js 中导入聊天功能相关的函数
// Import chat-related functions from chat.js
import {
	addMsg,               // 添加普通消息到聊天窗口 / Add a normal message to chat
	addOtherMsg,          // 添加其他用户消息 / Add message from other users
	addSystemMsg,         // 添加系统消息 / Add a system message
	setupImagePreview,    // 设置图片预览功能 / Setup image preview
	setupMessageCopy,     // 设置消息复制功能 / Setup message copy
	setupInputPlaceholder, // 设置输入框的占位提示 / Setup placeholder for input box
	autoGrowInput         // 自动调整输入框高度 / Auto adjust input height
} from './chat.js';

// 从 ui.js 中导入 UI 界面相关的功能
// Import user interface functions from ui.js
import {
	renderUserList,       // 渲染用户列表 / Render user list
	renderMainHeader,     // 渲染主标题栏 / Render main header
	setupMoreBtnMenu,     // 设置更多按钮的下拉菜单 / Setup "more" button menu
	preventSpaceInput,    // 防止输入空格 / Prevent space input in form fields
	preventPasswordSpaces, // 禁止密码首尾空白 / Prevent leading/trailing spaces in password fields
	loginFormHandler,     // 登录表单提交处理器 / Login form handler
	openLoginModal,       // 打开登录窗口 / Open login modal
	setupTabs,            // 设置页面标签切换 / Setup tab switching
	autofillRoomPwd,      // 自动填充房间密码 / Autofill room password
	initLoginForm,        // 初始化登录表单 / Initialize login form
	initFlipCard,         // 初始化翻转卡片功能 / Initialize flip card functionality
	setupSecurityInfoButton // 设置安全信息按钮 / Setup security info button
} from './ui.js';

// Enable debug logging only on local dev hosts or when ?debug=1 is explicitly passed
// 仅在本地开发环境或显式传入 ?debug=1 时开启调试日志，避免生产控制台泄露明文消息
function isDebugEnabled() {
	try {
		const host = window.location.hostname;
		if (host === 'localhost' || host === '127.0.0.1') {
			return true;
		}
		const params = new URLSearchParams(window.location.search);
		return params.get('debug') === '1';
	} catch {
		return false;
	}
}

// 设置全局配置参数
// Set global configuration parameters
window.config = {
	wsAddress: `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}`, // WebSocket 服务器地址 / WebSocket server address
	debug: isDebugEnabled()           // 生产环境默认关闭调试日志 / Disabled in production by default
};

// 在文档开始加载前就初始化语言设置，防止闪烁
// Initialize language settings before document starts loading
initSettings();
updateStaticTexts();

// 把一些函数挂载到 window 对象上供其他模块使用
// Expose functions to the global window object for accessibility
window.addSystemMsg = addSystemMsg;
window.addOtherMsg = addOtherMsg;
window.joinRoom = joinRoom;
window.notifyMessage = notifyMessage;
window.setupEmojiPicker = setupEmojiPicker;
window.handleFileMessage = handleFileMessage;
window.downloadFile = downloadFile;

// 当 DOM 内容加载完成后执行初始化逻辑
// Run initialization logic when the DOM content is fully loaded
function startRoom() {
	setupEntry();
	bindVerification(document.getElementById('verify-build'));

	// 移除预加载样式类，允许过渡效果
	// Remove preload class to allow transitions
	setTimeout(() => {
		document.body.classList.remove('preload');
	}, 300);

	// 初始化登录表单 / Initialize login form
	initLoginForm();
	setupRoomCalls();
	document.getElementById('startup-retry')?.remove();
	document.body.removeAttribute('data-starting');
	document.dispatchEvent(new Event('veilroom-ready'));

	const loginForm = $id('login-form');               // 登录表单 / Login form

	if (loginForm) {
		// 监听登录表单提交事件 / Listen to login form submission
		loginForm.addEventListener('submit', loginFormHandler(null))
	}

	for (const node of document.querySelectorAll('.join-room,#sidebar-security-btn')) {
		node.setAttribute('role','button');
		node.tabIndex = 0;
		node.onkeydown = e => {
			if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); node.click(); }
		};
	}
	const joinBtn = $('.join-room'); // 加入房间按钮 / Join room button
	if (joinBtn) {
		joinBtn.onclick = openLoginModal; // 点击打开登录窗口 / Click to open login modal
	}
	// 阻止用户名/房间名输入空白及不安全字符；密码仅禁止首尾空白并允许强密码符号
	// Guard username/roomName inputs; only trim leading/trailing spaces on password fields
	preventSpaceInput($id('userName'));
	preventSpaceInput($id('roomName'));
	preventPasswordSpaces($id('password'));
	initScreenshotProtection();
	
	// 初始化翻转卡片功能 / Initialize flip card functionality
	initFlipCard();
	
	// 初始化辅助功能和界面设置
	// Initialize autofill, input placeholders, and menus
	autofillRoomPwd();
	window.addEventListener('hashchange', () => {
		const parts = new URLSearchParams(location.hash.slice(1));
		if (!parts.has('i') && !parts.has('invite')) return;
		// A fragment-only navigation keeps this document alive. Never replace
		// an active meeting or an invitation already being redeemed.
		if (document.querySelector('dialog[open]') || !loginForm.getClientRects().length) {
			history.replaceState({}, '', location.pathname);
			return;
		}
		loginForm.cancelEntry?.();
		autofillRoomPwd();
	});
	setupInputPlaceholder();
	setupMoreBtnMenu();
	setupSecurityInfoButton(); // 设置安全信息按钮 / Setup security info button

	setupImagePreview();
	setupMessageCopy();
	setupEmojiPicker();
	// 由于我们已经在DOM加载前预先初始化了语言设置，这里不需要重复初始化
	// initSettings();
	// updateStaticTexts(); // 在初始化设置后更新静态文本 / Update static texts after initializing settings
	initColorMode(); // 初始化颜色模式（深色/浅色）/ Initialize color mode (dark/light)
	initTheme(); // 初始化主题 / Initialize theme
	
	const settingsBtn = $id('settings-btn'); // 设置按钮 / Settings button
	if (settingsBtn) {
		settingsBtn.onclick = (e) => {
			e.stopPropagation();  // 阻止事件冒泡 / Stop event from bubbling
			openSettingsPanel(); // 打开设置面板 / Open settings panel
		}
	}

	// 设置返回按钮事件处理 / Settings back button event handler
	const settingsBackBtn = $id('settings-back-btn');
	if (settingsBackBtn) {
		settingsBackBtn.onclick = (e) => {
			e.stopPropagation();
			closeSettingsPanel(); // 关闭设置面板 / Close settings panel
		}
	}
	// 点击其他地方时关闭设置面板 (已移除，因为现在使用侧边栏形式)
	// Close settings panel when clicking outside (removed since we now use sidebar format)
	const input = document.querySelector('.input-message-input'); // 消息输入框 / Message input box
	
	// 设置图片粘贴功能
	// Setup image paste functionality
	const imagePasteHandler = setupImagePaste('.input-message-input');
	window.addEventListener('nodecrypt:discard-draft', () => {
		imagePasteHandler?.clearImages();
		autoGrowInput();
	});
	
	if (input) {
		if (!window.matchMedia('(pointer: coarse)').matches) input.focus();
		input.addEventListener('keydown', (e) => {
			// 按下 Enter 键并且不按 Shift，表示发送消息
			// Pressing Enter (without Shift) sends the message
			if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
				e.preventDefault();
				sendMessage();
			}
		});
	}
	
	// Show a one-time notice per empty-room period when sending without online peers
	// 房间内暂无其他在线成员时，每个空房周期提示一次消息不会离线留存
	function maybeNotifyEmptyRoom(rd) {
		if (!rd || hasRecipients(rd) || rd.failedPeerIds.size) return;
		if (!rd._emptyRoomNoticeShown) {
			rd._emptyRoomNoticeShown = true;
			addSystemMsg(getCurrentLanguage() === 'zh'
				? '暂无已验证成员。消息仅在本机可见，不会补发。'
				: 'No authenticated members yet. Messages stay on this device and will not be forwarded later.');
		}
	}

	// Encrypt and send a private message/file payload to a target peer (locked snapshot when provided)
	// 加密并发送私聊消息或文件载荷，返回布尔发送结果
	function sendPrivatePayload(rd, msgType, data, isFile = false, targetOverride = null, note = null) {
		const targetId = targetOverride ? targetOverride.targetId : rd.privateChatTargetId;
		const targetName = targetOverride ? targetOverride.targetName : rd.privateChatTargetName;
		if (rd.privateChatPaused && targetId === rd.privateChatTargetId) return false;
		if (!targetId || typeof rd.chat.isPeerSecured !== 'function' || !rd.chat.isPeerSecured(targetId)) {
			const failedPrefix = isFile
				? t('system.private_file_failed', 'Cannot send private file to')
				: t('system.private_message_failed', 'Cannot send private message to');
			appendRoomSystemMsg(rd, `${failedPrefix} ${targetName || ''}. ${t('system.user_not_connected', 'User might not be fully connected.')}`);
			return false;
		}

		const sent = Boolean(rd.chat.sendPrivateMessage(targetId, msgType, data, note));
		if (!sent && !isFile) {
			appendRoomSystemMsg(rd, t('system.send_failed', 'Message failed to send. It may be too large or the connection was lost.'));
		}
		return sent;
	}

	// 发送消息的统一函数
	// Unified function to send messages
	function sendMessage() {
		if (imagePasteHandler?.hasPending()) {
			addSystemMsg(getCurrentLanguage() === 'zh'
				? '图片仍在处理中，完成后请再次发送。'
				: 'Images are still being prepared. Send again when ready.');
			return false;
		}
		const text = input.innerText.trim(); // 获取输入的文本 / Get input text
		const images = imagePasteHandler ? imagePasteHandler.getCurrentImages() : []; // 获取所有图片

		if (!text && images.length === 0) return false; // 如果没有文本且没有图片，则不发送
		const rd = roomsData[activeRoomIndex]; // 当前房间数据 / Current room data

		if (!rd || !rd.chat) {
			addSystemMsg(t('system.not_connected', 'Not connected to room. Waiting to reconnect...'));
			return false;
		}

		if (rd.privateChatPaused || input?.closest('[inert]')) return false;
		if (typeof rd.chat.isOpen === 'function' && !rd.chat.isOpen()) {
			addSystemMsg(t('system.not_connected', 'Not connected to room. Waiting to reconnect...'));
			return false;
		}

		let allSent = true;
		let anySent = false;

		if (images.length > 0) {
			// Split multi-image pastes when combined size exceeds the ~180 KB single-message budget
			// 多张粘贴图片合计超过约 180 KB 预算时逐张拆分发送，避免超过 512 KB 帧上限被丢弃
			const totalImageChars = images.reduce((sum, img) => sum + (img ? img.length : 0), 0);
			const payloads = (images.length > 1 && totalImageChars > MAX_IMAGE_DATA_URL_CHARS)
				? images.map((img, idx) => ({
					text: idx === 0 ? (text || '') : '',
					images: [img]
				}))
				: [{
					text: text || '',
					images
				}];

			for (const messageContent of payloads) {
				const note = nextNote(rd);
				if (rd.privateChatTargetId) {
					const sent = sendPrivatePayload(rd, 'image_private', messageContent, false, null, note);
					if (!sent) {
						allSent = false;
						break;
					}
					addMsg(messageContent, false, 'image_private', null, null, note);
					anySent = true;
				} else {
					const sent = Boolean(rd.chat.sendChannelMessage('image', messageContent, note));
					if (!sent) {
						addSystemMsg(t('system.send_failed', 'Message failed to send. It may be too large or the connection was lost.'));
						allSent = false;
						break;
					}
					addMsg(messageContent, false, 'image', null, null, note);
					maybeNotifyEmptyRoom(rd);
					anySent = true;
				}
				// A later chunk can fail. A retry must include only the unsent images.
				imagePasteHandler.removeSent(messageContent.images.length);
			}
		} else if (text) {
			const note = nextNote(rd);
			if (rd.privateChatTargetId) {
				const sent = sendPrivatePayload(rd, 'text_private', text, false, null, note);
				if (!sent) {
					return false;
				}
				addMsg(text, false, 'text_private', null, null, note);
				anySent = true;
			} else {
				const sent = Boolean(rd.chat.sendChannelMessage('text', text, note));
				if (!sent) {
					addSystemMsg(t('system.send_failed', 'Message failed to send. It may be too large or the connection was lost.'));
					return false;
				}
				addMsg(text, false, 'text', null, null, note);
				maybeNotifyEmptyRoom(rd);
				anySent = true;
			}
		}

		if (anySent) {
			// Clear input only when message actually sent
			input.innerHTML = '';
			window.dispatchEvent(new Event('veilroom:close-emoji'));
			if (imagePasteHandler && typeof imagePasteHandler.refreshPlaceholder === 'function') {
				imagePasteHandler.refreshPlaceholder();
			}
			autoGrowInput();
		}

		return allSent;
	}
	
	// 为发送按钮添加点击事件
	// Add click event for send button
	const sendButton = document.querySelector('.send-message-btn');
	if (sendButton) {
		const labelSend = () => {
			const label = getCurrentLanguage() === 'zh' ? '发送消息' : 'Send message';
			sendButton.setAttribute('aria-label', label);
			sendButton.title = label;
		};
		labelSend();
		window.addEventListener('languageChange', labelSend);
		sendButton.addEventListener('click', sendMessage);
		if (sendButton.tagName !== 'BUTTON') {
			sendButton.setAttribute('role','button');
			sendButton.tabIndex = 0;
			sendButton.addEventListener('keydown', e => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					sendMessage();
				}
			});
		}
	}
	
	// 设置发送文件功能
	// Setup file sending functionality
	setupFileSend({
		inputSelector: '.input-message-input', // 消息输入框选择器 / Message input selector
		attachBtnSelector: '.chat-attach-btn', // 附件按钮选择器 / Attach button selector
		fileInputSelector: '.new-message-wrapper input[type="file"]', // 文件输入框选择器 / File input selector
		onSend: (message, uploadContext = null) => {
			// Resolve the target room from the immutable upload snapshot so room/private switches
			// mid-transfer never leak file chunks to another room or public channel.
			const targetRoomId = uploadContext?.roomId;
			const rd = targetRoomId !== undefined && targetRoomId !== null
				? roomsData.find(r => r && r.roomId === targetRoomId)
				: roomsData[activeRoomIndex];
			if (!rd || !rd.chat) {
				if (message?.type === 'file_start') {
					appendRoomSystemMsg(rd, t('system.not_connected', 'Not connected to room. Waiting to reconnect...'));
				}
				return false;
			}
			if (message.type !== 'file_start' && typeof rd.chat.isOpen === 'function' && !rd.chat.isOpen()) {
				appendRoomSystemMsg(rd, t('system.not_connected', 'Not connected to room. Waiting to reconnect...'));
				return false;
			}

			const userName = uploadContext?.userName ?? (rd.myUserName || '');
			const msgWithUser = { ...message, userName };
			const lockedPrivateId = uploadContext ? uploadContext.privateChatTargetId : rd.privateChatTargetId;
			const lockedPrivateName = uploadContext ? uploadContext.privateChatTargetName : rd.privateChatTargetName;
			const isActiveTargetRoom = roomsData[activeRoomIndex] === rd;

			const note = message.type === 'file_start' ? { id: crypto.randomUUID() } : null;
			const recordSentFileBubble = (bubbleType) => {
				if (isActiveTargetRoom) {
					addMsg(msgWithUser, false, bubbleType, null, null, note, lockedPrivateId, lockedPrivateName);
				} else {
					pushMessage(rd, storedNote(rd, {
						type: 'me',
						text: msgWithUser,
						msgType: bubbleType,
						timestamp: Date.now()
					}, note, lockedPrivateId, lockedPrivateName));
				}
			};

			if (lockedPrivateId) {
				const sent = sendPrivatePayload(
					rd,
					msgWithUser.type + '_private',
					msgWithUser,
					true,
					{ targetId: lockedPrivateId, targetName: lockedPrivateName }, note
				);
				if (msgWithUser.type === 'file_start') {
					recordSentFileBubble('file_private');
				}
				return sent;
			} else {
				const sent = Boolean(rd.chat.sendChannelMessage(msgWithUser.type, msgWithUser, note, uploadContext?.audience));
				if (msgWithUser.type === 'file_start') {
					recordSentFileBubble('file');
					if (sent && isActiveTargetRoom) {
						maybeNotifyEmptyRoom(rd);
					}
				}
				return sent;
			}
		}
	});


	// 判断是否为移动端
	// Check if the device is mobile
	const isMobile = () => window.innerWidth <= 768;

	// 渲染主界面元素
	// Render main UI elements
	renderMainHeader();
	renderUserList();
	setupTabs();

	const roomList = $id('room-list');
	const sidebar = $id('sidebar');
	const rightbar = $id('rightbar');
	const sidebarMask = $id('mobile-sidebar-mask');
	const rightbarMask = $id('mobile-rightbar-mask');

	// 在移动端点击房间列表后关闭侧边栏
	// On mobile, clicking room list closes sidebar
	if (roomList) {
		roomList.addEventListener('click', () => {
			if (isMobile()) {
				sidebar?.classList.remove('mobile-open');
				sidebarMask?.classList.remove('active');
			}
		});
	}

	// 在移动端点击成员标签后关闭右侧面板
	// On mobile, clicking member tabs closes right panel
	const memberTabs = $id('member-tabs');
	if (memberTabs) {
		memberTabs.addEventListener('click', () => {
			if (isMobile()) {
				removeClass(rightbar, 'mobile-open');
				removeClass(rightbarMask, 'active');
			}
		});
	}
}

// A replacement module or stylesheet can finish after DOMContentLoaded.
function tryStart() {
	if (!document.body?.hasAttribute('data-starting')) return;
	if (!getComputedStyle(document.documentElement).getPropertyValue('--vr-ink')) return;
	document.removeEventListener('load', tryStart, true);
	startRoom();
}
document.addEventListener('load', tryStart, true);
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tryStart, { once: true });
else tryStart();

// Listen for language change events
// 监听语言切换事件
window.addEventListener('languageChange', (_event) => {
	updateStaticTexts();
});

// 全局拖拽文件自动打开附件功能
// Global drag file to auto trigger attach button
// The mounted dialog owns the selection. Dragging into it must not reopen it.
document.addEventListener('dragenter', (event) => {
	if (document.querySelector('dialog[open]')) return;
	const attach = document.querySelector('.chat-attach-btn:not(:disabled)');
	if (!attach?.getClientRects().length || attach.closest('[inert]')) return;
	if (Array.from(event.dataTransfer?.items || []).some(item => item.kind === 'file')) attach.click();
});
document.addEventListener('dragover', event => event.preventDefault());
document.addEventListener('drop', event => event.preventDefault());
