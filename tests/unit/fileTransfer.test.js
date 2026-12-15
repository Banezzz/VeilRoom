import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NodeCrypt, MAX_SERVER_FRAME_BYTES } from '../../client/js/NodeCrypt.js';
import {
	CIPHER_SUITE_LABEL,
	createInitiatorKeys,
	respondToInitiator,
	completeInitiatorHandshake,
	derivePeerSessionKeys,
	deriveRoomPasswordKey,
	encryptPeerMessage,
	decryptPeerMessage
} from '../../client/js/crypto.pq.js';
import {
	DEFAULT_VOLUME_SIZE,
	MAX_FILE_SIZE,
	setupFileSend,
	handleFileMessage,
	sendVolumes,
	cancelFileTransfer,
	clearRoomFileTransfers,
	registerFileElement,
	updateFileProgress
} from '../../client/js/util.file.js';
import { showFileUploadModal } from '../../client/js/util.fileUpload.js';
import { roomsData, getNewRoomData, switchRoom } from '../../client/js/room.js';
import { ChatRoom } from '../../worker/index.js';
import { MAX_WS_MESSAGE_BYTES } from '../../worker/utils.js';
import { encryptRelayMessage, decryptRelayMessage } from '../../shared/relay-crypto.js';

function createMockSocket() {
	const listeners = new Map();
	return {
		readyState: 1,
		sent: [],
		accepted: false,
		accept() {
			this.accepted = true;
		},
		send(payload) {
			this.sent.push(payload);
		},
		close() {},
		addEventListener(type, handler) {
			const arr = listeners.get(type) || [];
			arr.push(handler);
			listeners.set(type, arr);
		},
		async emitMessage(data) {
			const handlers = listeners.get('message') || [];
			for (const fn of handlers) {
				await fn({ data });
			}
		}
	};
}

function createMockDoState() {
	const store = new Map();
	const barriers = [];
	return {
		barriers,
		blockConcurrencyWhile: vi.fn((fn) => {
			const p = Promise.resolve().then(fn);
			barriers.push(p);
			return p;
		}),
		storage: {
			get: vi.fn(async (key) => store.get(key)),
			put: vi.fn(async (key, val) => {
				store.set(key, val);
			}),
			delete: vi.fn(async (key) => {
				store.delete(key);
			})
		}
	};
}

function establishPqSessionPair(channelHash, initiatorId, responderId, initPwKey, respPwKey = initPwKey) {
	const initKeys = createInitiatorKeys();
	const initXPub = new Uint8Array(initKeys.x25519Public);
	const initMPub = new Uint8Array(initKeys.mlkemPublic);

	const resp = respondToInitiator(initXPub, initMPub);
	const respXPub = new Uint8Array(resp.x25519Public);
	const mlkemCt = new Uint8Array(resp.mlkemCipherText);

	const respSession = derivePeerSessionKeys({
		channelHash,
		initiatorId,
		responderId,
		initiatorX25519Pub: initXPub,
		responderX25519Pub: respXPub,
		initiatorMlkemPub: initMPub,
		mlkemCipherText: mlkemCt,
		x25519Shared: resp.x25519Shared,
		mlkemShared: resp.mlkemShared,
		passwordKey: respPwKey
	});

	const initShared = completeInitiatorHandshake(initKeys, respXPub, mlkemCt);
	const initSession = derivePeerSessionKeys({
		channelHash,
		initiatorId,
		responderId,
		initiatorX25519Pub: initXPub,
		responderX25519Pub: respXPub,
		initiatorMlkemPub: initMPub,
		mlkemCipherText: mlkemCt,
		x25519Shared: initShared.x25519Shared,
		mlkemShared: initShared.mlkemShared,
		passwordKey: initPwKey
	});

	return { initSession, respSession };
}

