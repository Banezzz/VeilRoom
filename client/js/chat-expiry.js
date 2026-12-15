import { forgetActions } from './chat-actions.js';
import { roomsData, activeRoomIndex, renderRooms, exitRoom } from './room.js';
import { clearRoomFileTransfers, forgetFileTransfer } from './util.file.js';
import { getCurrentLanguage } from './util.i18n.js';
import '../css/chat-expiry.css';

const durations = new Map([
	['read10', 10],
	['read60', 60],
	['sent300', 300],
	['sent1800', 1800],
]);
const records = new WeakMap();
const roomPolicies = new WeakMap();
const mounted = new Map();
const due = new Set();
const notifications = new Set();
let timer;

const current = (room) => activeRoomIndex >= 0 && room === roomsData.at(activeRoomIndex);
function activePolicy(room) {
	const configured = room?.call?.state?.()?.meeting?.policy?.expiry;
	return configured ?? roomPolicies.get(room) ?? 'off';
}

export function rememberExpiry(room, policy) {
	if (policy) roomPolicies.set(room, policy.expiry ?? 'off');
}
const isFile = (msg) => msg.msgType === 'file' || msg.msgType === 'file_private';
const label = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);

export function rememberNotification(notification) {
	notifications.add(notification);
	notification.onclose = () => notifications.delete(notification);
}

export function dismissChatNotifications() {
	for (const notification of notifications) notification.close();
	notifications.clear();
}

export function allowChatNotification(roomName) {
	return !roomsData.some(
		(r) => r.call?.state?.()?.screen || (r.roomName === roomName && activePolicy(r) !== 'off')
	);
}

// The live history owns the payload. Timers and views refer to it by identity;
// no read receipt or extra message content is sent or persisted.
export function trackMessage(room, msg, sentAt) {
	const policy = msg.type === 'system' ? 'off' : activePolicy(room);
	const meta = { room, msg, policy, unread: msg.type === 'other' && !current(room) };
	records.set(msg, meta);
	if (policy === 'read10' || policy === 'read60') msg.waitForRead = true;
	if (policy === 'sent300' || policy === 'sent1800') {
		const now = Date.now();
		const start = Number.isSafeInteger(sentAt) && sentAt > 0 ? Math.min(now, sentAt) : now;
		meta.deadline = start + durations.get(policy) * 1000;
		if (meta.deadline <= now) return false;
		due.add(meta);
		schedule();
	}
	return true;
}

