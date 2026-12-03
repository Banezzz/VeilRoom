// Post-Quantum Hybrid E2EE v2 cryptographic core for NodeCrypt
// X25519 (RFC 7748) + ML-KEM-768 (FIPS 203) + PBKDF2-SHA256 + HKDF-SHA256 + AES-256-GCM (NIST SP 800-38D)

import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const CIPHER_SUITE_LABEL = 'X25519 + ML-KEM-768 · AES-256-GCM';
export const PQ_PROTOCOL_VERSION = 2;
export const PBKDF2_ITERATIONS = 210_000;

export const X25519_PUBLIC_KEY_BYTES = 32;
export const X25519_SECRET_KEY_BYTES = 32;
export const X25519_SHARED_SECRET_BYTES = 32;
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_SECRET_KEY_BYTES = 2400;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
export const MLKEM768_SHARED_SECRET_BYTES = 32;
export const AES_KEY_BYTES = 32;
export const AES_GCM_IV_BYTES = 12;
export const AES_GCM_TAG_BYTES = 16;
export const SAFETY_NUMBER_BYTES = 16;
export const SAFETY_NUMBER_REGEX = /^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/;

const DOMAIN_TRANSCRIPT = 'NodeCrypt-PQ-v2';
const DOMAIN_ROOM_PWD_SALT = 'NodeCrypt-v2-room-pwd:';
const INFO_I2R = 'nc-v2-i2r';
const INFO_R2I = 'nc-v2-r2i';
const INFO_SAFETY_NUMBER = 'nc-v2-safety-number';
const BASE64_CHUNK_SIZE = 0x8000;
const STRICT_BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function assertBytes(value, expectedLength, label) {
	if (!(value instanceof Uint8Array) || value.length !== expectedLength) {
		throw new TypeError(`${label} must be a Uint8Array of length ${expectedLength}`);
	}
}

function assertNonEmptyString(value, label) {
	if (typeof value !== 'string' || value.length === 0) {
		throw new TypeError(`${label} must be a non-empty string`);
	}
}

export function zeroBytes(...arrays) {
	for (const arr of arrays) {
		if (arr instanceof Uint8Array) {
			arr.fill(0);
		}
	}
}

function isAllZero(bytes) {
	let acc = 0;
	for (const byte of bytes) {
		acc |= byte;
	}
	return acc === 0;
}

function concatBytes(...arrays) {
	let totalLength = 0;
	for (const arr of arrays) {
		totalLength += arr.length;
	}
	const out = new Uint8Array(totalLength);
	let offset = 0;
	for (const arr of arrays) {
		out.set(arr, offset);
		offset += arr.length;
	}
	return out;
}

function lenPrefixed(strOrBytes) {
	const bytes = typeof strOrBytes === 'string' ? textEncoder.encode(strOrBytes) : strOrBytes;
	const out = new Uint8Array(4 + bytes.length);
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint32(0, bytes.length, false);
	out.set(bytes, 4);
	return out;
}

export function bytesToBase64(bytes) {
	if (!(bytes instanceof Uint8Array)) {
		throw new TypeError('bytesToBase64 expects a Uint8Array');
	}
	if (bytes.length === 0) {
		return '';
	}
	const parts = [];
	for (let i = 0; i < bytes.length; i += BASE64_CHUNK_SIZE) {
		const chunk = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
		parts.push(String.fromCharCode.apply(null, chunk));
	}
	return btoa(parts.join(''));
}

export function base64ToBytes(str) {
	if (typeof str !== 'string') {
		return null;
	}
	if (str.length === 0) {
		return new Uint8Array(0);
	}
	if (str.length % 4 !== 0 || !STRICT_BASE64_CHARS.test(str)) {
		return null;
	}
	try {
		const binary = atob(str);
		const out = new Uint8Array(binary.length);
		const view = new DataView(out.buffer);
		for (let i = 0; i < binary.length; i++) {
			view.setUint8(i, binary.charCodeAt(i));
		}
		return out;
	} catch {
		return null;
	}
}

export function formatSafetyNumber(bytes) {
	assertBytes(bytes, SAFETY_NUMBER_BYTES, 'safetyNumberBytes');
	const hexChars = [];
	for (const byte of bytes) {
		hexChars.push(byte.toString(16).toUpperCase().padStart(2, '0'));
	}
	const fullHex = hexChars.join('');
	const groups = [];
	for (let i = 0; i < fullHex.length; i += 4) {
		groups.push(fullHex.slice(i, i + 4));
	}
	return groups.join(' ');
}

