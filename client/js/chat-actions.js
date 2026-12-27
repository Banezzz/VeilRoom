import { getCurrentLanguage } from './util.i18n.js';
import { roomsData, activeRoomIndex, togglePrivateChat } from './room.js';
import '../css/chat-actions.css';
import '../css/chat-feedback.css';

const active = () => (activeRoomIndex < 0 ? null : roomsData.at(activeRoomIndex));
const tr = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const emojis = ['👍', '❤️', '😂', '🎉', '👏', '🤔'];
const nodes = new WeakMap();
const contexts = new WeakMap();
const privateMsg = (msg) => msg.msgType?.endsWith('_private');
const keyOf = (msg) => (msg.author && msg.note?.id ? msg.author + ':' + msg.note.id : '');
const sameAudience = (a, b) =>
	privateMsg(a) === privateMsg(b) && (!privateMsg(a) || (a.peer && a.peer === b.peer));
const author = (m) => (m.type === 'me' ? tr('我', 'You') : m.userName);
const bodyText = (m) => {
	const x = m.text;
	if (m.msgType?.startsWith('file')) return x?.fileName || tr('文件', 'File');
	if (m.msgType?.startsWith('image')) return x?.text || tr('图片', 'Photo');
	return typeof x === 'string' ? x : '';
};
const summary = (msg) => (author(msg) || '') + ' · ' + String(bodyText(msg)).slice(0, 96);
function context(room) {
	if (!contexts.has(room)) contexts.set(room, { unread: new Set(), drafts: new Map() });
	return contexts.get(room);
}
function find(room, key) {
	if (typeof key !== 'string' || !key || key.length > 64) return;
	return room.messages.find((m) => keyOf(m) === key);
}
function incomingNote(room, source, data) {
	if (
		!data ||
		typeof data.id !== 'string' ||
		!/^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(data.id)
	)
		return;
	if (find(room, source + ':' + data.id)) return;
	const msg = { author: source, note: { id: data.id } };
	const reply = find(room, data.reply);
	if (reply) msg.note.reply = keyOf(reply);
	return msg;
}
export function nextNote(room) {
	const note = { id: crypto.randomUUID() };
	const original = context(room).reply;
	if (
		original &&
		room.messages.includes(original) &&
		keyOf(original) &&
		(privateMsg(original)
			? original.peer && original.peer === room.privateChatTargetId
			: !room.privateChatTargetId)
	)
		note.reply = keyOf(original);
	return note;
}
export function hasRecipients(room) {
	return room.userList.some(({ clientId }) =>
		clientId !== room.myId && (room.chat?.isPeerSecured?.(clientId) ?? true)
	);
}

export function storedNote(room, record, note, peer, name) {
	record.author = record.type === 'me' ? room.chat?.clientId || room.myId : peer;
	record.peer = privateMsg(record) ? peer : null;
	record.peerName = record.peer ? name : null;
	if (record.type === 'me' && !privateMsg(record)) {
		if (!hasRecipients(room)) record.delivery = 'local';
		else if (room.failedPeerIds?.size) record.delivery = 'limited';
	}
	if (record.type === 'me') record.note = note;
	else record.note = incomingNote(room, peer, note)?.note;
	const original = find(room, record.note?.reply);
	if (original && sameAudience(original, record)) record.reference = original;
	if (record.type === 'me' && record.reference) context(room).reply = null;

	return record;
}
export function trackUnread(room, msg) {
	if (msg.type === 'other') context(room).unread.add(msg);
}
export function roomUnreadCount(room) {
	return contexts.get(room)?.unread.size || 0;
}

// Share a visibility check with read-expiry clocks. Rebuilding history or
// opening the drawer alone does not imply that an off-screen bubble was seen.
export function visibleBubble(node) {
	if (!node?.isConnected || document.hidden || !document.hasFocus()) return false;
	const box = node.getBoundingClientRect();
	const chat = node.parentElement.getBoundingClientRect();
	// The keyboard and pinch zoom can hide a bubble inside the layout viewport.
	// Hit testing alone can still find it outside the visible rectangle.
	const viewport = window.visualViewport;
	const x = viewport?.offsetLeft ?? 0;
	const y = viewport?.offsetTop ?? 0;
	const left = Math.max(0, x, box.left, chat.left);
	const top = Math.max(0, y, box.top, chat.top);
	const right = Math.min(innerWidth, x + (viewport?.width ?? innerWidth), box.right, chat.right);
	const bottom = Math.min(
		innerHeight,
		y + (viewport?.height ?? innerHeight),
		box.bottom,
		chat.bottom
	);
	if (right <= left || bottom - top < Math.min(22, box.height)) return false;
	return node.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
}

