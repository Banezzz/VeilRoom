import { describe, it, expect, vi, afterEach } from 'vitest';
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