export async function deriveRoomPasswordKey(password, channelHash) {
	if (!password) {
		return new Uint8Array(AES_KEY_BYTES);
	}
	const passwordStr = String(password);
	if (passwordStr.length === 0) {
		return new Uint8Array(AES_KEY_BYTES);
	}

	const pwBytes = textEncoder.encode(passwordStr);
	const saltBytes = textEncoder.encode(DOMAIN_ROOM_PWD_SALT + String(channelHash || ''));

	try {
		if (
			typeof crypto !== 'undefined' &&
			crypto.subtle &&
			typeof crypto.subtle.importKey === 'function' &&
			typeof crypto.subtle.deriveBits === 'function'
		) {
			try {
				const baseKey = await crypto.subtle.importKey('raw', pwBytes, 'PBKDF2', false, ['deriveBits']);
				const derivedBits = await crypto.subtle.deriveBits(
					{
						name: 'PBKDF2',
						salt: saltBytes,
						iterations: PBKDF2_ITERATIONS,
						hash: 'SHA-256'
					},
					baseKey,
					AES_KEY_BYTES * 8
				);
				return new Uint8Array(derivedBits);
			} catch {
				// Fall back to pure-JS PBKDF2 when WebCrypto PBKDF2 is unavailable
			}
		}

		return await pbkdf2Async(sha256, pwBytes, saltBytes, {
			c: PBKDF2_ITERATIONS,
			dkLen: AES_KEY_BYTES
		});
	} finally {
		zeroBytes(pwBytes);
	}
}

export function createInitiatorKeys() {
	const xKeys = x25519.keygen();
	const mKeys = ml_kem768.keygen();
	return {
		x25519Secret: xKeys.secretKey,
		x25519Public: xKeys.publicKey,
		mlkemSecret: mKeys.secretKey,
		mlkemPublic: mKeys.publicKey
	};
}

export function respondToInitiator(initiatorX25519Pub, initiatorMlkemPub) {
	assertBytes(initiatorX25519Pub, X25519_PUBLIC_KEY_BYTES, 'initiatorX25519Pub');
	assertBytes(initiatorMlkemPub, MLKEM768_PUBLIC_KEY_BYTES, 'initiatorMlkemPub');

	const respX = x25519.keygen();
	try {
		const x25519Shared = x25519.getSharedSecret(respX.secretKey, initiatorX25519Pub);
		if (!(x25519Shared instanceof Uint8Array) || x25519Shared.length !== X25519_SHARED_SECRET_BYTES || isAllZero(x25519Shared)) {
			throw new Error('Rejected all-zero or invalid X25519 shared secret');
		}

		const { cipherText: mlkemCipherText, sharedSecret: mlkemShared } = ml_kem768.encapsulate(initiatorMlkemPub);
		assertBytes(mlkemCipherText, MLKEM768_CIPHERTEXT_BYTES, 'mlkemCipherText');
		assertBytes(mlkemShared, MLKEM768_SHARED_SECRET_BYTES, 'mlkemShared');

		return {
			x25519Public: respX.publicKey,
			mlkemCipherText,
			x25519Shared,
			mlkemShared
		};
	} finally {
		zeroBytes(respX.secretKey);
	}
}

export function completeInitiatorHandshake(initiatorKeys, responderX25519Pub, mlkemCipherText) {
	if (!initiatorKeys || typeof initiatorKeys !== 'object') {
		throw new TypeError('initiatorKeys must be an object');
	}
	assertBytes(initiatorKeys.x25519Secret, X25519_SECRET_KEY_BYTES, 'initiatorKeys.x25519Secret');
	assertBytes(initiatorKeys.mlkemSecret, MLKEM768_SECRET_KEY_BYTES, 'initiatorKeys.mlkemSecret');
	assertBytes(responderX25519Pub, X25519_PUBLIC_KEY_BYTES, 'responderX25519Pub');
	assertBytes(mlkemCipherText, MLKEM768_CIPHERTEXT_BYTES, 'mlkemCipherText');

	const x25519Shared = x25519.getSharedSecret(initiatorKeys.x25519Secret, responderX25519Pub);
	if (!(x25519Shared instanceof Uint8Array) || x25519Shared.length !== X25519_SHARED_SECRET_BYTES || isAllZero(x25519Shared)) {
		throw new Error('Rejected all-zero or invalid X25519 shared secret');
	}

	const mlkemShared = ml_kem768.decapsulate(mlkemCipherText, initiatorKeys.mlkemSecret);
	assertBytes(mlkemShared, MLKEM768_SHARED_SECRET_BYTES, 'mlkemShared');

	zeroBytes(initiatorKeys.x25519Secret, initiatorKeys.mlkemSecret);

	return {
		x25519Shared,
		mlkemShared
	};
}