let pendingRead = false;
export function checkVisibleMessages() {
	if (pendingRead || !roomUnreadCount(active())) return;
	pendingRead = true;
	requestAnimationFrame(() => {
		pendingRead = false;
		const ctx = contexts.get(active());
		if (!ctx?.unread.size) return;
		let changed = false;
		for (const msg of ctx.unread) {
			if (!visibleBubble(nodes.get(msg))) continue;
			ctx.unread.delete(msg);
			changed = true;
		}
		if (changed) refreshBar();
	});
}
function drawReactions(msg) {
	const container = nodes.get(msg)?.querySelector('.note-votes');
	if (!container) return;
	container.replaceChildren();
	for (const emoji of emojis) {
		const count = Array.from(msg.votes?.values() || []).filter((v) => v === emoji).length;
		if (!count) continue;
		const b = button(emoji + ' ' + count, () => react(msg, emoji));
		b.setAttribute('aria-pressed', String(msg.votes.get('self') === emoji));
		container.append(b);
	}
}
function vote(msg, id, value) {
	msg.votes ??= new Map();
	if (!value) msg.votes.delete(id);
	else if (msg.votes.size < 256 || msg.votes.has(id)) msg.votes.set(id, value);
	drawReactions(msg);
}
export function receiveReaction(room, peer, data) {
	if (
		!room.messages ||
		!room.chat?.isPeerSecured?.(peer) ||
		!data ||
		![...emojis, ''].includes(data.value)
	)
		return;
	const msg = find(room, data.key);
	if (!msg || (privateMsg(msg) && peer !== msg.peer)) return;
	vote(msg, peer, data.value);
}
function react(msg, emoji) {
	const room = active();
	if (!room?.messages.includes(msg) || !keyOf(msg)) return;
	const value = msg.votes?.get('self') === emoji ? '' : emoji;
	const targets = privateMsg(msg) ? [msg.peer] : room.userList.map((u) => u.clientId);
	let sent = false;
	for (const peer of targets) {
		if (peer && room.chat?.sendReaction?.(peer, { key: keyOf(msg), value })) sent = true;
	}
	if (sent || !privateMsg(msg)) vote(msg, 'self', value);
}

