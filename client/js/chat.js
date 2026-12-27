import { bindActions, afterMessage, storedNote, updateComposer } from './chat-actions.js';
import { bindBubble, bindPreview, detachChat } from './chat-expiry.js';
import { showInvitations } from './invitations.js';
// Import necessary modules
// 导入必要的模块
import {
	createAvatarSVG
} from './util.avatar.js';
import {
	roomsData,
	activeRoomIndex,
	pushMessage
} from './room.js';
import {
	escapeHTML,
	textToHTML
} from './util.string.js';
import {
	$,
	$id,
	createElement,
	on,
	addClass,
	removeClass
} from './util.dom.js';
import {
	cancelFileTransfer, formatFileSize, updateFileProgress
} from './util.file.js';
import {
	getCurrentLanguage, t
} from './util.i18n.js';

// Copy icon SVG for message bubbles
// 消息气泡复制按钮图标
const COPY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
// Checkmark icon for copied feedback
// 复制成功反馈图标
const CHECK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;

// Keep a lightweight invite callout visible right below #chat-area while the room
// has no other authenticated members and no user messages yet (helpful on mobile
// where the right-hand member drawer is collapsed). Keeping it outside #chat-area
// preserves the invariant that #chat-area children match room.messages.
function syncEmptyRoomInvite() {
	const chatArea = $id('chat-area');
	if (!chatArea?.parentElement) return;
	const rd = activeRoomIndex >= 0 ? roomsData[activeRoomIndex] : null;
	const selfId = rd?.myId || rd?.chat?.clientId;
	const hasOthers = Boolean(rd?.userList?.some((u) => u.clientId !== selfId));
	const hasUserMessages = Boolean(rd?.messages?.some((m) => m.type !== 'system'));
	const existing = $id('chat-empty-invite');
	if (!rd || hasOthers || hasUserMessages) {
		existing?.remove();
		return;
	}
	const zh = getCurrentLanguage() === 'zh';
	const text = zh
		? '房间已就绪，邀请成员加入以开始端到端加密聊天或通话。'
		: 'Room is ready. Invite people to start end-to-end encrypted chat or a call.';
	const btnLabel = t('action.share', 'Invite people');
	if (existing) {
		existing.querySelector('p').textContent = text;
		const btn = existing.querySelector('button');
		btn.textContent = btnLabel;
		btn.onclick = () => showInvitations(rd);
		return;
	}
	const card = createElement('div', {
		class: 'chat-empty-invite',
		id: 'chat-empty-invite',
	});
	const copy = document.createElement('p');
	copy.textContent = text;
	const btn = document.createElement('button');
	btn.type = 'button';
	btn.className = 'chat-empty-invite-btn';
	btn.textContent = btnLabel;
	btn.onclick = () => showInvitations(rd);
	card.append(copy, btn);
	chatArea.after(card);
}

// Render the chat area
export function renderChatArea() {
	detachChat();
	const chatArea = $id('chat-area');
	if (!chatArea) return;
	if (activeRoomIndex < 0 || !roomsData[activeRoomIndex]) {
		chatArea.innerHTML = '';
		return
	}
	chatArea.innerHTML = '';
	roomsData[activeRoomIndex].messages.forEach(m => {
		if (m.type === 'me') addMsg(m.text, true, m.msgType || 'text', m.timestamp, m);
		else if (m.type === 'system') addSystemMsg(m.text, true, m.timestamp, m);
		else addOtherMsg(m.text, m.userName, m.avatar, true, m.msgType || 'text', m.timestamp, m)
	});
	syncEmptyRoomInvite();
	chatArea.scrollTop = chatArea.scrollHeight;
	updateComposer();
}