function readable(meta) {
	const { node, room, msg } = meta;
	if (!current(room) || !node?.isConnected || document.hidden || !document.hasFocus()) return false;
	if (isFile(msg)) {
		const transfer = window.fileTransfers?.get(msg.text?.fileId);
		if (transfer && ['receiving', 'sending'].includes(transfer.status)) return false;
	}
	const box = node.getBoundingClientRect();
	const chat = node.parentElement.getBoundingClientRect();
	const left = Math.max(0, box.left, chat.left),
		top = Math.max(0, box.top, chat.top);
	const right = Math.min(innerWidth, box.right, chat.right),
		bottom = Math.min(innerHeight, box.bottom, chat.bottom);
	if (right <= left || bottom - top < Math.min(22, box.height)) return false;
	return node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

function update(meta, now) {
	const { policy, badge } = meta;
	if (!badge) return;
	let text;
	if (policy === 'leave') text = label('离会清空', 'Clear on leave');
	else if (meta.deadline) {
		const seconds = Math.max(0, Math.ceil((meta.deadline - now) / 1000));
		text = label(seconds + ' 秒后销毁', 'Expires in ' + seconds + 's');
	} else
		text = label(
			'阅后 ' + durations.get(policy) + ' 秒',
			'After reading · ' + durations.get(policy) + 's'
		);
	badge.classList.toggle('expiry-soon', !!meta.deadline && meta.deadline - now <= 5000);
	if (badge.textContent !== text) badge.textContent = text;
}

function schedule() {
	if (!timer && due.size) timer = setInterval(tick, 500);
	if (timer && !due.size) {
		clearInterval(timer);
		timer = null;
	}
}

function tick() {
	const now = Date.now();
	let refresh = false;
	for (const meta of due) {
		if (!meta.deadline && readable(meta)) meta.deadline = now + durations.get(meta.policy) * 1000;
		if (meta.deadline) delete meta.msg.waitForRead;
		if (!meta.deadline || meta.deadline > now) {
			update(meta, now);
			continue;
		}
		const { room, msg } = meta;
		const index = room.messages?.indexOf(msg) ?? -1;
		if (index >= 0) room.messages.splice(index, 1);
		if (forgetMessage(msg)) refresh = true;
	}
	if (refresh) renderRooms(activeRoomIndex);
	schedule();
}

function detach(meta) {
	if (!meta.node) return;
	mounted.delete(meta.node);
	meta.node.remove();
	meta.node = meta.badge = null;
	if (!meta.deadline) due.delete(meta);
	meta.closePreview?.();
}

export function detachChat() {
	for (const meta of mounted.values()) detach(meta);
	// A throttled background tab may have missed its deadline before a room switch.
	tick();
}

export function bindBubble(msg, node) {
	const meta = records.get(msg);
	if (!meta) return;
	detach(meta);
	meta.node = node;
	meta.unread = false;
	mounted.set(node, meta);
	if (!durations.has(meta.policy) && meta.policy !== 'leave') return;
	meta.badge = document.createElement('small');
	meta.badge.className = 'message-expiry';
	const bubble = node.querySelector('.bubble') || node;
	bubble.querySelector('.bubble-content')?.after(meta.badge);
	update(meta, Date.now());
	if (durations.has(meta.policy)) {
		due.add(meta);
		schedule();
	}
}

export function bindPreview(target, close) {
	const meta = mounted.get(target.closest('.bubble-other-wrap,.bubble.me'));
	if (!meta) return;
	// The open modal now covers its bubble, so the visibility probe will
	// no longer consider it readable. Opening the image starts its clock.
	if (!meta.deadline && durations.has(meta.policy)) {
		meta.deadline = Date.now() + durations.get(meta.policy) * 1000;
	}
	meta.closePreview?.();
	meta.closePreview = close;
	return () => {
		meta.closePreview = null;
	};
}

export function forgetMessage(msg) {
	const meta = records.get(msg);
	if (!meta) return false;
	const { room, unread } = meta;
	forgetActions(room, msg);
	if (isFile(msg)) forgetFileTransfer(msg.text?.fileId, room.roomId);
	if (unread) room.unreadCount = Math.max(0, (room.unreadCount || 0) - 1);
	detach(meta);
	due.delete(meta);
	records.delete(msg);
	schedule();
	return unread;
}

export function clearRoomHistory(room) {
	if (!room?.messages) return;
	for (const msg of room.messages) forgetMessage(msg);
	room.messages.length = 0;
	room._emptyRoomNoticeShown = false;
	room.unreadCount = 0;
	clearRoomFileTransfers(room.roomId ?? activeRoomIndex);
	if (current(room)) document.getElementById('chat-area')?.replaceChildren();
	dismissChatNotifications();
}

export function clearOnMeetingLeave(room) {
	if (!room?.messages) return;
	if (activePolicy(room) === 'leave') {
		clearRoomHistory(room);
		return;
	}
	// A later policy change must not retain messages originally marked for this boundary.
	for (let i = room.messages.length - 1; i >= 0; i--) {
		const msg = room.messages.at(i);
		if (records.get(msg)?.policy === 'leave') {
			forgetMessage(msg);
			room.messages.splice(i, 1);
		}
	}
}

export function emergencyExit() {
	document.documentElement.style.visibility = 'hidden';
	dismissChatNotifications();
	try {
		window.dispatchEvent(new Event('nodecrypt:discard-draft'));
		document.querySelector('.file-upload-close')?.click();
		for (const field of document.querySelectorAll('input')) field.value = '';
		for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
		for (let i = roomsData.length; i > 0; i--) exitRoom(true);
		document.body.replaceChildren();
	} finally {
		window.location.replace(window.location.origin + window.location.pathname);
	}
}

// Browser timers can be throttled or frozen. Sweep by wall clock on resume.
if (typeof window !== 'undefined') {
	window.addEventListener('pageshow', tick);
	window.addEventListener('focus', tick);
	document.addEventListener('visibilitychange', tick);
}