export function derivePeerSessionKeys({
	channelHash,
	initiatorId,
	responderId,
	initiatorX25519Pub,
	responderX25519Pub,
	initiatorMlkemPub,
	mlkemCipherText,
	x25519Shared,
	mlkemShared,
	passwordKey
}) {
	assertNonEmptyString(channelHash, 'channelHash');
	assertNonEmptyString(initiatorId, 'initiatorId');
	assertNonEmptyString(responderId, 'responderId');
	assertBytes(initiatorX25519Pub, X25519_PUBLIC_KEY_BYTES, 'initiatorX25519Pub');
	assertBytes(responderX25519Pub, X25519_PUBLIC_KEY_BYTES, 'responderX25519Pub');
	assertBytes(initiatorMlkemPub, MLKEM768_PUBLIC_KEY_BYTES, 'initiatorMlkemPub');
	assertBytes(mlkemCipherText, MLKEM768_CIPHERTEXT_BYTES, 'mlkemCipherText');
	assertBytes(x25519Shared, X25519_SHARED_SECRET_BYTES, 'x25519Shared');
	assertBytes(mlkemShared, MLKEM768_SHARED_SECRET_BYTES, 'mlkemShared');
	assertBytes(passwordKey, AES_KEY_BYTES, 'passwordKey');

	if (isAllZero(x25519Shared)) {
		throw new Error('Rejected all-zero X25519 shared secret');
	}

	const ikm = concatBytes(x25519Shared, mlkemShared, passwordKey);
	let safetyNumberBytes = null;
	try {
		const transcript = sha256(
			concatBytes(
				textEncoder.encode(DOMAIN_TRANSCRIPT),
				lenPrefixed(channelHash),
				lenPrefixed(initiatorId),
				lenPrefixed(responderId),
				initiatorX25519Pub,
				responderX25519Pub,
				initiatorMlkemPub,
				mlkemCipherText
			)
		);

		const initToRespKey = hkdf(sha256, ikm, transcript, textEncoder.encode(INFO_I2R), AES_KEY_BYTES);
		const respToInitKey = hkdf(sha256, ikm, transcript, textEncoder.encode(INFO_R2I), AES_KEY_BYTES);
		safetyNumberBytes = hkdf(sha256, ikm, transcript, textEncoder.encode(INFO_SAFETY_NUMBER), SAFETY_NUMBER_BYTES);
		const safetyNumber = formatSafetyNumber(safetyNumberBytes);

		return {
			initToRespKey,
			respToInitKey,
			safetyNumber,
			cipherSuite: CIPHER_SUITE_LABEL
		};
	} finally {
		zeroBytes(ikm, x25519Shared, mlkemShared, safetyNumberBytes);
	}
}

function buildPeerMessageAad(senderId, recipientId, seq) {
	const seqBytes = new Uint8Array(8);
	new DataView(seqBytes.buffer).setBigUint64(0, BigInt(seq), false);
	return concatBytes(
		textEncoder.encode('nc-v2'),
		lenPrefixed(senderId),
		lenPrefixed(recipientId),
		seqBytes
	);
}

export function encryptPeerMessage(messageObj, { key, seq, senderId, recipientId }) {
	assertBytes(key, AES_KEY_BYTES, 'key');
	if (!Number.isSafeInteger(seq) || seq < 1 || seq > Number.MAX_SAFE_INTEGER) {
		throw new RangeError('seq must be a positive safe integer');
	}
	assertNonEmptyString(senderId, 'senderId');
	assertNonEmptyString(recipientId, 'recipientId');

	const iv = new Uint8Array(AES_GCM_IV_BYTES);
	crypto.getRandomValues(iv.subarray(0, 4));
	const ivView = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
	ivView.setBigUint64(4, BigInt(seq), false);

	const aad = buildPeerMessageAad(senderId, recipientId, seq);
	const plaintext = textEncoder.encode(JSON.stringify(messageObj));
	const ciphertextWithTag = gcm(key, iv, aad).encrypt(plaintext);

	return `v2|${seq}|${bytesToBase64(iv)}|${bytesToBase64(ciphertextWithTag)}`;
}

