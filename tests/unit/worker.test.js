import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import worker, { ChatRoom, isAllowedWebSocketOrigin } from '../../worker/index.js';
import { MAX_WS_MESSAGE_BYTES, decryptMessage, encryptMessage, isArray, isObject, isString, logEvent } from '../../worker/utils.js';

function createMockSocket() {
	const listeners = new Map();
	return {
		readyState: 1,
		sent: [],
		closed: false,
		accepted: false,
		accept() {
			this.accepted = true;
		},
		send(payload) {
			this.sent.push(payload);
		},
		close() {
			this.closed = true;
			const closeHandlers = listeners.get('close') || [];
			for (const fn of closeHandlers) {
				fn({ code: 1000 });
			}
		},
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
		store,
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

describe('worker/utils.js', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('suppresses debug logs by default and allows non-debug logs', () => {
		const spy = vi.spyOn(console, 'log').mockImplementation(() => {});

		logEvent('message-decrypted', { secret: 'channel-alpha' }, 'debug');
		expect(spy).not.toHaveBeenCalled();

		logEvent('worker-error', 'boom', 'error');
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it('round-trips AES-256-CBC encrypted messages and validates helper predicates', () => {
		const key = crypto.randomBytes(32);
		const payload = { a: 'j', p: 'room-hash-123' };
		const wire = encryptMessage(payload, key);

		expect(isString(wire)).toBe(true);
		expect(isString('')).toBe(false);
		expect(isObject(payload)).toBe(true);
		expect(isArray([1, 2])).toBe(true);
		expect(decryptMessage(wire, key)).toEqual(payload);
	});
});

function makeWorkerRequest(url, headers = {}) {
	const normalized = new Map(
		Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
	);
	return {
		url,
		method: 'GET',
		headers: {
			get(name) {
				return normalized.get(String(name).toLowerCase()) ?? null;
			}
		}
	};
}

describe('ChatRoom & Worker WebSocket security', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('serializes cold-start RSA keypair generation inside state.blockConcurrencyWhile', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});

		expect(state.blockConcurrencyWhile).toHaveBeenCalledTimes(1);
		await Promise.all(state.barriers);

		expect(state.storage.put).toHaveBeenCalledTimes(1);
		expect(room.keyPair).toBeTruthy();
		expect(typeof room.keyPair.rsaPublic).toBe('string');
	});

	it('validates Origin header on WebSocket upgrades', async () => {
		const stubFetch = vi.fn(async () => new Response('upgraded', { status: 200 }));
		const env = {
			CHAT_ROOM: {
				idFromName: () => 'id-1',
				get: () => ({ fetch: stubFetch })
			},
			ASSETS: {
				fetch: async () => new Response('ok')
			}
		};

		const crossOriginReq = makeWorkerRequest('https://privacy.curvlabs.xyz/', {
			Upgrade: 'websocket',
			Origin: 'https://evil.example'
		});
		const blockedRes = await worker.fetch(crossOriginReq, env, {});
		expect(blockedRes.status).toBe(403);
		expect(stubFetch).not.toHaveBeenCalled();

		const httpDowngradeReq = makeWorkerRequest('https://privacy.curvlabs.xyz/', {
			Upgrade: 'websocket',
			Origin: 'http://privacy.curvlabs.xyz'
		});
		expect(isAllowedWebSocketOrigin(httpDowngradeReq)).toBe(false);

		const sameOriginReq = makeWorkerRequest('https://privacy.curvlabs.xyz/', {
			Upgrade: 'websocket',
			Origin: 'https://privacy.curvlabs.xyz'
		});
		const okRes = await worker.fetch(sameOriginReq, env, {});
		expect(okRes.status).toBe(200);
		expect(stubFetch).toHaveBeenCalledTimes(1);

		const localDevReq = makeWorkerRequest('http://localhost:8787/', {
			Upgrade: 'websocket',
			Origin: 'http://localhost:5173'
		});
		expect(isAllowedWebSocketOrigin(localDevReq)).toBe(true);
	});

	it('guards malformed hex handshakes, drops frames > 512 KB, and never logs decrypted payloads', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);
		logSpy.mockClear();

		// Invalid non-hex handshake should close cleanly without TypeError
		const badSocket = createMockSocket();
		await room.handleSession(badSocket);
		await expect(badSocket.emitMessage('not-hex!')).resolves.toBeUndefined();
		expect(badSocket.closed).toBe(true);

		// Oversized message (> 512 KB) should be dropped before decryption
		const peerSocket = createMockSocket();
		await room.handleSession(peerSocket);
		const [clientId] = Object.keys(room.clients);
		const sharedKey = crypto.randomBytes(32);
		room.clients[clientId].shared = sharedKey;

		const spyProcess = vi.spyOn(room, 'processEncryptedMessage');
		await peerSocket.emitMessage('A'.repeat(MAX_WS_MESSAGE_BYTES + 10));
		expect(spyProcess).not.toHaveBeenCalled();

		// Valid encrypted join message should succeed without logging secret channel name
		const joinWire = encryptMessage({ a: 'j', p: 'top-secret-room-name' }, sharedKey);
		await peerSocket.emitMessage(joinWire);
		expect(room.clients[clientId].channel).toBe('top-secret-room-name');
		expect(JSON.stringify(logSpy.mock.calls)).not.toContain('top-secret-room-name');
	});

	it('injects strict security headers and CSP onto ASSETS responses', async () => {
		const env = {
			CHAT_ROOM: {
				idFromName: () => 'id-1',
				get: () => ({ fetch: async () => new Response('ok') })
			},
			ASSETS: {
				fetch: async () =>
					new Response('<!DOCTYPE html><html><body>NodeCrypt</body></html>', {
						status: 200,
						headers: { 'Content-Type': 'text/html; charset=utf-8' }
					})
			}
		};

		const res = await worker.fetch(makeWorkerRequest('https://privacy.curvlabs.xyz/'), env, {});
		expect(res.status).toBe(200);
		expect(res.headers.get('x-frame-options')).toBe('DENY');
		expect(res.headers.get('x-content-type-options')).toBe('nosniff');
		expect(res.headers.get('referrer-policy')).toBe('no-referrer');
		expect(res.headers.get('strict-transport-security')).toContain('max-age=31536000');
		expect(res.headers.get('permissions-policy')).toContain('camera=()');
		const csp = res.headers.get('content-security-policy') || '';
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
		expect(csp).not.toContain("script-src 'self' blob:");
		expect(csp).toContain("worker-src 'self' blob:");
	});
});