let bar, panel;
function button(text, handler, cls = '') {
	const b = document.createElement('button');
	b.type = 'button';
	b.className = cls;
	b.textContent = text;
	b.onclick = handler;
	return b;
}
function jump(msg) {
	const el = nodes.get(msg);
	if (!el?.isConnected) return;
	el.scrollIntoView({ block: 'center', behavior: 'instant' });
	const bubble = el.querySelector('.bubble') || el;
	bubble.animate?.(
		[{ outline: '3px solid var(--accent-500)' }, { outline: '3px solid transparent' }],
		{ duration: 1150 }
	);
}
function closePanel() {
	panel?.close();
	panel?.remove();
	panel = null;
}
function dialog(label) {
	closePanel();
	const d = (panel = document.createElement('dialog'));
	d.className = 'chat-sheet';
	d.setAttribute('aria-label', label);
	const head = document.createElement('header');
	const title = document.createElement('strong');
	title.textContent = label;
	const close = button('×', closePanel);
	close.setAttribute('aria-label', tr('关闭', 'Close'));
	head.append(title, close);
	d.append(head);
	d.onclose = () => {
		d.remove();
		if (panel === d) panel = null;
	};
	d.onclick = (e) => {
		if (
			e.target === d &&
			(e.clientX < d.getBoundingClientRect().left ||
				e.clientX > d.getBoundingClientRect().right ||
				e.clientY < d.getBoundingClientRect().top ||
				e.clientY > d.getBoundingClientRect().bottom)
		)
			closePanel();
	};
	document.body.append(d);
	return d;
}
function openActions(room, msg) {
	const d = dialog(tr('消息操作', 'Message actions'));
	const ctx = context(room);
	d.record = msg;
	const enabled =
		!room.privateChatPaused && keyOf(msg) && (!privateMsg(msg) || (msg.peer && room.chat?.isPeerSecured?.(msg.peer)));
	if (enabled) {
		const row = document.createElement('div');
		row.className = 'note-emojis';
		for (const emoji of emojis)
			row.append(
				button(emoji, () => {
					react(msg, emoji);
					closePanel();
				})
			);
		d.append(row);
		const reply = button(
			tr('引用回复', 'Reply'),
			() => {
				closePanel();
				if (room.privateChatPaused || !room.messages?.includes(msg) || room !== active()) return;
				if (msg.peer !== room.privateChatTargetId) {
					if (msg.peer && !room.chat?.isPeerSecured?.(msg.peer)) return;
					togglePrivateChat(msg.peer || room.privateChatTargetId, msg.peerName);
				}
				ctx.reply = msg;
				refreshBar();
				document.querySelector('.input-message-input')?.focus();
			},
			'note-action note-reply'
		);
		d.append(reply);
	}
	d.append(
		button(
			ctx.pin === msg ? tr('取消置顶', 'Unpin') : tr('在本机置顶', 'Pin for me'),
			() => {
				ctx.pin = ctx.pin === msg ? null : msg;
				closePanel();
				refreshBar();
			},
			'note-action note-pin'
		)
	);
	d.showModal();
}
const linksIn = (msg) => {
	if (msg.msgType?.startsWith('file')) return [];
	const raw = msg.text;
	const text = typeof raw === 'string' && !msg.msgType?.startsWith('image') ? raw : raw?.text;
	if (typeof text !== 'string') return [];
	return (text.match(/https?:\/\/[^\s<>"'，。]+/gi) || []).slice(0, 20).filter((address) => {
		try {
			return !new URL(address).username && !new URL(address).password;
		} catch {
			return false;
		}
	});
};

function openLibrary() {
	const room = active();
	if (!room) return;
	const d = dialog(tr('本房间 · 本机搜索', 'In this room · Local search'));
	const input = document.createElement('input');
	input.type = 'search';
	input.placeholder = tr('搜索内容、文件名或昵称', 'Search messages, files or people');
	input.setAttribute('aria-label', input.placeholder);
	input.autocomplete = 'off';
	input.spellcheck = false;
	input.autofocus = true;
	const tabs = document.createElement('div');
	tabs.className = 'note-tabs';
	const countEl = document.createElement('div');
	countEl.className = 'note-search-count';
	countEl.setAttribute('role', 'status');
	const list = document.createElement('div');
	list.className = 'note-list';
	d.append(input, tabs, countEl, list);
	let filter = 0;
	function render() {
		list.replaceChildren();
		const q = input.value.trim().toLowerCase();
		Array.from(tabs.children).forEach((b, i) =>
			b.setAttribute('aria-pressed', String(i === filter))
		);
		let matches = 0;
		for (const m of [...(room.messages || [])].reverse()) {
			if (m.type === 'system' || m.waitForRead) continue;
			if (
				(filter === 1 && !m.msgType?.startsWith('file')) ||
				(filter === 2 && !m.msgType?.startsWith('image'))
			)
				continue;
			if (
				q &&
				![author(m), bodyText(m)].some((value) =>
					String(value || '')
						.toLowerCase()
						.includes(q)
				)
			)
				continue;
			const urls = filter === 3 ? linksIn(m) : [];
			if (filter === 3 && !urls.length) continue;
			matches++;
			const row = document.createElement('div');
			const label = (privateMsg(m) ? tr('私聊 · ', 'Private · ') : '') + summary(m);
			row.append(
				button(
					label,
					() => {
						closePanel();
						jump(m);
					},
					'note-result'
				)
			);
			for (const url of urls) {
				const a = document.createElement('a');
				a.href = url;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';
				a.textContent = url;
				row.append(a);
			}
			list.append(row);
		}
		countEl.textContent = matches
			? tr(`共 ${matches} 条结果`, `${matches} ${matches === 1 ? 'result' : 'results'}`)
			: '';
		if (!list.children.length)
			list.textContent = tr('暂无匹配的已读消息', 'No matching messages in view');
	}
	[tr('全部', 'All'), tr('文件', 'Files'), tr('图片', 'Photos'), tr('链接', 'Links')].forEach(
		(label, i) => {
			tabs.append(
				button(label, () => {
					filter = i;
					render();
				})
			);
		}
	);
	d.refresh = render;
	input.oninput = render;
	render();
	d.showModal();
}
function refreshBar() {
	const room = active();
	if (!room || !bar?.isConnected) return;
	const ctx = context(room);
	bar.replaceChildren();
	const peer = room.privateChatTargetId;
	if (ctx.reply && (ctx.reply.peer || null) !== (peer || null)) ctx.reply = null;
	const search = button(tr('搜索与附件', 'Search & media'), openLibrary, 'note-search');
	const audience = button(
		room.privateChatPaused ? tr('返回群聊', 'Back to group') :
			peer ? tr('私聊 · ', 'Private · ') + room.privateChatTargetName + ' ×'
				: tr('全房间', 'Everyone'),
		() => {
			if (peer) togglePrivateChat(peer);
		},
		'note-audience'
	);
	audience.disabled = !peer;
	if (peer && !room.privateChatPaused) {
		const avatar = document.createElement('span');
		avatar.className = 'audience-avatar';
		avatar.setAttribute('aria-hidden', 'true');
		avatar.textContent = Array.from(room.privateChatTargetName || '?')[0];
		audience.prepend(avatar);
		audience.title = tr('结束与以下成员的私聊 · ', 'End private chat with ') + room.privateChatTargetName;
	}
	const send = document.querySelector('.send-message-btn');
	if (send) {
		const action = room.privateChatPaused ? tr('私聊已暂停', 'Private sending paused')
			: peer ? tr('私信给 ', 'Send privately to ') + room.privateChatTargetName
			: tr('发送给全房间', 'Send to everyone');
		send.setAttribute('aria-label', action);
		send.title = room.privateChatPaused
			? action
			: action + tr('（Enter 发送，Shift+Enter 换行）', ' (Enter to send, Shift+Enter for new line)');
	}
	bar.append(audience, search);
	const pending = ctx.unread.size;
	const badge = document.getElementById('call-unread');
	if (badge) {
		badge.hidden = !pending;
		badge.textContent = String(Math.min(99, pending));
	}
	if (pending)
		bar.append(
			button(
				'↓ ' + pending + tr(' 未读', ' new'),
				() => {
					jump(ctx.unread.values().next().value);
					checkVisibleMessages();
				},
				'note-unread'
			)
		);
	const paused = Boolean(room.privateChatPaused);
	bar.classList.toggle('paused', paused);
	const attach = document.querySelector('.chat-attach-btn');
	if (attach) attach.disabled = paused;
	document.querySelector('.send-message-btn')?.setAttribute('aria-disabled', String(paused));
	if (paused || room.failedPeerIds?.size) {
		const status = document.createElement('div');
		status.className = 'chat-delivery-status';
		status.setAttribute('role', 'status');
		if (paused) {
			status.textContent = room.privateChatTargetName + tr(
				' 已离线，私聊发送已暂停。返回群聊前请复制需要保留的草稿。',
				' disconnected. Sending paused. Copy the draft before returning to the group.'
			);
		} else {
			status.textContent = tr('部分成员验证失败，密码可能不匹配。', 'Member authentication failed. Check the room password. ') +
				(hasRecipients(room) ? tr('仅可发给已验证成员。', 'Only authenticated members can receive messages.')
					: tr('消息仅在本机可见。', 'Messages stay on this device.'));
		}
		bar.append(status);
	}
	for (const kind of ['pin', 'reply']) {
		const msg = Reflect.get(ctx, kind);
		if (!msg) continue;
		const row = document.createElement('div');
		row.className = 'note-context';
		row.append(
			button(
				(kind === 'pin' ? tr('置顶', 'Pinned') : tr('回复', 'Reply')) +
					' · ' +
					(msg.waitForRead ? tr('定位消息', 'Show message') : summary(msg)),
				() => jump(msg)
			)
		);
		const close = button('×', () => {
			Reflect.set(ctx, kind, null);
			refreshBar();
		});
		close.setAttribute('aria-label', tr('移除', 'Remove'));
		row.append(close);
		bar.append(row);
	}
}
export function updateComposer() {
	const composer = document.querySelector('.chat-input-area');
	if (!composer) return;
	if (!bar || !bar.isConnected) {
		bar = document.createElement('div');
		bar.className = 'note-bar';
		composer.prepend(bar);
		const area = document.getElementById('chat-area');
		area?.addEventListener('scroll', checkVisibleMessages, { passive: true });
		window.addEventListener('focus', checkVisibleMessages);
		window.addEventListener('resize', checkVisibleMessages);
		window.visualViewport?.addEventListener('resize', checkVisibleMessages);
		window.visualViewport?.addEventListener('scroll', checkVisibleMessages);
		document.addEventListener('visibilitychange', checkVisibleMessages);
		document.addEventListener('close', checkVisibleMessages, true);
		// A drawer can still intercept hit tests on the first frame after close.
		document.addEventListener('transitionend', event => {
			if (event.propertyName === 'transform' && event.target.matches('#sidebar, #rightbar, #settings-sidebar'))
				checkVisibleMessages();
		});
		window.addEventListener('veilroom:drawer-closed', checkVisibleMessages);
	}
	refreshBar();
	checkVisibleMessages();
}
// The mounted editor owns the live draft. Only text travels between scopes.
export function changeScope(discard = false) {
	const room = active();
	const input = document.querySelector('.input-message-input');
	if (room && input && !discard) {
		const drafts = context(room).drafts;
		if (input.innerText) drafts.set(room.privateChatTargetId, input.innerText);
		else drafts.delete(room.privateChatTargetId);
	}
	resetEditor(room);
}

function resetEditor(room) {
	closePanel();
	if (room) context(room).reply = null;
	document.querySelector('.file-upload-close')?.click();
	document.querySelector('.input-message-input')?.replaceChildren();
	window.dispatchEvent(new Event('nodecrypt:discard-draft'));
}

export function restoreDraft(room) {
	const input = document.querySelector('.input-message-input');
	if (!input) return;
	const { drafts } = context(room);
	input.textContent = drafts.get(room.privateChatTargetId) ?? '';
	drafts.delete(room.privateChatTargetId);
	input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function clearDrafts(room) {
	context(room).drafts.clear();
	if (room === active()) resetEditor(room);
}
export function bindActions(room, msg, node) {
	if (!msg || !room || msg.type === 'system') return;
	const bubble = node.querySelector('.bubble') || node;
	nodes.set(msg, node);
	const more = button('•••', () => openActions(room, msg), 'note-more');
	more.setAttribute('aria-label', tr('消息操作', 'Message actions'));
	const meta = bubble.querySelector('.bubble-meta');
	if (msg.delivery) {
		const badge = document.createElement('small');
		badge.className = 'chat-delivery';
		badge.textContent = msg.delivery === 'local'
			? tr('仅本机 · 未送达', 'Local only · Not delivered')
			: tr('仅发给已验证成员', 'Authenticated members only');
		bubble.querySelector('.bubble-content')?.after(badge);
	}
	if (privateMsg(msg)) {
		const scope = document.createElement('span');
		scope.className = 'note-private';
		scope.textContent =
			msg.type === 'me' ? tr('仅发给 ', 'Only to ') + (msg.peerName || '') : tr('私聊', 'Private');
		bubble.prepend(scope);
	}
	if (msg.reference) {
		const ref = msg.reference;
		const quote = button(
			'↳ ' + (ref.waitForRead ? tr('定位原消息', 'Show original') : summary(ref)),
			() => jump(ref),
			'note-quote'
		);
		bubble.querySelector('.bubble-content')?.before(quote);
	}
	const votes = document.createElement('div');
	votes.className = 'note-votes';
	bubble.append(votes);
	const copy = bubble.querySelector('.bubble-copy-btn');
	if (meta && copy) meta.prepend(copy);
	meta?.append(more);
	drawReactions(msg);
}
export function forgetActions(room, msg) {
	const ctx = contexts.get(room);
	const unread = ctx?.unread.has(msg) || false;
	if (panel?.record === msg) closePanel();
	if (ctx) {
		if (ctx.pin === msg) ctx.pin = null;
		if (ctx.reply === msg) ctx.reply = null;
		ctx.unread.delete(msg);
	}
	nodes.delete(msg);
	for (const item of room.messages || []) {
		if (item.reference !== msg) continue;
		delete item.reference;
		nodes.get(item)?.querySelector('.note-quote')?.remove();
	}
	if (room === active()) {
		refreshBar();
		if (panel?.refresh) closePanel();
	}
	return unread;
}
export function afterMessage(area, follow) {
	const room = active();
	if (!room) return;
	if (follow) area.scrollTop = area.scrollHeight;
	refreshBar();
	checkVisibleMessages();
	panel?.refresh?.();
}
