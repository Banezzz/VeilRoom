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
	getCurrentLanguage: () => 'en',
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

	it('ends only the disconnected room’s unfinished downloads and ignores unrelated sender departures', () => {
		roomModule.joinRoom('alice', 'a', 'pw');
		roomModule.joinRoom('alice', 'b', 'pw');
		for (const [idx, fileId] of [[0, 'a'], [0, 'done'], [1, 'b']]) {
			const { callbacks } = createdClients[idx];
			const send = (type, data = {}) => callbacks.onClientMessage({
				type, clientId: 'bob', username: 'bob', data: { type, fileId, ...data }
			});
			send('file_start', { totalVolumes: 1, fileName: 'data.bin' });
			send('file_volume', { volumeIndex: 0, volumeData: 'AQ==' });
			if (fileId === 'done') send('file_complete');
		}
		const transfer = (id) => window.fileTransfers.get(id);
		createdClients[0].callbacks.onClientLeft('carol');
		expect(transfer('a').status).toBe('receiving');
		createdClients[0].callbacks.onServerClosed();
		expect(transfer('a').status).toBe('incomplete');
		expect(transfer('a').volumeData).toEqual([]);
		expect(transfer('done').status).toBe('completed');
		expect(transfer('done').volumeData).toEqual(['AQ==']);
		expect(transfer('b').status).toBe('receiving');
		roomModule.exitRoom(true);
		roomModule.exitRoom(true);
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

	it('settles a failed first connection on automatic recovery without discarding the room', () => {
		const result = vi.fn();
		const cancel = roomModule.joinRoom('alice', 'room-a', 'pw', null, result);
		const client = createdClients[0];
		client.callbacks.onServerClosed({ reconnecting: true });
		expect(result).toHaveBeenLastCalledWith(false);
		client.callbacks.onServerSecured();
		expect(result).toHaveBeenLastCalledWith(true);
		cancel();
		client.callbacks.onServerClosed({ reconnecting: true });
		client.callbacks.onServerSecured();
		expect(result).toHaveBeenCalledTimes(2);
		expect(client.destruct).not.toHaveBeenCalled();
		expect(roomModule.roomsData).toHaveLength(1);
	});

	it('keeps the active call until an added room is connected and ignores late cancellation callbacks', () => {
		roomModule.joinRoom('alice', 'original', 'pw');
		createdClients[0].callbacks.onServerSecured();
		const original = roomModule.roomsData[0];
		const leave = vi.spyOn(original.call, 'leave');
		const dialog = document.createElement('dialog');
		const cancel = roomModule.joinRoom('alice', 'pending', 'pw', dialog);
		const late = createdClients[1].callbacks.onServerSecured;
		cancel();
		late();
		expect(roomModule.roomsData).toHaveLength(1);
		expect(roomModule.roomsData[roomModule.activeRoomIndex]).toBe(original);
		expect(leave).not.toHaveBeenCalled();
		roomModule.joinRoom('alice', 'next', 'pw', dialog);
		createdClients[2].callbacks.onServerSecured();
		expect(leave).not.toHaveBeenCalled();
		createdClients[2].callbacks.onClientList([], 'self');
		expect(leave).toHaveBeenCalledOnce();
		expect(roomModule.roomsData[roomModule.activeRoomIndex].roomName).toBe('next');
	});

	it('keeps the current call if no peer authenticates, but accepts one valid peer in a mixed roster', () => {
		roomModule.joinRoom('alice', 'original', 'pw');
		createdClients[0].callbacks.onServerSecured();
		const original = roomModule.roomsData[0];
		const leave = vi.spyOn(original.call, 'leave');
		const result = vi.fn();
		const dialog = document.createElement('dialog');
		roomModule.joinRoom('alice', 'occupied', 'wrong', dialog, result);
		const failed = createdClients[1];
		failed.channel = { bob: {} };
		failed.callbacks.onServerSecured();
		failed.callbacks.onClientList([], 'self');
		failed.callbacks.onClientDecryptFailed({clientId:'bob'});
		expect(result).toHaveBeenCalledWith(false, 'authentication');
		expect(failed.destruct).toHaveBeenCalledOnce();
		expect(leave).not.toHaveBeenCalled();
		expect(roomModule.roomsData).toHaveLength(1);

		roomModule.joinRoom('alice', 'occupied', 'pw', dialog, result);
		const mixed = createdClients[2];
		mixed.channel = { bob: {}, other: {} };
		mixed.callbacks.onServerSecured();
		mixed.callbacks.onClientList([], 'self');
		mixed.callbacks.onClientDecryptFailed({clientId:'other'});
		expect(leave).not.toHaveBeenCalled();
		mixed.callbacks.onClientSecured({clientId:'bob',username:'Bob'});
		expect(leave).toHaveBeenCalledOnce();
		expect(result).toHaveBeenLastCalledWith(true);
		expect(roomModule.roomsData[1].userList[0].username).toBe('Bob');
	});

	it('only discards the pending join when the user retries from another room', () => {
		roomModule.joinRoom('alice', 'original', 'pw');
		createdClients[0].callbacks.onServerSecured();
		const cancel = roomModule.joinRoom('alice', 'another', 'pw');
		createdClients[1].callbacks.onServerClosed({ reconnecting: true });
		cancel();
		cancel();
		expect(createdClients[0].destruct).not.toHaveBeenCalled();
		expect(createdClients[1].destruct).toHaveBeenCalledOnce();
		expect(roomModule.roomsData.map((r) => r.roomName)).toEqual(['original']);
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
			expect.any(Number),
			rd.messages.at(-1)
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

describe('login password visibility toggle, random room reveal, and i18n parity', () => {
	let uiModule;
	let cryptoModule;
	let i18nModule;

	beforeEach(async () => {
		if (!uiModule) {
			uiModule = await vi.importActual('../../client/js/ui.js');
			cryptoModule = await vi.importActual('../../client/js/util.crypto.js');
			i18nModule = await vi.importActual('../../client/js/util.i18n.js');
		}
		document.body.innerHTML = '<form id="login-form"></form>';
		window.history.replaceState({}, '', '/');
	});

	afterEach(() => {
		document.body.innerHTML = '';
		window.history.replaceState({}, '', '/');
	});

	it('places password toggle button after floating label and toggles type and aria-pressed', () => {
		uiModule.initLoginForm();

		const pwdGroup = document.querySelector('.password-input-group');
		const pwdInput = document.getElementById('password');
		const pwdLabel = pwdGroup?.querySelector('label.floating-label');
		const toggleBtn = document.getElementById('togglePasswordBtn');

		expect(pwdGroup).not.toBeNull();
		expect(pwdInput).not.toBeNull();
		expect(pwdLabel).not.toBeNull();
		expect(toggleBtn).not.toBeNull();

		// Critical CSS invariant: label must stay immediately after input for `input + .floating-label`
		expect(pwdInput.nextElementSibling).toBe(pwdLabel);
		expect(pwdLabel.nextElementSibling).toBe(toggleBtn);

		expect(pwdInput.type).toBe('password');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
		expect(toggleBtn.getAttribute('aria-label')).toBe('Show password');

		toggleBtn.click();
		expect(pwdInput.type).toBe('text');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
		expect(toggleBtn.getAttribute('aria-label')).toBe('Hide password');

		toggleBtn.click();
		expect(pwdInput.type).toBe('password');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
		expect(toggleBtn.getAttribute('aria-label')).toBe('Show password');
	});

	it('clicking #randomNodeBtn generates room-xxxxxx name + 16-char password and auto-reveals password', () => {
		uiModule.initLoginForm();

		const roomInput = document.getElementById('roomName');
		const pwdInput = document.getElementById('password');
		const toggleBtn = document.getElementById('togglePasswordBtn');
		const randomBtn = document.getElementById('randomNodeBtn');

		expect(pwdInput.type).toBe('password');
		randomBtn.click();

		expect(roomInput.value).toMatch(/^room-[a-z0-9]{6}$/);
		expect(pwdInput.value).toHaveLength(16);
		expect(pwdInput.type).toBe('text');
		expect(toggleBtn.style.display).toBe('');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');

		// User can still hide the generated password afterward
		toggleBtn.click();
		expect(pwdInput.type).toBe('password');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
	});

	it('locks share-link readOnly password, hides toggle button, and keeps type=password', async () => {
		uiModule.initLoginForm();

		const pwdInput = document.getElementById('password');
		const toggleBtn = document.getElementById('togglePasswordBtn');

		// Reveal password first to verify autofillRoomPwd forces it back to masked
		toggleBtn.click();
		expect(pwdInput.type).toBe('text');

		const encRoom = await cryptoModule.encryptShareData('secret-room');
		const encPwd = await cryptoModule.encryptShareData('S3cur3!Pass#99');
		window.history.replaceState(
			{},
			'',
			`/#r=${encodeURIComponent(encRoom)}&p=${encodeURIComponent(encPwd)}`
		);

		await uiModule.autofillRoomPwd();

		expect(pwdInput.readOnly).toBe(true);
		expect(pwdInput.value).toBe('S3cur3!Pass#99');
		expect(pwdInput.type).toBe('password');
		expect(toggleBtn.style.display).toBe('none');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

		// Programmatic click on hidden toggle button must be a no-op while readOnly
		toggleBtn.click();
		expect(pwdInput.type).toBe('password');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

		// Generating a random room unlocks readOnly, restores toggle button, and reveals new password
		document.getElementById('randomNodeBtn').click();
		expect(pwdInput.readOnly).toBe(false);
		expect(pwdInput.type).toBe('text');
		expect(toggleBtn.style.display).toBe('');
		expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
	});

	it('preserves password visibility and locked state across regenerateLoginForm language switches', () => {
		uiModule.initLoginForm();

		const pwdInput = document.getElementById('password');
		const toggleBtn = document.getElementById('togglePasswordBtn');
		pwdInput.value = 'MyP@ssw0rd!';
		toggleBtn.click();
		expect(pwdInput.type).toBe('text');

		window.dispatchEvent(new window.CustomEvent('regenerateLoginForm'));

		const nextPwd = document.getElementById('password');
		const nextToggle = document.getElementById('togglePasswordBtn');
		expect(nextPwd.value).toBe('MyP@ssw0rd!');
		expect(nextPwd.type).toBe('text');
		expect(nextToggle.getAttribute('aria-pressed')).toBe('true');
		expect(nextToggle.style.display).toBe('');

		// Now lock as readOnly and regenerate again
		nextPwd.readOnly = true;
		nextToggle.style.display = 'none';
		window.dispatchEvent(new window.CustomEvent('regenerateLoginForm'));

		const lockedPwd = document.getElementById('password');
		const lockedToggle = document.getElementById('togglePasswordBtn');
		expect(lockedPwd.readOnly).toBe(true);
		expect(lockedPwd.type).toBe('password');
		expect(lockedToggle.style.display).toBe('none');
		expect(lockedToggle.getAttribute('aria-pressed')).toBe('false');
	});

	it('supports password toggle and auto-reveal in the join-room modal', () => {
		uiModule.openLoginModal();

		const modalRoom = document.getElementById('roomName-modal');
		const modalPwd = document.getElementById('password-modal');
		const modalToggle = document.getElementById('togglePasswordBtn-modal');
		const modalRandom = document.getElementById('randomNodeBtn-modal');

		expect(modalPwd.type).toBe('password');
		modalToggle.click();
		expect(modalPwd.type).toBe('text');
		modalToggle.click();
		expect(modalPwd.type).toBe('password');

		modalRandom.click();
		expect(modalRoom.value).toMatch(/^room-[a-z0-9]{6}$/);
		expect(modalPwd.value).toHaveLength(16);
		expect(modalPwd.type).toBe('text');
		expect(modalToggle.getAttribute('aria-pressed')).toBe('true');
	});

	it('maintains exact en and zh i18n key parity and unified Room terminology', async () => {
		const fs = await import('node:fs');
		const path = await import('node:path');
		const i18nSrc = fs.readFileSync(path.resolve('client/js/util.i18n.js'), 'utf8');

		const enMatch = i18nSrc.match(/\ben:\s*\{[\s\S]*?translations:\s*\{([\s\S]*?)\n\t\t\}\n\t\},/);
		const zhMatch = i18nSrc.match(/\bzh:\s*\{[\s\S]*?translations:\s*\{([\s\S]*?)\n\t\t\}\n\t\}\n\};/);
		expect(enMatch).not.toBeNull();
		expect(zhMatch).not.toBeNull();

		const extractKeys = (block) => Array.from(block.matchAll(/'([a-z0-9_.]+)'\s*:/g), (m) => m[1]);
		const enKeys = extractKeys(enMatch[1]);
		const zhKeys = extractKeys(zhMatch[1]);

		// No duplicate keys within either dictionary
		expect(new Set(enKeys).size).toBe(enKeys.length);
		expect(new Set(zhKeys).size).toBe(zhKeys.length);

		// Exact key set parity between en and zh
		expect([...enKeys].sort()).toEqual([...zhKeys].sort());

		// Required new & updated keys exist and resolve to unified Room/房间 terminology
		expect(enKeys).toContain('ui.show_password');
		expect(enKeys).toContain('ui.hide_password');

		i18nModule.setLanguage('en');
		expect(i18nModule.t('ui.enter_node')).toBe('Enter a Room');
		expect(i18nModule.t('ui.node_name')).toBe('Room Name');
		expect(i18nModule.t('ui.node_password')).toBe('Room Password');
		expect(i18nModule.t('ui.node_exists')).toBe('Room already exists');
		expect(i18nModule.t('ui.random_node')).toBe('Generate Random Room');
		expect(i18nModule.t('ui.show_password')).toBe('Show password');
		expect(i18nModule.t('ui.hide_password')).toBe('Hide password');
		expect(i18nModule.t('system.not_connected')).toBe('Not connected to room. Waiting to reconnect...');
		expect(i18nModule.t('system.reconnect_failed')).toBe('Unable to reconnect to room. Please refresh or rejoin.');

		i18nModule.setLanguage('zh');
		expect(i18nModule.t('ui.enter_node')).toBe('进入新的房间');
		expect(i18nModule.t('ui.node_name')).toBe('房间名称');
		expect(i18nModule.t('ui.node_password')).toBe('房间密码');
		expect(i18nModule.t('ui.node_exists')).toBe('此房间已存在');
		expect(i18nModule.t('ui.random_node')).toBe('随机生成安全房间');
		expect(i18nModule.t('ui.show_password')).toBe('显示密码');
		expect(i18nModule.t('ui.hide_password')).toBe('隐藏密码');
		expect(i18nModule.t('system.not_connected')).toBe('未连接到房间，正在等待重连...');
		expect(i18nModule.t('system.reconnect_failed')).toBe('重连房间失败，请刷新页面或重新加入房间。');

		// Every single key resolves to a non-empty string in both languages
		for (const lang of ['en', 'zh']) {
			i18nModule.setLanguage(lang);
			for (const key of enKeys) {
				const value = i18nModule.t(key, '');
				expect(value, `${lang} value for ${key}`).toBeTruthy();
			}
		}
	});
});

describe('private chat apostrophe escaping and XSS safety', () => {
	let realUi;
	let realChat;
	let realRoom;
	let toggleSpy;
	let escapeSpy;

	beforeEach(async () => {
		vi.resetModules();
		const realDom = await vi.importActual('../../client/js/util.dom.js');
		vi.doMock('../../client/js/util.dom.js', () => realDom);

		const realString = await vi.importActual('../../client/js/util.string.js');
		escapeSpy = vi.fn((str) => realString.escapeHTML(str));
		vi.doMock('../../client/js/util.string.js', () => ({
			...realString,
			escapeHTML: escapeSpy
		}));

		realRoom = await vi.importActual('../../client/js/room.js');
		toggleSpy = vi.fn((targetId, targetName) => realRoom.togglePrivateChat(targetId, targetName));
		vi.doMock('../../client/js/room.js', () => ({
			...realRoom,
			get activeRoomIndex() {
				return realRoom.activeRoomIndex;
			},
			togglePrivateChat: toggleSpy
		}));

		realChat = await vi.importActual('../../client/js/chat.js');
		realUi = await vi.importActual('../../client/js/ui.js');

		document.body.innerHTML = `
			<div id="room-list"></div>
			<div id="sidebar-username"></div>
			<div id="member-list"></div>
			<div id="chat-area"></div>
			<div class="chat-input-area">
				<div class="input-message-input"></div>
				<span class="input-field-placeholder"></span>
			</div>
		`;
		window.config = { wsAddress: 'ws://localhost', debug: false };
		window.NodeCrypt = class MockNodeCrypt {
			constructor() {
				this.destruct = vi.fn();
				this.disconnect = vi.fn();
				this.connect = vi.fn(() => true);
			}
			setCredentials() {
				return true;
			}
		};
		realRoom.joinRoom('Alice', 'room-quote', 'pw');
		escapeSpy.mockClear();
	});

	afterEach(() => {
		vi.doUnmock('../../client/js/room.js');
		vi.doUnmock('../../client/js/util.string.js');
		vi.doUnmock('../../client/js/util.dom.js');
		document.body.innerHTML = '';
		delete window.NodeCrypt;
	});

	it("passes raw O'Bob to togglePrivateChat and renders literal O'Bob in private chat placeholder", () => {
		const peer = { clientId: 'peer-obob', userName: "O'Bob" };
		const item = realUi.createUserItem(peer, false);
		document.getElementById('member-list').appendChild(item);

		// Member list HTML still escapes the username using real escapeHTML
		expect(escapeSpy).toHaveBeenCalledWith("O'Bob");
		expect(escapeSpy.mock.results[0].value).toBe('O&#39;Bob');
		expect(item.querySelector('.member-name').textContent).toBe("O'Bob");

		// Clicking passes raw unescaped username to togglePrivateChat
		item.click();
		expect(toggleSpy).toHaveBeenCalledTimes(1);
		expect(toggleSpy).toHaveBeenCalledWith('peer-obob', "O'Bob");
		expect(realRoom.roomsData[0].privateChatTargetName).toBe("O'Bob");

		// updateChatInputStyle writes plain text via textContent without double-escaping
		escapeSpy.mockClear();
		realChat.updateChatInputStyle();
		const placeholder = document.querySelector('.input-field-placeholder');
		expect(placeholder.textContent).toBe("Private Message to O'Bob");
		expect(placeholder.textContent).not.toContain('&#39;');
		expect(placeholder.textContent).not.toContain('&amp;');
		expect(escapeSpy).not.toHaveBeenCalled();

		// System message helper remains single-escaped and renders literal O'Bob
		realChat.addSystemMsg("Cannot send private message to O'Bob.");
		const sysBubble = document.querySelector('#chat-area .bubble.system .bubble-content');
		expect(sysBubble.textContent).toBe("Cannot send private message to O'Bob.");
		expect(sysBubble.textContent).not.toContain('&#39;');
	});

	it('keeps placeholder and system messages XSS-safe for HTML-like usernames', () => {
		const payload = '<img src=x onerror=alert(1)>';
		const item = realUi.createUserItem({ clientId: 'peer-xss', userName: payload }, false);
		document.getElementById('member-list').appendChild(item);

		// Member list item creates no injected element
		const nameEl = item.querySelector('.member-name');
		expect(nameEl.children.length).toBe(0);
		expect(nameEl.textContent).toBe(payload);

		item.click();
		expect(toggleSpy).toHaveBeenCalledWith('peer-xss', payload);

		realChat.updateChatInputStyle();
		const placeholder = document.querySelector('.input-field-placeholder');
		expect(placeholder.children.length).toBe(0);
		expect(placeholder.querySelector('img')).toBeNull();
		expect(placeholder.textContent).toBe(`Private Message to ${payload}`);

		// addSystemMsg sanitizes/escapes raw target name via textToHTML
		realChat.addSystemMsg(`Cannot send private message to ${payload}.`);
		const sysBubble = document.querySelector('#chat-area .bubble.system .bubble-content');
		expect(sysBubble.querySelector('img')).toBeNull();
		expect(sysBubble.textContent).toBe(`Cannot send private message to ${payload}.`);
	});
});

describe('Release footer, keywords, and full-stack PQ security copy', () => {
	const STALE_CRYPTO_PATTERN = /RSA-2048|ECDH[\s-]*P-?384|AES-256-CBC|\bRSA\b|\bECDH\b/i;

	afterEach(() => {
		vi.doUnmock('../../client/js/util.i18n.js');
		vi.doUnmock('../../client/js/util.string.js');
		document.querySelectorAll('.security-info-modal').forEach((el) => {
			el._cleanup?.();
			el.remove();
		});
		document.body.innerHTML = '';
	});

	it('matches the client and standalone package versions and shows current PQ metadata', async () => {
		const fs = await import('node:fs');
		const path = await import('node:path');
		const html = fs.readFileSync(path.resolve('client/index.html'), 'utf8');

		const { version } = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
		const server = JSON.parse(fs.readFileSync(path.resolve('server/package.json'), 'utf8'));
		expect(server.version).toBe(version);
		expect(html).toContain('v' + version + ' by');
		expect(fs.readFileSync(path.resolve('client/usage/index.html'), 'utf8')).toContain('v' + version);
		expect(html).not.toContain('v2.0.0');

		const keywordsMatch = html.match(/<meta\s+name="keywords"\s+content="([^"]+)"/i);
		expect(keywordsMatch).not.toBeNull();
		expect(keywordsMatch[1]).toContain('ML-DSA-65');
		expect(keywordsMatch[1]).toContain('ML-KEM-768');
		expect(keywordsMatch[1]).not.toMatch(STALE_CRYPTO_PATTERN);

		expect(html).toContain('ML-DSA-65 (FIPS 204)');
		expect(html).toContain('X25519 + ML-KEM-768 (FIPS 203)');
		expect(html).toContain('AES-256-GCM AEAD');
		expect(html).not.toMatch(STALE_CRYPTO_PATTERN);
	});

	it('renders full-stack PQ copy in showSecurityInfoModal without stale RSA-2048 or AES-256-CBC across fallback, en, and zh', async () => {
		// 1) Fallback English copy (when t returns its fallback argument)
		vi.resetModules();
		const fallbackUi = await vi.importActual('../../client/js/ui.js');
		const fallbackModal = fallbackUi.showSecurityInfoModal();
		const fallbackText = fallbackModal.textContent;
		expect(fallbackText).toContain('ML-DSA-65 (FIPS 204)');
		expect(fallbackText).toContain('X25519 + ML-KEM-768 (FIPS 203)');
		expect(fallbackText).toContain('AES-256-GCM AEAD');
		expect(fallbackText).toContain('Durable Objects');
		expect(fallbackText).toContain('WebSocket Hibernation');
		expect(fallbackText).toContain('128-bit Safety Number');
		expect(fallbackText).not.toMatch(STALE_CRYPTO_PATTERN);
		fallbackModal._cleanup?.();
		fallbackModal.remove();

		// 2) Real i18n en & zh copy
		vi.resetModules();
		const realI18n = await vi.importActual('../../client/js/util.i18n.js');
		const realString = await vi.importActual('../../client/js/util.string.js');
		vi.doMock('../../client/js/util.i18n.js', () => realI18n);
		vi.doMock('../../client/js/util.string.js', () => realString);
		const localizedUi = await vi.importActual('../../client/js/ui.js');

		for (const lang of ['en', 'zh']) {
			realI18n.setLanguage(lang);
			expect(realI18n.t('meta.keywords')).toContain('ML-DSA-65');
			expect(realI18n.t('meta.keywords')).not.toMatch(STALE_CRYPTO_PATTERN);
			expect(realI18n.t('security.layer3_desc')).toContain('ML-DSA-65');
			expect(realI18n.t('security.layer3_desc')).not.toMatch(STALE_CRYPTO_PATTERN);

			const modal = localizedUi.showSecurityInfoModal();
			const text = modal.textContent;
			expect(text, `${lang} modal should include ML-DSA-65`).toContain('ML-DSA-65');
			expect(text, `${lang} modal should include FIPS 204`).toContain('FIPS 204');
			expect(text, `${lang} modal should include X25519 + ML-KEM-768`).toContain('X25519 + ML-KEM-768');
			expect(text, `${lang} modal should include FIPS 203`).toContain('FIPS 203');
			expect(text, `${lang} modal should include AES-256-GCM AEAD`).toContain('AES-256-GCM AEAD');
			expect(text, `${lang} modal should include Durable Objects`).toContain('Durable Objects');
			expect(text, `${lang} modal should include WebSocket Hibernation`).toContain('WebSocket Hibernation');
			expect(text, `${lang} modal must not contain stale crypto`).not.toMatch(STALE_CRYPTO_PATTERN);
			modal._cleanup?.();
			modal.remove();
		}
	});
});
