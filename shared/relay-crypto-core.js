// Post-Quantum Relay Signaling Layer v3 cryptographic core (Single Source of Truth)
// Shared by client/js/NodeCrypt.js, worker/index.js, and server/server.js
// ML-DSA-65 (FIPS 204) + X25519 (RFC 7748) + ML-KEM-768 (FIPS 203) + HKDF-SHA256 + AES-256-GCM (NIST SP 800-38D)


export const RELAY_PROTOCOL_VERSION = 3;
export const RELAY_SIG_ALG = 'ML-DSA-65';

export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SECRET_KEY_BYTES = 4032;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const MLKEM768_SEED_BYTES = 64;
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_SECRET_KEY_BYTES = 2400;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;
export const MLKEM768_SHARED_SECRET_BYTES = 32;
export const X25519_PUBLIC_KEY_BYTES = 32;
export const X25519_SECRET_KEY_BYTES = 32;
export const X25519_SHARED_SECRET_BYTES = 32;
export const RELAY_AES_KEY_BYTES = 32;
export const RELAY_AES_GCM_IV_BYTES = 12;
export const RELAY_AES_GCM_TAG_BYTES = 16;

const DOMAIN_SERVER_SIG = 'NodeCrypt-Relay-PQ-v3-sig';
const DOMAIN_TRANSCRIPT = 'NodeCrypt-Relay-PQ-v3';
const DOMAIN_AAD = 'nc-relay-v3';
const DOMAIN_SHARD_PREFIX = 'nc-shard-v2:';
const INFO_C2S = 'nc-relay-v3-c2s';
const INFO_S2C = 'nc-relay-v3-s2c';

