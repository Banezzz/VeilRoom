// Tests for room.js functionality
// room.js 功能测试

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock dependencies
vi.mock('../../client/js/util.avatar.js', () => ({
	createAvatarSVG: vi.fn(() => '<svg></svg>')
}));

vi.mock('../../client/js/chat.js', () => ({
	renderChatArea: vi.fn(),
	addSystemMsg: vi.fn(),
	updateChatInputStyle: vi.fn()
}));

vi.mock('../../client/js/ui.js', () => ({
	renderMainHeader: vi.fn(),
	renderUserList: vi.fn()
}));

vi.mock('../../client/js/util.string.js', () => ({
	escapeHTML: (str) => str
}));

vi.mock('../../client/js/util.dom.js', () => ({
	$: vi.fn((sel, parent = document) => parent.querySelector(sel)),
	$id: vi.fn((id) => document.getElementById(id)),
	createElement: vi.fn((tag) => document.createElement(tag)),
	on: vi.fn((target, event, handler) => target && target.addEventListener && target.addEventListener(event, handler)),
	addClass: vi.fn((el, ...cls) => el && el.classList && el.classList.add(...cls)),
	removeClass: vi.fn((el, ...cls) => el && el.classList && el.classList.remove(...cls))
}));

vi.mock('../../client/js/util.i18n.js', () => ({
	t: (key, fallback) => fallback
}));

describe('room message limit', () => {
	let roomModule;

	beforeEach(async () => {
		vi.resetModules();
		// Re-import to get fresh module state
		roomModule = await import('../../client/js/room.js');
	});

	it('should export pushMessage function', () => {
		expect(typeof roomModule.pushMessage).toBe('function');
	});

	it('should export getNewRoomData function', () => {
		expect(typeof roomModule.getNewRoomData).toBe('function');
	});

	it('getNewRoomData should return object with messages array', () => {
		const rd = roomModule.getNewRoomData();
		expect(Array.isArray(rd.messages)).toBe(true);
		expect(rd.messages.length).toBe(0);
	});

	it('pushMessage should add messages to room data', () => {
		const rd = roomModule.getNewRoomData();
		roomModule.pushMessage(rd, { type: 'test', text: 'Hello' });
		expect(rd.messages.length).toBe(1);
		expect(rd.messages[0].text).toBe('Hello');
	});

	it('pushMessage should trim messages when exceeding limit', () => {
		const rd = roomModule.getNewRoomData();

		// Add 510 messages
		for (let i = 0; i < 510; i++) {
			roomModule.pushMessage(rd, { type: 'test', text: `Message ${i}` });
		}

		// Should be trimmed to 500
		expect(rd.messages.length).toBe(500);
		// First message should be "Message 10" (oldest 10 were removed)
		expect(rd.messages[0].text).toBe('Message 10');
	});

	it('pushMessage should handle null rd gracefully', () => {
		// Should not throw
		expect(() => roomModule.pushMessage(null, { type: 'test' })).not.toThrow();
	});

	it('pushMessage should handle rd without messages gracefully', () => {
		const rd = { userList: [] };
		// Should not throw
		expect(() => roomModule.pushMessage(rd, { type: 'test' })).not.toThrow();
	});

	it('getNewRoomData should assign a unique roomId and default connecting connectionState', () => {
		const rd1 = roomModule.getNewRoomData();
		const rd2 = roomModule.getNewRoomData();
		expect(typeof rd1.roomId).toBe('string');
		expect(rd1.roomId.length).toBeGreaterThan(0);
		expect(rd1.roomId).not.toBe(rd2.roomId);
		expect(rd1.connectionState).toBe('connecting');
	});
});

