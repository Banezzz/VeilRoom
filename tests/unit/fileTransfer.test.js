import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NodeCrypt, MAX_SERVER_FRAME_BYTES } from '../../client/js/NodeCrypt.js';
import { DEFAULT_VOLUME_SIZE } from '../../client/js/util.file.js';
import { ChatRoom } from '../../worker/index.js';
import { MAX_WS_MESSAGE_BYTES } from '../../worker/utils.js';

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

function createSenderWithPeers(peerSpecs) {
	const sentFrames = [];
	const sender = new NodeCrypt({ debug: false });
	sender.serverShared = crypto.randomBytes(32);
	sender.connection = {
		readyState: 1,
		send(frame) {
			sentFrames.push(frame);
		}
	};
	for (const peer of peerSpecs) {
		sender.channel[peer.id] = {
			username: peer.username,
			shared: peer.clientShared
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

	it('splits full-volume multi-recipient file messages into <= 512 KB frames that ChatRoom relays intact', async () => {
		expect(MAX_SERVER_FRAME_BYTES).toBe(MAX_WS_MESSAGE_BYTES);

		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channelHash = 'room-file-transfer-test';
		const senderServerKey = crypto.randomBytes(32);
		const senderSocket = createMockSocket();
		await room.handleSession(senderSocket);
		const [senderId] = Object.keys(room.clients);
		room.clients[senderId].shared = senderServerKey;
		room.clients[senderId].channel = channelHash;
		room.channels[channelHash] = [senderId];

		const peers = [];
		for (let i = 0; i < 3; i++) {
			const socket = createMockSocket();
			await room.handleSession(socket);
			const id = Object.keys(room.clients).find((cid) => room.clients[cid].connection === socket);
			const serverShared = crypto.randomBytes(32);
			const clientShared = crypto.randomBytes(32);
			room.clients[id].shared = serverShared;
			room.clients[id].channel = channelHash;
			room.channels[channelHash].push(id);
			socket.sent.length = 0; // ignore initial server-key frame
			peers.push({ id, username: `peer_${i}`, socket, serverShared, clientShared });
		}

		const { sender, sentFrames } = createSenderWithPeers(peers);
		sender.serverShared = senderServerKey;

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

		// Every peer must receive and decrypt the exact volume payload via ChatRoom
		const verifier = new NodeCrypt({ debug: false });
		for (const peer of peers) {
			expect(peer.socket.sent).toHaveLength(1);
			const serverDecrypted = verifier.decryptServerMessage(peer.socket.sent[0], peer.serverShared);
			expect(serverDecrypted.a).toBe('c');
			expect(serverDecrypted.c).toBe(senderId);

			const clientDecrypted = verifier.decryptClientMessage(serverDecrypted.p, peer.clientShared);
			expect(clientDecrypted.a).toBe('m');
			expect(clientDecrypted.t).toBe('file_volume');
			expect(clientDecrypted.d.volumeData).toBe(volumeBase64);
		}
	});

	it('keeps small multi-recipient text messages in a single WebSocket frame', () => {
		const peers = [0, 1, 2].map((i) => ({
			id: `peer_${i}`,
			username: `user_${i}`,
			clientShared: crypto.randomBytes(32)
		}));
		const { sender, sentFrames } = createSenderWithPeers(peers);

		expect(sender.sendChannelMessage('text', 'hello everyone')).toBe(true);
		expect(sentFrames).toHaveLength(1);
		expect(Buffer.byteLength(sentFrames[0], 'utf8')).toBeLessThanOrEqual(MAX_WS_MESSAGE_BYTES);
	});

	it('refuses to send any frame when a single recipient payload exceeds MAX_SERVER_FRAME_BYTES', () => {
		const peers = [
			{ id: 'peer_0', username: 'user_0', clientShared: crypto.randomBytes(32) },
			{ id: 'peer_1', username: 'user_1', clientShared: crypto.randomBytes(32) }
		];
		const { sender, sentFrames } = createSenderWithPeers(peers);

		const hugePayload = 'X'.repeat(350 * 1024); // expands > 512 KB after double encryption+base64
		expect(sender.sendChannelMessage('text', hugePayload)).toBe(false);
		expect(sentFrames).toHaveLength(0);
	});
});