// Add a message to the chat area
// 添加消息到聊天区域
export function addMsg(text, isHistory = false, msgType = 'text', timestamp = null, record = null, note = null, peer, name) {
	let ts = isHistory ? timestamp : (timestamp || Date.now());
	if (!ts) return;
	if (!isHistory && activeRoomIndex >= 0) {
		const room = roomsData.at(activeRoomIndex);
		record = pushMessage(room, storedNote(room, {
			type: 'me',
			text,
			msgType,
			timestamp: ts
		}, note, peer === undefined ? room.privateChatTargetId : peer, name === undefined ? room.privateChatTargetName : name));
	}
	const chatArea = $id('chat-area');
	if (!chatArea) return;
	let className = 'bubble me' + (msgType.includes('_private') ? ' private-message' : '');
	const date = new Date(ts);
	const time = date.getHours().toString().padStart(2, '0') + ':' + date.getMinutes().toString().padStart(2, '0');	let contentHtml = '';	if (msgType === 'image' || msgType === 'image_private') {
		// Handle image messages (can contain both text and images)
		if (typeof text === 'object' && text.images && Array.isArray(text.images)) {
			// New multi-image format: {text: "", images: ["data:image...", "data:image..."]}
			const messageText = text.text ? textToHTML(text.text) : '';
			const imageElements = text.images.map(imgData => {
				const safeImgSrc = escapeHTML(imgData).replace(/javascript:/gi, '');
				return `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
			}).join('');
					if (messageText && imageElements) {
				// Mixed content: text + images
				contentHtml = `<div class="mixed-content">
					<div class="message-text">${messageText}</div>
					${imageElements}
				</div>`;
			} else if (imageElements) {
				// Images only
				contentHtml = imageElements;
			} else {
				// Fallback to text only
				contentHtml = messageText;
			}
		} else if (typeof text === 'object' && text.image) {
			// Legacy single image format: {text: "", image: "data:image..."}
			const safeImgSrc = escapeHTML(text.image).replace(/javascript:/gi, '');
			const messageText = text.text ? textToHTML(text.text) : '';
			
			if (messageText) {
				// Mixed content: text + image
				contentHtml = `<div class="mixed-content">
					<div class="message-text">${messageText}</div>
					<img src="${safeImgSrc}" alt="image" class="bubble-img">
				</div>`;
			} else {
				// Image only
				contentHtml = `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
			}
		} else {
			// Legacy format: plain image data URL
			const safeImgSrc = escapeHTML(text).replace(/javascript:/gi, '');
			contentHtml = `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
		}
	} else if (msgType === 'file' || msgType === 'file_private') {
		// Handle file messages
		contentHtml = renderFileMessage(text, true);
		// Add file-bubble class for special timestamp positioning
		className += ' file-bubble';
	} else {
		contentHtml = textToHTML(text)
	}
	const copyBtnLabel = t('action.copy_message', 'Copy');
	const div = createElement('div', {
		class: className
	}, `<span class="bubble-content">${contentHtml}</span><span class="bubble-meta">${time}</span><button class="bubble-copy-btn" title="${copyBtnLabel}" aria-label="${copyBtnLabel}">${COPY_ICON_SVG}</button>`);
	chatArea.appendChild(div);
	syncEmptyRoomInvite();
	prepareImages(div);
	bindBubble(record, div);
	if (className.includes('file-bubble') && window.fileTransfers?.get(text.fileId)?.retry) updateFileProgress(text.fileId);
	bindActions(roomsData.at(activeRoomIndex), record, div);
	if (!isHistory) afterMessage(chatArea, true);
}

function nearBottom(area) {
	return area.clientHeight > 0 && area.scrollHeight - area.scrollTop - area.clientHeight < 76;
}

// Add a message from another user to the chat area
// 添加来自其他用户的消息到聊天区域
export function addOtherMsg(msg, userName = '', _avatar = '', isHistory = false, msgType = 'text', timestamp = null, record = null) {
	if (!userName && activeRoomIndex >= 0) {
		const rd = roomsData[activeRoomIndex];
		// 优先使用文件消息自带的 userName 字段
		if (msg && msg.userName) {
			userName = msg.userName;
		} else if (rd && msg && msg.clientId && rd.userMap[msg.clientId]) {
			userName = rd.userMap[msg.clientId].userName || rd.userMap[msg.clientId].username || rd.userMap[msg.clientId].name || t('ui.anonymous', 'Anonymous')
		}
	}
	userName = userName || t('ui.anonymous', 'Anonymous');
	let ts = isHistory ? timestamp : (timestamp || Date.now());
	if (!ts) return;
	const chatArea = $id('chat-area');
	if (!chatArea) return;
	const bubbleWrap = createElement('div', {
		class: 'bubble-other-wrap'
	});	let contentHtml = '';	if (msgType === 'image' || msgType === 'image_private') {
		// Handle image messages (can contain both text and images)
		if (typeof msg === 'object' && msg.images && Array.isArray(msg.images)) {
			// New multi-image format: {text: "", images: ["data:image...", "data:image..."]}
			const messageText = msg.text ? textToHTML(msg.text) : '';
			const imageElements = msg.images.map(imgData => {
				const safeImgSrc = escapeHTML(imgData).replace(/javascript:/gi, '');
				return `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
			}).join('');
					if (messageText && imageElements) {
				// Mixed content: text + images
				contentHtml = `<div class="mixed-content">
					<div class="message-text">${messageText}</div>
					${imageElements}
				</div>`;
			} else if (imageElements) {
				// Images only
				contentHtml = imageElements;
			} else {
				// Fallback to text only
				contentHtml = messageText;
			}
		} else if (typeof msg === 'object' && msg.image) {
			// Legacy single image format: {text: "", image: "data:image..."}
			const safeImgSrc = escapeHTML(msg.image).replace(/javascript:/gi, '');
			const messageText = msg.text ? textToHTML(msg.text) : '';
			
			if (messageText) {
				// Mixed content: text + image
				contentHtml = `<div class="mixed-content">
					<div class="message-text">${messageText}</div>
					<img src="${safeImgSrc}" alt="image" class="bubble-img">
				</div>`;
			} else {
				// Image only
				contentHtml = `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
			}
		} else {
			// Legacy format: plain image data URL
			const safeImgSrc = escapeHTML(msg).replace(/javascript:/gi, '');
			contentHtml = `<img src="${safeImgSrc}" alt="image" class="bubble-img">`;
		}
	} else if (msgType === 'file' || msgType === 'file_private') {
		// Handle file messages
		contentHtml = renderFileMessage(msg, false);	} else {
		contentHtml = textToHTML(msg)
	}
	const safeUserName = escapeHTML(userName);
	const date = new Date(ts);
	const time = date.getHours().toString().padStart(2, '0') + ':' + date.getMinutes().toString().padStart(2, '0');
	let bubbleClasses = 'bubble other';
	if (msgType && msgType.includes('_private')) {
		bubbleClasses += ' private-message'
	}
	if (msgType === 'file' || msgType === 'file_private') {
		bubbleClasses += ' file-bubble';
	}
	const copyBtnLabel = t('action.copy_message', 'Copy');
	bubbleWrap.innerHTML = `<span class="avatar"></span><div class="bubble-other-main"><div class="${bubbleClasses}"><div class="bubble-other-name">${safeUserName}</div><span class="bubble-content">${contentHtml}</span><span class="bubble-meta">${time}</span><button class="bubble-copy-btn" title="${copyBtnLabel}" aria-label="${copyBtnLabel}">${COPY_ICON_SVG}</button></div></div>`;
	const svg = createAvatarSVG(userName);
	const avatarEl = $('.avatar', bubbleWrap);
	if (avatarEl) {
		const cleanSvg = svg.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
		avatarEl.innerHTML = cleanSvg
	}
	const follow = !isHistory && nearBottom(chatArea);
	chatArea.appendChild(bubbleWrap);
	syncEmptyRoomInvite();
	prepareImages(bubbleWrap);
	bindBubble(record, bubbleWrap);
	bindActions(roomsData.at(activeRoomIndex), record, bubbleWrap);
	if (!isHistory) afterMessage(chatArea, follow);
}

// Add a system message to the chat area
// 添加系统消息到聊天区域
export function addSystemMsg(text, isHistory = false, timestamp = null, record = null) {
	if (!isHistory && activeRoomIndex >= 0) {
		const ts = timestamp || Date.now();
		record = pushMessage(roomsData[activeRoomIndex], {
			type: 'system',
			text,
			timestamp: ts
		});
	}
	const chatArea = $id('chat-area');
	if (!chatArea) return;
	const safeText = textToHTML(text);
	const div = createElement('div', {
		class: 'bubble system'
	}, `<span class="bubble-content">${safeText}</span>`);
	const follow = nearBottom(chatArea);
	chatArea.appendChild(div);
	bindBubble(record, div);
	syncEmptyRoomInvite();
	if (follow) chatArea.scrollTop = chatArea.scrollHeight;
}

// Update the style of the chat input area
export function updateChatInputStyle() {
	updateComposer();
	syncEmptyRoomInvite();
	const rd = roomsData[activeRoomIndex];
	const chatInputArea = $('.chat-input-area');
	const placeholder = $('.input-field-placeholder');
	const inputMessageInput = $('.input-message-input');
	if (!chatInputArea || !placeholder || !inputMessageInput) return;	if (rd && rd.privateChatTargetId) {
		addClass(chatInputArea, 'private-mode');
		addClass(inputMessageInput, 'private-mode');
		placeholder.textContent = `${t('ui.private_message_to', 'Private Message to')} ${rd.privateChatTargetName ?? ''}`
	} else {
		removeClass(chatInputArea, 'private-mode');
		removeClass(inputMessageInput, 'private-mode');
		placeholder.textContent = t('ui.message', 'Message')
	}
	const html = inputMessageInput.innerHTML.replace(/<br\s*\/?>(\s*)?/gi, '').replace(/&nbsp;/g, '').replace(/\u200B/g, '').trim();
	placeholder.style.opacity = (html === '') ? '1' : '0'
}

// Copy the text content of a bubble to clipboard
// 复制气泡文字内容到剪贴板
function copyBubbleText(bubble, btn) {
	if (!bubble) return;
	const contentEl = bubble.querySelector('.bubble-content');
	if (!contentEl) return;
	const text = (contentEl.innerText || contentEl.textContent || '').trim();
	if (!text) return;
	const showFeedback = () => {
		const target = btn || bubble.querySelector('.bubble-copy-btn');
		if (!target) return;
		target.innerHTML = CHECK_ICON_SVG;
		target.classList.add('copied');
		setTimeout(() => {
			target.innerHTML = COPY_ICON_SVG;
			target.classList.remove('copied');
		}, 1500);
	};
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(showFeedback).catch(() => {
			fallbackCopy(text);
			showFeedback();
		});
	} else {
		fallbackCopy(text);
		showFeedback();
	}
}

// Fallback clipboard copy for environments without Clipboard API
// 不支持 Clipboard API 时的降级复制
function fallbackCopy(text) {
	const ta = document.createElement('textarea');
	ta.value = text;
	ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
	document.body.appendChild(ta);
	ta.select();
	try { document.execCommand('copy'); } catch { /* ignore */ }
	ta.remove();
}

// Setup message copy and file action delegation (explicit copy button only so double-click text selection works naturally)
export function setupMessageCopy() {
	const chatArea = $id('chat-area');
	if (!chatArea) return;
	on(chatArea, 'click', function(e) {
		const downloadBtn = e.target.closest('.file-download-btn');
		if (downloadBtn) {
			const dlId = downloadBtn.getAttribute('data-download-file-id') || downloadBtn.closest('.file-message')?.getAttribute('data-file-id');
			if (dlId && typeof window.downloadFile === 'function') {
				window.downloadFile(dlId);
			}
			return;
		}
		const cancelBtn = e.target.closest('.file-cancel-btn');
		if (cancelBtn) {
			e.stopPropagation();
			const cancelId =
				cancelBtn.getAttribute('data-cancel-file-id') ||
				cancelBtn.closest('.file-message')?.getAttribute('data-file-id');
			if (cancelId) cancelFileTransfer(cancelId);
			return;
		}
		const btn = e.target.closest('.bubble-copy-btn');
		if (!btn) return;
		e.stopPropagation();
		copyBubbleText(btn.closest('.bubble'), btn);
	});
}

const label = (zh, en) => getCurrentLanguage() === 'zh' ? zh : en;

function prepareImages(node) {
	for (const image of node.querySelectorAll('.bubble-img')) {
		image.tabIndex = 0;
		image.setAttribute('role', 'button');
		image.setAttribute('aria-haspopup', 'dialog');
		image.alt = label('预览图片', 'Preview image');
		image.setAttribute('aria-label', image.alt);
	}
}

export function setupImagePreview() {
	const area = $id('chat-area');
	const open = (event) => {
		if (!event.target.matches('img.bubble-img')) return;
		event.preventDefault();
		showImageModal(event.target.src, event.target);
	};
	on(area, 'click', open);
	on(area, 'keydown', event => {
		if (!event.repeat && (event.key === 'Enter' || event.key === ' ')) open(event);
	});
}

export function showImageModal(src, target) {
	const opener = target || document.activeElement;
	const modal = createElement('dialog', {
		class: 'img-modal-bg',
		'aria-label': label('图片预览', 'Image preview')
	}, `<div class="img-modal-content img-modal-content-overflow">
		<img class="img-modal-img" draggable="false">
		<button type="button" class="img-modal-close" autofocus>×</button>
		<div class="img-zoom"></div>
	</div>`);
	const img = $('img', modal);
	img.src = src;
	img.alt = label('预览图片', 'Image preview');
	const close = $('.img-modal-close', modal);
	close.setAttribute('aria-label', label('关闭预览', 'Close preview'));
	const cleanup = () => {
		if (!modal.isConnected) return;
		detach?.();
		img.removeAttribute('src');
		if (modal.open) modal.close();
		modal.remove();
		if (opener?.isConnected) opener.focus({ preventScroll: true });
	};
	const detach = target && bindPreview(target, cleanup);
	on(close, 'click', cleanup);
	on(modal, 'cancel', cleanup);
	on(modal, 'close', cleanup);
	on(modal, 'click', e => {
		if (e.target === modal || e.target.classList.contains('img-modal-content')) cleanup();
	});

	let scale = 1, x = 0, y = 0;
	const pointers = new Map();
	function transform(value, dx = 0, dy = 0) {
		scale = Math.min(5, Math.max(1, value));
		const limitX = img.offsetWidth * (scale - 1) / 2;
		const limitY = img.offsetHeight * (scale - 1) / 2;
		x = Math.max(-limitX, Math.min(limitX, x + dx));
		y = Math.max(-limitY, Math.min(limitY, y + dy));
		img.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
		img.style.cursor = scale > 1 ? 'grab' : 'zoom-in';
	}
	for (const [symbol, name, action] of [
		['−', label('缩小', 'Zoom out'), () => transform(scale - 0.5)],
		['1:1', label('重置缩放', 'Reset zoom'), () => transform(1)],
		['+', label('放大', 'Zoom in'), () => transform(scale + 0.5)]
	]) {
		const button = createElement('button', { type: 'button', 'aria-label': name }, symbol);
		on(button, 'click', action);
		$('.img-zoom', modal).append(button);
	}
	on(modal, 'keydown', e => {
		const actions = {
			Escape: cleanup, '+': () => transform(scale + 0.5), '-': () => transform(scale - 0.5),
			'0': () => transform(1), ArrowLeft: () => transform(scale, 40),
			ArrowRight: () => transform(scale, -40), ArrowUp: () => transform(scale, 0, 40),
			ArrowDown: () => transform(scale, 0, -40)
		};
		if (e.ctrlKey || e.metaKey || !Object.hasOwn(actions, e.key)) return;
		e.preventDefault();
		e.stopPropagation();
		Reflect.get(actions, e.key)();
	});
	on(img, 'wheel', e => {
		e.preventDefault();
		transform(scale + (e.deltaY < 0 ? 0.2 : -0.2));
	}, { passive: false });
	on(img, 'dblclick', () => transform(scale > 1 ? 1 : 2));
	on(img, 'pointerdown', e => {
		if (e.button !== 0 || pointers.size >= 2) return;
		img.setPointerCapture(e.pointerId);
		pointers.set(e.pointerId, e);
	});
	on(img, 'pointermove', e => {
		const last = pointers.get(e.pointerId);
		if (!last) return;
		const other = Array.from(pointers.values()).find(p => p !== last);
		if (other) {
			const distance = p => Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY);
			transform(scale * distance(e) / Math.max(1, distance(last)));
		} else transform(scale, e.clientX - last.clientX, e.clientY - last.clientY);
		pointers.set(e.pointerId, e);
	});
	for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
		on(img, type, e => pointers.delete(e.pointerId));
	}
	document.body.append(modal);
	modal.showModal();
	close.focus();
}

// Render file message content
// 渲染文件消息内容
export function renderFileMessage(fileData, isSender) {
	const {
		fileId,
		fileName,
		originalSize,
		fileCount,
		isArchive
	} = fileData;

	// For archive files, show file count and total size
	let displayName, displayMeta;
	if (isArchive && fileCount) {
		displayName = `${fileCount}${t('file.files', ' files')}`;
		displayMeta = `${t('file.total', 'Total')}: ${formatFileSize(originalSize)}`;
	} else {
		displayName = fileName;
		displayMeta = formatFileSize(originalSize);
	}

	const safeDisplayName = escapeHTML(displayName);

	// Check actual file transfer status
	const transfer = window.fileTransfers ? window.fileTransfers.get(fileId) : null;
	const rawHash = fileData.originalHash || fileData.archiveHash || transfer?.originalHash || transfer?.archiveHash || '';
	const cleanHash = typeof rawHash === 'string' ? rawHash.trim().toLowerCase() : '';
	const shortHash = /^[0-9a-f]{8,}$/.test(cleanHash) ? cleanHash.slice(0, 8) : '';
	const safeMetaBase = escapeHTML(displayMeta);
	const hashTagHtml = shortHash
		? ` <span class="file-hash-tag" title="SHA-256: ${escapeHTML(cleanHash)}">· SHA256 ${escapeHTML(shortHash)}</span>`
		: '';

	let statusText = '';
	let statusModifier = '';
	let progressWidth = '0%';
	let downloadBtnStyle = 'display: none;';
	let showDownloadBtn = false;
	let showProgress = false;
	let transferStatus = 'completed';

	if (transfer) {
		transferStatus = transfer.status || 'completed';
		const total = Number(transfer.totalVolumes) || 0;
		const receivedCount = transfer.receivedVolumes ? transfer.receivedVolumes.size : 0;
		const sentCount = Number(transfer.sentVolumes) || 0;

		if (transferStatus === 'sending') {
			const progress = total > 0 ? Math.min(100, (sentCount / total) * 100) : 0;
			progressWidth = `${progress}%`;
			statusText = `${t('file.sending', 'Sending')} ${sentCount}/${total}`;
			showProgress = true;
		} else if (transferStatus === 'receiving') {
			const progress = total > 0 ? Math.min(100, (receivedCount / total) * 100) : 0;
			progressWidth = `${progress}%`;
			statusText = `${t('file.receiving', 'Receiving')} ${receivedCount}/${total}`;
			showProgress = true;
		} else if (transferStatus === 'completed') {
			showDownloadBtn = !isSender;
			downloadBtnStyle = showDownloadBtn ? 'display: flex;' : 'display: none;';
		} else if (transferStatus === 'failed') {
			const done = isSender ? sentCount : receivedCount;
			const progress = total > 0 ? Math.min(100, (done / total) * 100) : 0;
			progressWidth = `${progress}%`;
			statusText = total > 0
				? `${t('file.failed', 'Failed')} ${done}/${total}`
				: t('file.failed', 'Failed');
			statusModifier = 'file-status-failed';
			showProgress = true;
		} else if (transferStatus === 'incomplete') {
			const progress = total > 0 ? Math.min(100, (receivedCount / total) * 100) : 0;
			progressWidth = `${progress}%`;
			statusText = total > 0
				? `${t('file.incomplete', 'Incomplete')} ${receivedCount}/${total}`
				: t('file.incomplete', 'Incomplete');
			statusModifier = 'file-status-incomplete';
			showProgress = true;
		} else if (transferStatus === 'cancelled') {
			const done = isSender ? sentCount : receivedCount;
			const progress = total > 0 ? Math.min(100, (done / total) * 100) : 0;
			progressWidth = `${progress}%`;
			statusText = t('file.cancelled', 'Cancelled');
			statusModifier = 'file-status-cancelled';
			showProgress = true;
		}
	} else if (isSender) {
		showDownloadBtn = false;
		downloadBtnStyle = 'display: none;';
	} else {
		showDownloadBtn = true;
		downloadBtnStyle = 'display: flex;';
	}

	// Different icon for archives vs single files
	const fileIcon = isArchive ? '📦' : '📄';
	const safeFileId = escapeHTML(String(fileId ?? ''));
	const safeStatus = escapeHTML(transferStatus);
	const safeStatusText = escapeHTML(statusText);
	const progressClass = statusModifier ? `file-progress ${statusModifier}` : 'file-progress';
	const statusClass = statusModifier ? `file-status ${statusModifier}` : 'file-status';
	const downloadBtnClass = showDownloadBtn ? 'file-download-btn show' : 'file-download-btn';

	return `
		<div class="file-message" data-file-id="${safeFileId}" data-status="${safeStatus}">
			<div class="file-main-content">
				<div class="file-info">
					<div class="file-icon">${fileIcon}</div>
					<div class="file-details">
						<div class="file-name" title="${safeDisplayName}">${safeDisplayName}</div>
						<div class="file-meta">${safeMetaBase}${hashTagHtml}</div>
					</div>
				</div>
				<button class="${downloadBtnClass}" type="button" data-download-file-id="${safeFileId}" style="${downloadBtnStyle}">
					<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><g stroke-width="0"></g><g stroke-linecap="round" stroke-linejoin="round"></g><g> <path fill-rule="evenodd" clip-rule="evenodd" d="M8 10C8 7.79086 9.79086 6 12 6C14.2091 6 16 7.79086 16 10V11H17C18.933 11 20.5 12.567 20.5 14.5C20.5 16.433 18.933 18 17 18H16.9C16.3477 18 15.9 18.4477 15.9 19C15.9 19.5523 16.3477 20 16.9 20H17C20.0376 20 22.5 17.5376 22.5 14.5C22.5 11.7793 20.5245 9.51997 17.9296 9.07824C17.4862 6.20213 15.0003 4 12 4C8.99974 4 6.51381 6.20213 6.07036 9.07824C3.47551 9.51997 1.5 11.7793 1.5 14.5C1.5 17.5376 3.96243 20 7 20H7.1C7.65228 20 8.1 19.5523 8.1 19C8.1 18.4477 7.65228 18 7.1 18H7C5.067 18 3.5 16.433 3.5 14.5C3.5 12.567 5.067 11 7 11H8V10ZM13 11C13 10.4477 12.5523 10 12 10C11.4477 10 11 10.4477 11 11V16.5858L9.70711 15.2929C9.31658 14.9024 8.68342 14.9024 8.29289 15.2929C7.90237 15.6834 7.90237 16.3166 8.29289 16.7071L11.2929 19.7071C11.6834 20.0976 12.3166 20.0976 12.7071 19.7071L15.7071 16.7071C16.0976 16.3166 16.0976 15.6834 15.7071 15.2929C15.3166 14.9024 14.6834 14.9024 14.2929 15.2929L13 16.5858V11Z" fill="currentColor"></path> </g></svg>
				</button>
			</div>
			${showProgress ? `<div class="file-progress-container">
				<div class="file-progress-bar">
					<div class="${progressClass}" style="width: ${progressWidth}"></div>
				</div>
				<div class="${statusClass}">${safeStatusText}</div>
			</div>` : ''}
			${transferStatus === 'sending' || transferStatus === 'receiving' ? `<button class="file-cancel-btn" type="button" data-cancel-file-id="${safeFileId}">${escapeHTML(t('file.cancel', 'Cancel'))}</button>` : ''}
		</div>
	`;
}

// Automatically adjust the height of the input area
// 自动调整输入区域的高度
export function autoGrowInput() {
	const input = $('.input-message-input');
	if (!input) return;
	input.style.height = 'auto';
	input.style.height = input.scrollHeight + 'px'
}

// Handle pasting text as plain text
// 处理粘贴为纯文本
function handlePasteAsPlainText(element) {
	if (!element) return;
	on(element, 'paste', function(e) {
		e.preventDefault();
		let text = '';
		if (e.clipboardData || window.clipboardData) {
			text = (e.clipboardData || window.clipboardData).getData('text/plain');
		}
		if (!text) return;
		if (typeof document.execCommand === 'function' && document.queryCommandSupported && document.queryCommandSupported('insertText')) {
			document.execCommand('insertText', false, text);
		} else {
			const selection = window.getSelection();
			if (selection.rangeCount) {
				const range = selection.getRangeAt(0);
				range.deleteContents();
				const textNode = document.createTextNode(text);
				range.insertNode(textNode);
				range.setStartAfter(textNode);
				range.setEndAfter(textNode);
				selection.removeAllRanges();
				selection.addRange(range)
			}
		}
	})
}

// Setup input placeholder functionality
// 设置输入框占位符功能
export function setupInputPlaceholder() {
	const input = $('.input-message-input');
	if (input) {
		input.setAttribute('role', 'textbox');
		input.setAttribute('aria-multiline', 'true');
		input.setAttribute('aria-label', t('ui.message', 'Message'));
		input.tabIndex = 0;
		input.spellcheck = false;
	}
	const placeholder = $('.input-field-placeholder');
	if (!input || !placeholder) return;

	function checkEmpty() {
		const html = input.innerHTML.replace(/<br\s*\/?>(\s*)?/gi, '').replace(/&nbsp;/g, '').replace(/\u200B/g, '').trim();
		if (html === '') {
			placeholder.style.opacity = '1'
		} else {
			placeholder.style.opacity = '0'
		}
		autoGrowInput()
	}
	on(input, 'input', checkEmpty);
	on(input, 'blur', checkEmpty);
	on(input, 'focus', checkEmpty);
	handlePasteAsPlainText(input);
	checkEmpty();
	autoGrowInput();
	updateChatInputStyle()
}