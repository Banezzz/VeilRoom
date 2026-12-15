import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
	activeRoomIndex,
	clearOnMeetingLeave,
	clearRoomHistory,
	emergencyExit,
	exitRoom,
	getNewRoomData,
	handleClientMessage,
	handleClientList,
	pushMessage,
	roomsData,
	switchRoom,
} from '../../client/js/room.js';
import { addMsg, addOtherMsg, addSystemMsg, setupImagePreview } from '../../client/js/chat.js';
import { dismissChatNotifications } from '../../client/js/chat-expiry.js';
import { notifyMessage } from '../../client/js/util.settings.js';
import { sendVolumes } from '../../client/js/util.file.js';

function createRoom(expiry) {
	const room = getNewRoomData();
	const policy = { expiry };
	const state = { meeting: { policy }, screen: false };
	room.call = { state: () => state, leave: vi.fn(), depart: vi.fn() };
	room.chat = { destruct: vi.fn() };
	room.password = 'secret';
	room.roomName = 'room-' + roomsData.length;
	roomsData.push(room);
	switchRoom(roomsData.indexOf(room));
	return room;
}
function receive(room, type, data, sentAt = Date.now()) {
	handleClientMessage(roomsData.indexOf(room), {
		clientId: 'Bob',
		username: 'Bob',
		type,
		data,
		sentAt,
	});
}

