import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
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
import {
	RELAY_PROTOCOL_VERSION,
	RELAY_SIG_ALG,
	MLDSA65_PUBLIC_KEY_BYTES,
	MLDSA65_SECRET_KEY_BYTES,
	MLDSA65_SIGNATURE_BYTES,
	sha256Hex,
	computeRoomShardKey,
	generateServerIdentity,
	importServerIdentity,
	createServerHello,
	processServerHello,
	completeServerHandshake,
	encryptRelayMessage,
	decryptRelayMessage
} from '../../shared/relay-crypto.js';
import { claimNickname } from '../../client/js/nickname.js';
import { NodeCrypt, buildShardWsUrl } from '../../client/js/NodeCrypt.js';
import { ChatRoom } from '../../worker/index.js';

const SAFETY_NUMBER_PATTERN = /^[0-9A-F]{4}( [0-9A-F]{4}){7}$/;

function isAllZero(bytes) {
	return bytes.every((b) => b === 0);
}

describe('shared/relay-crypto.js — Relay PQ v3 signaling cryptographic core', () => {
	it('computes NIST SHA-256 hex digests and double-hashed 32-hex room shard keys', () => {
		expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
		expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

		const channelHash = sha256Hex('secret-room-name');
		const shard = computeRoomShardKey(channelHash);
		expect(shard).toMatch(/^[0-9a-f]{32}$/);
		expect(shard).not.toBe(channelHash.slice(0, 32));
		expect(computeRoomShardKey(channelHash)).toBe(shard);
		expect(computeRoomShardKey(sha256Hex('other-room'))).not.toBe(shard);
		expect(() => computeRoomShardKey('')).toThrow();
	});

	it('generates and imports ML-DSA-65 server identities with strict FIPS 204 byte lengths', () => {
		const id = generateServerIdentity();
		expect(id.publicKey.length).toBe(MLDSA65_PUBLIC_KEY_BYTES);
		expect(id.secretKey.length).toBe(MLDSA65_SECRET_KEY_BYTES);

		const reimported = importServerIdentity({
			publicKeyB64: id.publicKeyB64,
			secretKeyB64: id.secretKeyB64
		});
		expect(Buffer.from(reimported.publicKey)).toEqual(Buffer.from(id.publicKey));
		expect(Buffer.from(reimported.secretKey)).toEqual(Buffer.from(id.secretKey));

		expect(() => importServerIdentity({ publicKeyB64: 'AAAA', secretKeyB64: id.secretKeyB64 })).toThrow();
		expect(() => importServerIdentity({ publicKeyB64: id.publicKeyB64, secretKeyB64: 'AAAA' })).toThrow();
	});

	it('completes 1-RTT PQ v3 handshake both in-memory and via deterministic ML-KEM-768 seed reconstruction across simulated hibernation', () => {
		const identity = generateServerIdentity();
		const clientId = '0123456789abcdef';

		// 1) In-memory fast path
		const hello1 = createServerHello({ clientId, identity });
		const wireObj1 = JSON.parse(hello1.wire);
		expect(wireObj1.type).toBe('server-hello');
		expect(wireObj1.v).toBe(RELAY_PROTOCOL_VERSION);
		expect(wireObj1.sigAlg).toBe(RELAY_SIG_ALG);
		expect(base64ToBytes(wireObj1.sig).length).toBe(MLDSA65_SIGNATURE_BYTES);

		const clientRes1 = processServerHello(wireObj1);
		expect(clientRes1).not.toBeNull();
		expect(clientRes1.clientId).toBe(clientId);
		expect(clientRes1.sigPub).toBe(identity.publicKeyB64);

		const serverRes1 = completeServerHandshake({
			clientId,
			pending: hello1.pending,
			clientHelloObj: JSON.parse(clientRes1.clientHelloWire),
			ephemeralMlkemSecret: hello1.ephemeralMlkemSecret
		});
		expect(serverRes1).not.toBeNull();
		expect(isAllZero(hello1.ephemeralMlkemSecret)).toBe(true);
		expect(Buffer.from(serverRes1.c2sKey)).toEqual(Buffer.from(clientRes1.c2sKey));
		expect(Buffer.from(serverRes1.s2cKey)).toEqual(Buffer.from(clientRes1.s2cKey));
		expect(Buffer.from(serverRes1.c2sKey)).not.toEqual(Buffer.from(serverRes1.s2cKey));

		// 2) Simulated DO hibernation wake (no ephemeralMlkemSecret AND mlkemPublicB64 omitted from compact attachment)
		const hello2 = createServerHello({ clientId, identity });
		const compactPending = {
			x25519SecretB64: hello2.pending.x25519SecretB64,
			mlkemSeedB64: hello2.pending.mlkemSeedB64,
			x25519PublicB64: hello2.pending.x25519PublicB64
		};
		const clientRes2 = processServerHello(JSON.parse(hello2.wire));
		expect(clientRes2).not.toBeNull();

		const serverRes2 = completeServerHandshake({
			clientId,
			pending: compactPending,
			clientHelloObj: JSON.parse(clientRes2.clientHelloWire),
			ephemeralMlkemSecret: null
		});
		expect(serverRes2).not.toBeNull();
		expect(Buffer.from(serverRes2.c2sKey)).toEqual(Buffer.from(clientRes2.c2sKey));
		expect(Buffer.from(serverRes2.s2cKey)).toEqual(Buffer.from(clientRes2.s2cKey));
	});

	it('rejects tampered ML-DSA-65 signatures, altered handshake fields, and wrong versions/algorithms', () => {
		const identity = generateServerIdentity();
		const { wire } = createServerHello({ clientId: 'cid-verify', identity });
		const valid = JSON.parse(wire);

		// 1-bit flip in ML-DSA-65 signature
		const badSig = base64ToBytes(valid.sig);
		badSig[10] ^= 0x01;
		expect(processServerHello({ ...valid, sig: bytesToBase64(badSig) })).toBeNull();

		// Tampered clientId
		expect(processServerHello({ ...valid, clientId: 'cid-forged' })).toBeNull();

		// Tampered X25519 public key
		const badX = base64ToBytes(valid.x);
		badX[0] ^= 0x01;
		expect(processServerHello({ ...valid, x: bytesToBase64(badX) })).toBeNull();

		// Tampered ML-KEM-768 public key
		const badM = base64ToBytes(valid.m);
		badM[0] ^= 0x01;
		expect(processServerHello({ ...valid, m: bytesToBase64(badM) })).toBeNull();

		// Wrong version / sigAlg / type
		expect(processServerHello({ ...valid, v: 2 })).toBeNull();
		expect(processServerHello({ ...valid, sigAlg: 'RSA-2048' })).toBeNull();
		expect(processServerHello({ ...valid, type: 'server-key' })).toBeNull();
		expect(processServerHello(null)).toBeNull();
	});

	it('rejects low-order all-zero X25519 points on both client and server sides', () => {
		const identity = generateServerIdentity();
		const clientId = 'cid-loworder';
		const lowOrderZero = new Uint8Array(32);
		const lowOrderOne = new Uint8Array(32);
		lowOrderOne[0] = 1;

		// Validly signed server-hello carrying a low-order all-zero X25519 key must still be rejected by client
		const mPub = ml_kem768.keygen().publicKey;
		const enc = new TextEncoder();
		const idBytes = enc.encode(clientId);
		const idLen = new Uint8Array(4);
		new DataView(idLen.buffer).setUint32(0, idBytes.length, false);
		const prefix = enc.encode('NodeCrypt-Relay-PQ-v3-sig');
		const signedMsg = new Uint8Array(prefix.length + 4 + idBytes.length + 32 + mPub.length);
		let off = 0;
		for (const part of [prefix, idLen, idBytes, lowOrderZero, mPub]) {
			signedMsg.set(part, off);
			off += part.length;
		}
		const forgedSig = ml_dsa65.sign(signedMsg, identity.secretKey);
		expect(
			processServerHello({
				type: 'server-hello',
				v: 3,
				clientId,
				sigAlg: 'ML-DSA-65',
				sigPub: identity.publicKeyB64,
				x: bytesToBase64(lowOrderZero),
				m: bytesToBase64(mPub),
				sig: bytesToBase64(forgedSig)
			})
		).toBeNull();

		// Server rejects low-order X25519 keys in client-hello
		const hello = createServerHello({ clientId, identity });
		const validClient = processServerHello(JSON.parse(hello.wire));
		const validClientHello = JSON.parse(validClient.clientHelloWire);

		expect(
			completeServerHandshake({
				clientId,
				pending: hello.pending,
				clientHelloObj: { ...validClientHello, x: bytesToBase64(lowOrderZero) }
			})
		).toBeNull();
		expect(
			completeServerHandshake({
				clientId,
				pending: hello.pending,
				clientHelloObj: { ...validClientHello, x: bytesToBase64(lowOrderOne) }
			})
		).toBeNull();
	});

	it('authenticates r3| frames and rejects AAD splicing, direction swap, replay, non-canonical seq, 1-bit tamper, and legacy formats', () => {
		const key = crypto.getRandomValues(new Uint8Array(32));
		const obj = { a: 'j', p: 'room-hash-pq' };

		const wire = encryptRelayMessage(obj, { key, seq: 1, clientId: 'a|b', dir: 'c2s' });
		expect(wire.startsWith('r3|1|')).toBe(true);

		expect(
			decryptRelayMessage(wire, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toEqual({ payload: obj, seq: 1 });

		// Direction swap rejected
		expect(
			decryptRelayMessage(wire, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 's2c' })
		).toBeNull();

		// AAD clientId mismatch / splicing rejected
		expect(
			decryptRelayMessage(wire, { key, lastRecvSeq: 0, clientId: 'a', dir: 'c2s' })
		).toBeNull();
		expect(
			decryptRelayMessage(wire, { key, lastRecvSeq: 0, clientId: 'c2s|a|b', dir: 'c2s' })
		).toBeNull();

		// Replay rejected
		expect(
			decryptRelayMessage(wire, { key, lastRecvSeq: 1, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();

		// Non-canonical seq & IV/seq desync rejected
		const parts = wire.split('|');
		expect(
			decryptRelayMessage(`r3|01|${parts[2]}|${parts[3]}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();
		expect(
			decryptRelayMessage(`r3|2|${parts[2]}|${parts[3]}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();

		// 1-bit tamper in ciphertext, tag, and IV prefix rejected
		const ctTamper = base64ToBytes(parts[3]);
		ctTamper[0] ^= 0x01;
		expect(
			decryptRelayMessage(`r3|1|${parts[2]}|${bytesToBase64(ctTamper)}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();

		const tagTamper = base64ToBytes(parts[3]);
		tagTamper[tagTamper.length - 1] ^= 0x80;
		expect(
			decryptRelayMessage(`r3|1|${parts[2]}|${bytesToBase64(tagTamper)}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();

		const ivTamper = base64ToBytes(parts[2]);
		ivTamper[0] ^= 0x01;
		expect(
			decryptRelayMessage(`r3|1|${bytesToBase64(ivTamper)}|${parts[3]}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();

		// Legacy CBC & peer v2 wire formats rejected
		expect(
			decryptRelayMessage(`${parts[2]}|${parts[3]}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();
		expect(
			decryptRelayMessage(`v2|1|${parts[2]}|${parts[3]}`, { key, lastRecvSeq: 0, clientId: 'a|b', dir: 'c2s' })
		).toBeNull();
	});
});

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

		expect(
			decryptPeerMessage(wire1, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 1
			})
		).toBeNull();

		expect(
			decryptPeerMessage(wire1, {
				key,
				expectedSenderId: 'bob-id',
				expectedRecipientId: 'alice-id',
				lastRecvSeq: 0
			})
		).toBeNull();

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

		expect(
			decryptPeerMessage(`v2|2|${parts[2]}|${parts[3]}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

		expect(
			decryptPeerMessage(`${parts[2]}|AAAA|${parts[3]}`, {
				key,
				expectedSenderId: 'alice-id',
				expectedRecipientId: 'bob-id',
				lastRecvSeq: 0
			})
		).toBeNull();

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
	const c2sKey = crypto.getRandomValues(new Uint8Array(32));
	const s2cKey = crypto.getRandomValues(new Uint8Array(32));
	let serverToClientSeq = 0;
	let serverLastRecvSeq = 0;

	const client = new NodeCrypt({ debug: false }, callbacks);
	client.setCredentials(username, roomName, password);
	await client.ensurePasswordKey();
	client.clientId = clientId;
	client.serverC2sKey = c2sKey;
	client.serverS2cKey = s2cKey;
	client.serverSendSeq = 0;
	client.serverLastRecvSeq = 0;
	client.connection = {
		readyState: 1,
		send(frame) {
			sentToServer.push(frame);
		},
		close() {
			this.readyState = 3;
		}
	};

	const toClient = (obj) => {
		serverToClientSeq += 1;
		return encryptRelayMessage(obj, {
			key: s2cKey,
			seq: serverToClientSeq,
			clientId,
			dir: 's2c'
		});
	};

	const fromClient = (wire) => {
		const res = decryptRelayMessage(wire, {
			key: c2sKey,
			lastRecvSeq: serverLastRecvSeq,
			clientId,
			dir: 'c2s'
		});
		expect(res).not.toBeNull();
		serverLastRecvSeq = res.seq;
		return res.payload;
	};

	return { client, c2sKey, s2cKey, sentToServer, toClient, fromClient };
}

describe('NodeCrypt Full Post-Quantum (E2EE v2 + Relay PQ v3) protocol & reconnect state machine', () => {
	beforeEach(() => {
		vi.stubGlobal('WebSocket', { OPEN: 1, CLOSED: 3 });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('appends double-hashed ?r= room shard query param without exposing room name or raw channelHash', () => {
		const rawRoom = 'ultra-secret-boardroom';
		const channelHash = sha256Hex(rawRoom);
		const expectedShard = computeRoomShardKey(channelHash);

		const url1 = buildShardWsUrl('wss://privacy.curvlabs.xyz', channelHash);
		expect(url1).toBe(`wss://privacy.curvlabs.xyz/?r=${expectedShard}`);
		expect(url1).not.toContain(rawRoom);
		expect(url1).not.toContain(channelHash);

		const url2 = buildShardWsUrl('wss://privacy.curvlabs.xyz/ws?v=3', channelHash);
		expect(url2).toBe(`wss://privacy.curvlabs.xyz/ws?v=3&r=${expectedShard}`);
	});

	it('replaces a closing socket immediately on network return without duplicating a pending handshake', async () => {
		class Socket {
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			readyState = 0;
			close() { this.readyState = Socket.CLOSING; }
		}
		vi.stubGlobal('WebSocket', Socket);
		const onServerClosed = vi.fn();
		const client = new NodeCrypt({wsAddress:'wss://example.invalid/'}, {onServerClosed});
		client.setCredentials('Alice','room','test');
		client.connect();
		const first = client.connection;
		const delayed = first.onclose;
		client.resumeNetwork();
		expect(client.connection).toBe(first);
		first.close();
		client.resumeNetwork();
		const next = client.connection;
		expect(next).not.toBe(first);
		expect(client.reconnect).toBeNull();
		await delayed({code:1006});
		expect(client.connection).toBe(next);
		expect(onServerClosed).toHaveBeenCalledOnce();
		client.destruct();
		client.resumeNetwork();
		expect(client.connection).toBeNull();
	});

	it('prevents stale superseded sockets from disrupting a newer active connection on delayed onclose/onerror/onmessage', async () => {
		const createdSockets = [];
		class MockWebSocket {
			static OPEN = 1;
			static CLOSED = 3;
			constructor(url) {
				this.url = url;
				this.readyState = 1;
				this.closed = false;
				this.sent = [];
				this.onopen = null;
				this.onmessage = null;
				this.onerror = null;
				this.onclose = null;
				createdSockets.push(this);
			}
			send(data) {
				this.sent.push(data);
			}
			close() {
				this.closed = true;
				this.readyState = 3;
			}
		}
		vi.stubGlobal('WebSocket', MockWebSocket);

		const onServerClosed = vi.fn();
		const onServerSecured = vi.fn();
		const client = new NodeCrypt(
			{ wsAddress: 'wss://privacy.curvlabs.xyz/', debug: false },
			{ onServerClosed, onServerSecured }
		);
		client.setCredentials('Alice', 'reconnect-room', 'pw');

		expect(client.connect()).toBe(true);
		const ws1 = createdSockets[0];
		// Capture handlers BEFORE second connect() detaches them to simulate an already-queued browser event
		const capturedWs1Close = ws1.onclose;
		const capturedWs1Error = ws1.onerror;
		const capturedWs1Message = ws1.onmessage;

		expect(client.connect()).toBe(true);
		const ws2 = createdSockets[1];
		expect(ws1.closed).toBe(true);
		expect(ws1.onclose).toBeNull();
		expect(ws1.onerror).toBeNull();
		expect(client.connection).toBe(ws2);
		expect(ws2.url).toContain('?r=');

		// Delayed events from ws1 must be completely ignored
		await capturedWs1Close({ code: 1006 });
		await capturedWs1Error(new Error('stale socket error'));
		const fakeId = generateServerIdentity();
		const staleHello = createServerHello({ clientId: 'stale_cid', identity: fakeId });
		await capturedWs1Message({ data: staleHello.wire });

		expect(ws2.closed).toBe(false);
		expect(ws2.readyState).toBe(1);
		expect(client.connection).toBe(ws2);
		expect(client.clientId).toBeNull();
		expect(onServerClosed).not.toHaveBeenCalled();
		expect(onServerSecured).not.toHaveBeenCalled();
		expect(client.reconnect).toBeNull();

		// Now ws2 completes a legitimate Relay PQ v3 handshake cleanly
		const liveHello = createServerHello({ clientId: 'live_cid', identity: fakeId });
		await ws2.onmessage({ data: liveHello.wire });
		expect(client.clientId).toBe('live_cid');
		expect(onServerSecured).toHaveBeenCalledTimes(1);
		expect(ws2.sent).toHaveLength(2); // client-hello + r3| join

		// Another delayed close on ws1 still cannot disrupt the secured ws2 session
		await capturedWs1Close({ code: 1000 });
		expect(ws2.closed).toBe(false);
		expect(onServerClosed).not.toHaveBeenCalled();

		client.destruct();
	});

	it('rejects tampered server-hello and replayed/tampered/legacy-CBC relay frames on the client', async () => {
		const onServerSecured = vi.fn();
		const onClientList = vi.fn();
		const client = new NodeCrypt({ debug: false }, { onServerSecured, onClientList });
		client.setCredentials('Alice', 'relay-auth-room', 'pw');
		const sent = [];
		client.connection = { readyState: 1, send: (d) => sent.push(d), close: vi.fn() };

		const identity = generateServerIdentity();
		const hello = createServerHello({ clientId: 'cid_1', identity });
		const parsed = JSON.parse(hello.wire);
		const badSig = base64ToBytes(parsed.sig);
		badSig[0] ^= 0xff;

		await client.onMessage({ data: JSON.stringify({ ...parsed, sig: bytesToBase64(badSig) }) });
		expect(onServerSecured).not.toHaveBeenCalled();
		expect(client.serverC2sKey).toBeNull();
		expect(sent).toHaveLength(0);

		// Valid server-hello completes handshake and persists ML-DSA-65 sigPub
		await client.onMessage({ data: hello.wire });
		expect(onServerSecured).toHaveBeenCalledTimes(1);
		expect(localStorage.getItem('nodecrypt_server_key')).toBe(identity.publicKeyB64);

		const serverSession = completeServerHandshake({
			clientId: 'cid_1',
			pending: hello.pending,
			clientHelloObj: JSON.parse(sent[0]),
			ephemeralMlkemSecret: hello.ephemeralMlkemSecret
		});
		expect(serverSession).not.toBeNull();

		const listFrame1 = encryptRelayMessage(
			{ a: 'l', s: 'cid_1', p: [] },
			{ key: serverSession.s2cKey, seq: 1, clientId: 'cid_1', dir: 's2c' }
		);
		await client.onMessage({ data: listFrame1 });
		expect(onClientList).toHaveBeenCalledTimes(1);

		// Replay of seq 1 rejected
		await client.onMessage({ data: listFrame1 });
		expect(onClientList).toHaveBeenCalledTimes(1);

		// Legacy CBC frame rejected
		await client.onMessage({ data: 'AAAAAAAAAAAAAAAAAAAAAA==|BBBBBBBBBBBBBBBBBBBBBB==' });
		expect(onClientList).toHaveBeenCalledTimes(1);

		// Tampered seq 2 frame rejected without advancing serverLastRecvSeq
		const listFrame2 = encryptRelayMessage(
			{ a: 'l', s: 'cid_1', p: [] },
			{ key: serverSession.s2cKey, seq: 2, clientId: 'cid_1', dir: 's2c' }
		);
		const parts = listFrame2.split('|');
		const ct = base64ToBytes(parts[3]);
		ct[0] ^= 0x01;
		await client.onMessage({ data: `r3|2|${parts[2]}|${bytesToBase64(ct)}` });
		expect(client.serverLastRecvSeq).toBe(1);
		expect(onClientList).toHaveBeenCalledTimes(1);

		// Authentic seq 2 still succeeds
		await client.onMessage({ data: listFrame2 });
		expect(client.serverLastRecvSeq).toBe(2);
		expect(onClientList).toHaveBeenCalledTimes(2);

		client.destruct();
	});

	it('completes full two-peer PQ handshake through ChatRoom with matching Safety Number, directional keys, and channel/private messaging', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const aliceEvents = { secured: [], lists: [], messages: [], decryptFailed: [] };
		const bobEvents = { secured: [], lists: [], messages: [], decryptFailed: [] };
		const onCallSignal = vi.fn();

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
				onCallSignal,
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

		for (let i = 0; i < 15; i++) {
			await aliceBridge.drain();
			await bobBridge.drain();
		}

		expect(alice.clientId).toBeTruthy();
		expect(bob.clientId).toBeTruthy();
		expect(alice.clientId).not.toBe(bob.clientId);

		const aliceRole = alice.channel[bob.clientId].role;
		const bobRole = bob.channel[alice.clientId].role;
		expect([aliceRole, bobRole].sort()).toEqual(['initiator', 'responder']);
		expect(aliceRole === 'initiator').toBe(alice.clientId < bob.clientId);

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

		expect(Buffer.from(alice.channel[bob.clientId].sendKey)).toEqual(Buffer.from(bob.channel[alice.clientId].recvKey));
		expect(Buffer.from(bob.channel[alice.clientId].sendKey)).toEqual(Buffer.from(alice.channel[bob.clientId].recvKey));
		expect(Buffer.from(alice.channel[bob.clientId].sendKey)).not.toEqual(Buffer.from(alice.channel[bob.clientId].recvKey));

		expect(aliceEvents.lists.at(-1).selfId).toBe(alice.clientId);
		expect(bobEvents.lists.at(-1).selfId).toBe(bob.clientId);

		const signal = { type: 'hello', mode: 'relay', session: crypto.randomUUID() };
		expect(alice.sendCallSignal('unknown', signal)).toBe(false);
		expect(alice.sendCallSignal(bob.clientId, signal)).toBe(true);
		expect(alice.sendChannelMessage('text', 'hello bob from alice')).toBe(true);
		expect(bob.sendPrivateMessage(alice.clientId, 'text_private', 'secret reply from bob')).toBe(true);
		for (let i = 0; i < 6; i++) {
			await aliceBridge.drain();
			await bobBridge.drain();
		}

		expect(onCallSignal).toHaveBeenCalledExactlyOnceWith(alice.clientId, signal);
		expect(bobEvents.messages).toEqual([
			{ clientId: alice.clientId, username: 'Alice', type: 'text', data: 'hello bob from alice', sentAt: expect.any(Number) }
		]);
		expect(aliceEvents.messages).toEqual([
			{ clientId: bob.clientId, username: 'Bob', type: 'text_private', data: 'secret reply from bob', sentAt: expect.any(Number) }
		]);

		alice.destruct();
		bob.destruct();
	});

	it('handles out-of-order pq-init arriving at responder before member list (a: "l")', async () => {
		const aliceSecured = [];
		const bobSecured = [];
		const bobLists = [];
		const bobMessages = [];

		const alice = await createDirectRelayPeer('00000000000000aa', 'Alice', 'ooo-room', 'pw123', {
			onClientSecured: (u) => aliceSecured.push(u)
		});
		const bob = await createDirectRelayPeer('00000000000000bb', 'Bob', 'ooo-room', 'pw123', {
			onClientSecured: (u) => bobSecured.push(u),
			onClientList: (list, selfId) => bobLists.push({ list, selfId }),
			onClientMessage: (m) => bobMessages.push(m)
		});

		await alice.client.onMessage({
			data: alice.toClient({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] })
		});
		expect(alice.sentToServer).toHaveLength(1);
		const initBatch = alice.fromClient(alice.sentToServer[0]);
		expect(initBatch.a).toBe('w');
		const pqInitWire = initBatch.p[bob.client.clientId];

		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: pqInitWire })
		});

		expect(bob.sentToServer).toHaveLength(2);
		const respMsg = bob.fromClient(bob.sentToServer[0]);
		const bobUserMsg = bob.fromClient(bob.sentToServer[1]);
		expect(parsePqHandshake(respMsg.p)?.type).toBe('pq-resp');

		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: respMsg.p })
		});
		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: bobUserMsg.p })
		});
		expect(aliceSecured).toHaveLength(1);

		const aliceUserMsg = alice.fromClient(alice.sentToServer[1]);
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: aliceUserMsg.p })
		});
		expect(bobSecured).toHaveLength(1);
		expect(aliceSecured[0].safetyNumber).toBe(bobSecured[0].safetyNumber);

		const bobSentBefore = bob.sentToServer.length;
		await bob.client.onMessage({
			data: bob.toClient({ a: 'l', s: bob.client.clientId, p: [alice.client.clientId] })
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

		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'after-ooo')).toBe(true);
		const privRelay = alice.fromClient(alice.sentToServer.at(-1));
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: privRelay.p })
		});
		expect(bobMessages).toEqual([
			{ clientId: alice.client.clientId, username: 'Alice', type: 'text_private', data: 'after-ooo', sentAt: expect.any(Number) }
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
			data: alice.toClient({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] })
		});
		const pqInitWire = alice.fromClient(alice.sentToServer[0]).p[bob.client.clientId];

		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: pqInitWire })
		});
		const pqRespWire = bob.fromClient(bob.sentToServer[0]).p;
		const bobUserWire = bob.fromClient(bob.sentToServer[1]).p;

		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: pqRespWire })
		});
		const aliceUserWire = alice.fromClient(alice.sentToServer[1]).p;

		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: bobUserWire })
		});
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: aliceUserWire })
		});

		expect(aliceFail).toHaveBeenCalledTimes(1);
		expect(aliceFail).toHaveBeenCalledWith({ clientId: bob.client.clientId });
		expect(bobFail).toHaveBeenCalledTimes(1);
		expect(bobFail).toHaveBeenCalledWith({ clientId: alice.client.clientId });
		expect(aliceSecured).not.toHaveBeenCalled();
		expect(bobSecured).not.toHaveBeenCalled();
		expect(alice.client.isPeerSecured(bob.client.clientId)).toBe(false);
		expect(bob.client.isPeerSecured(alice.client.clientId)).toBe(false);

		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: bobUserWire })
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

		// 1) Legacy v1 downgrade attempt
		const legacyHexPub = 'ef'.repeat(32);
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: legacyHexPub })
		});
		expect(bob.sentToServer).toHaveLength(0);
		expect(bob.client.channel[alice.client.clientId]).toBeUndefined();

		// 2) Complete valid PQ v2 handshake
		await alice.client.onMessage({
			data: alice.toClient({ a: 'l', s: alice.client.clientId, p: [bob.client.clientId] })
		});
		const pqInitWire = alice.fromClient(alice.sentToServer[0]).p[bob.client.clientId];
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: pqInitWire })
		});
		const pqRespWire = bob.fromClient(bob.sentToServer[0]).p;
		const bobUserWire = bob.fromClient(bob.sentToServer[1]).p;

		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: pqRespWire })
		});
		const aliceUserWire = alice.fromClient(alice.sentToServer[1]).p;
		await alice.client.onMessage({
			data: alice.toClient({ a: 'c', c: bob.client.clientId, p: bobUserWire })
		});
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: aliceUserWire })
		});

		const originalSafetyNumber = bob.client.getPeerSafetyNumber(alice.client.clientId);
		expect(originalSafetyNumber).toMatch(SAFETY_NUMBER_PATTERN);

		// 3) Duplicate / forged pq-init after establishment must NOT overwrite session keys
		const attackerInit = createInitiatorKeys();
		await bob.client.onMessage({
			data: bob.toClient({
				a: 'c',
				c: alice.client.clientId,
				p: encodePqInit(attackerInit.x25519Public, attackerInit.mlkemPublic)
			})
		});
		expect(bob.client.getPeerSafetyNumber(alice.client.clientId)).toBe(originalSafetyNumber);

		// 4) Valid message #1
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-1')).toBe(true);
		const msg1Wire = alice.fromClient(alice.sentToServer.at(-1)).p;
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: msg1Wire })
		});
		expect(bobMessages).toHaveLength(1);
		expect(bobMessages[0].data).toBe('msg-1');

		// 5) Replay exact valid peer frame msg1Wire
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: msg1Wire })
		});
		expect(bobMessages).toHaveLength(1);

		// 6) Valid message #2, tamper 1 bit -> rejected without advancing lastRecvSeq
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-2')).toBe(true);
		const msg2Wire = alice.fromClient(alice.sentToServer.at(-1)).p;
		const parts = msg2Wire.split('|');
		const ctBytes = base64ToBytes(parts[3]);
		ctBytes[0] ^= 0x01;
		const tamperedWire = `v2|${parts[1]}|${parts[2]}|${bytesToBase64(ctBytes)}`;
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: tamperedWire })
		});
		expect(bobMessages).toHaveLength(1);

		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: msg2Wire })
		});
		expect(bobMessages).toHaveLength(2);
		expect(bobMessages[1].data).toBe('msg-2');

		// 7) Oversized private message fails pre-flight and preserves BOTH peer sendSeq AND serverSendSeq
		const seqBeforeOversize = alice.client.channel[bob.client.clientId].sendSeq;
		const serverSeqBeforeOversize = alice.client.serverSendSeq;
		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'Z'.repeat(350 * 1024))).toBe(false);
		expect(alice.client.channel[bob.client.clientId].sendSeq).toBe(seqBeforeOversize);
		expect(alice.client.serverSendSeq).toBe(serverSeqBeforeOversize);

		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'msg-3')).toBe(true);
		const msg3Wire = alice.fromClient(alice.sentToServer.at(-1)).p;
		await bob.client.onMessage({
			data: bob.toClient({ a: 'c', c: alice.client.clientId, p: msg3Wire })
		});
		expect(bobMessages).toHaveLength(3);
		expect(bobMessages[2].data).toBe('msg-3');

		// 8) MITM mutating ML-KEM ciphertext during peer handshake causes deterministic auth failure
		const mitmAliceFail = vi.fn();
		const mAlice = await createDirectRelayPeer('0000000000000100', 'MA', 'mitm-room', 'pw', {
			onClientDecryptFailed: mitmAliceFail
		});
		const mBob = await createDirectRelayPeer('0000000000000200', 'MB', 'mitm-room', 'pw');

		await mAlice.client.onMessage({
			data: mAlice.toClient({ a: 'l', s: mAlice.client.clientId, p: [mBob.client.clientId] })
		});
		const mInit = mAlice.fromClient(mAlice.sentToServer[0]).p[mBob.client.clientId];
		await mBob.client.onMessage({
			data: mBob.toClient({ a: 'c', c: mAlice.client.clientId, p: mInit })
		});
		const mRespParsed = parsePqHandshake(mBob.fromClient(mBob.sentToServer[0]).p);
		const mutatedCt = new Uint8Array(mRespParsed.mlkemCipherText);
		mutatedCt[10] ^= 0x04;
		const mutatedRespWire = encodePqResp(mRespParsed.x25519Public, mutatedCt);
		const mBobUser = mBob.fromClient(mBob.sentToServer[1]).p;

		await mAlice.client.onMessage({
			data: mAlice.toClient({ a: 'c', c: mBob.client.clientId, p: mutatedRespWire })
		});
		await mAlice.client.onMessage({
			data: mAlice.toClient({ a: 'c', c: mBob.client.clientId, p: mBobUser })
		});

		expect(mitmAliceFail).toHaveBeenCalledTimes(1);
		expect(mAlice.client.getPeerSafetyNumber(mBob.client.clientId)).not.toBe(
			mBob.client.getPeerSafetyNumber(mAlice.client.clientId)
		);
		expect(mAlice.client.isPeerSecured(mBob.client.clientId)).toBe(false);
	});

	it('publishes the final nickname once to current and later peers across roster churn', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);
		const bridges = [];
		const clients = [];
		const drain = async () => {
			for (let round = 0; round < 8; round++) {
				for (const bridge of bridges) await bridge.drain();
			}
		};
		const join = async (name) => {
			const client = new NodeCrypt({}, { chooseNickname: claimNickname });
			client.setCredentials(name, 'stable-names', 'same-password');
			clients.push(client);
			bridges.push(createBridgedPair(room, client));
			await client.onOpen();
			await drain();
			return client;
		};
		try {
			const first = await join('云雀1234');
			const second = await join('云雀5678');
			const assigned = second.credentials.username;
			expect(assigned).toMatch(/^[^0-9]+5678$/);
			expect(assigned).not.toBe('云雀5678');
			expect(first.channel[second.clientId].username).toBe(assigned);
			expect(second.channel[first.clientId].username).toBe('云雀1234');
			room.removeClient(first.clientId, { closeSocket: true });
			await drain();
			const replacement = await join('云雀7890');
			expect(replacement.credentials.username).toBe('云雀7890');
			expect(replacement.channel[second.clientId].username).toBe(assigned);
			const late = await join(assigned);
			expect(late.channel[second.clientId].username).toBe(assigned);
			expect(second.channel[late.clientId].username).not.toBe(assigned);
		} finally {
			for (const client of clients) client.destruct();
		}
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

		expect(alice.client.sendPrivateMessage(bob.client.clientId, 'text_private', 'eyes-only-bob')).toBe(true);
		for (let i = 0; i < 6; i++) {
			for (const b of bridges) await b.drain();
		}
		expect(bob.events.messages).toEqual([
			{ clientId: alice.client.clientId, username: 'Alice', type: 'text_private', data: 'eyes-only-bob', sentAt: expect.any(Number) }
		]);
		expect(carol.events.messages).toHaveLength(0);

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
			data: 'still secure after carol left',
			sentAt: expect.any(Number)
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
		expect(
			decryptPeerMessage(wire, {
				key,
				expectedSenderId: 'a',
				expectedRecipientId: 'b|c',
				lastRecvSeq: 0
			})
		).toBeNull();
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
		const client = new NodeCrypt({ debug: false });
		client.setCredentials('alice', 'race-room', '');
		const p1 = client.ensurePasswordKey();
		client.setCredentials('alice', 'race-room', 'secret-pw-race');
		await p1;
		const resolvedKey = await client.ensurePasswordKey();
		const expectedKey = await deriveRoomPasswordKey('secret-pw-race', client.credentials.channel);
		expect(Buffer.from(resolvedKey).equals(Buffer.from(expectedKey))).toBe(true);
		client.destruct();

		const c2 = new NodeCrypt({ debug: false });
		c2.setCredentials('alice', 'destruct-room', 'top-secret');
		c2.connection = { readyState: 1, send() {}, close() {} };
		const openPromise = c2.onOpen();
		c2.destruct();
		await openPromise;
		expect(c2.passwordKey).toBeNull();
		expect(c2.serverC2sKey).toBeNull();
		expect(c2.serverS2cKey).toBeNull();
		expect(c2.credentials).toBeNull();
	});

	it('replaces existing ?r= shard parameter on relative WebSocket URLs and treats CONNECTING (0) as not closed', () => {
		const createdUrls = [];
		const OrigWS = globalThis.WebSocket;
		class MockWS {
			static CONNECTING = 0;
			static OPEN = 1;
			static CLOSING = 2;
			static CLOSED = 3;
			constructor(url) {
				createdUrls.push(url);
				this.readyState = 0; // CONNECTING
				this.closed = false;
			}
			close() {
				this.closed = true;
				this.readyState = 3;
			}
		}
		globalThis.WebSocket = MockWS;
		try {
			const c = new NodeCrypt({ wsAddress: '/ws?r=0000000000000000&foo=1#frag', debug: false });
			c.setCredentials('alice', 'room-rel', '');
			c.connect();
			const expectedShard = computeRoomShardKey(c.credentials.channel);
			expect(createdUrls[0]).toBe(`/ws?r=${expectedShard}&foo=1#frag`);
			expect(createdUrls[0].match(/[?&]r=/g)).toHaveLength(1);

			// CONNECTING (readyState === 0) must NOT be misclassified as closed
			expect(c.isClosed()).toBe(false);
			c.disconnect();
			expect(c.connection.closed).toBe(true);
			expect(c.isClosed()).toBe(true);
			c.destruct();
		} finally {
			globalThis.WebSocket = OrigWS;
		}
	});
});
