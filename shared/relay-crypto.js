// Post-Quantum Relay Signaling Layer v3 cryptographic core (Single Source of Truth)
// Shared by client/js/NodeCrypt.js, worker/index.js, and server/server.js
// ML-DSA-65 (FIPS 204) + X25519 (RFC 7748) + ML-KEM-768 (FIPS 203) + HKDF-SHA256 + AES-256-GCM (NIST SP 800-38D)

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import {
	createRelayCrypto,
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
	RELAY_AES_GCM_TAG_BYTES
} from './relay-crypto-core.js';

const relayCrypto = createRelayCrypto({ ml_dsa65, ml_kem768, x25519, gcm, hkdf, sha256 });

export {
	createRelayCrypto,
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
	RELAY_AES_GCM_TAG_BYTES
};

export const {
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
} = relayCrypto;