beforeEach(() => {
	vi.useFakeTimers();
	document.body.innerHTML = '<div id="chat-area"></div><div id="room-list"></div>';
	window.fileTransfers = new Map();
	window.addOtherMsg = addOtherMsg;
});
afterEach(() => {
	while (activeRoomIndex >= 0) exitRoom(true);
	delete window.addOtherMsg;
	window.fileTransfers.clear();
	localStorage.removeItem('settings');
	document.body.replaceChildren();
	document.documentElement.style.visibility = '';
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('ephemeral room payloads', () => {
	it('keeps the reading position on notices and trims mounted system history with its records', () => {
		const room = createRoom('off');
		const area = document.getElementById('chat-area');
		Object.defineProperties(area, { clientHeight: { value: 200 }, scrollHeight: { value: 1000 } });
		area.scrollTop = 40;
		addSystemMsg('first notice');
		expect(area.scrollTop).toBe(40);
		const other = createRoom('off');
		switchRoom(roomsData.indexOf(room));
		expect(area.textContent).toContain('first notice');
		for (let i = 0; i < 500; i++) addSystemMsg('new notice ' + i);
		expect(area.childElementCount).toBe(room.messages.length);
		expect(area.textContent).not.toContain('first notice');
		expect(other.messages).toEqual([]);
	});

	it('uses the authenticated send timestamp, caps future timestamps and never renders expired traffic', () => {
		const room = createRoom('sent300');
		receive(room, 'text_private', 'almost expired', Date.now() - 299000);
		receive(room, 'text', 'already expired', Date.now() - 310000);
		receive(room, 'text', 'future clock', Date.now() + 3600000);
		expect(document.body.textContent).not.toContain('already expired');
		expect(room.messages).toHaveLength(2);
		vi.advanceTimersByTime(1000);
		expect(document.body.textContent).not.toContain('almost expired');
		expect(room.messages.map((m) => m.text)).toEqual(['future clock']);
		vi.advanceTimersByTime(299000);
		expect(room.messages).toHaveLength(0);
		expect(document.querySelector('.message-expiry')).toBeNull();
	});

	it('waits for the visible part of a zoomed page before reading or expiring a message', () => {
		const viewport = Object.assign(new EventTarget(), {
			offsetLeft: 0, offsetTop: 0, width: 200, height: 300,
		});
		vi.stubGlobal('visualViewport', viewport);
		try {
			document.body.insertAdjacentHTML('beforeend', '<div class="chat-input-area"></div>');
			const room = createRoom('read10');
			receive(room, 'text', 'below the keyboard');
			const area = document.getElementById('chat-area');
			const bubble = area.lastElementChild;
			area.getBoundingClientRect = () => ({ top: 0, bottom: 700, left: 0, right: 400 });
			bubble.getBoundingClientRect = () => ({
				top: 500, bottom: 540, left: 220, right: 320, height: 40,
			});
			vi.spyOn(document, 'hasFocus').mockReturnValue(true);
			vi.spyOn(document, 'elementFromPoint').mockReturnValue(bubble);
			vi.advanceTimersByTime(12000);
			expect(room.unreadCount).toBe(1);
			expect(room.messages).toHaveLength(1);
			viewport.offsetTop = 260;
			viewport.dispatchEvent(new Event('scroll'));
			vi.advanceTimersByTime(500);
			expect(room.unreadCount).toBe(1);
			viewport.width = 390;
			viewport.dispatchEvent(new Event('resize'));
			vi.advanceTimersByTime(500);
			expect(room.unreadCount).toBe(0);
			expect(room.messages).toHaveLength(1);
			vi.advanceTimersByTime(10000);
			expect(room.messages).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('shares unread state between the meeting badge and chat while preserving offscreen messages', () => {
		document.body.insertAdjacentHTML('beforeend',
			'<span id="call-unread" hidden></span><div class="chat-input-area"></div>');
		const room = createRoom('sent300');
		receive(room, 'text', 'offscreen', Date.now() - 299000);
		receive(room, 'text', 'in view');
		const area = document.getElementById('chat-area');
		const badge = document.getElementById('call-unread');
		const visible = area.lastElementChild;
		const bounds = { top: 10, bottom: 50, left: 10, right: 250, height: 40 };
		area.getBoundingClientRect = () => bounds;
		visible.getBoundingClientRect = () => bounds;
		vi.spyOn(document, 'hasFocus').mockReturnValue(true);
		vi.spyOn(document, 'elementFromPoint').mockReturnValue(document.body);
		vi.advanceTimersByTime(100);
		expect(badge.textContent).toBe('2');
		expect(document.querySelector('.note-unread').textContent).toContain('2');
		document.elementFromPoint.mockReturnValue(visible);
		area.dispatchEvent(new Event('scroll'));
		vi.advanceTimersByTime(100);
		expect(room.unreadCount).toBe(1);
		expect(badge.textContent).toBe('1');
		expect(document.querySelector('.note-unread').textContent).toContain('1');
		vi.advanceTimersByTime(1000);
		expect(room.messages.map(m => m.text)).toEqual(['in view']);
		expect(room.unreadCount).toBe(0);
		expect(badge.hidden).toBe(true);
		expect(document.querySelector('.note-unread')).toBeNull();
	});

	it('keeps unread messages in another room, begins on local visibility and continues after a switch', () => {
		const source = createRoom('read60');
		const other = createRoom('off');
		receive(source, 'text', 'held');
		vi.advanceTimersByTime(62000);
		expect(source.messages).toHaveLength(1);
		expect(source.unreadCount).toBe(1);
		switchRoom(roomsData.indexOf(source));
		const area = document.querySelector('#chat-area');
		const bubble = area.firstElementChild;
		const bounds = { top: 10, bottom: 50, left: 10, right: 250, height: 40 };
		area.getBoundingClientRect = () => bounds;
		bubble.getBoundingClientRect = () => bounds;
		vi.spyOn(document, 'hasFocus').mockReturnValue(true);
		vi.spyOn(document, 'elementFromPoint').mockReturnValue(document.body);
		vi.advanceTimersByTime(62000);
		expect(source.messages).toHaveLength(1);
		document.elementFromPoint.mockReturnValue(bubble);
		vi.advanceTimersByTime(500);
		switchRoom(roomsData.indexOf(other));
		addMsg('kept');
		vi.advanceTimersByTime(60000);
		expect(source.messages).toHaveLength(0);
		expect(other.messages.map((m) => m.text)).toEqual(['kept']);
		expect(area.textContent).toContain('kept');
		switchRoom(roomsData.indexOf(source));
		expect(area.textContent).not.toContain('held');
	});

	it('closes an open private-image preview and cancels a pending send without touching unrelated files', async () => {
		const room = createRoom('read10');
		setupImagePreview();
		receive(room, 'image_private', {
			text: 'private photo',
			images: ['data:image/png;base64,aA=='],
		});
		document.querySelector('.bubble-img').click();
		expect(document.querySelector('.img-modal-img')).not.toBeNull();
		vi.advanceTimersByTime(10000);
		expect(document.querySelector('.img-modal-img')).toBeNull();
		expect(room.messages).toHaveLength(0);

		room.call.state().meeting.policy.expiry = 'sent300';
		window.fileTransfers.set('upload', {
			fileId: 'upload',
			roomId: room.roomId,
			status: 'sending',
		});
		window.fileTransfers.set('different', {
			fileId: 'different',
			roomId: 'another',
			status: 'completed',
		});
		room.chat.connection = { bufferedAmount: 2 * 1024 * 1024 };
		const send = vi.fn();
		const pending = sendVolumes('upload', ['volume'], send);
		pushMessage(
			room,
			{ type: 'me', msgType: 'file', text: { fileId: 'upload' } },
			Date.now() - 299500
		);
		vi.advanceTimersByTime(500);
		await expect(pending).resolves.toBe(false);
		expect(send).not.toHaveBeenCalled();
		expect([...window.fileTransfers.keys()]).toEqual(['different']);
	});

	it('releases partial bytes on sender departure and starts the read clock for a visible incomplete file', () => {
		const room = createRoom('read10');
		room.call.drop = vi.fn();
		handleClientList(0, [{ clientId: 'Bob', username: 'Bob' }]);
		const fileId = 'partial';
		receive(room, 'file_start_private', { type: 'file_start', fileId, fileName: 'one.bin', totalVolumes: 2 });
		receive(room, 'file_volume_private', { type: 'file_volume', fileId, volumeIndex: 0, volumeData: 'AQ==' });
		const area = document.getElementById('chat-area');
		const bubble = area.firstElementChild;
		const bounds = { top: 10, bottom: 50, left: 10, right: 250, height: 40 };
		area.getBoundingClientRect = bubble.getBoundingClientRect = () => bounds;
		vi.spyOn(document, 'hasFocus').mockReturnValue(true);
		vi.spyOn(document, 'elementFromPoint').mockReturnValue(bubble);
		vi.advanceTimersByTime(12000);
		expect(bubble.isConnected).toBe(true);
		handleClientList(0, []);
		expect(bubble.querySelector('.file-message').dataset.status).toBe('incomplete');
		expect(window.fileTransfers.get(fileId).volumeData).toEqual([]);
		vi.advanceTimersByTime(11000);
		expect(bubble.isConnected).toBe(false);
		expect(window.fileTransfers.has(fileId)).toBe(false);
	});

	it('extends a stalled transfer only for new chunks and never revives expired partial archives', () => {
		const room = createRoom('off');
		const fileId = 'archive';
		receive(room, 'file_start', { type: 'file_start', fileId, fileName: 'archive.zip', isArchive: true, fileCount: 2, totalVolumes: 2 });
		vi.advanceTimersByTime(90000);
		const first = { type: 'file_volume', fileId, volumeIndex: 0, volumeData: 'AQ==' };
		receive(room, 'file_volume', first);
		vi.advanceTimersByTime(90000);
		const transfer = window.fileTransfers.get(fileId);
		expect(transfer.status).toBe('receiving');
		receive(room, 'file_volume', first);
		vi.advanceTimersByTime(31000);
		receive(room, 'file_volume', { ...first, volumeIndex: 1 });
		receive(room, 'file_complete', { type: 'file_complete', fileId });
		expect(transfer.status).toBe('incomplete');
		expect(transfer.volumeData).toEqual([]);
		expect(document.querySelector('.file-status').textContent).toContain('1/2');
	});

	it('discards expired background file volumes, badge and cached metadata before switching back', () => {
		const source = createRoom('sent1800');
		createRoom('off');
		const fileId = 'sealed';
		receive(
			source,
			'file_start_private',
			{ type: 'file_start', fileId, fileName: 'sample.bin', totalVolumes: 1 },
			Date.now() - 1799000
		);
		receive(source, 'file_volume_private', {
			type: 'file_volume',
			fileId,
			volumeIndex: 0,
			volumeData: 'abcdef',
		});
		receive(source, 'file_complete_private', { type: 'file_complete', fileId });
		const transfer = window.fileTransfers.get(fileId);
		expect(transfer.volumeData).toEqual(['abcdef']);
		vi.advanceTimersByTime(1000);
		expect(transfer.volumeData).toHaveLength(0);
		expect(window.fileTransfers.has(fileId)).toBe(false);
		expect(source.unreadCount).toBe(0);
		expect(source.messages).toHaveLength(0);
		switchRoom(0);
		expect(document.querySelector('.file-message')).toBeNull();
	});

	it('clears on meeting leave even after losing room state, and preserves off-mode history on ordinary leave', () => {
		const room = createRoom('off');
		addMsg('untimed');
		clearOnMeetingLeave(room);
		expect(room.messages).toHaveLength(1);
		clearRoomHistory(room);
		room.call.state().meeting.policy.expiry = 'leave';
		addMsg('sensitive');
		room.call.state().meeting = null;
		clearOnMeetingLeave(room);
		expect(room.messages).toHaveLength(0);
		expect(document.querySelector('.bubble')).toBeNull();
	});

	it('suppresses desktop previews when sharing any room and never broadcasts expiring messages to the OS', () => {
		const close = vi.fn();
		const notified = vi.fn();
		class Notification {
			static permission = 'granted';
			constructor(...args) {
				this.close = close;
				notified(...args);
			}
		}
		vi.stubGlobal('Notification', Notification);
		localStorage.setItem('settings', JSON.stringify({ notify: true }));
		const room = createRoom('off');
		notifyMessage(room.roomName, 'text', 'ordinary', 'Alice');
		expect(notified).toHaveBeenCalledOnce();
		room.call.state().screen = true;
		dismissChatNotifications();
		expect(close).toHaveBeenCalledOnce();
		notifyMessage('other room', 'text', 'while sharing', 'Alice');
		room.call.state().screen = false;
		room.call.state().meeting.policy.expiry = 'read10';
		notifyMessage(room.roomName, 'text', 'ephemeral', 'Alice');
		expect(notified).toHaveBeenCalledOnce();
	});

	it('panic closes all calls and sockets and removes drafts, login fields and pending expiry references', () => {
		const a = createRoom('sent300'),
			b = createRoom('read10');
		const handles = [a, b].map((r) => ({ call: r.call, chat: r.chat }));
		receive(a, 'text', 'hidden');
		addMsg('visible');
		document.body.insertAdjacentHTML(
			'beforeend',
			'<input id="password" value="secret"><div class="draft">draft</div>'
		);
		const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
		emergencyExit();
		expect(replace).toHaveBeenCalledWith(window.location.origin + window.location.pathname);
		for (const { call, chat } of handles) {
			expect(call.depart).toHaveBeenCalledOnce();
			expect(chat.destruct).toHaveBeenCalledOnce();
		}
		expect([a.password, b.password]).toEqual(['', '']);
		expect(roomsData).toHaveLength(0);
		expect(document.body.textContent).toBe('');
		expect(document.querySelector('#password')).toBeNull();
	});
});

describe('encrypted chat references and local search', () => {
	it('removes local pins, replies, reactions and search previews with their source', async () => {
		const room = createRoom('sent300');
		const { receiveReaction } = await import('../../client/js/chat-actions.js');
		const { updateChatInputStyle } = await import('../../client/js/chat.js');
		room.chat.isPeerSecured = () => true;
		document.body.insertAdjacentHTML('beforeend', '<div class="chat-input-area"></div>');
		updateChatInputStyle();
		const id = crypto.randomUUID();
		const receiveNote = (clientId, text, note, sentAt = Date.now()) =>
			handleClientMessage(activeRoomIndex, { clientId, username: clientId, type: 'text_private', data: text, note, sentAt });
		receiveNote('Bob', 'remove-me', { id }, Date.now() - 298000);
		const key = 'Bob:' + id;
		receiveNote('Carol', 'foreign reference', { id: crypto.randomUUID(), reply: key });
		expect(document.querySelector('.note-quote')).toBeNull();
		receiveReaction(room, 'Carol', { key, value: '👍' });
		expect(document.querySelector('.note-votes button')).toBeNull();
		receiveReaction(room, 'Bob', { key, value: '👍' });
		expect(document.querySelector('.note-votes button')?.textContent).toContain('👍');
		receiveNote('Bob', 'retained reply', { id: crypto.randomUUID(), reply: key });
		expect(document.querySelector('.note-quote')?.textContent).toContain('remove-me');
		document.querySelector('.note-more').click();
		document.querySelector('.note-pin').click();
		expect(document.querySelector('.note-context')?.textContent).toContain('remove-me');
		document.querySelector('.note-search').click();
		expect(document.querySelector('.note-list')?.textContent).toContain('remove-me');
		vi.advanceTimersByTime(2500);
		expect(document.body.textContent).not.toContain('remove-me');
		expect(document.body.textContent).toContain('retained reply');
		expect(document.querySelector('.note-quote, .note-votes button, .note-context, .chat-sheet')).toBeNull();
	});
});