export function decryptPeerMessage(wire, { key, expectedSenderId, expectedRecipientId, lastRecvSeq = 0 } = {}) {
	try {
		if (typeof wire !== 'string') {
			return null;
		}
		if (!(key instanceof Uint8Array) || key.length !== AES_KEY_BYTES) {
			return null;
		}
		if (typeof expectedSenderId !== 'string' || expectedSenderId.length === 0) {
			return null;
		}
		if (typeof expectedRecipientId !== 'string' || expectedRecipientId.length === 0) {
			return null;
		}
		if (!Number.isSafeInteger(lastRecvSeq) || lastRecvSeq < 0) {
			return null;
		}

		const parts = wire.split('|');
		if (parts.length !== 4 || parts[0] !== 'v2') {
			return null;
		}

		const seqStr = parts[1];
		if (!POSITIVE_INT_RE.test(seqStr)) {
			return null;
		}
		const seq = Number(seqStr);
		if (!Number.isSafeInteger(seq) || String(seq) !== seqStr || seq <= lastRecvSeq) {
			return null;
		}

		const iv = base64ToBytes(parts[2]);
		const ct = base64ToBytes(parts[3]);
		if (!iv || iv.length !== AES_GCM_IV_BYTES || !ct || ct.length < AES_GCM_TAG_BYTES) {
			return null;
		}

		const ivView = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
		if (ivView.getBigUint64(4, false) !== BigInt(seq)) {
			return null;
		}

		const aad = buildPeerMessageAad(expectedSenderId, expectedRecipientId, seq);
		const plaintext = gcm(key, iv, aad).decrypt(ct);
		const jsonText = textDecoder.decode(plaintext);
		const payload = JSON.parse(jsonText);

		return { payload, seq };
	} catch {
		return null;
	}
}

export function encodePqInit(x25519Public, mlkemPublic) {
	assertBytes(x25519Public, X25519_PUBLIC_KEY_BYTES, 'x25519Public');
	assertBytes(mlkemPublic, MLKEM768_PUBLIC_KEY_BYTES, 'mlkemPublic');
	return JSON.stringify({
		v: PQ_PROTOCOL_VERSION,
		t: 'pq-init',
		x: bytesToBase64(x25519Public),
		m: bytesToBase64(mlkemPublic)
	});
}

export function encodePqResp(x25519Public, mlkemCipherText) {
	assertBytes(x25519Public, X25519_PUBLIC_KEY_BYTES, 'x25519Public');
	assertBytes(mlkemCipherText, MLKEM768_CIPHERTEXT_BYTES, 'mlkemCipherText');
	return JSON.stringify({
		v: PQ_PROTOCOL_VERSION,
		t: 'pq-resp',
		x: bytesToBase64(x25519Public),
		ct: bytesToBase64(mlkemCipherText)
	});
}

export function parsePqHandshake(raw) {
	if (typeof raw !== 'string' || raw.length === 0 || raw.charCodeAt(0) !== 123) {
		return null;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return null;
	}
	if (parsed.v !== PQ_PROTOCOL_VERSION) {
		return null;
	}

	if (parsed.t === 'pq-init') {
		const x25519Public = base64ToBytes(parsed.x);
		const mlkemPublic = base64ToBytes(parsed.m);
		if (
			!x25519Public ||
			x25519Public.length !== X25519_PUBLIC_KEY_BYTES ||
			!mlkemPublic ||
			mlkemPublic.length !== MLKEM768_PUBLIC_KEY_BYTES
		) {
			return null;
		}
		return {
			version: PQ_PROTOCOL_VERSION,
			type: 'pq-init',
			x25519Public,
			mlkemPublic
		};
	}

	if (parsed.t === 'pq-resp') {
		const x25519Public = base64ToBytes(parsed.x);
		const mlkemCipherText = base64ToBytes(parsed.ct);
		if (
			!x25519Public ||
			x25519Public.length !== X25519_PUBLIC_KEY_BYTES ||
			!mlkemCipherText ||
			mlkemCipherText.length !== MLKEM768_CIPHERTEXT_BYTES
		) {
			return null;
		}
		return {
			version: PQ_PROTOCOL_VERSION,
			type: 'pq-resp',
			x25519Public,
			mlkemCipherText
		};
	}

	return null;
}
