// The URL fragment stays local. Only the routing hash and redemption ID
// of timed invitations are sent to the relay, after user confirmation.
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { sha256Hex } from '../../shared/relay-crypto.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const context = encoder.encode('VeilRoom/invite/v3');
const kinds = ['chat', 'voice', 'video'];
const version = 0x30;
const timed = 4;
const secretSize = 32;
const tagSize = 16;
const encode = (bytes) =>
	btoa(String.fromCharCode(...bytes))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replace(/=+$/, '');
function decode(str) {
	if (!/^[A-Za-z0-9_-]+$/.test(str)) throw Error('Invalid invitation');
	const bytes = Uint8Array.from(atob(str.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
		c.charCodeAt(0)
	);
	if (encode(bytes) !== str) throw Error('Invalid invitation');
	return bytes;
}

function validate(room, password, kind) {
	if (
		typeof room !== 'string' ||
		!room.trim() ||
		room.length > 32 ||
		typeof password !== 'string' ||
		password.length > 64 ||
		!kinds.includes(kind)
	)
		throw Error('Invalid invitation');
}

// v3: header (version, timed bit, destination), optional 32-byte routing
// hash and 16-byte ID, 32-byte random secret, then AEAD payload and tag.
// v2: channel.code.kind.secret.iv.ciphertext (retained for existing links).
function parse(fragment) {
	if (typeof fragment !== 'string' || fragment.length > 2800) throw Error('Invalid invitation');
	if (fragment.includes('.')) {
		const [channel, code, kind, raw, iv, cipher, ...extra] = fragment.split('.');
		if (
			extra.length ||
			!/^[a-f0-9]{64}$/.test(channel) ||
			!kinds.includes(kind) ||
			!(code === 'room' || /^[a-f0-9]{32}$/.test(code)) ||
			raw?.length !== 43 ||
			iv?.length !== 16 ||
			!cipher ||
			cipher.length > 2600
		)
			throw Error('Invalid invitation');
		return {
			channel,
			code,
			kind,
			secret: decode(raw),
			iv: decode(iv),
			ciphertext: decode(cipher),
			additionalData: encoder.encode([channel, code, kind].join('.')),
		};
	}
	const data = decode(fragment);
	const kind = kinds.at(data[0] & 3);
	const offset = data[0] & timed ? 49 : 1;
	const payload = offset + secretSize;
	// Two encrypted metadata bytes plus 1..288 bytes of UTF-8 room and password.
	if (
		(data[0] & 0xf8) !== version ||
		!kind ||
		data.length < payload + tagSize + 3 ||
		data.length > payload + tagSize + 2 + 3 * (32 + 64)
	)
		throw Error('Invalid invitation');
	return {
		channel: offset > 1 ? bytesToHex(data.subarray(1, 33)) : null,
		code: offset > 1 ? bytesToHex(data.subarray(33, 49)) : 'room',
		kind,
		secret: data.subarray(offset, payload),
		ciphertext: data.subarray(payload),
		additionalData: new Uint8Array([...context, ...data.subarray(0, offset)]),
	};
}

// For display only. Do not trust the destination until authentication succeeds.
export function inviteKind(fragment) {
	try {
		const { kind, secret } = parse(fragment);
		secret.fill(0);
		return kind;
	} catch {
		return null;
	}
}

async function params(secret, share, additionalData, legacyIV) {
	const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
	// A fresh random secret is generated for each single-use encryption. Split
	// disjoint HKDF output bytes into key and nonce so v3 need not transmit an IV.
	const derived = new Uint8Array(
		await crypto.subtle.deriveBits(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt: encoder.encode(share),
				info: legacyIV ? encoder.encode('NodeCrypt/invite/v2') : context,
			},
			material,
			legacyIV ? 256 : 352
		)
	);
	try {
		const key = await crypto.subtle.importKey('raw', derived.subarray(0, 32), 'AES-GCM', false, [
			'encrypt',
			'decrypt',
		]);
		const iv = legacyIV || derived.slice(32);
		return [{ name: 'AES-GCM', iv, additionalData, tagLength: 128 }, key];
	} finally {
		derived.fill(0);
	}
}

export async function sealInvite({ room, password, kind, muted, needsPassword }, grant) {
	validate(room, password, kind);
	if (grant && (!/^[a-f0-9]{32}$/.test(grant.i) || !/^[a-f0-9]{64}$/.test(grant.k)))
		throw Error('Invalid grant');
	const header = version | (grant ? timed : 0) | kinds.indexOf(kind);
	const prefix = grant
		? new Uint8Array([header, ...hexToBytes(sha256Hex(room)), ...hexToBytes(grant.i)])
		: new Uint8Array([header]);
	const secret = crypto.getRandomValues(new Uint8Array(secretSize));
	const name = encoder.encode(room);
	const flags = (muted ? 1 : 0) | (needsPassword === undefined ? 0 : needsPassword ? 2 : 4);
	const plaintext = new Uint8Array([name.length, flags, ...name, ...encoder.encode(password)]);
	try {
		const additionalData = new Uint8Array([...context, ...prefix]);
		const cipher = await crypto.subtle.encrypt(
			...(await params(secret, grant?.k || '', additionalData)),
			plaintext
		);
		return encode(new Uint8Array([...prefix, ...secret, ...new Uint8Array(cipher)]));
	} finally {
		secret.fill(0);
		plaintext.fill(0);
	}
}

function unpack(bytes) {
	const [length, flags] = bytes;
	if (!length || length > bytes.length - 2 || flags > 5) throw Error('Invalid invitation');
	const room = decoder.decode(bytes.subarray(2, 2 + length));
	const password = decoder.decode(bytes.subarray(2 + length));
	return [room, password, !!(flags & 1), flags & 6 ? !!(flags & 2) : undefined];
}

export async function openInvite(fragment, redeem) {
	const { channel, code, kind, secret, iv, ciphertext, additionalData } = parse(fragment);
	let plaintext;
	try {
		const share = code === 'room' ? '' : await redeem(channel, code);
		plaintext = new Uint8Array(
			await crypto.subtle.decrypt(...(await params(secret, share, additionalData, iv)), ciphertext)
		);
		const [room, password, muted, needsPassword] = iv
			? JSON.parse(decoder.decode(plaintext))
			: unpack(plaintext);
		validate(room, password, kind);
		if (channel && sha256Hex(room) !== channel) throw Error('Invalid invitation');
		return {
			room,
			password,
			kind,
			muted: muted === true,
			...(typeof needsPassword === 'boolean' ? { needsPassword } : {}),
		};
	} finally {
		secret.fill(0);
		plaintext?.fill(0);
	}
}