const BASE64_CHUNK_SIZE = 0x8000;
const STRICT_BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const MAX_CLIENT_ID_LENGTH = 128;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(value) {
	return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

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

function isValidDirection(dir) {
	return dir === 'c2s' || dir === 's2c';
}

export function createRelayCrypto({ ml_dsa65, ml_kem768, x25519, gcm, hkdf, sha256 }) {
	function zeroBytes(...arrays) {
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

	function bytesEqual(a, b) {
		if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) {
			return false;
		}
		const viewA = new DataView(a.buffer, a.byteOffset, a.byteLength);
		const viewB = new DataView(b.buffer, b.byteOffset, b.byteLength);
		let diff = 0;
		for (let i = 0; i < a.length; i++) {
			diff |= viewA.getUint8(i) ^ viewB.getUint8(i);
		}
		return diff === 0;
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

	function bytesToBase64(bytes) {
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

	function base64ToBytes(str) {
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

	function sha256Hex(str) {
		let inputBytes;
		if (typeof str === 'string') {
			inputBytes = textEncoder.encode(str);
		} else if (str instanceof Uint8Array) {
			inputBytes = str;
		} else {
			throw new TypeError('sha256Hex expects a string or Uint8Array');
		}
		const digest = sha256(inputBytes);
		const hex = [];
		for (const byte of digest) {
			hex.push(byte.toString(16).padStart(2, '0'));
		}
		return hex.join('');
	}

	function computeRoomShardKey(channelHash) {
		assertNonEmptyString(channelHash, 'channelHash');
		return sha256Hex(DOMAIN_SHARD_PREFIX + channelHash).slice(0, 32);
	}

	function generateServerIdentity() {
		const { publicKey, secretKey } = ml_dsa65.keygen();
		assertBytes(publicKey, MLDSA65_PUBLIC_KEY_BYTES, 'publicKey');
		assertBytes(secretKey, MLDSA65_SECRET_KEY_BYTES, 'secretKey');
		return {
			publicKey,
			secretKey,
			publicKeyB64: bytesToBase64(publicKey),
			secretKeyB64: bytesToBase64(secretKey)
		};
	}

	function importServerIdentity({ publicKeyB64, secretKeyB64 } = {}) {
		const publicKey = base64ToBytes(publicKeyB64);
		const secretKey = base64ToBytes(secretKeyB64);
		assertBytes(publicKey, MLDSA65_PUBLIC_KEY_BYTES, 'publicKey');
		assertBytes(secretKey, MLDSA65_SECRET_KEY_BYTES, 'secretKey');
		return {
			publicKey,
			secretKey,
			publicKeyB64,
			secretKeyB64
		};
	}

	function buildServerSigMessage(clientId, x25519Public, mlkemPublic) {
		return concatBytes(
			textEncoder.encode(DOMAIN_SERVER_SIG),
			lenPrefixed(clientId),
			x25519Public,
			mlkemPublic
		);
	}

	function computeX25519Shared(secretKey, publicKey) {
		const shared = x25519.getSharedSecret(secretKey, publicKey);
		if (
			!(shared instanceof Uint8Array) ||
			shared.length !== X25519_SHARED_SECRET_BYTES ||
			isAllZero(shared)
		) {
			throw new Error('Rejected all-zero or invalid X25519 shared secret');
		}
		return shared;
	}

	function deriveRelaySessionKeys({
		clientId,
		serverX25519Pub,
		clientX25519Pub,
		serverMlkemPub,
		mlkemCipherText,
		x25519Shared,
		mlkemShared
	}) {
		const ikm = concatBytes(x25519Shared, mlkemShared);
		try {
			const transcript = sha256(
				concatBytes(
					textEncoder.encode(DOMAIN_TRANSCRIPT),
					lenPrefixed(clientId),
					serverX25519Pub,
					clientX25519Pub,
					serverMlkemPub,
					mlkemCipherText
				)
			);
			const c2sKey = hkdf(
				sha256,
				ikm,
				transcript,
				textEncoder.encode(INFO_C2S),
				RELAY_AES_KEY_BYTES
			);
			const s2cKey = hkdf(
				sha256,
				ikm,
				transcript,
				textEncoder.encode(INFO_S2C),
				RELAY_AES_KEY_BYTES
			);
			return { c2sKey, s2cKey };
		} finally {
			zeroBytes(ikm, x25519Shared, mlkemShared);
		}
	}

	function createServerHello({ clientId, identity }) {
		assertNonEmptyString(clientId, 'clientId');
		if (!isPlainObject(identity)) {
			throw new TypeError('identity must be an object');
		}
		assertBytes(identity.publicKey, MLDSA65_PUBLIC_KEY_BYTES, 'identity.publicKey');
		assertBytes(identity.secretKey, MLDSA65_SECRET_KEY_BYTES, 'identity.secretKey');

		const xKeys = x25519.keygen();
		const mlkemSeed = new Uint8Array(MLKEM768_SEED_BYTES);
		crypto.getRandomValues(mlkemSeed);

		try {
			const mKeys = ml_kem768.keygen(mlkemSeed);
			assertBytes(xKeys.publicKey, X25519_PUBLIC_KEY_BYTES, 'x25519Public');
			assertBytes(xKeys.secretKey, X25519_SECRET_KEY_BYTES, 'x25519Secret');
			assertBytes(mKeys.publicKey, MLKEM768_PUBLIC_KEY_BYTES, 'mlkemPublic');
			assertBytes(mKeys.secretKey, MLKEM768_SECRET_KEY_BYTES, 'mlkemSecret');

			const signedBytes = buildServerSigMessage(clientId, xKeys.publicKey, mKeys.publicKey);
			const signature = ml_dsa65.sign(signedBytes, identity.secretKey);
			assertBytes(signature, MLDSA65_SIGNATURE_BYTES, 'signature');

			const x25519SecretB64 = bytesToBase64(xKeys.secretKey);
			const mlkemSeedB64 = bytesToBase64(mlkemSeed);
			const x25519PublicB64 = bytesToBase64(xKeys.publicKey);
			const mlkemPublicB64 = bytesToBase64(mKeys.publicKey);
			const sigPub = typeof identity.publicKeyB64 === 'string' && identity.publicKeyB64.length > 0
				? identity.publicKeyB64
				: bytesToBase64(identity.publicKey);

			const wire = JSON.stringify({
				type: 'server-hello',
				v: RELAY_PROTOCOL_VERSION,
				clientId,
				sigAlg: RELAY_SIG_ALG,
				sigPub,
				x: x25519PublicB64,
				m: mlkemPublicB64,
				sig: bytesToBase64(signature)
			});

			return {
				wire,
				pending: {
					x25519SecretB64,
					mlkemSeedB64,
					x25519PublicB64,
					mlkemPublicB64
				},
				ephemeralMlkemSecret: mKeys.secretKey
			};
		} finally {
			zeroBytes(xKeys.secretKey, mlkemSeed);
		}
	}

	function processServerHello(serverHelloObj) {
		let clientXSecret = null;
		let x25519Shared = null;
		let mlkemShared = null;

		try {
			if (!isPlainObject(serverHelloObj)) {
				return null;
			}
			if (
				serverHelloObj.type !== 'server-hello' ||
				serverHelloObj.v !== RELAY_PROTOCOL_VERSION ||
				serverHelloObj.sigAlg !== RELAY_SIG_ALG
			) {
				return null;
			}
			const { clientId } = serverHelloObj;
			if (typeof clientId !== 'string' || clientId.length === 0 || clientId.length > MAX_CLIENT_ID_LENGTH) {
				return null;
			}

			const sigPub = base64ToBytes(serverHelloObj.sigPub);
			const serverX25519Pub = base64ToBytes(serverHelloObj.x);
			const serverMlkemPub = base64ToBytes(serverHelloObj.m);
			const sig = base64ToBytes(serverHelloObj.sig);
			if (
				!sigPub || sigPub.length !== MLDSA65_PUBLIC_KEY_BYTES ||
				!serverX25519Pub || serverX25519Pub.length !== X25519_PUBLIC_KEY_BYTES ||
				!serverMlkemPub || serverMlkemPub.length !== MLKEM768_PUBLIC_KEY_BYTES ||
				!sig || sig.length !== MLDSA65_SIGNATURE_BYTES
			) {
				return null;
			}

			const signedBytes = buildServerSigMessage(clientId, serverX25519Pub, serverMlkemPub);
			if (ml_dsa65.verify(sig, signedBytes, sigPub) !== true) {
				return null;
			}

			const clientX = x25519.keygen();
			clientXSecret = clientX.secretKey;
			x25519Shared = computeX25519Shared(clientXSecret, serverX25519Pub);

			const encap = ml_kem768.encapsulate(serverMlkemPub);
			const mlkemCipherText = encap.cipherText;
			mlkemShared = encap.sharedSecret;
			assertBytes(mlkemCipherText, MLKEM768_CIPHERTEXT_BYTES, 'mlkemCipherText');
			assertBytes(mlkemShared, MLKEM768_SHARED_SECRET_BYTES, 'mlkemShared');

			const { c2sKey, s2cKey } = deriveRelaySessionKeys({
				clientId,
				serverX25519Pub,
				clientX25519Pub: clientX.publicKey,
				serverMlkemPub,
				mlkemCipherText,
				x25519Shared,
				mlkemShared
			});

			const clientHelloWire = JSON.stringify({
				type: 'client-hello',
				v: RELAY_PROTOCOL_VERSION,
				x: bytesToBase64(clientX.publicKey),
				c: bytesToBase64(mlkemCipherText)
			});

			return {
				clientId,
				sigPub: serverHelloObj.sigPub,
				c2sKey,
				s2cKey,
				clientHelloWire
			};
		} catch {
			return null;
		} finally {
			zeroBytes(clientXSecret, x25519Shared, mlkemShared);
		}
	}

	function completeServerHandshake({
		clientId,
		pending,
		clientHelloObj,
		ephemeralMlkemSecret = null
	} = {}) {
		let serverX25519Secret = null;
		let mlkemSeed = null;
		let reconstructedMlkemSecret = null;
		let x25519Shared = null;
		let mlkemShared = null;

		try {
			if (
				typeof clientId !== 'string' ||
				clientId.length === 0 ||
				clientId.length > MAX_CLIENT_ID_LENGTH ||
				!isPlainObject(pending) ||
				!isPlainObject(clientHelloObj)
			) {
				return null;
			}
			if (
				clientHelloObj.type !== 'client-hello' ||
				clientHelloObj.v !== RELAY_PROTOCOL_VERSION
			) {
				return null;
			}

			const clientX25519Pub = base64ToBytes(clientHelloObj.x);
			const mlkemCipherText = base64ToBytes(clientHelloObj.c);
			serverX25519Secret = base64ToBytes(pending.x25519SecretB64);
			if (
				!clientX25519Pub || clientX25519Pub.length !== X25519_PUBLIC_KEY_BYTES ||
				!mlkemCipherText || mlkemCipherText.length !== MLKEM768_CIPHERTEXT_BYTES ||
				!serverX25519Secret || serverX25519Secret.length !== X25519_SECRET_KEY_BYTES
			) {
				return null;
			}

			let serverX25519Pub;
			if (pending.x25519PublicB64 !== undefined) {
				serverX25519Pub = base64ToBytes(pending.x25519PublicB64);
				if (!serverX25519Pub || serverX25519Pub.length !== X25519_PUBLIC_KEY_BYTES) {
					return null;
				}
			} else {
				serverX25519Pub = x25519.getPublicKey(serverX25519Secret);
			}

			let mlkemSecret;
			let serverMlkemPub;
			const hasInMemorySecret =
				ephemeralMlkemSecret instanceof Uint8Array &&
				ephemeralMlkemSecret.length === MLKEM768_SECRET_KEY_BYTES;
			const providedMlkemPub =
				pending.mlkemPublicB64 !== undefined ? base64ToBytes(pending.mlkemPublicB64) : null;
			if (
				pending.mlkemPublicB64 !== undefined &&
				(!providedMlkemPub || providedMlkemPub.length !== MLKEM768_PUBLIC_KEY_BYTES)
			) {
				return null;
			}

			if (hasInMemorySecret && providedMlkemPub) {
				mlkemSecret = ephemeralMlkemSecret;
				serverMlkemPub = providedMlkemPub;
			} else {
				mlkemSeed = base64ToBytes(pending.mlkemSeedB64);
				if (!mlkemSeed || mlkemSeed.length !== MLKEM768_SEED_BYTES) {
					return null;
				}
				const regenerated = ml_kem768.keygen(mlkemSeed);
				reconstructedMlkemSecret = regenerated.secretKey;
				mlkemSecret = reconstructedMlkemSecret;
				serverMlkemPub = regenerated.publicKey;
				if (providedMlkemPub && !bytesEqual(providedMlkemPub, serverMlkemPub)) {
					return null;
				}
			}

			x25519Shared = computeX25519Shared(serverX25519Secret, clientX25519Pub);
			mlkemShared = ml_kem768.decapsulate(mlkemCipherText, mlkemSecret);
			assertBytes(mlkemShared, MLKEM768_SHARED_SECRET_BYTES, 'mlkemShared');

			return deriveRelaySessionKeys({
				clientId,
				serverX25519Pub,
				clientX25519Pub,
				serverMlkemPub,
				mlkemCipherText,
				x25519Shared,
				mlkemShared
			});
		} catch {
			return null;
		} finally {
			zeroBytes(
				serverX25519Secret,
				mlkemSeed,
				reconstructedMlkemSecret,
				ephemeralMlkemSecret,
				x25519Shared,
				mlkemShared
			);
		}
	}

	function buildRelayAad(dir, clientId, seq) {
		const seqBytes = new Uint8Array(8);
		new DataView(seqBytes.buffer).setBigUint64(0, BigInt(seq), false);
		return concatBytes(
			textEncoder.encode(DOMAIN_AAD),
			lenPrefixed(dir),
			lenPrefixed(clientId),
			seqBytes
		);
	}

	function encryptRelayMessage(obj, { key, seq, clientId, dir }) {
		assertBytes(key, RELAY_AES_KEY_BYTES, 'key');
		if (!Number.isSafeInteger(seq) || seq < 1 || seq > Number.MAX_SAFE_INTEGER) {
			throw new RangeError('seq must be a positive safe integer');
		}
		assertNonEmptyString(clientId, 'clientId');
		if (!isValidDirection(dir)) {
			throw new TypeError("dir must be 'c2s' or 's2c'");
		}

		const iv = new Uint8Array(RELAY_AES_GCM_IV_BYTES);
		crypto.getRandomValues(iv.subarray(0, 4));
		new DataView(iv.buffer, iv.byteOffset, iv.byteLength).setBigUint64(4, BigInt(seq), false);

		const aad = buildRelayAad(dir, clientId, seq);
		const plaintext = textEncoder.encode(JSON.stringify(obj));
		const ciphertextWithTag = gcm(key, iv, aad).encrypt(plaintext);

		return `r3|${seq}|${bytesToBase64(iv)}|${bytesToBase64(ciphertextWithTag)}`;
	}

	function decryptRelayMessage(wire, { key, lastRecvSeq = 0, clientId, dir } = {}) {
		try {
			if (typeof wire !== 'string') {
				return null;
			}
			if (!(key instanceof Uint8Array) || key.length !== RELAY_AES_KEY_BYTES) {
				return null;
			}
			if (typeof clientId !== 'string' || clientId.length === 0) {
				return null;
			}
			if (!isValidDirection(dir)) {
				return null;
			}
			if (!Number.isSafeInteger(lastRecvSeq) || lastRecvSeq < 0) {
				return null;
			}

			const parts = wire.split('|');
			if (parts.length !== 4 || parts[0] !== 'r3') {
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
			if (
				!iv ||
				iv.length !== RELAY_AES_GCM_IV_BYTES ||
				!ct ||
				ct.length < RELAY_AES_GCM_TAG_BYTES
			) {
				return null;
			}

			const ivView = new DataView(iv.buffer, iv.byteOffset, iv.byteLength);
			if (ivView.getBigUint64(4, false) !== BigInt(seq)) {
				return null;
			}

			const aad = buildRelayAad(dir, clientId, seq);
			const plaintext = gcm(key, iv, aad).decrypt(ct);
			const jsonText = textDecoder.decode(plaintext);
			const payload = JSON.parse(jsonText);

			return { payload, seq };
		} catch {
			return null;
		}
	}


	return {
		RELAY_PROTOCOL_VERSION,
		RELAY_SIG_ALG,
		MLDSA65_PUBLIC_KEY_BYTES,
		MLDSA65_SECRET_KEY_BYTES,
		MLDSA65_SIGNATURE_BYTES,
		MLKEM768_SEED_BYTES,
		MLKEM768_PUBLIC_KEY_BYTES,
		MLKEM768_SECRET_KEY_BYTES,
		MLKEM768_CIPHERTEXT_BYTES,
		MLKEM768_SHARED_SECRET_BYTES,
		X25519_PUBLIC_KEY_BYTES,
		X25519_SECRET_KEY_BYTES,
		X25519_SHARED_SECRET_BYTES,
		RELAY_AES_KEY_BYTES,
		RELAY_AES_GCM_IV_BYTES,
		RELAY_AES_GCM_TAG_BYTES,
		zeroBytes,
		bytesToBase64,
		base64ToBytes,
		sha256Hex,
		computeRoomShardKey,
		generateServerIdentity,
		importServerIdentity,
		createServerHello,
		processServerHello,
		completeServerHandshake,
		encryptRelayMessage,
		decryptRelayMessage
	};
}
