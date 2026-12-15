import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as workerMod from '../../worker/index.js';
import worker, { ChatRoom, isAllowedWebSocketOrigin, resolveShardName } from '../../worker/index.js';
import {
	MAX_WS_MESSAGE_BYTES,
	generateClientId,
	isArray,
	isObject,
	isString,
	logEvent
} from '../../worker/utils.js';
import {
	RELAY_PROTOCOL_VERSION,
	RELAY_SIG_ALG,
	MLDSA65_PUBLIC_KEY_BYTES,
	MLDSA65_SECRET_KEY_BYTES,
	sha256Hex,
	computeRoomShardKey,
	processServerHello,
	encryptRelayMessage,
	decryptRelayMessage,
	base64ToBytes
} from '../../shared/relay-crypto.js';

function createMockSocket({ emitCloseOnClose = true, throwOnClose = false } = {}) {
	const listeners = new Map();
	let attachmentJson = null;
	const attachmentSizes = [];
	return {
		readyState: 1,
		sent: [],
		closed: false,
		accepted: false,
		attachmentSizes,
		accept() {
			this.accepted = true;
		},
		send(payload) {
			this.sent.push(payload);
		},
		close() {
			this.closed = true;
			this.readyState = 3;
			if (throwOnClose) {
				throw new Error('socket already closed');
			}
			if (emitCloseOnClose) {
				this.emitClose({ code: 1000 });
			}
		},
		serializeAttachment(value) {
			const json = JSON.stringify(value);
			const byteLen = Buffer.byteLength(json, 'utf8');
			if (byteLen > 2048) {
				throw new Error(`Attachment exceeds 2048-byte DO Hibernation limit (${byteLen} bytes)`);
			}
			attachmentSizes.push(byteLen);
			attachmentJson = json;
		},
		deserializeAttachment() {
			return attachmentJson === null ? null : JSON.parse(attachmentJson);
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

function createRelayPeerHelper(clientId, c2sKey, s2cKey) {
	let sendSeq = 0;
	let lastRecvSeq = 0;
	return {
		clientId,
		c2sKey,
		s2cKey,
		get sendSeq() {
			return sendSeq;
		},
		get lastRecvSeq() {
			return lastRecvSeq;
		},
		encrypt(obj) {
			sendSeq += 1;
			return encryptRelayMessage(obj, { key: c2sKey, seq: sendSeq, clientId, dir: 'c2s' });
		},
		decrypt(wire) {
			const res = decryptRelayMessage(wire, {
				key: s2cKey,
				lastRecvSeq,
				clientId,
				dir: 's2c'
			});
			if (res) {
				lastRecvSeq = res.seq;
				return res.payload;
			}
			return null;
		}
	};
}

async function connectAndHandshake(room, socketOptions = {}) {
	const socket = createMockSocket(socketOptions);
	room.handleSession(socket);
	const serverHello = JSON.parse(socket.sent[0]);
	const hs = processServerHello(serverHello);
	expect(hs).not.toBeNull();
	await socket.emitMessage(hs.clientHelloWire);
	const helper = createRelayPeerHelper(hs.clientId, hs.c2sKey, hs.s2cKey);
	return { socket, serverHello, ...helper, encrypt: helper.encrypt, decrypt: helper.decrypt };
}

async function connectAndJoinChannel(room, channel, socketOptions = {}) {
	const peer = await connectAndHandshake(room, socketOptions);
	await peer.socket.emitMessage(peer.encrypt({ a: 'j', p: channel }));
	return peer;
}

function createMockDoState({ hibernation = false } = {}) {
	const store = new Map();
	const barriers = [];
	const hibernatedSockets = [];
	const autoResponses = [];
	const state = {
		store,
		barriers,
		hibernatedSockets,
		autoResponses,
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
	if (hibernation) {
		state.setWebSocketAutoResponse = vi.fn((pair) => {
			autoResponses.push(pair);
		});
		state.acceptWebSocket = vi.fn((ws) => {
			ws.accepted = true;
			hibernatedSockets.push(ws);
		});
		state.getWebSockets = vi.fn(() => hibernatedSockets.filter((ws) => !ws.closed));
	}
	return state;
}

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

describe('worker/utils.js', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('suppresses debug logs by default and allows non-debug logs', () => {
		const spy = vi.spyOn(console, 'log').mockImplementation(() => {});

		logEvent('message-decrypted', { secret: 'channel-alpha' }, 'debug');
		expect(spy).not.toHaveBeenCalled();

		logEvent('worker-error', ['private-id',new Error('private chat')], 'error');
  expect(spy).toHaveBeenCalledWith('VeilRoom relay error');
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it('generates 16-hex client IDs and validates helper predicates', () => {
		const id = generateClientId();
		expect(id).toMatch(/^[0-9a-f]{16}$/);
		expect(isString(id)).toBe(true);
		expect(isString('')).toBe(false);
		expect(isObject({ a: 1 })).toBe(true);
		expect(isObject(null)).toBe(false);
		expect(isArray([1, 2])).toBe(true);
		expect(isArray({})).toBe(false);
	});
});

describe('ChatRoom & Worker WebSocket security, sharding, and PQ v3 signaling', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it('serializes cold-start ML-DSA-65 identity generation inside state.blockConcurrencyWhile', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});

		expect(state.blockConcurrencyWhile).toHaveBeenCalledTimes(1);
		await Promise.all(state.barriers);

		expect(state.storage.put).toHaveBeenCalledTimes(1);
		expect(room.identity).toBeTruthy();
		expect(base64ToBytes(room.identity.publicKeyB64).length).toBe(MLDSA65_PUBLIC_KEY_BYTES);
		expect(base64ToBytes(room.identity.secretKeyB64).length).toBe(MLDSA65_SECRET_KEY_BYTES);
		const stored = state.store.get('mlDsaKeyPair');
		expect(stored).toMatchObject({
			publicKeyB64: room.identity.publicKeyB64,
			secretKeyB64: room.identity.secretKeyB64
		});
		expect(Number.isFinite(stored.createdAt)).toBe(true);
	});

	it('routes valid ?r= room shards to distinct DO names and safely falls back invalid/missing values to chat-room', async () => {
		const shardA = computeRoomShardKey(sha256Hex('alpha-room'));
		const shardB = computeRoomShardKey(sha256Hex('beta-room'));
		expect(shardA).toMatch(/^[0-9a-f]{32}$/);
		expect(shardA).not.toBe(shardB);

		expect(resolveShardName(new URL(`https://privacy.curvlabs.xyz/?r=${shardA}`))).toBe(`room:${shardA}`);
		expect(resolveShardName(new URL(`https://privacy.curvlabs.xyz/?r=${shardA.toUpperCase()}`))).toBe(`room:${shardA}`);
		expect(resolveShardName(new URL('https://privacy.curvlabs.xyz/'))).toBe('chat-room');
		expect(resolveShardName(new URL('https://privacy.curvlabs.xyz/?r=short'))).toBe('chat-room');
		expect(resolveShardName(new URL('https://privacy.curvlabs.xyz/?r=not-hex-characters!'))).toBe('chat-room');
		expect(resolveShardName(new URL(`https://privacy.curvlabs.xyz/?r=${'a'.repeat(65)}`))).toBe('chat-room');
		expect(resolveShardName(new URL('https://privacy.curvlabs.xyz/?r=../admin'))).toBe('chat-room');

		const seenNames = [];
		const stubFetch = vi.fn(async () => new Response('upgraded', { status: 200 }));
		const env = {
			CHAT_ROOM: {
				idFromName: vi.fn((name) => {
					seenNames.push(name);
					return `id:${name}`;
				}),
				get: vi.fn(() => ({ fetch: stubFetch }))
			},
			ASSETS: { fetch: async () => new Response('ok') }
		};

		await worker.fetch(
			makeWorkerRequest(`https://privacy.curvlabs.xyz/?r=${shardA}`, {
				Upgrade: 'websocket',
				Origin: 'https://privacy.curvlabs.xyz'
			}),
			env,
			{}
		);
		await worker.fetch(
			makeWorkerRequest(`https://privacy.curvlabs.xyz/?r=${shardB}`, {
				Upgrade: 'websocket',
				Origin: 'https://privacy.curvlabs.xyz'
			}),
			env,
			{}
		);
		await worker.fetch(
			makeWorkerRequest('https://privacy.curvlabs.xyz/?r=invalid!!', {
				Upgrade: 'websocket',
				Origin: 'https://privacy.curvlabs.xyz'
			}),
			env,
			{}
		);

		expect(seenNames).toEqual([`room:${shardA}`, `room:${shardB}`, 'chat-room']);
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

	it('rejects malformed/legacy handshakes, drops frames > 512 KB, rejects legacy CBC frames, and never logs decrypted payloads', async () => {
		const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);
		logSpy.mockClear();

		// Legacy ECDH hex handshake should close cleanly
		const legacySocket = createMockSocket();
		room.handleSession(legacySocket);
		await expect(legacySocket.emitMessage('04' + 'ab'.repeat(96))).resolves.toBeUndefined();
		expect(legacySocket.closed).toBe(true);

		// Wrong version client-hello should close cleanly
		const badVersionSocket = createMockSocket();
		room.handleSession(badVersionSocket);
		await badVersionSocket.emitMessage(JSON.stringify({ type: 'client-hello', v: 2, x: 'AA==', c: 'AA==' }));
		expect(badVersionSocket.closed).toBe(true);
		expect(Object.keys(room.clients)).toHaveLength(0);

		// Valid PQ v3 peer
		const peer = await connectAndHandshake(room);

		// Oversized message (> 512 KB) should be dropped before decryption
		const spyProcess = vi.spyOn(room, 'processEncryptedMessage');
		await peer.socket.emitMessage('A'.repeat(MAX_WS_MESSAGE_BYTES + 10));
		expect(spyProcess).not.toHaveBeenCalled();

		// Legacy AES-CBC 2-part frame must be ignored without advancing lastRecvSeq
		await peer.socket.emitMessage('AAAAAAAAAAAAAAAAAAAAAA==|BBBBBBBBBBBBBBBBBBBBBB==');
		expect(room.clients[peer.clientId].lastRecvSeq).toBe(0);
		expect(room.clients[peer.clientId].channel).toBeNull();

		// Valid encrypted r3| join succeeds without logging secret channel name
		const joinWire = peer.encrypt({ a: 'j', p: 'top-secret-room-name' });
		expect(joinWire.startsWith('r3|1|')).toBe(true);
		await peer.socket.emitMessage(joinWire);
		expect(room.clients[peer.clientId].channel).toBe('top-secret-room-name');
		expect(room.clients[peer.clientId].lastRecvSeq).toBe(1);
		expect(JSON.stringify(logSpy.mock.calls)).not.toContain('top-secret-room-name');

		// Replaying the exact join frame is rejected cleanly
		const sentBeforeReplay = peer.socket.sent.length;
		await peer.socket.emitMessage(joinWire);
		expect(peer.socket.sent.length).toBe(sentBeforeReplay);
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
		const policy = res.headers.get('permissions-policy');
		expect(policy).toContain('camera=(self)');
		expect(policy).toContain('microphone=(self)');
		expect(policy).toContain('display-capture=(self)');
		expect(policy).toContain('geolocation=()');
		const csp = res.headers.get('content-security-policy') || '';
		expect(csp).toContain("frame-ancestors 'none'");
		expect(csp).toContain("script-src 'self'");
		expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
		expect(csp).not.toContain("script-src 'self' blob:");
		expect(csp).toContain("worker-src 'self' blob:");
		expect(csp).not.toContain('wasm-unsafe-eval');
		const retired = await worker.fetch(
			makeWorkerRequest('https://privacy.curvlabs.xyz/assets/index-retired.js'), env, {}
		);
		expect(retired.status).toBe(404);
		expect(await retired.text()).toBe('');
		expect(retired.headers.get('cache-control')).toBe('no-store');
		env.ASSETS.fetch = async () => new Response('/* worker */', {
			headers: { 'Content-Type': 'text/javascript' }
		});
		const noise = await worker.fetch(
			makeWorkerRequest('https://privacy.curvlabs.xyz/bundles/' + 'b'.repeat(32) + '/effects/noise-engine.js'), env, {}
		);
		expect(noise.headers.get('content-security-policy')).toBe(
			"default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'none'"
		);
	});

	it('cleanupOldConnections removes stale clients in non-hibernation mode, notifies remaining peers, and ignores later close events', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-cleanup-test';
		const alice = await connectAndJoinChannel(room, channel);
		const bob = await connectAndJoinChannel(room, channel);
		// Consume initial join broadcasts so helper lastRecvSeq stays synced
		while (alice.socket.sent.length > 1) {
			alice.decrypt(alice.socket.sent.splice(1, 1)[0]);
		}
		while (bob.socket.sent.length > 1) {
			bob.decrypt(bob.socket.sent.splice(1, 1)[0]);
		}

		const stale = await connectAndJoinChannel(room, channel, { emitCloseOnClose: false });
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [bob.clientId, stale.clientId]
		});
		expect(bob.decrypt(bob.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: bob.clientId,
			p: [alice.clientId, stale.clientId]
		});

		expect(room.channels[channel]).toEqual([alice.clientId, bob.clientId, stale.clientId]);

		room.clients[stale.clientId].seen = Date.now() - room.config.seenTimeout - 5000;
		const aliceSentBefore = alice.socket.sent.length;
		const bobSentBefore = bob.socket.sent.length;

		const removed = await room.cleanupOldConnections();
		expect(removed).toBe(1);
		expect(stale.socket.closed).toBe(true);
		expect(room.clients[stale.clientId]).toBeUndefined();
		expect(room.channels[channel]).toEqual([alice.clientId, bob.clientId]);

		expect(alice.socket.sent.length).toBe(aliceSentBefore + 1);
		expect(bob.socket.sent.length).toBe(bobSentBefore + 1);
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [bob.clientId]
		});
		expect(bob.decrypt(bob.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: bob.clientId,
			p: [alice.clientId]
		});

		// Subsequent delayed close event must not throw or re-broadcast
		const aliceSentAfterSweep = alice.socket.sent.length;
		expect(() => stale.socket.emitClose({ code: 1006 })).not.toThrow();
		expect(alice.socket.sent.length).toBe(aliceSentAfterSweep);
	});

	it('cleans up client, closes socket safely, and updates remaining peers on WebSocket error event', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-error-test';
		const alice = await connectAndJoinChannel(room, channel);
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});

		const broken = await connectAndJoinChannel(room, channel, {
			emitCloseOnClose: false,
			throwOnClose: true
		});
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [broken.clientId]
		});

		const aliceSentBefore = alice.socket.sent.length;
		expect(() => broken.socket.emitError(new Error('connection reset'))).not.toThrow();

		expect(broken.socket.closed).toBe(true);
		expect(room.clients[broken.clientId]).toBeUndefined();
		expect(room.channels[channel]).toEqual([alice.clientId]);
		expect(alice.socket.sent.length).toBe(aliceSentBefore + 1);
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});

		expect(() => broken.socket.emitClose({ code: 1006 })).not.toThrow();
		expect(() => alice.socket.emitError(new Error('peer dropped'))).not.toThrow();
		expect(room.clients[alice.clientId]).toBeUndefined();
		expect(room.channels[channel]).toBeUndefined();
	});

	it('guards indexOf !== -1 in removeClient and safely handles pendingKeyRotation for ML-DSA-65 identity', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-guard-test';
		const alice = await connectAndJoinChannel(room, channel);
		const ghost = await connectAndJoinChannel(room, channel, { emitCloseOnClose: false });

		room.channels[channel] = [alice.clientId];
		room.removeClient(ghost.clientId, { closeSocket: true });
		expect(room.channels[channel]).toEqual([alice.clientId]);

		const initialPublicKey = room.identity.publicKeyB64;
		await state.storage.put('pendingKeyRotation', true);
		alice.socket.emitClose({ code: 1000 });
		if (room.keyRotationPromise) {
			await room.keyRotationPromise;
		}
		expect(await state.storage.get('pendingKeyRotation')).toBeUndefined();
		expect(room.identity.publicKeyB64).not.toBe(initialPublicKey);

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
		expect(workerMod.resolveShardName).toBe(resolveShardName);
		expect('MAX_WS_MESSAGE_BYTES' in workerMod).toBe(false);
	});

	it('emits signed PQ v3 server-hello and selfId (s) in member list broadcasts on join and leave', async () => {
		const state = createMockDoState();
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const channel = 'room-self-id-metadata';
		const alice = await connectAndJoinChannel(room, channel);
		expect(alice.serverHello).toMatchObject({
			type: 'server-hello',
			v: RELAY_PROTOCOL_VERSION,
			clientId: alice.clientId,
			sigAlg: RELAY_SIG_ALG,
			sigPub: room.identity.publicKeyB64
		});

		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});

		const bob = await connectAndJoinChannel(room, channel);
		expect(bob.serverHello.sigPub).toBe(room.identity.publicKeyB64);
		expect(bob.clientId).not.toBe(alice.clientId);

		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: [bob.clientId]
		});
		expect(bob.decrypt(bob.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: bob.clientId,
			p: [alice.clientId]
		});

		room.removeClient(bob.clientId, { closeSocket: true });
		expect(alice.decrypt(alice.socket.sent.at(-1))).toEqual({
			a: 'l',
			s: alice.clientId,
			p: []
		});
	});

	it('attaches message listener synchronously before fetch returns 101 even when stale cleanup triggers ML-DSA-65 rotation', async () => {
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
			const oldPub = room.identity.publicKeyB64;

			room.clients.stale_1 = {
				connection: { readyState: 1, send() {}, close() {} },
				seen: Date.now() - 70000,
				channel: null,
				pending: null,
				ephemeralMlkemSecret: null,
				c2sKey: null,
				s2cKey: null,
				sendSeq: 0,
				lastRecvSeq: 0,
				hibernated: false
			};
			await state.storage.put('pendingKeyRotation', true);

			const res = await room.fetch(
				makeWorkerRequest('https://privacy.curvlabs.xyz/', {
					Upgrade: 'websocket',
					Origin: 'https://privacy.curvlabs.xyz'
				})
			);
			expect(res.status).toBe(101);
			expect(room.identity.publicKeyB64).not.toBe(oldPub);
			expect(res.webSocket.serverSent).toHaveLength(1);

			const hello = JSON.parse(res.webSocket.serverSent[0]);
			const hs = processServerHello(hello);
			expect(hs).not.toBeNull();
			expect(hs.sigPub).toBe(room.identity.publicKeyB64);

			const listenerCount = await res.webSocket.sendToServer(hs.clientHelloWire);
			expect(listenerCount).toBe(1);

			const activeClients = Object.values(room.clients);
			expect(activeClients).toHaveLength(1);
			expect(activeClients[0].c2sKey).toBeInstanceOf(Uint8Array);
			expect(activeClients[0].s2cKey).toBeInstanceOf(Uint8Array);
		} finally {
			globalThis.WebSocketPair = origPair;
			globalThis.Response = origResponse;
		}
	});

	it('survives DO WebSocket Hibernation mid-handshake and post-establishment with <2048 B attachments, forward secrecy, and monotonic nonces', async () => {
		const origPair = globalThis.WebSocketPair;
		const origResponse = globalThis.Response;
		const origAutoResp = globalThis.WebSocketRequestResponsePair;

		const createdServerSockets = [];
		globalThis.WebSocketRequestResponsePair = class MockAutoResp {
			constructor(req, resp) {
				this.request = req;
				this.response = resp;
			}
		};
		globalThis.WebSocketPair = function MockHibernatingPair() {
			const server = createMockSocket({ emitCloseOnClose: false });
			createdServerSockets.push(server);
			this[0] = { server };
			this[1] = server;
		};
		globalThis.Response = class MockUpgradeResponse {
			constructor(_body, init = {}) {
				this.status = init.status ?? 200;
				this.webSocket = init.webSocket;
			}
		};

		try {
			const state = createMockDoState({ hibernation: true });
			const channelHash = sha256Hex('hibernation-secret-room');
			const shard = computeRoomShardKey(channelHash);

			// 1) room1 accepts Alice and sends server-hello; then DO hibernates BEFORE client-hello arrives!
			const room1 = new ChatRoom(state, {});
			await Promise.all(state.barriers);
			expect(state.setWebSocketAutoResponse).toHaveBeenCalledTimes(1);
			expect(state.autoResponses[0]).toEqual({ request: 'ping', response: 'pong' });

			const aliceRes = await room1.fetch(
				makeWorkerRequest(`https://privacy.curvlabs.xyz/?r=${shard}`, {
					Upgrade: 'websocket',
					Origin: 'https://privacy.curvlabs.xyz'
				})
			);
			expect(aliceRes.status).toBe(101);
			const aliceWs = createdServerSockets[0];
			expect(state.acceptWebSocket).toHaveBeenCalledWith(aliceWs);

			const pendingAtt = aliceWs.deserializeAttachment();
			const pendingBytes = Buffer.byteLength(JSON.stringify(pendingAtt), 'utf8');
			expect(pendingBytes).toBeLessThan(2048);
			expect(pendingAtt.pending).toBeTruthy();
			expect(typeof pendingAtt.pending.mlkemSeedB64).toBe('string');

			const aliceHs = processServerHello(JSON.parse(aliceWs.sent[0]));
			expect(aliceHs).not.toBeNull();
			const alice = createRelayPeerHelper(aliceHs.clientId, aliceHs.c2sKey, aliceHs.s2cKey);

			// 2) Simulate hibernation wake mid-handshake by discarding room1 and creating roomMid
			const roomMid = new ChatRoom(state, {});
			await Promise.all(state.barriers);
			expect(roomMid.clients[alice.clientId].ephemeralMlkemSecret).toBeNull();

			// Alice completes PQ v3 handshake after DO wake (deterministic ML-KEM-768 seed reconstruction!)
			await roomMid.webSocketMessage(aliceWs, aliceHs.clientHelloWire);
			const aliceEstAtt = aliceWs.deserializeAttachment();
			expect(aliceEstAtt.pending).toBeUndefined();
			expect(Buffer.byteLength(JSON.stringify(aliceEstAtt), 'utf8')).toBeLessThan(2048);

			const aliceJoinWire = alice.encrypt({ a: 'j', p: channelHash });
			await roomMid.webSocketMessage(aliceWs, aliceJoinWire);
			expect(alice.decrypt(aliceWs.sent.at(-1))).toEqual({
				a: 'l',
				s: alice.clientId,
				p: []
			});

			// Accept Bob, complete handshake & join channel
			await roomMid.fetch(
				makeWorkerRequest(`https://privacy.curvlabs.xyz/?r=${shard}`, {
					Upgrade: 'websocket',
					Origin: 'https://privacy.curvlabs.xyz'
				})
			);
			const bobWs = createdServerSockets[1];
			const bobHs = processServerHello(JSON.parse(bobWs.sent[0]));
			expect(bobHs).not.toBeNull();
			const bob = createRelayPeerHelper(bobHs.clientId, bobHs.c2sKey, bobHs.s2cKey);
			await roomMid.webSocketMessage(bobWs, bobHs.clientHelloWire);
			await roomMid.webSocketMessage(bobWs, bob.encrypt({ a: 'j', p: channelHash }));

			const alicePreWakeFrame = aliceWs.sent.at(-1);
			const bobPreWakeFrame = bobWs.sent.at(-1);
			expect(alice.decrypt(alicePreWakeFrame)).toEqual({
				a: 'l',
				s: alice.clientId,
				p: [bob.clientId]
			});
			expect(bob.decrypt(bobPreWakeFrame)).toEqual({
				a: 'l',
				s: bob.clientId,
				p: [alice.clientId]
			});
			const alicePreWakeSeq = alice.lastRecvSeq;
			const bobPreWakeSeq = bob.lastRecvSeq;
			const seenIvs = new Set([
				alicePreWakeFrame.split('|')[2],
				bobPreWakeFrame.split('|')[2]
			]);

			// Assert pending seed is deleted and every attachment written stays strictly < 2048 bytes
			expect(aliceWs.deserializeAttachment().pending).toBeUndefined();
			expect(bobWs.deserializeAttachment().pending).toBeUndefined();
			for (const sz of [...aliceWs.attachmentSizes, ...bobWs.attachmentSizes]) {
				expect(sz).toBeLessThan(2048);
			}

			// 3) Discard roomMid and instantiate brand-new room2 simulating post-establishment hibernation wake
			const room2 = new ChatRoom(state, {});
			await Promise.all(state.barriers);

			expect(room2.channels[channelHash]).toEqual([alice.clientId, bob.clientId]);
			expect(room2.clients[alice.clientId].sendSeq).toBe(alicePreWakeSeq);
			expect(room2.clients[bob.clientId].sendSeq).toBe(bobPreWakeSeq);

			// Replay of pre-hibernation join frame must be rejected cleanly on room2
			const bobSentBeforeReplay = bobWs.sent.length;
			await room2.webSocketMessage(aliceWs, aliceJoinWire);
			expect(bobWs.sent.length).toBe(bobSentBeforeReplay);

			// Alice -> Bob direct relay after wake
			await room2.webSocketMessage(
				aliceWs,
				alice.encrypt({ a: 'c', c: bob.clientId, p: 'ciphertext-after-wake-1' })
			);
			const bobAfterWakeWire = bobWs.sent.at(-1);
			const bobAfterWakeParts = bobAfterWakeWire.split('|');
			expect(Number(bobAfterWakeParts[1])).toBe(bobPreWakeSeq + 1);
			expect(seenIvs.has(bobAfterWakeParts[2])).toBe(false);
			seenIvs.add(bobAfterWakeParts[2]);
			expect(bob.decrypt(bobAfterWakeWire)).toEqual({
				a: 'c',
				c: alice.clientId,
				p: 'ciphertext-after-wake-1'
			});

			// Bob -> Alice channel batch relay after wake
			await room2.webSocketMessage(
				bobWs,
				bob.encrypt({ a: 'w', p: { [alice.clientId]: 'ciphertext-after-wake-2' } })
			);
			const aliceAfterWakeWire = aliceWs.sent.at(-1);
			const aliceAfterWakeParts = aliceAfterWakeWire.split('|');
			expect(Number(aliceAfterWakeParts[1])).toBe(alicePreWakeSeq + 1);
			expect(seenIvs.has(aliceAfterWakeParts[2])).toBe(false);
			expect(alice.decrypt(aliceAfterWakeWire)).toEqual({
				a: 'c',
				c: bob.clientId,
				p: 'ciphertext-after-wake-2'
			});

			// Verify webSocketClose updates remaining peer cleanly after wake
			await room2.webSocketClose(bobWs, 1000, 'bye', true);
			expect(room2.clients[bob.clientId]).toBeUndefined();
			expect(alice.decrypt(aliceWs.sent.at(-1))).toEqual({
				a: 'l',
				s: alice.clientId,
				p: []
			});

			// Every single serialized attachment recorded stayed under 2048 B
			for (const sz of [...aliceWs.attachmentSizes, ...bobWs.attachmentSizes]) {
				expect(sz).toBeLessThan(2048);
			}
		} finally {
			globalThis.WebSocketPair = origPair;
			globalThis.Response = origResponse;
			globalThis.WebSocketRequestResponsePair = origAutoResp;
		}
	});

	it('restores meeting authority, active seats and session scopes across hibernation without capability secrets', async () => {
		const state = createMockDoState({ hibernation: true });
		state.id = 'e'.repeat(64);
		const env = {
			CALL_ACCESS_CODE: 'T'.repeat(64), SFU_APP_ID: '1'.repeat(32), SFU_APP_SECRET: 'X'.repeat(32)
		};
		let room = new ChatRoom(state, env);
		await Promise.all(state.barriers);
		const channel = sha256Hex('only-ephemeral-meeting');
		const join = async (resume) => {
			const peer = await connectAndHandshake(room);
			state.acceptWebSocket(peer.socket);
			await room.webSocketMessage(peer.socket, peer.encrypt({ a: 'j', p: channel, meet: 1, resume }));
			return { peer, welcome: peer.decrypt(peer.socket.sent.at(-1)) };
		};
		const command = async (peer, op, args = {}) => {
			const requestId = crypto.randomUUID();
			await room.webSocketMessage(peer.socket, peer.encrypt({ a: 'meeting', op, requestId, ...args }));
			const result = peer.decrypt(peer.socket.sent.at(-1));
			expect(result).toMatchObject({ ok: true, requestId });
			return result;
		};
		const { peer: alice, welcome } = await join();
		const { peer: bob } = await join();
		expect(welcome.resume).toHaveLength(64);
		await command(alice, 'authorize', { accessCode: env.CALL_ACCESS_CODE });
		await command(alice, 'admit', { target: bob.clientId });
		const started = await command(alice, 'join', { mode: 'sfu' });
		const { meetingId } = started.state;
		const guest = await command(bob, 'join', { meetingId });
		await command(bob, 'share', { meetingId });
		const sessions = Array.from({length: 6}, (_, i) => String(i).repeat(64));
		room.meetings.attachment(channel, bob.clientId).member.lease.sessions.push(...sessions);
		room.savePermit({ memberId: bob.clientId });
		const metadata = JSON.stringify(bob.socket.deserializeAttachment().meeting);
		for (const privateValue of [welcome.resume, started.token, guest.token, env.CALL_ACCESS_CODE, env.SFU_APP_SECRET])
			expect(metadata).not.toContain(privateValue);
		expect([...state.store.keys()]).toEqual(['mlDsaKeyPair']);
		room = new ChatRoom(state, env);
		await Promise.all(state.barriers);
		const restored = await command(bob, 'sync');
		expect(restored.state).toMatchObject({
			owner: alice.clientId, presenter: bob.clientId, meetingId, authorized: true,
			participants: [alice.clientId, bob.clientId]
		});
		expect(room.isRoomSession({ memberId: alice.clientId,meetingId }, sessions.at(-1))).toBe(true);
  expect(room.isRoomSession({ memberId: alice.clientId,meetingId:'wrong' }, sessions.at(-1))).toBe(false);
		await room.webSocketClose(alice.socket, 1000, '', true);
		room = new ChatRoom(state, env);
		await Promise.all(state.barriers);
		const {peer: restoredAlice, welcome: back} = await join(welcome.resume);
		expect(back.state).toMatchObject({owner: restoredAlice.clientId, participants: [bob.clientId], meetingId});
		expect(back.resume).not.toBe(welcome.resume);
		await command(restoredAlice, 'end', { meetingId });
		expect(room.isRoomSession({ memberId: restoredAlice.clientId }, sessions.at(-1))).toBe(false);
		for (const peer of [alice, bob, restoredAlice])
			expect(Math.max(...peer.socket.attachmentSizes)).toBeLessThan(2048);
	});

	it('keeps established hibernating sockets alive after seenTimeout while evicting idle pending handshakes', async () => {
		const origPair = globalThis.WebSocketPair;
		const origResponse = globalThis.Response;
		const serverSockets = [];
		globalThis.WebSocketPair = function MockPair() {
			const server = createMockSocket({ emitCloseOnClose: false });
			serverSockets.push(server);
			this[0] = {};
			this[1] = server;
		};
		globalThis.Response = class MockUpgradeResponse {
			constructor(_body, init = {}) {
				this.status = init.status ?? 200;
				this.webSocket = init.webSocket;
			}
		};

		try {
			const state = createMockDoState({ hibernation: true });
			const room = new ChatRoom(state, {});
			await Promise.all(state.barriers);

			// Alice establishes session
			await room.fetch(makeWorkerRequest('https://privacy.curvlabs.xyz/', { Upgrade: 'websocket' }));
			const aliceWs = serverSockets[0];
			const aliceHs = processServerHello(JSON.parse(aliceWs.sent[0]));
			await room.webSocketMessage(aliceWs, aliceHs.clientHelloWire);

			// Pending client never sends client-hello
			await room.fetch(makeWorkerRequest('https://privacy.curvlabs.xyz/', { Upgrade: 'websocket' }));
			const pendingWs = serverSockets[1];
			const pendingId = JSON.parse(pendingWs.sent[0]).clientId;

			// Age both sockets well past 60s seenTimeout
			const staleTs = Date.now() - room.config.seenTimeout - 60000;
			room.clients[aliceHs.clientId].seen = staleTs;
			room.clients[pendingId].seen = staleTs;

			const removed = await room.cleanupOldConnections();
			expect(removed).toBe(1);
			expect(pendingWs.closed).toBe(true);
			expect(room.clients[pendingId]).toBeUndefined();
			expect(aliceWs.closed).toBe(false);
			expect(room.clients[aliceHs.clientId]).toBeDefined();
		} finally {
			globalThis.WebSocketPair = origPair;
			globalThis.Response = origResponse;
		}
	});

	it('keeps server/server.js aligned with ws@8 ESM, PQ v3 relay crypto, and s: member metadata', async () => {
		const fs = await import('node:fs');
		const path = await import('node:path');
		const serverSrc = fs.readFileSync(path.resolve('server/server.js'), 'utf8');
		expect(serverSrc).toMatch(/from\s+['"]\.\.\/shared\/relay-crypto-core\.js['"]/);
		expect(serverSrc).toMatch(/import\s+\{\s*WebSocketServer,\s*WebSocket\s*\}\s+from\s+['"]ws['"]/);
		expect(serverSrc).toMatch(/createServerHello/);
		expect(serverSrc).toMatch(/completeServerHandshake/);
		expect(serverSrc).toMatch(/encryptRelayMessage/);
		expect(serverSrc).toMatch(/decryptRelayMessage/);
		expect(serverSrc).toMatch(/isBinary/);
		expect(serverSrc).toMatch(/MAX_WS_MESSAGE_BYTES\s*=\s*512\s*\*\s*1024/);
		expect(serverSrc).toMatch(/a:\s*'l'[\s\S]{0,120}s:\s*member/);
	});

	it('echoes RFC 6455 valid close codes in webSocketClose (1000, 1005->1000, unmapped) to prevent CLOSING hang', async () => {
		const state = createMockDoState({ hibernation: true });
		const room = new ChatRoom(state, {});
		await Promise.all(state.barriers);

		const makeTrackedWs = () => {
			const closeCalls = [];
			return {
				readyState: 1,
				closeCalls,
				sent: [],
				accept() {},
				send(d) { this.sent.push(d); },
				close(code, reason) { closeCalls.push({ code, reason }); },
				serializeAttachment() {},
				deserializeAttachment() { return null; }
			};
		};

		// 1) Mapped socket closing with 1000 'bye'
		const ws1 = makeTrackedWs();
		room._registerClient(ws1, { hibernated: true });
		await room.webSocketClose(ws1, 1000, 'bye', true);
		expect(ws1.closeCalls).toEqual([{ code: 1000, reason: 'bye' }]);

		// 2) Mapped socket closing with 1005 (no status received) -> mapped to 1000
		const ws2 = makeTrackedWs();
		room._registerClient(ws2, { hibernated: true });
		await room.webSocketClose(ws2, 1005, '', false);
		expect(ws2.closeCalls).toEqual([{ code: 1000, reason: '' }]);

		// 3) Custom app close code 4001 preserved
		const ws3 = makeTrackedWs();
		room._registerClient(ws3, { hibernated: true });
		await room.webSocketClose(ws3, 4001, 'custom', true);
		expect(ws3.closeCalls).toEqual([{ code: 4001, reason: 'custom' }]);

		// 4) Unmapped socket still gets close echo
		const ws4 = makeTrackedWs();
		await room.webSocketClose(ws4, 1006, '', false);
		expect(ws4.closeCalls).toEqual([{ code: 1000, reason: '' }]);
	});

	it('clears pendingKeyRotation on 24h cold-start rotation so first fetch does not double-rotate', async () => {
		const state = createMockDoState({ hibernation: true });
		new ChatRoom(state, {});
		await Promise.all(state.barriers);

		// Age stored identity > 24h and set pendingKeyRotation flag
		const stored = await state.storage.get('mlDsaKeyPair');
		await state.storage.put('mlDsaKeyPair', {
			...stored,
			createdAt: Date.now() - 25 * 60 * 60 * 1000
		});
		await state.storage.put('pendingKeyRotation', true);

		// Cold-start new DO instance with 0 active clients -> rotates once and clears pendingKeyRotation
		const wokenBarriersBefore = state.barriers.length;
		const wokenRoom = new ChatRoom(state, {});
		await Promise.all(state.barriers.slice(wokenBarriersBefore));

		const rotatedPub = wokenRoom.identity.publicKeyB64;
		expect(rotatedPub).not.toBe(stored.publicKeyB64);
		expect(await state.storage.get('pendingKeyRotation')).toBeUndefined();

		// Subsequent cleanupOldConnections() must NOT rotate a second time
		await wokenRoom.cleanupOldConnections();
		if (wokenRoom.keyRotationPromise) await wokenRoom.keyRotationPromise;
		expect(wokenRoom.identity.publicKeyB64).toBe(rotatedPub);
	});
});
