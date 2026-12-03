import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
	CIPHER_SUITE_LABEL,
	X25519_PUBLIC_KEY_BYTES,
	MLKEM768_PUBLIC_KEY_BYTES,
	MLKEM768_SECRET_KEY_BYTES,
	MLKEM768_CIPHERTEXT_BYTES,
	deriveRoomPasswordKey,
	createInitiatorKeys,
	respondToInitiator,
	completeInitiatorHandshake,
	derivePeerSessionKeys,
	encryptPeerMessage,
	decryptPeerMessage,
	encodePqInit,
	encodePqResp,
	parsePqHandshake,
	bytesToBase64,
	base64ToBytes
} from '../../client/js/crypto.pq.js';
import { NodeCrypt } from '../../client/js/NodeCrypt.js';
import { ChatRoom } from '../../worker/index.js';
import { decryptMessage, encryptMessage } from '../../worker/utils.js';

const SAFETY_NUMBER_PATTERN = /^[0-9A-F]{4}( [0-9A-F]{4}){7}$/;

function isAllZero(bytes) {
	return bytes.every((b) => b === 0);
}

describe('crypto.pq.js — Post-Quantum Hybrid E2EE v2 cryptographic core', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('derives 32 zero bytes when room password is empty and binds PBKDF2-SHA256 to channelHash otherwise', async () => {
		const emptyKey1 = await deriveRoomPasswordKey('', 'chan-a');
		const emptyKey2 = await deriveRoomPasswordKey(null, 'chan-a');
		expect(emptyKey1).toBeInstanceOf(Uint8Array);
		expect(emptyKey1.length).toBe(32);
		expect(isAllZero(emptyKey1)).toBe(true);
		expect(isAllZero(emptyKey2)).toBe(true);

		const keyA1 = await deriveRoomPasswordKey('correct-horse-battery', 'chan-a');
		const keyA2 = await deriveRoomPasswordKey('correct-horse-battery', 'chan-a');
		const keyB = await deriveRoomPasswordKey('correct-horse-battery', 'chan-b');
		const keyWrong = await deriveRoomPasswordKey('wrong-password', 'chan-a');

		expect(keyA1.length).toBe(32);
		expect(isAllZero(keyA1)).toBe(false);
		expect(Buffer.from(keyA1)).toEqual(Buffer.from(keyA2));
		expect(Buffer.from(keyA1)).not.toEqual(Buffer.from(keyB));
		expect(Buffer.from(keyA1)).not.toEqual(Buffer.from(keyWrong));
	});

	it('produces identical PBKDF2 keys between WebCrypto subtle and @noble/hashes fallback', async () => {
		const subtleKey = await deriveRoomPasswordKey('fallback-parity-secret', 'chan-parity');

		const origCrypto = globalThis.crypto;
		vi.stubGlobal('crypto', {
			getRandomValues: origCrypto.getRandomValues.bind(origCrypto)
		});
		try {
			const fallbackKey = await deriveRoomPasswordKey('fallback-parity-secret', 'chan-parity');
			expect(Buffer.from(fallbackKey)).toEqual(Buffer.from(subtleKey));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('completes hybrid X25519 + ML-KEM-768 key agreement with matching directional keys, Safety Number, and secret zeroization', async () => {
		const channelHash = 'a'.repeat(64);
		const initiatorId = '0000000000000001';
		const responderId = '0000000000000002';
		const passwordKey = await deriveRoomPasswordKey('shared-room-pw', channelHash);
		const passwordKeySnapshot = new Uint8Array(passwordKey);

		const initKeys = createInitiatorKeys();
		expect(initKeys.x25519Public.length).toBe(X25519_PUBLIC_KEY_BYTES);
		expect(initKeys.mlkemPublic.length).toBe(MLKEM768_PUBLIC_KEY_BYTES);
		expect(initKeys.mlkemSecret.length).toBe(MLKEM768_SECRET_KEY_BYTES);

		const initWire = encodePqInit(initKeys.x25519Public, initKeys.mlkemPublic);
		const parsedInit = parsePqHandshake(initWire);
		expect(parsedInit).not.toBeNull();
		expect(parsedInit.type).toBe('pq-init');

		const resp = respondToInitiator(parsedInit.x25519Public, parsedInit.mlkemPublic);
		expect(resp.x25519Public.length).toBe(X25519_PUBLIC_KEY_BYTES);
		expect(resp.mlkemCipherText.length).toBe(MLKEM768_CIPHERTEXT_BYTES);

		const respWire = encodePqResp(resp.x25519Public, resp.mlkemCipherText);
		const parsedResp = parsePqHandshake(respWire);
		expect(parsedResp).not.toBeNull();
		expect(parsedResp.type).toBe('pq-resp');

		const respSession = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: parsedInit.x25519Public,
			responderX25519Pub: resp.x25519Public,
			initiatorMlkemPub: parsedInit.mlkemPublic,
			mlkemCipherText: resp.mlkemCipherText,
			x25519Shared: resp.x25519Shared,
			mlkemShared: resp.mlkemShared,
			passwordKey
		});

		// Ephemeral shared secrets must be zeroed; room passwordKey must remain intact
		expect(isAllZero(resp.x25519Shared)).toBe(true);
		expect(isAllZero(resp.mlkemShared)).toBe(true);
		expect(Buffer.from(passwordKey)).toEqual(Buffer.from(passwordKeySnapshot));

		const initShared = completeInitiatorHandshake(
			initKeys,
			parsedResp.x25519Public,
			parsedResp.mlkemCipherText
		);
		expect(isAllZero(initKeys.x25519Secret)).toBe(true);
		expect(isAllZero(initKeys.mlkemSecret)).toBe(true);

		const initSession = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: initKeys.x25519Public,
			responderX25519Pub: parsedResp.x25519Public,
			initiatorMlkemPub: initKeys.mlkemPublic,
			mlkemCipherText: parsedResp.mlkemCipherText,
			x25519Shared: initShared.x25519Shared,
			mlkemShared: initShared.mlkemShared,
			passwordKey
		});

		expect(isAllZero(initShared.x25519Shared)).toBe(true);
		expect(isAllZero(initShared.mlkemShared)).toBe(true);

		expect(Buffer.from(initSession.initToRespKey)).toEqual(Buffer.from(respSession.initToRespKey));
		expect(Buffer.from(initSession.respToInitKey)).toEqual(Buffer.from(respSession.respToInitKey));
		expect(Buffer.from(initSession.initToRespKey)).not.toEqual(Buffer.from(initSession.respToInitKey));
		expect(initSession.safetyNumber).toBe(respSession.safetyNumber);
		expect(initSession.safetyNumber).toMatch(SAFETY_NUMBER_PATTERN);
		expect(initSession.cipherSuite).toBe(CIPHER_SUITE_LABEL);
	});

	it('rejects low-order X25519 public keys and invalid key/ciphertext lengths', () => {
		const initKeys = createInitiatorKeys();
		const lowOrderZero = new Uint8Array(32);
		const lowOrderOne = new Uint8Array(32);
		lowOrderOne[0] = 1;

		expect(() => respondToInitiator(lowOrderZero, initKeys.mlkemPublic)).toThrow();
		expect(() => respondToInitiator(lowOrderOne, initKeys.mlkemPublic)).toThrow();
		expect(() => respondToInitiator(new Uint8Array(31), initKeys.mlkemPublic)).toThrow();
		expect(() => respondToInitiator(initKeys.x25519Public, new Uint8Array(100))).toThrow();

		const resp = respondToInitiator(initKeys.x25519Public, initKeys.mlkemPublic);
		expect(() => completeInitiatorHandshake(initKeys, lowOrderZero, resp.mlkemCipherText)).toThrow();
		expect(() => completeInitiatorHandshake(initKeys, resp.x25519Public, new Uint8Array(32))).toThrow();
	});

	it('breaks session parity and changes Safety Number on MITM mutation of X25519 pubkey or ML-KEM ciphertext', async () => {
		const channelHash = 'b'.repeat(64);
		const initiatorId = '0001';
		const responderId = '0002';
		const passwordKey = new Uint8Array(32);

		// Case 1: 1-bit flip in ML-KEM ciphertext
		const init1 = createInitiatorKeys();
		const resp1 = respondToInitiator(init1.x25519Public, init1.mlkemPublic);
		const resp1Session = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: init1.x25519Public,
			responderX25519Pub: resp1.x25519Public,
			initiatorMlkemPub: init1.mlkemPublic,
			mlkemCipherText: resp1.mlkemCipherText,
			x25519Shared: resp1.x25519Shared,
			mlkemShared: resp1.mlkemShared,
			passwordKey
		});

		const tamperedCt = new Uint8Array(resp1.mlkemCipherText);
		tamperedCt[0] ^= 0x01;
		const init1Shared = completeInitiatorHandshake(init1, resp1.x25519Public, tamperedCt);
		const init1Session = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: init1.x25519Public,
			responderX25519Pub: resp1.x25519Public,
			initiatorMlkemPub: init1.mlkemPublic,
			mlkemCipherText: tamperedCt,
			x25519Shared: init1Shared.x25519Shared,
			mlkemShared: init1Shared.mlkemShared,
			passwordKey
		});

		expect(init1Session.safetyNumber).not.toBe(resp1Session.safetyNumber);
		expect(Buffer.from(init1Session.initToRespKey)).not.toEqual(Buffer.from(resp1Session.initToRespKey));

		// Case 2: MITM substitutes responder X25519 public key
		const init2 = createInitiatorKeys();
		const resp2 = respondToInitiator(init2.x25519Public, init2.mlkemPublic);
		const attackerKeys = createInitiatorKeys();
		const resp2Session = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: init2.x25519Public,
			responderX25519Pub: resp2.x25519Public,
			initiatorMlkemPub: init2.mlkemPublic,
			mlkemCipherText: resp2.mlkemCipherText,
			x25519Shared: resp2.x25519Shared,
			mlkemShared: resp2.mlkemShared,
			passwordKey
		});

		const init2Shared = completeInitiatorHandshake(init2, attackerKeys.x25519Public, resp2.mlkemCipherText);
		const init2Session = derivePeerSessionKeys({
			channelHash,
			initiatorId,
			responderId,
			initiatorX25519Pub: init2.x25519Public,
			responderX25519Pub: attackerKeys.x25519Public,
			initiatorMlkemPub: init2.mlkemPublic,
			mlkemCipherText: resp2.mlkemCipherText,
			x25519Shared: init2Shared.x25519Shared,
			mlkemShared: init2Shared.mlkemShared,
			passwordKey
		});

		expect(init2Session.safetyNumber).not.toBe(resp2Session.safetyNumber);
		expect(Buffer.from(init2Session.initToRespKey)).not.toEqual(Buffer.from(resp2Session.initToRespKey));
	});

	it('authenticates AEAD messages and rejects 1-bit tamper, AAD swap, replay, IV/seq desync, and legacy v1 frames', () => {
		const key = crypto.getRandomValues(new Uint8Array(32));
		const payload = { a: 'm', t: 'text', d: 'hello post-quantum world 🔐' };

		const wire1 = encryptPeerMessage(payload, {
			key,
			seq: 1,
			senderId: 'alice-id',
			recipientId: 'bob-id'
		});
		expect(wire1.startsWith('v2|1|')).toBe(true);

		const dec1 = decryptPeerMessage(wire1, {
			key,
			expectedSenderId: 'alice-id',
			expectedRecipientId: 'bob-id',
			lastRecvSeq: 0
		});
		expect(dec1).toEqual({ payload, seq: 1 });

		// Replay rejected (seq 1 <= lastRecvSeq 1)
		expect(
			decryptPeerMessage(wire1, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 1
			})
		).toBeNull();

		// AAD sender/recipient swap rejected
		expect(
			decryptPeerMessage(wire1, {
				key,
				expectedSenderId: 'bob-id',
				expectedRecipientId: 'alice-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// 1-bit tamper in ciphertext / tag rejected
		const parts = wire1.split('|');
		const ctBytes = base64ToBytes(parts[3]);
		ctBytes[0] ^= 0x01;
		expect(
			decryptPeerMessage(`v2|1|${parts[2]}|${bytesToBase64(ctBytes)}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// 1-bit tamper in GCM tag (last byte) rejected
		const tagBytes = base64ToBytes(parts[3]);
		tagBytes[tagBytes.length - 1] ^= 0x80;
		expect(
			decryptPeerMessage(`v2|1|${parts[2]}|${bytesToBase64(tagBytes)}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// 1-bit tamper in IV prefix rejected
		const ivBytes = base64ToBytes(parts[2]);
		ivBytes[0] ^= 0x01;
		expect(
			decryptPeerMessage(`v2|1|${bytesToBase64(ivBytes)}|${parts[3]}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// IV/seq header desync rejected
		expect(
			decryptPeerMessage(`v2|2|${parts[2]}|${parts[3]}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// Legacy v1 3-part ChaCha20 wire format rejected
		expect(
			decryptPeerMessage(`${parts[2]}|AAAA|${parts[3]}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		// Large 96 KB chunk round-trip (tests chunked base64 without call stack overflow)
		const bigPayload = { a: 'm', t: 'file_volume', d: { volumeData: 'A'.repeat(130 * 1024) } };
		const bigWire = encryptPeerMessage(bigPayload, {
			key,
			seq: 2,
			senderId: 'alice-id',
			recipientId: 'bob-id'
		});
		const bigDec = decryptPeerMessage(bigWire, {
			key,
			expectedSenderId: 'alice-id',
			expectedRecipientId: 'bob-id',
			lastRecvSeq: 1
		});
		expect(bigDec).toEqual({ payload: bigPayload, seq: 2 });
	});

	it('rejects legacy hex keys and malformed handshake frames in parsePqHandshake', () => {
		const legacyHex = 'ab'.repeat(32);
		expect(parsePqHandshake(legacyHex)).toBeNull();
		expect(parsePqHandshake('')).toBeNull();
		expect(parsePqHandshake(JSON.stringify({ v: 1, t: 'pq-init', x: 'AA==', m: 'AA==' }))).toBeNull();
		expect(parsePqHandshake(JSON.stringify({ v: 2, t: 'pq-init', x: bytesToBase64(new Uint8Array(16)), m: bytesToBase64(new Uint8Array(1184)) }))).toBeNull();
		expect(parsePqHandshake(JSON.stringify({ v: 2, t: 'pq-resp', x: bytesToBase64(new Uint8Array(32)), ct: bytesToBase64(new Uint8Array(32)) }))).toBeNull();
		expect(parsePqHandshake(JSON.stringify({ v: 2, t: 'unknown' }))).toBeNull();
	});
});

function createMockDoState() {
	const store = new Map();
	const barriers = [];
	return {
		barriers,
		blockConcurrencyWhile(fn) {
			const p = Promise.resolve().then(fn);
			barriers.push(p);
			return p;
		},
		storage: {
			async get(key) {
				return store.get(key);
			},
			async put(key, val) {
				store.set(key, val);
			},
			async delete(key) {
				store.delete(key);
			}
		}
	};
}

function createBridgedPair(room, client) {
	const serverListeners = new Map();
	const pending = [];
	const serverSentLog = [];
	const clientSentLog = [];

	const enqueue = (fn) => {
		const p = Promise.resolve().then(fn);
		pending.push(p);
		return p;
	};

	const serverSocket = {
		readyState: 1,
		accept() {},
		send(data) {
			serverSentLog.push(data);
			enqueue(() => client.onMessage({ data }));
		},
		close() {
			this.readyState = 3;
		},
		addEventListener(type, fn) {
			const arr = serverListeners.get(type) || [];
			arr.push(fn);
			serverListeners.set(type, arr);
		}
	};

	const clientSocket = {
		readyState: 1,
		send(data) {
			clientSentLog.push(data);
			enqueue(async () => {
				const handlers = serverListeners.get('message') || [];
				for (const fn of handlers) {
					await fn({ data });
				}
			});
		},
		close() {
			this.readyState = 3;
		}
	};

	const drain = async () => {
		let rounds = 0;
		while (pending.length > 0 && rounds < 100) {
			const batch = pending.splice(0, pending.length);
			await Promise.all(batch);
			rounds += 1;
		}
	};

	client.connection = clientSocket;
	room.handleSession(serverSocket);

	return { serverSocket, clientSocket, serverSentLog, clientSentLog, drain };
}

async function createDirectRelayPeer(clientId, username, roomName, password, callbacks = {}) {
	const sentToServer = [];
	const serverShared = crypto.getRandomValues(new Uint8Array(32));
	const client = new NodeCrypt({ debug: false }, callbacks);
	client.setCredentials(username, roomName, password);
	await client.ensurePasswordKey();
	client.clientId = clientId;
	client.serverShared = serverShared;
	client.connection = {
		readyState: 1,
		send(frame) {
			sentToServer.push(frame);
		},
		close() {
			this.readyState = 3;
		}
	};
	return { client, serverShared, sentToServer };
}

describe('NodeCrypt PQ Hybrid E2EE v2 protocol & state machine', () => {
	beforeEach(() => {
		vi.stubGlobal('WebSocket', { OPEN: 1, CLOSED: 3 });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('completes full two-peer PQ handshake through ChatRoom with matching Safety Number, directional keys, and channel/private messaging', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const aliceEvents = { secured: [], lists: [], messages: [], decryptFailed: [] };
		const bobEvents = { secured: [], lists: [], messages: [], decryptFailed: [] };

		const alice = new NodeCrypt(
			{ debug: false },
			{
				onClientSecured: (u) => aliceEvents.secured.push(u),
				onClientList: (list, selfId) => aliceEvents.lists.push({ list, selfId }),
				onClientMessage: (m) => aliceEvents.messages.push(m),
				onClientDecryptFailed: (e) => aliceEvents.decryptFailed.push(e)
			}
		);
		const bob = new NodeCrypt(
			{ debug: false },
			{
				onClientSecured: (u) => bobEvents.secured.push(u),
				onClientList: (list, selfId) => bobEvents.lists.push({ list, selfId }),
				onClientMessage: (m) => bobEvents.messages.push(m),
				onClientDecryptFailed: (e) => bobEvents.decryptFailed.push(e)
			}
		);

		alice.setCredentials('Alice', 'pq-e2ee-room', 'quantum-passphrase');
		bob.setCredentials('Bob', 'pq-e2ee-room', 'quantum-passphrase');

		const aliceBridge = createBridgedPair(room, alice);
		await alice.onOpen();
		await aliceBridge.drain();

		const bobBridge = createBridgedPair(room, bob);
		await bob.onOpen();

		// Drain interleaved message queues between both bridges until idle
		for (let i = 0; i < 15; i++) {
			await aliceBridge.drain();
			await bobBridge.drain();
		}

		expect(alice.clientId).toBeTruthy();
		expect(bob.clientId).toBeTruthy();
		expect(alice.clientId).not.toBe(bob.clientId);

		// Exactly one side took initiator and the other took responder
		const aliceRole = alice.channel[bob.clientId].role;
		const bobRole = bob.channel[alice.clientId].role;
		expect([aliceRole, bobRole].sort()).toEqual(['initiator', 'responder']);
		expect(aliceRole === 'initiator').toBe(alice.clientId < bob.clientId);

		// Both sides secured with strictly identical 128-bit Safety Number & PQ cipher suite
		expect(aliceEvents.decryptFailed).toHaveLength(0);
		expect(bobEvents.decryptFailed).toHaveLength(0);
		expect(aliceEvents.secured).toHaveLength(1);
		expect(bobEvents.secured).toHaveLength(1);

		const aliceSeesBob = aliceEvents.secured[0];
		const bobSeesAlice = bobEvents.secured[0];
		expect(aliceSeesBob.username).toBe('Bob');
		expect(bobSeesAlice.username).toBe('Alice');
		expect(aliceSeesBob.cipherSuite).toBe(CIPHER_SUITE_LABEL);
		expect(bobSeesAlice.cipherSuite).toBe(CIPHER_SUITE_LABEL);
		expect(aliceSeesBob.safetyNumber).toMatch(SAFETY_NUMBER_PATTERN);
		expect(aliceSeesBob.safetyNumber).toBe(bobSeesAlice.safetyNumber);
		expect(alice.getPeerSafetyNumber(bob.clientId)).toBe(aliceSeesBob.safetyNumber);
		expect(bob.getPeerSafetyNumber(alice.clientId)).toBe(bobSeesAlice.safetyNumber);
		expect(alice.isPeerSecured(bob.clientId)).toBe(true);
		expect(bob.isPeerSecured(alice.clientId)).toBe(true);

		// Directional keys must be cross-paired and distinct
		expect(Buffer.from(alice.channel[bob.clientId].sendKey)).toEqual(Buffer.from(bob.channel[alice.clientId].recvKey));
		expect(Buffer.from(bob.channel[alice.clientId].sendKey)).toEqual(Buffer.from(alice.channel[bob.clientId].recvKey));
		expect(Buffer.from(alice.channel[bob.clientId].sendKey)).not.toEqual(Buffer.from(alice.channel[bob.clientId].recvKey));

		// onClientList passes selfId as second argument
		expect(aliceEvents.lists.at(-1).selfId).toBe(alice.clientId);
		expect(bobEvents.lists.at(-1).selfId).toBe(bob.clientId);

		// Bidirectional channel & private messaging
		expect(alice.sendChannelMessage('text', 'hello bob from alice')).toBe(true);
		expect(bob.sendPrivateMessage(alice.clientId, 'text_private', 'secret reply from bob')).toBe(true);
		for (let i = 0; i < 6; i++) {
			await aliceBridge.drain();
			await bobBridge.drain();
		}

		expect(bobEvents.messages).toEqual([
			{ clientId: alice.clientId, username: 'Alice', type: 'text', data: 'hello bob from alice' }
		]);
		expect(aliceEvents.messages).toEqual([
			{ clientId: bob.clientId, username: 'Bob', type: 'text_private', data: 'secret reply from bob' }
		]);

		alice.destruct();
		bob.destruct();
	});

	it('handles out-of-order pq-init arriving at responder before member list (a: "l")', async () => {
		const aliceSecured = [];
		const bobSecured = [];
		const bobLists = [];
		const bobMessages = [];

		// aliceId < bobId so Alice is Initiator and Bob is Responder
		const alice = await createDirectRelayPeer('00000000000000aa', 'Alice', 'ooo-room', 'pw123', {
			onClientSecured: (u) => aliceSecured.push(u)
		});
		const bob = await createDirectRelayPeer('00000000000000bb', 'Bob', 'ooo-room', 'pw123', {
			onClientSecured: (u) => bobSecured.push(u),
			onClientList: (list, selfId) => bobLists.push({ list, selfId }),
			onClientMessage: (m) => bobMessages.push(m)
		});

		// Only Alice receives a: 'l' first and sends pq-init to Bob
		await alice.client.onMessage({
			data: encryptMessage({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] }, alice.serverShared)
		});
		expect(alice.sentToServer).toHaveLength(1);
		const initBatch = decryptMessage(alice.sentToServer[0], alice.serverShared);
		expect(initBatch.a).toBe('w');
		const pqInitWire = initBatch.p[bob.client.clientId];

		// Deliver pq-init to Bob BEFORE Bob has ever received a: 'l'
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: pqInitWire }, bob.serverShared)
		});

		// Bob must respond with pq-resp + encrypted username immediately
		expect(bob.sentToServer).toHaveLength(2);
		const respMsg = decryptMessage(bob.sentToServer[0], bob.serverShared);
		const bobUserMsg = decryptMessage(bob.sentToServer[1], bob.serverShared);
		expect(parsePqHandshake(respMsg.p)?.type).toBe('pq-resp');

		// Deliver Bob's pq-resp and username to Alice
		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: respMsg.p }, alice.serverShared)
		});
		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: bobUserMsg.p }, alice.serverShared)
		});
		expect(aliceSecured).toHaveLength(1);

		// Deliver Alice's encrypted username to Bob
		const aliceUserMsg = decryptMessage(alice.sentToServer[1], alice.serverShared);
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: aliceUserMsg.p }, bob.serverShared)
		});
		expect(bobSecured).toHaveLength(1);
		expect(aliceSecured[0].safetyNumber).toBe(bobSecured[0].safetyNumber);

		// Now Bob finally receives delayed a: 'l' — must NOT reset established session or re-initiate
		const bobSentBefore = bob.sentToServer.length;
		await bob.client.onMessage({
			data: encryptMessage({ a: 'l', s: bob.client.clientId, p: [alice.client.clientId] }, bob.serverShared)
		});
		expect(bob.sentToServer.length).toBe(bobSentBefore);
		expect(bobLists.at(-1).selfId).toBe(bob.client.clientId);
		expect(bobLists.at(-1).list).toEqual([
			{
				clientId: alice.client.clientId,
				username: 'Alice',
				safetyNumber: aliceSecured[0].safetyNumber,
				cipherSuite: CIPHER_SUITE_LABEL
			}
		]);

		// Traffic continues cleanly after delayed a: 'l'
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'after-ooo')).toBe(true);
		const privRelay = decryptMessage(alice.sentToServer.at(-1), alice.serverShared);
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: privRelay.p }, bob.serverShared)
		});
		expect(bobMessages).toEqual([
			{ clientId: alice.client.clientId, username: 'Alice', type: 'text_private', data: 'after-ooo' }
		]);
	});

	it('deterministically fails AES-GCM and fires onClientDecryptFailed once on room password mismatch', async () => {
		const aliceFail = vi.fn();
		const bobFail = vi.fn();
		const aliceSecured = vi.fn();
		const bobSecured = vi.fn();

		const alice = await createDirectRelayPeer('0000000000000001', 'Alice', 'pw-room', 'password-A', {
			onClientDecryptFailed: aliceFail,
			onClientSecured: aliceSecured
		});
		const bob = await createDirectRelayPeer('0000000000000002', 'Bob', 'pw-room', 'password-B', {
			onClientDecryptFailed: bobFail,
			onClientSecured: bobSecured
		});

		await alice.client.onMessage({
			data: encryptMessage({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] }, alice.serverShared)
		});
		const pqInitWire = decryptMessage(alice.sentToServer[0], alice.serverShared).p[bob.client.clientId];

		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: pqInitWire }, bob.serverShared)
		});
		const pqRespWire = decryptMessage(bob.sentToServer[0], bob.serverShared).p;
		const bobUserWire = decryptMessage(bob.sentToServer[1], bob.serverShared).p;

		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: pqRespWire }, alice.serverShared)
		});
		const aliceUserWire = decryptMessage(alice.sentToServer[1], alice.serverShared).p;

		// Deliver mismatched-password encrypted usernames
		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: bobUserWire }, alice.serverShared)
		});
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: aliceUserWire }, bob.serverShared)
		});

		expect(aliceFail).toHaveBeenCalledTimes(1);
		expect(aliceFail).toHaveBeenCalledWith({ clientId: bob.client.clientId });
		expect(bobFail).toHaveBeenCalledTimes(1);
		expect(bobFail).toHaveBeenCalledWith({ clientId: alice.client.clientId });
		expect(aliceSecured).not.toHaveBeenCalled();
		expect(bobSecured).not.toHaveBeenCalled();
		expect(alice.client.isPeerSecured(bob.client.clientId)).toBe(false);
		expect(bob.client.isPeerSecured(alice.client.clientId)).toBe(false);

		// A second undecryptable frame must NOT spam onClientDecryptFailed again
		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: bobUserWire }, alice.serverShared)
		});
		expect(aliceFail).toHaveBeenCalledTimes(1);
	});

	it('rejects replay, 1-bit tamper, MITM ciphertext mutation, legacy v1 downgrade, and post-establishment handshake overwrite', async () => {
		const aliceMessages = [];
		const bobMessages = [];
		const aliceFail = vi.fn();

		const alice = await createDirectRelayPeer('0000000000000010', 'Alice', 'sec-room', 'sec-pw', {
			onClientMessage: (m) => aliceMessages.push(m),
			onClientDecryptFailed: aliceFail
		});
		const bob = await createDirectRelayPeer('0000000000000020', 'Bob', 'sec-room', 'sec-pw', {
			onClientMessage: (m) => bobMessages.push(m)
		});

		// 1) Legacy v1 downgrade attempt (64-hex Curve25519 key) before handshake is ignored
		const legacyHexPub = 'ef'.repeat(32);
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: legacyHexPub }, bob.serverShared)
		});
		expect(bob.sentToServer).toHaveLength(0);
		expect(bob.client.channel[alice.client.clientId]).toBeUndefined();

		// 2) Complete valid PQ v2 handshake
		await alice.client.onMessage({
			data: encryptMessage({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] }, alice.serverShared)
		});
		const pqInitWire = decryptMessage(alice.sentToServer[0], alice.serverShared).p[bob.client.clientId];
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: pqInitWire }, bob.serverShared)
		});
		const pqRespWire = decryptMessage(bob.sentToServer[0], bob.serverShared).p;
		const bobUserWire = decryptMessage(bob.sentToServer[1], bob.serverShared).p;

		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: pqRespWire }, alice.serverShared)
		});
		const aliceUserWire = decryptMessage(alice.sentToServer[1], alice.serverShared).p;
		await alice.client.onMessage({
			data: encryptMessage({ a: 'c', c: bob.client.clientId, p: bobUserWire }, alice.serverShared)
		});
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: aliceUserWire }, bob.serverShared)
		});

		const originalSafetyNumber = bob.client.getPeerSafetyNumber(alice.client.clientId);
		expect(originalSafetyNumber).toMatch(SAFETY_NUMBER_PATTERN);

		// 3) Duplicate / forged pq-init after establishment must NOT overwrite session keys
		const attackerInit = createInitiatorKeys();
		await bob.client.onMessage({
			data: encryptMessage(
				{ a: 'c', c: alice.client.clientId, p: encodePqInit(attackerInit.x25519Public, attackerInit.mlkemPublic) },
				bob.serverShared
			)
		});
		expect(bob.client.getPeerSafetyNumber(alice.client.clientId)).toBe(originalSafetyNumber);

		// 4) Send valid message #1 -> delivered once
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-1')).toBe(true);
		const msg1Wire = decryptMessage(alice.sentToServer.at(-1), alice.serverShared).p;
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: msg1Wire }, bob.serverShared)
		});
		expect(bobMessages).toHaveLength(1);
		expect(bobMessages[0].data).toBe('msg-1');

		// 5) Replay exact valid frame msg1Wire -> deterministically rejected
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: msg1Wire }, bob.serverShared)
		});
		expect(bobMessages).toHaveLength(1);

		// 6) Send valid message #2, tamper 1 bit -> rejected WITHOUT advancing lastRecvSeq
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-2')).toBe(true);
		const msg2Wire = decryptMessage(alice.sentToServer.at(-1), alice.serverShared).p;
		const parts = msg2Wire.split('|');
		const ctBytes = base64ToBytes(parts[3]);
		ctBytes[0] ^= 0x01;
		const tamperedWire = `v2|${parts[1]}|${parts[2]}|${bytesToBase64(ctBytes)}`;
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: tamperedWire }, bob.serverShared)
		});
		expect(bobMessages).toHaveLength(1);

		// Real untouched msg-2 still accepted because tampered frame did not advance lastRecvSeq
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: msg2Wire }, bob.serverShared)
		});
		expect(bobMessages).toHaveLength(2);
		expect(bobMessages[1].data).toBe('msg-2');

		// 7) Oversized private message fails pre-flight and preserves sendSeq monotonicity
		const seqBeforeOversize = alice.client.channel[bob.client.clientId].sendSeq;
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'Z'.repeat(350 * 1024))).toBe(false);
		expect(alice.client.channel[bob.client.clientId].sendSeq).toBe(seqBeforeOversize);

		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-3')).toBe(true);
		const msg3Wire = decryptMessage(alice.sentToServer.at(-1), alice.serverShared).p;
		await bob.client.onMessage({
			data: encryptMessage({ a: 'c', c: alice.client.clientId, p: msg3Wire }, bob.serverShared)
		});
		expect(bobMessages).toHaveLength(3);
		expect(bobMessages[2].data).toBe('msg-3');

		// 8) MITM mutating ML-KEM ciphertext during handshake causes deterministic auth failure
		const mitmAliceFail = vi.fn();
		const mAlice = await createDirectRelayPeer('0000000000000100', 'MA', 'mitm-room', 'pw', {
			onClientDecryptFailed: mitmAliceFail
		});
		const mBob = await createDirectRelayPeer('0000000000000200', 'MB', 'mitm-room', 'pw');

		await mAlice.client.onMessage({
			data: encryptMessage({ a: 'l', s: mAlice.client.clientId, p: [mBob.client.clientId] }, mAlice.serverShared)
		});
		const mInit = decryptMessage(mAlice.sentToServer[0], mAlice.serverShared).p[mBob.client.clientId];
		await mBob.client.onMessage({
			data: encryptMessage({ a: 'c', c: mAlice.client.clientId, p: mInit }, mBob.serverShared)
		});
		const mRespParsed = parsePqHandshake(decryptMessage(mBob.sentToServer[0], mBob.serverShared).p);
		const mutatedCt = new Uint8Array(mRespParsed.mlkemCipherText);
		mutatedCt[10] ^= 0x04;
		const mutatedRespWire = encodePqResp(mRespParsed.x25519Public, mutatedCt);
		const mBobUser = decryptMessage(mBob.sentToServer[1], mBob.serverShared).p;

		await mAlice.client.onMessage({
			data: encryptMessage({ a: 'c', c: mBob.client.clientId, p: mutatedRespWire }, mAlice.serverShared)
		});
		await mAlice.client.onMessage({
			data: encryptMessage({ a: 'c', c: mBob.client.clientId, p: mBobUser }, mAlice.serverShared)
		});

		expect(mitmAliceFail).toHaveBeenCalledTimes(1);
		expect(mAlice.client.getPeerSafetyNumber(mBob.client.clientId)).not.toBe(
			mBob.client.getPeerSafetyNumber(mAlice.client.clientId)
		);
		expect(mAlice.client.isPeerSecured(mBob.client.clientId)).toBe(false);
	});

	it('scales cleanly to a 3-peer ChatRoom mesh with pairwise Safety Numbers, private isolation, and safe departure cleanup', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const makePeer = (name) => {
			const events = { secured: [], lists: [], messages: [] };
			const client = new NodeCrypt(
				{ debug: false },
				{
					onClientSecured: (u) => events.secured.push(u),
					onClientList: (list, selfId) => events.lists.push({ list, selfId }),
					onClientMessage: (m) => events.messages.push(m)
				}
			);
			client.setCredentials(name, 'mesh-room', 'mesh-secret');
			return { client, events };
		};

		const alice = makePeer('Alice');
		const bob = makePeer('Bob');
		const carol = makePeer('Carol');

		const bridges = [
			createBridgedPair(room, alice.client),
			createBridgedPair(room, bob.client),
			createBridgedPair(room, carol.client)
		];

		await Promise.all([alice.client.onOpen(), bob.client.onOpen(), carol.client.onOpen()]);
		for (let i = 0; i < 20; i++) {
			for (const b of bridges) {
				await b.drain();
			}
		}

		// Every pair has matching Safety Numbers, and all 3 pairs have distinct Safety Numbers
		const ab = alice.client.getPeerSafetyNumber(bob.client.clientId);
		const ba = bob.client.getPeerSafetyNumber(alice.client.clientId);
		const ac = alice.client.getPeerSafetyNumber(carol.client.clientId);
		const ca = carol.client.getPeerSafetyNumber(alice.client.clientId);
		const bc = bob.client.getPeerSafetyNumber(carol.client.clientId);
		const cb = carol.client.getPeerSafetyNumber(bob.client.clientId);

		expect(ab).toMatch(SAFETY_NUMBER_PATTERN);
		expect(ac).toMatch(SAFETY_NUMBER_PATTERN);
		expect(bc).toMatch(SAFETY_NUMBER_PATTERN);
		expect(ab).toBe(ba);
		expect(ac).toBe(ca);
		expect(bc).toBe(cb);
		expect(new Set([ab, ac, bc]).size).toBe(3);

		// Private message from Alice to Bob must NOT be delivered to Carol
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'eyes-only-bob')).toBe(true);
		for (let i = 0; i < 6; i++) {
			for (const b of bridges) await b.drain();
		}
		expect(bob.events.messages).toEqual([
			{ clientId: alice.client.clientId, username: 'Alice', type: 'text_private', data: 'eyes-only-bob' }
		]);
		expect(carol.events.messages).toHaveLength(0);

		// Carol leaves -> Alice & Bob remove Carol, preserve Alice<->Bob session and keep chatting
		const carolId = carol.client.clientId;
		room.removeClient(carolId, { closeSocket: true });
		for (let i = 0; i < 6; i++) {
			for (const b of bridges) await b.drain();
		}
		expect(alice.client.channel[carolId]).toBeUndefined();
		expect(bob.client.channel[carolId]).toBeUndefined();
		expect(alice.client.getPeerSafetyNumber(bob.client.clientId)).toBe(ab);
		expect(alice.events.lists.at(-1).list).toEqual([
			{
				clientId: bob.client.clientId,
				username: 'Bob',
				safetyNumber: ab,
				cipherSuite: CIPHER_SUITE_LABEL
			}
		]);

		expect(alice.client.sendChannelMessage('text', 'still secure after carol left')).toBe(true);
		for (let i = 0; i < 6; i++) {
			for (const b of bridges) await b.drain();
		}
		expect(bob.events.messages.at(-1)).toEqual({
			clientId: alice.client.clientId,
			username: 'Alice',
			type: 'text',
			data: 'still secure after carol left'
		});

		alice.client.destruct();
		bob.client.destruct();
		carol.client.destruct();
	});

	it('prevents AAD splicing when senderId/recipientId contain pipe delimiters', () => {
		const key = crypto.getRandomValues(new Uint8Array(32));
		const wire = encryptPeerMessage(
			{ a: 'm', t: 'text', d: 'no-splicing' },
			{ key, seq: 1, senderId: 'a|b', recipientId: 'c' }
		);
		// Re-partitioning the delimiter across senderId/recipientId must fail AES-GCM auth
		expect(
			decryptPeerMessage(wire, {
				key,
				expectedSenderId: 'a',
				expectedRecipientId: 'b|c',
				lastRecvSeq: 0
			})
		).toBeNull();
		// Exact original boundaries succeed
		expect(
			decryptPeerMessage(wire, {
				key,
				expectedSenderId: 'a|b',
				expectedRecipientId: 'c',
				lastRecvSeq: 0
			})
		).toEqual({ payload: { a: 'm', t: 'text', d: 'no-splicing' }, seq: 1 });
	});

	it('prevents stale passwordKey pollution on credential switch and key resurrection after destruct()', async () => {
		// 1) Fast empty password resolving before slow secret password must not overwrite the secret passwordKey
		const client = new NodeCrypt({ debug: false });
		client.setCredentials('alice', 'race-room', '');
		const p1 = client.ensurePasswordKey();
		client.setCredentials('alice', 'race-room', 'secret-pw-race');
		await p1;
		const resolvedKey = await client.ensurePasswordKey();
		const expectedKey = await deriveRoomPasswordKey('secret-pw-race', client.credentials.channel);
		expect(Buffer.from(resolvedKey).equals(Buffer.from(expectedKey))).toBe(true);
		client.destruct();

		// 2) Calling destruct() while onOpen() awaits PBKDF2/ECDH must leave passwordKey and serverKeys null
		const c2 = new NodeCrypt({ debug: false });
		c2.setCredentials('alice', 'destruct-room', 'top-secret');
		c2.connection = { readyState: 1, send() {}, close() {} };
		const openPromise = c2.onOpen();
		c2.destruct();
		await openPromise;
		expect(c2.passwordKey).toBeNull();
		expect(c2.serverKeys).toBeNull();
		expect(c2.credentials).toBeNull();
	});
});