describe('multi-room file reception, roomId cleanup, and connection lifecycle', () => {
	let roomModule;
	let fileModule;
	let chatModule;
	let createdClients;

	beforeEach(async () => {
		vi.resetModules();
		document.body.innerHTML = '<div id="room-list"></div><div id="sidebar-username"></div>';
		window.fileTransfers = new Map();
		window.addOtherMsg = vi.fn();
		window.notifyMessage = vi.fn();
		window.config = { wsAddress: 'ws://localhost', debug: false };
		createdClients = [];

		window.NodeCrypt = class MockNodeCrypt {
			constructor(config, callbacks) {
				this.config = config;
				this.callbacks = callbacks;
				this.credentials = null;
				this.destruct = vi.fn();
				this.disconnect = vi.fn();
				this.connect = vi.fn(() => true);
				createdClients.push(this);
			}
			setCredentials(u, r, p) {
				this.credentials = { username: u, channel: r, password: p };
				return true;
			}
		};

		roomModule = await import('../../client/js/room.js');
		fileModule = await import('../../client/js/util.file.js');
		chatModule = await import('../../client/js/chat.js');
		window.handleFileMessage = fileModule.handleFileMessage;
		vi.clearAllMocks();
	});

	afterEach(() => {
		delete window.handleFileMessage;
		delete window.addOtherMsg;
		delete window.notifyMessage;
		delete window.NodeCrypt;
	});

	it('stores all file volumes and completes in an inactive background room without dropping them', () => {
		roomModule.joinRoom('alice', 'room-a', 'pw');
		roomModule.joinRoom('alice', 'room-b', 'pw');

		// room-b (index 1) is active; room-a (index 0) is inactive
		expect(roomModule.activeRoomIndex).toBe(1);
		const roomA = roomModule.roomsData[0];

		const fileId = 'bg_file_1';
		roomModule.handleClientMessage(0, {
			clientId: 'peer-1',
			userName: 'bob',
			type: 'file_start',
			data: {
				type: 'file_start',
				fileId,
				fileName: 'secret.txt',
				originalSize: 128,
				compressedSize: 64,
				totalVolumes: 2,
				originalHash: 'abc123',
				userName: 'bob'
			}
		});

		roomModule.handleClientMessage(0, {
			clientId: 'peer-1',
			userName: 'bob',
			type: 'file_volume',
			data: {
				type: 'file_volume',
				fileId,
				volumeIndex: 0,
				volumeData: 'chunk0=='
			}
		});

		roomModule.handleClientMessage(0, {
			clientId: 'peer-1',
			userName: 'bob',
			type: 'file_volume',
			data: {
				type: 'file_volume',
				fileId,
				volumeIndex: 1,
				volumeData: 'chunk1=='
			}
		});

		roomModule.handleClientMessage(0, {
			clientId: 'peer-1',
			userName: 'bob',
			type: 'file_complete',
			data: {
				type: 'file_complete',
				fileId
			}
		});

		// Background room must NOT immediately render into the active room DOM
		expect(window.addOtherMsg).not.toHaveBeenCalled();

		// Unread badge & history recorded for background room
		expect(roomA.unreadCount).toBe(1);
		expect(roomA.messages.some((m) => m.msgType === 'file' && m.text.fileId === fileId)).toBe(true);

		// Transfer completed with all volumes stored under roomA's stable roomId
		const transfer = window.fileTransfers.get(fileId);
		expect(transfer).toBeDefined();
		expect(transfer.roomId).toBe(roomA.roomId);
		expect(transfer.status).toBe('completed');
		expect(transfer.receivedVolumes.size).toBe(2);
		expect(transfer.volumeData).toEqual(['chunk0==', 'chunk1==']);
	});

	it('exitRoom frees only the exited room fileTransfers by stable roomId even after index shifts', () => {
		roomModule.joinRoom('alice', 'room-0', 'pw');
		roomModule.joinRoom('alice', 'room-1', 'pw');

		const room0 = roomModule.roomsData[0];
		const room1 = roomModule.roomsData[1];

		fileModule.handleFileMessage(
			{
				type: 'file_start',
				fileId: 'file_r0',
				fileName: 'a.bin',
				originalSize: 10,
				totalVolumes: 1,
				userName: 'bob'
			},
			false,
			room0.roomId,
			false
		);
		fileModule.handleFileMessage(
			{
				type: 'file_start',
				fileId: 'file_r1',
				fileName: 'b.bin',
				originalSize: 20,
				totalVolumes: 1,
				userName: 'carol'
			},
			false,
			room1.roomId,
			true
		);

		expect(window.fileTransfers.size).toBe(2);

		// Switch to room 0 and exit it while room 1 stays open
		roomModule.switchRoom(0);
		expect(roomModule.exitRoom()).toBe(true);

		// Only room 0's transfer is freed; room 1's transfer survives index shift to 0
		expect(window.fileTransfers.has('file_r0')).toBe(false);
		expect(window.fileTransfers.has('file_r1')).toBe(true);
		expect(roomModule.roomsData).toHaveLength(1);
		expect(roomModule.roomsData[0].roomId).toBe(room1.roomId);

		// Exiting room 1 (now at index 0) cleans up room 1's transfer cleanly
		expect(roomModule.exitRoom()).toBe(false);
		expect(window.fileTransfers.size).toBe(0);
	});

	it('updates connectionState and emits connectionStateChange on lifecycle events without throwing', () => {
		const events = [];
		const onState = (e) => events.push(e.detail);
		window.addEventListener('connectionStateChange', onState);

		const onResult = vi.fn();
		roomModule.joinRoom('alice', 'room-life', 'pw', null, onResult);

		const rd = roomModule.roomsData[0];
		const client = createdClients[0];

		expect(rd.connectionState).toBe('connecting');
		expect(events).toEqual([{ roomId: rd.roomId, state: 'connecting' }]);

		// Secured
		expect(() => client.callbacks.onServerSecured()).not.toThrow();
		expect(rd.connectionState).toBe('connected');
		expect(onResult).toHaveBeenCalledWith(true);

		// Connection dropped while credentials exist -> reconnecting (no ReferenceError!)
		expect(() => client.callbacks.onServerClosed()).not.toThrow();
		expect(rd.connectionState).toBe('reconnecting');

		// Repeated onServerClosed while already reconnecting should not spam system messages
		const msgCountBefore = rd.messages.length;
		expect(() => client.callbacks.onServerClosed()).not.toThrow();
		expect(rd.messages.length).toBe(msgCountBefore);

		// Max reconnect attempts exhausted -> disconnected
		expect(() => client.callbacks.onReconnectFailed()).not.toThrow();
		expect(rd.connectionState).toBe('disconnected');

		expect(events).toEqual([
			{ roomId: rd.roomId, state: 'connecting' },
			{ roomId: rd.roomId, state: 'connected' },
			{ roomId: rd.roomId, state: 'reconnecting' },
			{ roomId: rd.roomId, state: 'disconnected' }
		]);

		window.removeEventListener('connectionStateChange', onState);
	});

	it('transitions directly to disconnected when onServerClosed fires without credentials', () => {
		roomModule.joinRoom('alice', 'room-nocred', 'pw');
		const rd = roomModule.roomsData[0];
		const client = createdClients[0];

		client.callbacks.onServerSecured();
		client.credentials = null;

		expect(() => client.callbacks.onServerClosed()).not.toThrow();
		expect(rd.connectionState).toBe('disconnected');
	});

	it('displays password mismatch warning when onClientDecryptFailed fires', () => {
		roomModule.joinRoom('alice', 'room-pw', 'pw-a');
		const rd = roomModule.roomsData[0];
		const client = createdClients[0];

		client.callbacks.onClientDecryptFailed({ clientId: 'peer-wrong-pw' });

		const hasWarning = rd.messages.some(
			(m) => m.type === 'system' && /password/i.test(m.text)
		);
		expect(hasWarning).toBe(true);
		expect(chatModule.addSystemMsg).toHaveBeenCalledWith(
			expect.stringMatching(/password/i),
			true,
			expect.any(Number)
		);
	});

	it('preserves safetyNumber, cipherSuite, and selfId across handleClientSecured and handleClientList', () => {
		roomModule.joinRoom('alice', 'room-pq', 'pw');
		const rd = roomModule.roomsData[0];
		const client = createdClients[0];
		const safetyNumber = '4F8A 9C21 B7E0 3D56 81A4 2E09 F5B3 6C1D';
		const cipherSuite = 'X25519 + ML-KEM-768 · AES-256-GCM';

		client.callbacks.onClientSecured({
			clientId: 'peer-bob',
			username: 'Bob',
			safetyNumber,
			cipherSuite
		});

		expect(rd.userMap['peer-bob']).toMatchObject({
			clientId: 'peer-bob',
			username: 'Bob',
			safetyNumber,
			cipherSuite
		});
		expect(rd.userList[0]).toMatchObject({
			clientId: 'peer-bob',
			username: 'Bob',
			safetyNumber,
			cipherSuite
		});

		// Subsequent client list with selfId preserves PQ metadata even if list item omits it
		client.callbacks.onClientList([{ clientId: 'peer-bob', username: 'Bob' }], 'self-alice');
		expect(rd.myId).toBe('self-alice');
		expect(rd.userMap['peer-bob']).toMatchObject({
			clientId: 'peer-bob',
			username: 'Bob',
			safetyNumber,
			cipherSuite
		});
		expect(rd.userList[0]).toMatchObject({
			clientId: 'peer-bob',
			username: 'Bob',
			safetyNumber,
			cipherSuite
		});

		// Explicit updated values in handleClientList also populate userMap/userList
		const carolSafety = 'A1B2 C3D4 E5F6 0718 293A 4B5C 6D7E 8F90';
		client.callbacks.onClientList(
			[
				{ clientId: 'peer-bob', username: 'Bob', safetyNumber, cipherSuite },
				{ clientId: 'peer-carol', username: 'Carol', safetyNumber: carolSafety, cipherSuite }
			],
			'self-alice'
		);
		expect(rd.userMap['peer-carol']).toMatchObject({
			clientId: 'peer-carol',
			username: 'Carol',
			safetyNumber: carolSafety,
			cipherSuite
		});
	});

	it('routes util.message.js private/public sends through isPeerSecured and sendPrivateMessage', async () => {
		const { sendEncryptedMessage, isPrivateChatAvailable } = await import('../../client/js/util.message.js');
		const rd = roomModule.getNewRoomData();
		rd.privateChatTargetId = 'peer-bob';
		rd.privateChatTargetName = 'Bob';
		rd.chat = {
			isPeerSecured: vi.fn((id) => id === 'peer-bob'),
			sendPrivateMessage: vi.fn(() => true),
			sendChannelMessage: vi.fn(() => true)
		};

		expect(isPrivateChatAvailable(rd)).toBe(true);
		expect(sendEncryptedMessage(rd, 'text', 'secret hi', { isPrivate: true })).toEqual({ success: true });
		expect(rd.chat.sendPrivateMessage).toHaveBeenCalledWith('peer-bob', 'text_private', 'secret hi');

		expect(sendEncryptedMessage(rd, 'text', 'public hi', { isPrivate: false })).toEqual({ success: true });
		expect(rd.chat.sendChannelMessage).toHaveBeenCalledWith('text', 'public hi');

		rd.chat.isPeerSecured = vi.fn(() => false);
		expect(isPrivateChatAvailable(rd)).toBe(false);
		expect(sendEncryptedMessage(rd, 'text', 'blocked', { isPrivate: true })).toMatchObject({
			success: false,
			error: 'user_not_connected'
		});
	});

	it('defines every i18n key referenced by room.js in both en and zh dictionaries', async () => {
		const fs = await import('node:fs');
		const path = await import('node:path');
		const roomSrc = fs.readFileSync(path.resolve('client/js/room.js'), 'utf8');
		const i18nSrc = fs.readFileSync(path.resolve('client/js/util.i18n.js'), 'utf8');

		const keyMatches = Array.from(roomSrc.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g), (m) => m[1]);
		const uniqueKeys = [...new Set(keyMatches)];
		expect(uniqueKeys.length).toBeGreaterThan(0);

		const zhIdx = i18nSrc.indexOf('\tzh:');
		expect(zhIdx).toBeGreaterThan(0);
		const enSection = i18nSrc.slice(0, zhIdx);
		const zhSection = i18nSrc.slice(zhIdx);

		for (const key of uniqueKeys) {
			expect(enSection, `missing en translation for ${key}`).toContain(`'${key}'`);
			expect(zhSection, `missing zh translation for ${key}`).toContain(`'${key}'`);
		}
	});
});