function createSenderWithPeers(peerSpecs, senderId = 'sender_0') {
	const sentFrames = [];
	const sender = new NodeCrypt({ debug: false });
	sender.clientId = senderId;
	sender.serverC2sKey = new Uint8Array(crypto.randomBytes(32));
	sender.serverS2cKey = new Uint8Array(crypto.randomBytes(32));
	sender.serverSendSeq = 0;
	sender.serverLastRecvSeq = 0;
	sender.connection = {
		readyState: 1,
		send(frame) {
			sentFrames.push(frame);
		}
	};
	for (const peer of peerSpecs) {
		sender.channel[peer.id] = {
			state: 'established',
			role: 'initiator',
			initKeys: null,
			username: peer.username,
			sendKey: peer.sendKey,
			recvKey: peer.recvKey,
			sendSeq: 0,
			lastRecvSeq: 0,
			safetyNumber: peer.safetyNumber || '4F8A 9C21 B7E0 3D56 81A4 2E09 F5B3 6C1D',
			cipherSuite: CIPHER_SUITE_LABEL,
			decryptFailedNotified: false
		};
	}
	return { sender, sentFrames };
}

describe('File transfer chunk sizing & multi-peer frame batching', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		vi.stubGlobal('WebSocket', { OPEN: 1, CLOSED: 3 });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('rejects a changed file audience before emitting metadata, bytes or completion', () => {
		const peer = (id) => ({
			id, username: id, sendKey: new Uint8Array(32), recvKey: new Uint8Array(32)
		});
		const { sender, sentFrames } = createSenderWithPeers([peer('alice'), peer('bob')]);
		const snapshot = sender.fileAudience();
		expect(sender.sendChannelMessage('file_start', {}, null, snapshot)).toBe(true);
		const sent = sentFrames.length;
		expect(sent).toBeGreaterThan(0);
		sender.channel.carol = { ...sender.channel.bob, username: 'carol' };
		for (const type of ['file_start', 'file_volume', 'file_complete']) {
			expect(sender.sendChannelMessage(type, {}, null, snapshot)).toBe(false);
		}
		delete sender.channel.carol;
		sender.channel.bob.safetyNumber = 'changed';
		expect(sender.sendChannelMessage('file_volume', {}, null, snapshot)).toBe(false);
		delete sender.channel.bob;
		expect(sender.sendChannelMessage('file_complete', {}, null, snapshot)).toBe(false);
		expect(sentFrames).toHaveLength(sent);
		expect(sender.channel.alice.sendSeq).toBe(1);
	});

	it('splits full-volume multi-recipient file messages into <= 512 KB frames that ChatRoom relays intact', async () => {
		expect(MAX_SERVER_FRAME_BYTES).toBe(MAX_WS_MESSAGE_BYTES);

		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channelHash = 'room-file-transfer-test';
		const passwordKey = await deriveRoomPasswordKey('transfer-secret', channelHash);
		const senderC2sKey = new Uint8Array(crypto.randomBytes(32));
		const senderS2cKey = new Uint8Array(crypto.randomBytes(32));
		const senderSocket = createMockSocket();
		room.handleSession(senderSocket);
		const [senderId] = Object.keys(room.clients);
		room.clients[senderId].c2sKey = senderC2sKey;
		room.clients[senderId].s2cKey = senderS2cKey;
		room.clients[senderId].pending = null;
		room.clients[senderId].channel = channelHash;
		room.channels[channelHash] = [senderId];

		const peers = [];
		for (let i = 0; i < 3; i++) {
			const socket = createMockSocket();
			room.handleSession(socket);
			const id = Object.keys(room.clients).find((cid) => room.clients[cid].connection === socket);
			const peerC2sKey = new Uint8Array(crypto.randomBytes(32));
			const peerS2cKey = new Uint8Array(crypto.randomBytes(32));
			const { initSession, respSession } = establishPqSessionPair(channelHash, senderId, id, passwordKey);
			room.clients[id].c2sKey = peerC2sKey;
			room.clients[id].s2cKey = peerS2cKey;
			room.clients[id].pending = null;
			room.clients[id].channel = channelHash;
			room.channels[channelHash].push(id);
			socket.sent.length = 0; // ignore initial server-hello frame
			peers.push({
				id,
				username: `peer_${i}`,
				socket,
				s2cKey: peerS2cKey,
				lastRelaySeq: 0,
				sendKey: initSession.initToRespKey,
				recvKey: initSession.respToInitKey,
				peerRecvKey: respSession.initToRespKey,
				safetyNumber: initSession.safetyNumber
			});
		}

		const { sender, sentFrames } = createSenderWithPeers(peers, senderId);
		sender.serverC2sKey = senderC2sKey;
		sender.serverS2cKey = senderS2cKey;

		// Full DEFAULT_VOLUME_SIZE (96 KB) volume encoded as base64
		const rawVolume = crypto.randomBytes(DEFAULT_VOLUME_SIZE);
		const volumeBase64 = rawVolume.toString('base64');
		const volumeMsg = {
			type: 'file_volume',
			fileId: 'file_test_1',
			volumeIndex: 0,
			volumeData: volumeBase64,
			isLast: true,
			userName: 'alice'
		};

		const ok = sender.sendChannelMessage('file_volume', volumeMsg);
		expect(ok).toBe(true);
		// 3 peers x ~233 KB exceeds 512 KB, so sender must split into multiple frames
		expect(sentFrames.length).toBeGreaterThan(1);

		for (const frame of sentFrames) {
			expect(Buffer.byteLength(frame, 'utf8')).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
			await senderSocket.emitMessage(frame);
		}

		// Every peer must receive and decrypt the exact PQ AEAD volume payload via ChatRoom
		for (const peer of peers) {
			expect(peer.socket.sent).toHaveLength(1);
			const serverResult = decryptRelayMessage(peer.socket.sent[0], {
				key: peer.s2cKey,
				lastRecvSeq: peer.lastRelaySeq,
				clientId: peer.id,
				dir: 's2c'
			});
			expect(serverResult).not.toBeNull();
			peer.lastRelaySeq = serverResult.seq;
			const serverDecrypted = serverResult.payload;
			expect(serverDecrypted.a).toBe('c');
			expect(serverDecrypted.c).toBe(senderId);

			const clientResult = decryptPeerMessage(serverDecrypted.p, {
				key: peer.peerRecvKey,
				expectedSenderId: senderId,
				expectedRecipientId: peer.id,
				lastRecvSeq: 0
			});
			expect(clientResult).not.toBeNull();
			expect(clientResult.seq).toBe(1);
			expect(clientResult.payload.a).toBe('m');
			expect(clientResult.payload.t).toBe('file_volume');
			expect(clientResult.payload.d.volumeData).toBe(volumeBase64);
		}

		// Also verify private 96 KB file volume via sendPrivateMessage increments seq monotonically
		const privStartCount = sentFrames.length;
		expect(sender.sendPrivateMessage(peers[0].id, 'file_volume_private', volumeMsg)).toBe(true);
		expect(sentFrames.length).toBe(privStartCount + 1);
		const privFrame = sentFrames.at(-1);
		expect(Buffer.byteLength(privFrame, 'utf8')).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
		await senderSocket.emitMessage(privFrame);

		expect(peers[0].socket.sent).toHaveLength(2);
		const privServerRes = decryptRelayMessage(peers[0].socket.sent[1], {
			key: peers[0].s2cKey,
			lastRecvSeq: peers[0].lastRelaySeq,
			clientId: peers[0].id,
			dir: 's2c'
		});
		expect(privServerRes).not.toBeNull();
		const privServerDec = privServerRes.payload;
		const privClientRes = decryptPeerMessage(privServerDec.p, {
			key: peers[0].peerRecvKey,
			expectedSenderId: senderId,
			expectedRecipientId: peers[0].id,
			lastRecvSeq: 1
		});
		expect(privClientRes).not.toBeNull();
		expect(privClientRes.seq).toBe(2);
		expect(privClientRes.payload.t).toBe('file_volume_private');
		expect(privClientRes.payload.d.volumeData).toBe(volumeBase64);
	});

	it('keeps small multi-recipient text messages in a single WebSocket frame', () => {
		const peers = [0, 1, 2].map((i) => ({
			id: `peer_${i}`,
			username: `user_${i}`,
			sendKey: new Uint8Array(crypto.randomBytes(32)),
			recvKey: new Uint8Array(crypto.randomBytes(32))
		}));
		const { sender, sentFrames } = createSenderWithPeers(peers);

		expect(sender.sendChannelMessage('text', 'hello everyone')).toBe(true);
		expect(sentFrames).toHaveLength(1);
		expect(Buffer.byteLength(sentFrames[0], 'utf8')).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
	});

	it('refuses to send any frame and preserves sendSeq when a single recipient payload exceeds MAX_SERVER_FRAME_BYTES', () => {
		const peers = [
			{
				id: 'peer_0',
				username: 'user_0',
				sendKey: new Uint8Array(crypto.randomBytes(32)),
				recvKey: new Uint8Array(crypto.randomBytes(32))
			},
			{
				id: 'peer_1',
				username: 'user_1',
				sendKey: new Uint8Array(crypto.randomBytes(32)),
				recvKey: new Uint8Array(crypto.randomBytes(32))
			}
		];
		const { sender, sentFrames } = createSenderWithPeers(peers);

		const hugePayload = 'X'.repeat(350 * 1024); // expands > 512 KB after double encryption+base64
		expect(sender.sendChannelMessage('text', hugePayload)).toBe(false);
		expect(sentFrames).toHaveLength(0);
		expect(sender.serverSendSeq).toBe(0);
		expect(sender.channel['peer_0'].sendSeq).toBe(0);
		expect(sender.channel['peer_1'].sendSeq).toBe(0);
	});
});

