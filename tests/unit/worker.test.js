import crypto from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as workerMod from '../../worker/index.js';
import worker, { ChatRoom, isAllowedWebSocketOrigin } from '../../worker/index.js';
import { MAX_WS_MESSAGE_BYTES, decryptMessage, encryptMessage, isArray, isObject, isString, logEvent } from '../../worker/utils.js';

function createMockSocket({ emitCloseOnClose = true, throwOnClose = false } = {}) {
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
			if (throwOnClose) {
				throw new Error('socket already closed');
			}
			if (emitCloseOnClose) {
				this.emitClose({ code: 1000 });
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
		},
		emitClose(event = { code: 1000 }) {
			const handlers = listeners.get('close') || [];
			for (const fn of handlers) {
				fn(event);
			}
		},
		emitError(event = { message: 'socket error' }) {
			const handlers = listeners.get('error') || [];
			for (const fn of handlers) {
				fn(event);
			}
		}
	};
}

async function connectAndJoinChannel(room, channel, socketOptions = {}) {
	const socket = createMockSocket(socketOptions);
	const existingIds = new Set(Object.keys(room.clients));
	await room.handleSession(socket);
	const clientId = Object.keys(room.clients).find((id) => !existingIds.has(id));
	const sharedKey = crypto.randomBytes(32);
	room.clients[clientId].shared = sharedKey;
	await socket.emitMessage(encryptMessage({ a: 'j', p: channel }, sharedKey));
	return { socket, clientId, sharedKey };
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

	it('cleanupOldConnections removes stale clients from channels, notifies remaining peers, and ignores later close events', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-cleanup-test';
		const alice = await connectAndJoinChannel(room, channel);
		const bob = await connectAndJoinChannel(room, channel);
		// Simulate workerd where server-side socket.close() does not synchronously fire close
		const stale = await connectAndJoinChannel(room, channel, { emitCloseOnClose: false });

		expect(room.channels[channel]).toEqual([alice.clientId, bob.clientId, stale.clientId]);

		// Mark stale client older than seenTimeout
		room.clients[stale.clientId].seen = Date.now() - room.config.seenTimeout - 5000;
		const aliceSentBefore = alice.socket.sent.length;
		const bobSentBefore = bob.socket.sent.length;

		const removed = await room.cleanupOldConnections();
		expect(removed).toBe(1);
		expect(stale.socket.closed).toBe(true);
		expect(room.clients[stale.clientId]).toBeUndefined();
		expect(room.channels[channel]).toEqual([alice.clientId, bob.clientId]);

		// Remaining peers must receive updated member list (a: 'l') excluding stale client, with selfId s
		expect(alice.socket.sent.length).toBe(aliceSentBefore + 1);
		expect(bob.socket.sent.length).toBe(bobSentBefore + 1);
		expect(decryptMessage(alice.socket.sent.at(-1), alice.sharedKey)).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [bob.clientId]
		});
		expect(decryptMessage(bob.socket.sent.at(-1), bob.sharedKey)).toEqual({
			a: 'l',
			s: bob.clientId,
			p: [alice.clientId]
		});

		// Subsequent delayed close event on the already-swept socket must not throw or re-broadcast
		const aliceSentAfterSweep = alice.socket.sent.length;
		expect(() => stale.socket.emitClose({ code: 1006 })).not.toThrow();
		expect(alice.socket.sent.length).toBe(aliceSentAfterSweep);
		expect(room.channels[channel]).toEqual([alice.clientId, bob.clientId]);
	});

	it('cleans up client, closes socket safely, and updates remaining peers on WebSocket error event', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-error-test';
		const alice = await connectAndJoinChannel(room, channel);
		const broken = await connectAndJoinChannel(room, channel, {
			emitCloseOnClose: false,
			throwOnClose: true
		});

		const aliceSentBefore = alice.socket.sent.length;
		expect(() => broken.socket.emitError(new Error('connection reset'))).not.toThrow();

		expect(broken.socket.closed).toBe(true);
		expect(room.clients[broken.clientId]).toBeUndefined();
		expect(room.channels[channel]).toEqual([alice.clientId]);
		expect(alice.socket.sent.length).toBe(aliceSentBefore + 1);
		expect(decryptMessage(alice.socket.sent.at(-1), alice.sharedKey)).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});

		// Subsequent close on errored socket must be a safe no-op
		expect(() => broken.socket.emitClose({ code: 1006 })).not.toThrow();

		// When the final peer errors out, the empty channel is deleted
		expect(() => alice.socket.emitError(new Error('peer dropped'))).not.toThrow();
		expect(room.clients[alice.clientId]).toBeUndefined();
		expect(room.channels[channel]).toBeUndefined();
	});

	it('guards indexOf !== -1 in removeClient and safely handles pendingKeyRotation without unhandled rejections', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-guard-test';
		const alice = await connectAndJoinChannel(room, channel);
		const ghost = await connectAndJoinChannel(room, channel, { emitCloseOnClose: false });

		// Simulate desynced channel membership where ghost is missing from channel array
		room.channels[channel] = [alice.clientId];
		room.removeClient(ghost.clientId, { closeSocket: true });
		// Innocent peer alice must NOT be spliced out by splice(-1, 1)
		expect(room.channels[channel]).toEqual([alice.clientId]);

		// Pending key rotation executes safely when last client disconnects
		const initialPublicKey = room.keyPair.rsaPublic;
		await state.storage.put('pendingKeyRotation', true);
		alice.socket.emitClose({ code: 1000 });
		if (room.keyRotationPromise) {
			await room.keyRotationPromise;
		}
		expect(await state.storage.get('pendingKeyRotation')).toBeUndefined();
		expect(room.keyPair.rsaPublic).not.toBe(initialPublicKey);

		// Storage failure during pendingKeyRotation must be caught cleanly (no unhandled rejection)
		const solo = await connectAndJoinChannel(room, 'room-rotation-err');
		state.storage.get.mockRejectedValueOnce(new Error('transient storage outage'));
		solo.socket.emitClose({ code: 1000 });
		if (room.keyRotationPromise) {
			await expect(room.keyRotationPromise).resolves.toBeUndefined();
		}
		expect(room.keyRotationPromise).toBeNull();
	});

	it('enforces workerd entrypoint export safety (only functions/classes as named exports and default.fetch)', () => {
		expect(workerMod.default).toBeTruthy();
		expect(typeof workerMod.default).toBe('object');
		expect(typeof workerMod.default.fetch).toBe('function');

		const namedExports = Object.entries(workerMod).filter(([key]) => key !== 'default');
		expect(namedExports.length).toBeGreaterThan(0);
		for (const [name, value] of namedExports) {
			expect(
				typeof value,
				`named export "${name}" must be a function/class for workerd compatibility`
			).toBe('function');
		}
		expect(workerMod.ChatRoom).toBe(ChatRoom);
		expect('MAX_WS_MESSAGE_BYTES' in workerMod).toBe(false);
	});

	it('includes clientId in server-key and selfId (s) in member list broadcasts on join and leave', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-self-id-metadata';
		const alice = await connectAndJoinChannel(room, channel);
		const aliceServerKey = JSON.parse(alice.socket.sent[0]);
		expect(aliceServerKey).toEqual({
			type: 'server-key',
			key: room.keyPair.rsaPublic,
			clientId: alice.clientId
		});

		const aliceInitialList = decryptMessage(alice.socket.sent.at(-1), alice.sharedKey);
		expect(aliceInitialList).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});

		const bob = await connectAndJoinChannel(room, channel);
		const bobServerKey = JSON.parse(bob.socket.sent[0]);
		expect(bobServerKey).toEqual({
			type: 'server-key',
			key: room.keyPair.rsaPublic,
			clientId: bob.clientId
		});
		expect(bob.clientId).not.toBe(alice.clientId);

		expect(decryptMessage(alice.socket.sent.at(-1), alice.sharedKey)).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [bob.clientId]
		});
		expect(decryptMessage(bob.socket.sent.at(-1), bob.sharedKey)).toEqual({
			a: 'l',
			s: bob.clientId,
			p: [alice.clientId]
		});

		// Removing Bob broadcasts updated member list still carrying Alice's selfId s
		room.removeClient(bob.clientId, { closeSocket: true });
		expect(decryptMessage(alice.socket.sent.at(-1), alice.sharedKey)).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});
	});

	it('attaches message listener synchronously before fetch returns 101 even when stale cleanup triggers RSA rotation', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const store = new Map();
		const barriers = [];
		const state = {
			barriers,
			blockConcurrencyWhile: vi.fn((fn) => {
				const p = Promise.resolve().then(fn);
				barriers.push(p);
				return p;
			}),
			waitUntil: vi.fn(),
			storage: {
				get: vi.fn(async (key) => {
					await new Promise((r) => setTimeout(r, 10));
					return store.get(key);
				}),
				put: vi.fn(async (key, val) => {
					store.set(key, val);
				}),
				delete: vi.fn(async (key) => {
					store.delete(key);
				})
			}
		};

		const origPair = globalThis.WebSocketPair;
		const origResponse = globalThis.Response;
		globalThis.WebSocketPair = function MockWebSocketPair() {
			const listeners = new Map();
			const serverSent = [];
			let accepted = false;
			const server = {
				readyState: 1,
				accept() {
					accepted = true;
				},
				send(data) {
					serverSent.push(data);
				},
				close() {},
				addEventListener(type, fn) {
					const arr = listeners.get(type) || [];
					arr.push(fn);
					listeners.set(type, arr);
				},
				async _deliver(data) {
					const arr = listeners.get('message') || [];
					for (const fn of arr) {
						await fn({ data });
					}
					return arr.length;
				}
			};
			this[0] = {
				sendToServer(data) {
					if (!accepted) throw new Error('WebSocket not accepted');
					return server._deliver(data);
				},
				serverSent
			};
			this[1] = server;
		};
		globalThis.Response = class MockUpgradeResponse {
			constructor(_body, init = {}) {
				this.status = init.status ?? 200;
				this.webSocket = init.webSocket;
			}
		};

		try {
			const room = new ChatRoom(state, {});
			await Promise.all(barriers);

			// Seed a stale client + pendingKeyRotation to force async rotation on next upgrade
			room.clients.stale_1 = {
				connection: { readyState: 1, send() {}, close() {} },
				seen: Date.now() - 70000,
				key: null,
				shared: null,
				channel: null
			};
			await state.storage.put('pendingKeyRotation', true);

			const res = await room.fetch(
				makeWorkerRequest('https://privacy.curvlabs.xyz/', {
					Upgrade: 'websocket',
					Origin: 'https://privacy.curvlabs.xyz'
				})
			);
			expect(res.status).toBe(101);
			// Server public key should already be queued and listener attached synchronously
			expect(res.webSocket.serverSent.length).toBeGreaterThanOrEqual(1);

			const clientKeys = await crypto.subtle.generateKey(
				{ name: 'ECDH', namedCurve: 'P-384' },
				false,
				['deriveBits']
			);
			const pubHex = Buffer.from(await crypto.subtle.exportKey('raw', clientKeys.publicKey)).toString('hex');
			const listenerCount = await res.webSocket.sendToServer(pubHex);
			expect(listenerCount).toBe(1);

			const activeClients = Object.values(room.clients);
			expect(activeClients).toHaveLength(1);
			expect(Boolean(activeClients[0].shared)).toBe(true);
		} finally {
			globalThis.WebSocketPair = origPair;
			globalThis.Response = origResponse;
		}
	});

	it('keeps server/server.js relay metadata aligned with PQ v2 clientId and s: member fields', async () => {
		const fs = await import('node:fs');
		const path = await import('node:path');
		const serverSrc = fs.readFileSync(path.resolve('server/server.js'), 'utf8');
		expect(serverSrc).toMatch(/type:\s*'server-key'[\s\S]{0,120}clientId/);
		const memberListMatches = serverSrc.match(/a:\s*'l'[\s\S]{0,200}s:\s*member/g) || [];
		expect(memberListMatches.length).toBeGreaterThanOrEqual(2);
	});
});