function createFileProgressDom(fileId) {
	const wrapper = document.createElement('div');
	wrapper.className = 'file-message';
	wrapper.setAttribute('data-file-id', fileId);
	wrapper.innerHTML = `
		<button class="file-download-btn" style="display: none;"></button>
		<div class="file-progress-container">
			<div class="file-progress-bar"><div class="file-progress"></div></div>
			<div class="file-status"></div>
		</div>
	`;
	document.body.appendChild(wrapper);
	registerFileElement(fileId, wrapper);
	return wrapper;
}

describe('File transfer reliability, backpressure, cancellation, and incomplete detection', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		document.body.innerHTML = '<div id="main-header"></div><div id="room-list"></div><div id="user-list"></div><div id="chat-area"></div>';
		window.fileTransfers = new Map();
		window.addSystemMsg = vi.fn();
		window.addOtherMsg = vi.fn();
		roomsData.length = 0;
	});

	afterEach(() => {
		vi.useRealTimers();
		document.body.innerHTML = '';
		window.fileTransfers.clear();
		roomsData.length = 0;
		delete window.addSystemMsg;
		delete window.addOtherMsg;
	});

	it('exports MAX_FILE_SIZE as 50 MB', () => {
		expect(MAX_FILE_SIZE).toBe(50 * 1024 * 1024);
	});

	it('marks transfer as incomplete and updates DOM when file_complete arrives with missing volumes', () => {
		const fileId = 'file_incomplete_1';
		const el = createFileProgressDom(fileId);

		handleFileMessage(
			{
				type: 'file_start',
				fileId,
				fileName: 'report.pdf',
				originalSize: 3000,
				totalVolumes: 3,
				userName: 'bob'
			},
			false,
			'room_test_1',
			true
		);

		handleFileMessage({
			type: 'file_volume',
			fileId,
			volumeIndex: 0,
			volumeData: 'vol0=='
		});

		// Volume 1 and 2 never arrive before file_complete
		handleFileMessage({
			type: 'file_complete',
			fileId
		});

		const transfer = window.fileTransfers.get(fileId);
		expect(transfer.status).toBe('incomplete');
		expect(el.querySelector('.file-status').textContent).toBe('Incomplete 1/3');
		expect(el.querySelector('.file-download-btn').style.display).toBe('none');
	});

	it('marks upload failed, reports error, and stops sending when onSend returns false', async () => {
		const fileId = 'file_fail_1';
		const el = createFileProgressDom(fileId);
		const volumes = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6'];

		window.fileTransfers.set(fileId, {
			fileId,
			fileName: 'data.bin',
			totalVolumes: volumes.length,
			sentVolumes: 0,
			status: 'sending',
			roomId: 'room_send_1'
		});

		const sent = [];
		const onSend = vi.fn((msg) => {
			sent.push(msg);
			if (msg.type === 'file_volume' && msg.volumeIndex === 2) {
				return false;
			}
			return true;
		});

		const resultPromise = sendVolumes(fileId, volumes, onSend, vi.fn(), 'data.bin');
		await vi.runAllTimersAsync();
		const ok = await resultPromise;

		expect(ok).toBe(false);
		expect(window.fileTransfers.get(fileId).status).toBe('failed');
		expect(el.querySelector('.file-status').textContent).toBe('Failed');
		expect(window.addSystemMsg).toHaveBeenCalledWith(expect.stringContaining('data.bin'));
		// Stopped immediately on index 2; never sent index 3..6 or file_complete
		expect(sent.map((m) => m.type)).toEqual(['file_volume', 'file_volume', 'file_volume']);
	});

	it('yields under WebSocket backpressure (>1MB bufferedAmount) without dropping volumes', async () => {
		const rd = getNewRoomData();
		const connection = { bufferedAmount: 2 * 1024 * 1024 };
		rd.chat = { connection };
		roomsData.push(rd);
		switchRoom(0);

		const fileId = 'file_bp_1';
		const volumes = ['a', 'b', 'c', 'd', 'e', 'f'];
		window.fileTransfers.set(fileId, {
			fileId,
			fileName: 'big.bin',
			totalVolumes: volumes.length,
			sentVolumes: 0,
			status: 'sending',
			roomId: rd.roomId
		});

		const receivedIndices = [];
		let completedSent = false;
		const onSend = vi.fn((msg) => {
			if (msg.type === 'file_volume') receivedIndices.push(msg.volumeIndex);
			if (msg.type === 'file_complete') completedSent = true;
			return true;
		});

		const donePromise = sendVolumes(fileId, volumes, onSend, vi.fn(), 'big.bin');

		// While bufferedAmount > 1MB, no volumes should be sent yet
		await vi.advanceTimersByTimeAsync(250);
		expect(receivedIndices).toHaveLength(0);

		// Drain socket buffer and let all batches finish
		connection.bufferedAmount = 0;
		await vi.runAllTimersAsync();
		const ok = await donePromise;

		expect(ok).toBe(true);
		expect(receivedIndices).toEqual([0, 1, 2, 3, 4, 5]);
		expect(completedSent).toBe(true);
		expect(window.fileTransfers.get(fileId).status).toBe('completed');
	});

	it('cancels an in-flight upload cleanly via cancelFileTransfer', async () => {
		const fileId = 'file_cancel_1';
		const el = createFileProgressDom(fileId);
		const volumes = ['v0', 'v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7'];

		window.fileTransfers.set(fileId, {
			fileId,
			fileName: 'video.mp4',
			totalVolumes: volumes.length,
			sentVolumes: 0,
			status: 'sending',
			roomId: 'room_cancel'
		});

		const sent = [];
		const onSend = vi.fn((msg) => {
			sent.push(msg);
		});

		const donePromise = sendVolumes(fileId, volumes, onSend, vi.fn(), 'video.mp4');
		// First batch of 5 sent synchronously; cancel before second batch timer fires
		expect(sent).toHaveLength(5);
		expect(cancelFileTransfer(fileId)).toBe(true);

		await vi.runAllTimersAsync();
		const ok = await donePromise;

		expect(ok).toBe(false);
		expect(window.fileTransfers.get(fileId).status).toBe('cancelled');
		expect(el.querySelector('.file-status').textContent).toBe('Cancelled');
		expect(sent).toHaveLength(5);
	});

	it('clearRoomFileTransfers removes only transfers matching the specified roomId', () => {
		window.fileTransfers.set('f1', { fileId: 'f1', roomId: 'room_keep', status: 'completed' });
		window.fileTransfers.set('f2', { fileId: 'f2', roomId: 'room_drop', status: 'completed' });
		window.fileTransfers.set('f3', { fileId: 'f3', roomId: 'room_drop', status: 'receiving' });

		const removed = clearRoomFileTransfers('room_drop');
		expect(removed).toBe(2);
		expect(window.fileTransfers.has('f1')).toBe(true);
		expect(window.fileTransfers.has('f2')).toBe(false);
		expect(window.fileTransfers.has('f3')).toBe(false);
	});
});

describe('NodeCrypt password mismatch detection and drop deduplication', () => {
	beforeEach(() => {
		vi.stubGlobal('WebSocket', { OPEN: 1, CLOSED: 3 });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('fires onClientDecryptFailed once per peer when a peer uses a different room password', async () => {
		const onDecryptFailed = vi.fn();
		const alice = new NodeCrypt({ debug: false }, { onClientDecryptFailed: onDecryptFailed });
		const bob = new NodeCrypt({ debug: false });

		alice.setCredentials('alice', 'shared-room', 'password-correct');
		bob.setCredentials('bob', 'shared-room', 'password-WRONG');
		const alicePwKey = await alice.ensurePasswordKey();
		const bobPwKey = await bob.ensurePasswordKey();

		const aliceC2sKey = new Uint8Array(crypto.randomBytes(32));
		const aliceS2cKey = new Uint8Array(crypto.randomBytes(32));
		alice.clientId = 'alice_0';
		alice.serverC2sKey = aliceC2sKey;
		alice.serverS2cKey = aliceS2cKey;
		alice.serverSendSeq = 0;
		alice.serverLastRecvSeq = 0;
		alice.connection = { readyState: 1, send: vi.fn(), close: vi.fn() };

		const { initSession: aliceSession, respSession: bobSession } = establishPqSessionPair(
			alice.credentials.channel,
			'alice_0',
			'bob_1',
			alicePwKey,
			bobPwKey
		);

		alice.channel['bob_1'] = {
			state: 'established',
			role: 'initiator',
			initKeys: null,
			username: null,
			sendKey: aliceSession.initToRespKey,
			recvKey: aliceSession.respToInitKey,
			sendSeq: 0,
			lastRecvSeq: 0,
			safetyNumber: aliceSession.safetyNumber,
			cipherSuite: CIPHER_SUITE_LABEL,
			decryptFailedNotified: false
		};

		// Bob sends his username handshake encrypted with Bob's mismatched PQ key
		const bobPayload1 = encryptPeerMessage(
			{ a: 'u', p: 'bob' },
			{
				key: bobSession.respToInitKey,
				seq: 1,
				senderId: 'bob_1',
				recipientId: 'alice_0'
			}
		);
		const serverFrame1 = encryptRelayMessage(
			{ a: 'c', c: 'bob_1', p: bobPayload1 },
			{ key: aliceS2cKey, seq: 1, clientId: 'alice_0', dir: 's2c' }
		);

		await alice.onMessage({ data: serverFrame1 });
		expect(onDecryptFailed).toHaveBeenCalledTimes(1);
		expect(onDecryptFailed).toHaveBeenCalledWith({ clientId: 'bob_1' });
		expect(alice.channel['bob_1'].decryptFailedNotified).toBe(true);

		// Subsequent undecryptable message from the same peer must NOT fire again
		const bobPayload2 = encryptPeerMessage(
			{ a: 'm', t: 'text', d: 'hello' },
			{
				key: bobSession.respToInitKey,
				seq: 2,
				senderId: 'bob_1',
				recipientId: 'alice_0'
			}
		);
		const serverFrame2 = encryptRelayMessage(
			{ a: 'c', c: 'bob_1', p: bobPayload2 },
			{ key: aliceS2cKey, seq: 2, clientId: 'alice_0', dir: 's2c' }
		);

		await alice.onMessage({ data: serverFrame2 });
		expect(onDecryptFailed).toHaveBeenCalledTimes(1);
	});

	it('deduplicates onServerClosed when onError and onClose fire for the same drop', async () => {
		vi.useFakeTimers();
		const onServerClosed = vi.fn();
		const client = new NodeCrypt({ debug: false }, { onServerClosed });
		client.setCredentials('alice', 'room', 'pw');
		client.connection = { readyState: 1, send: vi.fn(), close: vi.fn() };

		await client.onError(new Error('network drop'));
		await client.onClose({ code: 1006 });

		expect(onServerClosed).toHaveBeenCalledTimes(1);
		expect(onServerClosed).toHaveBeenCalledWith({ reconnecting: true, maxRetriesReached: false });

		client.stopReconnect();
		vi.useRealTimers();
	});
});

describe('File upload modal security, validation, and language switching', () => {
	beforeEach(() => {
		document.body.innerHTML = '<div id="main-header"></div><div id="room-list"></div><div id="user-list"></div><div id="chat-area"></div>';
	});

	afterEach(() => {
		document.body.innerHTML = '';
	});

	it('rejects delayed native file selections from a previous conversation', () => {
		const next = vi.fn();
		showFileUploadModal(vi.fn());
		const old = document.querySelector('#file-upload-input');
		document.querySelector('.file-upload-close').click();
		showFileUploadModal(next);
		const file = new File(['private'], 'previous-room.txt');
		Object.defineProperty(old, 'files', { value: [file] });
		old.dispatchEvent(new Event('change'));
		expect(document.querySelector('.file-upload-modal').textContent).not.toContain(file.name);
		const send = document.querySelector('.file-upload-send-btn');
		expect(send.disabled).toBe(true);
		send.click();
		expect(next).not.toHaveBeenCalled();
	});

	it('keeps the replacement picker and its selected files when the previous close finishes', () => {
		vi.useFakeTimers();
		try {
			const old = vi.fn();
			const next = vi.fn();
			showFileUploadModal(old);
			document.querySelector('.file-upload-close').click();
			showFileUploadModal(next);
			const file = new File(['new'], 'new.txt');
			const event = new Event('drop', { bubbles: true, cancelable: true });
			Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
			document.querySelector('#file-drop-zone').dispatchEvent(event);
			vi.advanceTimersByTime(400);
			expect(document.querySelector('.file-upload-modal.show')).not.toBeNull();
			document.querySelector('.file-upload-send-btn').click();
			expect(next).toHaveBeenCalledWith([file]);
			expect(old).not.toHaveBeenCalled();
			vi.advanceTimersByTime(400);
		} finally {
			vi.useRealTimers();
		}
	});

	it('handles languageChange without ReferenceError and keeps browse button working', () => {
		showFileUploadModal(vi.fn());

		const fileInput = document.querySelector('#file-upload-input');
		const clickSpy = vi.spyOn(fileInput, 'click').mockImplementation(() => {});

		// Add a file first so updateFileList() path is also exercised on language switch
		const dropZone = document.querySelector('#file-drop-zone');
		const validFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
		const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvt, 'dataTransfer', {
			value: { files: [validFile] }
		});
		dropZone.dispatchEvent(dropEvt);

		expect(() => {
			window.dispatchEvent(new CustomEvent('languageChange', { detail: { language: 'zh' } }));
		}).not.toThrow();

		const browseBtn = document.querySelector('.file-browse-btn');
		browseBtn.click();
		expect(clickSpy).toHaveBeenCalledTimes(1);
	});

	it('escapes HTML payloads in file names instead of injecting DOM elements', () => {
		showFileUploadModal(vi.fn());

		const dropZone = document.querySelector('#file-drop-zone');
		const maliciousName = '<img src=x onerror=alert(1)>.txt';
		const maliciousFile = new File(['data'], maliciousName, { type: 'text/plain' });

		const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvt, 'dataTransfer', {
			value: { files: [maliciousFile] }
		});
		dropZone.dispatchEvent(dropEvt);

		const fileList = document.querySelector('#file-list');
		expect(fileList.querySelector('img')).toBeNull();
		expect(fileList.querySelector('.file-item-name').textContent).toBe(maliciousName);
	});

	it('rejects dropped directories with an inline warning instead of adding 0-byte entries', () => {
		showFileUploadModal(vi.fn());

		const dropZone = document.querySelector('#file-drop-zone');
		const fakeDirFile = new File([], 'my-folder');
		const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvt, 'dataTransfer', {
			value: {
				files: [fakeDirFile],
				items: [
					{
						kind: 'file',
						webkitGetAsEntry: () => ({ isDirectory: true }),
						getAsFile: () => fakeDirFile
					}
				]
			}
		});
		dropZone.dispatchEvent(dropEvt);

		const warning = document.querySelector('#file-upload-warning');
		const sendBtn = document.querySelector('.file-upload-send-btn');
		expect(warning.style.display).toBe('block');
		expect(warning.textContent).toMatch(/zip|folder/i);
		expect(sendBtn.disabled).toBe(true);
		expect(document.querySelectorAll('.file-item')).toHaveLength(0);
	});

	it('rejects files exceeding MAX_FILE_SIZE (single or cumulative) with an inline warning', () => {
		showFileUploadModal(vi.fn());

		const dropZone = document.querySelector('#file-drop-zone');
		const okFile = { name: 'part1.bin', size: 30 * 1024 * 1024 };
		const tooBigSingle = { name: 'huge.iso', size: MAX_FILE_SIZE + 1 };
		const exceedsTotal = { name: 'part2.bin', size: 25 * 1024 * 1024 };

		const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvt, 'dataTransfer', {
			value: { files: [okFile, tooBigSingle, exceedsTotal] }
		});
		dropZone.dispatchEvent(dropEvt);

		const warning = document.querySelector('#file-upload-warning');
		const items = document.querySelectorAll('.file-item');
		expect(items).toHaveLength(1);
		expect(items[0].querySelector('.file-item-name').textContent).toBe('part1.bin');
		expect(warning.style.display).toBe('block');
		expect(warning.textContent).toContain('huge.iso');
		expect(warning.textContent).toContain('part2.bin');
	});

	it('locks upload context snapshot across mid-transfer room and private-chat switches', async () => {
		document.body.innerHTML = `<button class="chat-attach-btn" type="button">Attach</button>`;
		window.fileTransfers = new Map();
		roomsData.length = 0;

		const roomA = getNewRoomData();
		roomA.roomName = 'room-a';
		roomA.myUserName = 'alice';
		roomA.privateChatTargetId = 'bob-id';
		roomA.privateChatTargetName = 'Bob';

		const roomB = getNewRoomData();
		roomB.roomName = 'room-b';
		roomB.myUserName = 'alice-b';
		roomB.privateChatTargetId = null;
		roomB.privateChatTargetName = null;

		roomsData.push(roomA, roomB);
		switchRoom(0);

		const recordedCalls = [];
		setupFileSend({
			attachBtnSelector: '.chat-attach-btn',
			onSend: (msg, ctx) => {
				recordedCalls.push({ type: msg.type, ctx: { ...ctx }, userName: msg.userName });
				// Simulate user switching to Room B and clearing Room A private mode right after file_start
				if (msg.type === 'file_start') {
					roomA.privateChatTargetId = null;
					roomA.privateChatTargetName = null;
					switchRoom(1);
				}
				return true;
			}
		});

		document.querySelector('.chat-attach-btn').click();
		const dropZone = document.querySelector('#file-drop-zone');
		const file = new File([new Uint8Array(64)], 'secret.bin', { type: 'application/octet-stream' });
		const dropEvt = new Event('drop', { bubbles: true, cancelable: true });
		Object.defineProperty(dropEvt, 'dataTransfer', { value: { files: [file] } });
		dropZone.dispatchEvent(dropEvt);

		document.querySelector('.file-upload-send-btn').click();

		// Wait until file_complete is sent after the 100ms batch timer
		for (let i = 0; i < 40; i++) {
			if (recordedCalls.some((c) => c.type === 'file_complete')) break;
			await new Promise((r) => setTimeout(r, 25));
		}

		expect(recordedCalls.map((c) => c.type)).toEqual(['file_start', 'file_volume', 'file_complete']);
		for (const call of recordedCalls) {
			expect(call.ctx.roomId).toBe(roomA.roomId);
			expect(call.ctx.privateChatTargetId).toBe('bob-id');
			expect(call.ctx.privateChatTargetName).toBe('Bob');
			expect(call.userName).toBe('alice');
		}
		roomsData.length = 0;
	});

	it('updates data-status, applies file-status-* classes, and handles quotes/brackets in remote fileId safely', () => {
		window.fileTransfers = new Map();
		const nastyId = 'peer"injected]1';
		document.body.innerHTML = `
			<div class="file-message" data-status="receiving">
				<div class="file-progress-container">
					<div class="file-progress-bar"><div class="file-progress" style="width: 0%"></div></div>
					<div class="file-status"></div>
				</div>
				<button class="file-download-btn" type="button" style="display:none"></button>
			</div>
		`;
		const card = document.querySelector('.file-message');
		card.setAttribute('data-file-id', nastyId);

		const transfer = {
			fileId: nastyId,
			fileName: 'weird.bin',
			totalVolumes: 3,
			receivedVolumes: new Set([0]),
			volumeData: ['v0'],
			status: 'incomplete'
		};
		window.fileTransfers.set(nastyId, transfer);

		expect(() => updateFileProgress(nastyId)).not.toThrow();
		expect(card.getAttribute('data-status')).toBe('incomplete');
		expect(card.querySelector('.file-progress').classList.contains('file-status-incomplete')).toBe(true);
		expect(card.querySelector('.file-status').classList.contains('file-status-incomplete')).toBe(true);

		transfer.status = 'failed';
		expect(() => updateFileProgress(nastyId)).not.toThrow();
		expect(card.getAttribute('data-status')).toBe('failed');
		expect(card.querySelector('.file-progress').classList.contains('file-status-failed')).toBe(true);
		expect(card.querySelector('.file-status').classList.contains('file-status-failed')).toBe(true);
	});
});
