import { reserveStandby, cascadeStandby, checkInterruption, retryStandby, standbyTarget } from './route-recovery.js';
import { roomCandidates } from './directory.js';
import {deflateSync,inflateSync} from 'fflate';
import {findSource,topology,routeSet,maintenanceTarget,recoveryTarget,readyTarget} from './topology.js';
import { groupScores, reconsider } from './probes.js';
import { observeRoutes } from './activity.js';
import { groupUpgrade, providers, inspectNode, inspectPool, eligible, releaseSeat, chooseRoute } from './providers.js';
import { isMeter, createMeter, recordTraffic, budgetSnapshot } from './traffic.js';
import { Buffer } from 'node:buffer';
import { handleCallRequest, meetingAccess } from './calls.js';
import { MeetingDirectory,mediaSeat } from '../shared/meeting.js';
import {
	RELAY_PROTOCOL_VERSION,
	RELAY_AES_KEY_BYTES,
	generateServerIdentity,
	importServerIdentity,
	createServerHello,
	completeServerHandshake,
	encryptRelayMessage,
	decryptRelayMessage,
	bytesToBase64,
	base64ToBytes,
	zeroBytes
} from '../shared/relay-crypto.js';
import {
	MAX_WS_MESSAGE_BYTES,
	generateClientId,
	logEvent,
	isString,
	isObject,
	getTime
} from './utils.js';

// Two sets of session capabilities can coexist briefly during a handover.
// Keep ordinary attachments unchanged and compress large server-owned metadata.
function packMeeting(value){
 if(!value)return value;
 const raw=JSON.stringify(value);
 if(raw.length<1050)return value;
 return {compressed:deflateSync(new TextEncoder().encode(raw),{level:1})};
}
function unpackMeeting(value){
 if(!value?.compressed)return value;
 return JSON.parse(new TextDecoder().decode(inflateSync(value.compressed)));
}
const IDENTITY_STORAGE_KEY = 'mlDsaKeyPair';
const KEY_ROTATION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_CLIENT_HELLO_BYTES = 4096;
const MAX_CHANNEL_NAME_BYTES = 256;
const ROOM_SHARD_RE = /^[0-9a-f]{16,64}$/i;

const CONTENT_SECURITY_POLICY = [
	"default-src 'self'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
	"object-src 'none'",
	"script-src 'self' https://static.cloudflareinsights.com",
	"worker-src 'self' blob:",
	"style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
	"font-src 'self' data: https://fonts.gstatic.com",
	"img-src 'self' data: blob:",
	"media-src 'self' data: blob:",
	"connect-src 'self' wss: ws: https://cloudflareinsights.com https://api.github.com/repos/"
].join('; ');

const SECURITY_HEADERS = {
	'Content-Security-Policy': CONTENT_SECURITY_POLICY,
	'Permissions-Policy':
		'accelerometer=(), camera=(self), display-capture=(self), geolocation=(), gyroscope=(), magnetometer=(), microphone=(self), payment=(), usb=()',
	'Referrer-Policy': 'no-referrer',
	'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
	'X-Content-Type-Options': 'nosniff',
	'X-Frame-Options': 'DENY'
};

export function withSecurityHeaders(response) {
	const cloned = new Response(response.body, response);
	for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
		cloned.headers.set(key, value);
	}
	return cloned;
}

function isLoopbackHostname(hostname) {
	return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

export function isAllowedWebSocketOrigin(request, url = new URL(request.url)) {
	const originHeader = request.headers.get('Origin');
	if (originHeader === null || originHeader.trim() === '') {
		return true;
	}

	let parsed;
	try {
		parsed = new URL(originHeader);
	} catch {
		return false;
	}

	if (parsed.origin === `https://${url.host}`) {
		return true;
	}

	if (
		isLoopbackHostname(parsed.hostname) &&
		(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
		(isLoopbackHostname(url.hostname) || parsed.origin === url.origin)
	) {
		return true;
	}

	return false;
}

export function resolveShardName(url) {
	const parsed = url instanceof URL ? url : new URL(String(url));
	const param = parsed.searchParams.get('r');
	if (typeof param === 'string' && ROOM_SHARD_RE.test(param)) {
		return `room:${param.toLowerCase()}`;
	}
	return 'chat-room';
}

// Build metadata comes from the selected static asset set, never from
// request headers or from the response body. Only accept SHA-256 digests.
function entryPolicy(headers, policy, operator = false) {
	const value = headers.get(operator ? 'X-VeilRoom-Operator' : 'X-VeilRoom-Entry');
	headers.delete('X-VeilRoom-Entry');
	headers.delete('X-VeilRoom-Operator');
	if (!headers.get('Content-Type')?.includes('text/html') || !value) return policy;
	const parts = value.split(' ');
	if (parts.length !== (operator ? 2 : 1) ||
		!parts.every((hash) => /^[A-Za-z0-9+/]{43}=$/.test(hash))) return policy;
	const script = policy.replace("script-src 'self'", "script-src 'self' 'sha256-" + parts[0] + "'");
	return operator
		? script.replace("style-src 'self'", "style-src 'self' 'sha256-" + parts[1] + "'")
		: script;
}

// Keep the unlisted operator page and its assets under a separate path and stricter CSP.
const STATS_ASSET = /^\/assets\/(?:usage-[\w-]+\.(?:js|css)|modulepreload-polyfill-[\w-]+\.js|favicon-[\w-]+\.svg)$/;

async function statsResponse(request, env, url) {
	let response;
	if (['/stats/api/usage','/stats/api/policy','/stats/api/nodes'].includes(url.pathname)) {
		response = await handleCallRequest(request, env, url);
	} else if (
		(request.method === 'GET' || request.method === 'HEAD') &&
		!request.headers.has('Upgrade') &&
		(url.pathname === '/stats' || url.pathname === '/stats/' || STATS_ASSET.test(url.pathname.slice(6)))
	) {
		const entry = url.pathname === '/stats' || url.pathname === '/stats/';
		url.pathname = entry ? '/usage/' : url.pathname.slice(6);
		response = await env.ASSETS.fetch(new Request(url, { method: request.method }));
		if (entry && response.ok && request.method === 'GET' && !response.headers.has('X-VeilRoom-Operator')) {
			const html = await response.text();
			response = new Response(html.replaceAll('../assets/', '/stats/assets/'), {
				headers: { 'Content-Type': 'text/html; charset=utf-8' }
			});
		}
		// Reject the chat SPA fallback if a requested asset is absent.
		if (!entry && response.headers.get('Content-Type')?.includes('text/html')) {
			response = new Response(null, { status: 404 });
		}
	} else {
		response = new Response(null, { status: 404 });
	}
	const result = withSecurityHeaders(response);
	const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
		"script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'";
	result.headers.set('Content-Security-Policy', entryPolicy(result.headers, policy, true));
	result.headers.set('Cache-Control', 'private, no-store, no-transform');
	result.headers.set('X-Robots-Tag', 'noindex, nofollow');
	result.headers.set('Permissions-Policy', 'camera=(), microphone=(), display-capture=(), geolocation=()');
	return result;
}

export default {
	async fetch(request, env, _ctx) {
		const url = new URL(request.url);
		if (env.CALL_STATS_HOST && url.hostname === env.CALL_STATS_HOST) {
			return withSecurityHeaders(new Response(null, { status: 410 }));
		}
		if (url.pathname === '/stats' || url.pathname.startsWith('/stats/')) {
			return statsResponse(request, env, url);
		}
		// Block the build-time entry and the previous operator endpoint.
		let path;
		try {
			path = decodeURIComponent(url.pathname).replace(/\/{2,}/g, '/');
		} catch {
			return withSecurityHeaders(new Response(null, { status: 400 }));
		}
		if (/^\/(?:usage(?:\/|$)|assets\/usage-|api\/calls\/usage(?:\/|$))/i.test(path)) {
			return withSecurityHeaders(new Response(null, { status: 404 }));
		}

		if (url.pathname === '/api/calls' || url.pathname.startsWith('/api/calls/')) {
			return withSecurityHeaders(await handleCallRequest(request, env, url));
		}

		// Handle WebSocket upgrade requests with per-room DO sharding
		const upgradeHeader = request.headers.get('Upgrade');
		if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket') {
			if (!isAllowedWebSocketOrigin(request, url)) {
				return withSecurityHeaders(new Response('Forbidden WebSocket Origin', { status: 403 }));
			}
			const shardName = resolveShardName(url);
			const id = env.CHAT_ROOM.idFromName(shardName);
			const stub = env.CHAT_ROOM.get(id);
			return stub.fetch(request);
		}

		// Handle API requests
		if (url.pathname.startsWith('/api/')) {
			return withSecurityHeaders(
				new Response(JSON.stringify({ ok: true }), {
					headers: { 'Content-Type': 'application/json' }
				})
			);
		}

		// Serve static assets (supports hashed filenames and SPA fallback)
		const assetResponse = await env.ASSETS.fetch(request);
		// SPA fallback must never masquerade as a retired script, model or stylesheet.
		if (/^\/(assets|bundles|effects)\//.test(path) &&
			assetResponse.headers.get('Content-Type')?.includes('text/html')) {
			const missing = withSecurityHeaders(new Response(null, { status: 404 }));
			const release = assetResponse.headers.get('X-VeilRoom-Build');
			if (release) missing.headers.set('X-VeilRoom-Build', release);
			missing.headers.set('Cache-Control', 'no-store');
			return missing;
		}
		const result = withSecurityHeaders(assetResponse);
		result.headers.set('Content-Security-Policy', entryPolicy(result.headers, CONTENT_SECURITY_POLICY));
		// Keep the published entry byte-identical to CI, including across edge optimizers.
		if (result.headers.get('Content-Type')?.includes('text/html') || url.pathname === '/build-proof.json') {
			result.headers.set('Cache-Control', 'no-store, no-transform');
		}
		const resource = url.pathname.replace(/^\/bundles\/[0-9a-f]{32}\//, '/');
		if (resource === '/effects/noise-engine.js') {
			// No imports or network access in the worker receiving local audio frames.
			result.headers.set('Content-Security-Policy', "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'none'");
		} else if (resource === '/effects/blur-engine.js') {
			// Segmentation loads its model from this origin.
			result.headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'");
		}
		return result;
	}
};

export class ChatRoom {
	constructor(state, env = {}) {
		this.state = state;
		this.env = env;
		this.objectId = state?.id?.toString();
		if (isMeter(state, env)) {
			this.collect = createMeter(env,state.storage);
			return;
		}
		this.meetings = new MeetingDirectory({
			...meetingAccess(env, this.objectId),
			release: (meta, lease) => {
				const task = releaseSeat(env, meta, lease);
				if (task) this.state.waitUntil(task);
			},
			send: (id, frame) => this._sendEncryptedToClient(id, frame),
		});

		observeRoutes(env, this.meetings, (task) => state.waitUntil(task));
		this.clients = Object.create(null);
		this.channels = Object.create(null);
		this.socketToClientId = new WeakMap();
		this.identity = null;
		this.keyRotationPromise = null;
		this.initPromise = null;
		this.hibernationEnabled = Boolean(
			this.state && typeof this.state.acceptWebSocket === 'function'
		);

		this.config = {
			seenTimeout: 60000,
			debug: false
		};

		// Answer 20s heartbeat pings at the edge without waking sleeping Durable Objects
		if (
			this.state &&
			typeof this.state.setWebSocketAutoResponse === 'function' &&
			typeof WebSocketRequestResponsePair === 'function'
		) {
			this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
		}

		const initTask = async () => {
			// Restore active hibernated sockets before checking idle rotation eligibility
			this.restoreHibernatedSockets();
			await this.initIdentity();
		};

		// Serialize cold-start identity loading and hibernation state restoration
		if (this.state && typeof this.state.blockConcurrencyWhile === 'function') {
			this.state.blockConcurrencyWhile(initTask);
		} else {
			this.initPromise = initTask();
		}
	}

	async initIdentity({ allowRotate = true } = {}) {
		try {
			let stored = await this.state.storage.get(IDENTITY_STORAGE_KEY);
			let identity = null;

			if (stored && isObject(stored)) {
				try {
					identity = importServerIdentity(stored);
				} catch {
					identity = null;
				}
			}

			if (!identity) {
				identity = generateServerIdentity();
				stored = {
					publicKeyB64: identity.publicKeyB64,
					secretKeyB64: identity.secretKeyB64,
					createdAt: Date.now()
				};
				await this.state.storage.put(IDENTITY_STORAGE_KEY, stored);
			}

			this.identity = {
				publicKey: identity.publicKey,
				secretKey: identity.secretKey,
				publicKeyB64: identity.publicKeyB64,
				secretKeyB64: identity.secretKeyB64,
				createdAt: Number.isFinite(stored.createdAt) ? stored.createdAt : Date.now()
			};

			// Rotate ML-DSA-65 identity every 24h when no clients are connected
			if (
				allowRotate &&
				this.identity.createdAt &&
				Date.now() - this.identity.createdAt > KEY_ROTATION_INTERVAL_MS
			) {
				if (Object.keys(this.clients).length === 0) {
					await this.state.storage.delete(IDENTITY_STORAGE_KEY);
					await this.state.storage.delete('pendingKeyRotation');
					zeroBytes(this.identity.secretKey);
					this.identity = null;
					await this.initIdentity({ allowRotate: false });
				} else {
					await this.state.storage.put('pendingKeyRotation', true);
				}
			}
		} catch (error) {
			logEvent('identity', null, 'error');
			throw error;
		}
	}

	restoreHibernatedSockets() {
		if (!this.state || typeof this.state.getWebSockets !== 'function') {
			return;
		}
		const sockets = this.state.getWebSockets();
		for (const ws of sockets) {
			if (!ws || typeof ws.deserializeAttachment !== 'function') {
				continue;
			}
			let attachment = null;
			try {
				attachment = ws.deserializeAttachment();
			} catch {
				attachment = null;
			}
			if (
				!isObject(attachment) ||
				attachment.v !== RELAY_PROTOCOL_VERSION ||
				!isString(attachment.clientId) ||
				this.clients[attachment.clientId]
			) {
				this.closeConnection(ws);
				continue;
			}

			const clientId = attachment.clientId;
			const seen = Number.isFinite(attachment.seen) ? attachment.seen : getTime();

			if (isString(attachment.c2sKeyB64) && isString(attachment.s2cKeyB64)) {
				const c2sKey = base64ToBytes(attachment.c2sKeyB64);
				const s2cKey = base64ToBytes(attachment.s2cKeyB64);
				const sendSeq = attachment.sendSeq;
				const lastRecvSeq = attachment.lastRecvSeq;
				if (
					!c2sKey ||
					c2sKey.length !== RELAY_AES_KEY_BYTES ||
					!s2cKey ||
					s2cKey.length !== RELAY_AES_KEY_BYTES ||
					!Number.isSafeInteger(sendSeq) ||
					sendSeq < 0 ||
					!Number.isSafeInteger(lastRecvSeq) ||
					lastRecvSeq < 0
				) {
					zeroBytes(c2sKey, s2cKey);
					this.closeConnection(ws);
					continue;
				}
				const channel = isString(attachment.channel) ? attachment.channel : null;
				this.clients[clientId] = {
					connection: ws,
					clientId,
					seen,
					channel,
					pending: null,
					ephemeralMlkemSecret: null,
					c2sKey,
					s2cKey,
					sendSeq,
					lastRecvSeq,
					hibernated: true
				};
				this.socketToClientId.set(ws, clientId);
				if (channel) {
					this.meetings.restore(channel, clientId, unpackMeeting(attachment.meeting));
					if (!this.channels[channel]) {
						this.channels[channel] = [clientId];
					} else {
						this.channels[channel].push(clientId);
					}
				}
				continue;
			}

			if (
				isObject(attachment.pending) &&
				isString(attachment.pending.x25519SecretB64) &&
				isString(attachment.pending.mlkemSeedB64)
			) {
				const pending = {
					x25519SecretB64: attachment.pending.x25519SecretB64,
					mlkemSeedB64: attachment.pending.mlkemSeedB64
				};
				if (isString(attachment.pending.x25519PublicB64)) {
					pending.x25519PublicB64 = attachment.pending.x25519PublicB64;
				}
				if (isString(attachment.pending.mlkemPublicB64)) {
					pending.mlkemPublicB64 = attachment.pending.mlkemPublicB64;
				}
				this.clients[clientId] = {
					connection: ws,
					clientId,
					seen,
					channel: null,
					pending,
					ephemeralMlkemSecret: null,
					c2sKey: null,
					s2cKey: null,
					sendSeq: 0,
					lastRecvSeq: 0,
					hibernated: true
				};
				this.socketToClientId.set(ws, clientId);
				continue;
			}

			this.closeConnection(ws);
		}
	}

	_persistAttachment(clientId) {
		const client = this.clients[clientId];
		if (!client || !client.connection || typeof client.connection.serializeAttachment !== 'function') {
			return;
		}
		try {
			if (client.c2sKey instanceof Uint8Array && client.s2cKey instanceof Uint8Array) {
				// Established attachments contain no pending handshake seeds or media keys.
				client.connection.serializeAttachment({
					v: RELAY_PROTOCOL_VERSION,
					clientId,
					seen: client.seen,
					channel: client.channel,
					meeting: packMeeting(this.meetings.attachment(client.channel, clientId)),
					c2sKeyB64: bytesToBase64(client.c2sKey),
					s2cKeyB64: bytesToBase64(client.s2cKey),
					sendSeq: client.sendSeq,
					lastRecvSeq: client.lastRecvSeq
				});
			} else if (client.pending) {
				// Pending attachment (~306 B): omits 1580-char mlkemPublicB64 (reconstructed deterministically from 64 B mlkemSeed on wake)
				client.connection.serializeAttachment({
					v: RELAY_PROTOCOL_VERSION,
					clientId,
					seen: client.seen,
					pending: {
						x25519SecretB64: client.pending.x25519SecretB64,
						mlkemSeedB64: client.pending.mlkemSeedB64,
						x25519PublicB64: client.pending.x25519PublicB64
					}
				});
			}
		} catch (error) {
			logEvent('persist-attachment', [clientId, error], 'error');
		}
	}

	// The bearer ticket locates a socket but cannot outlive its active seat.
	noRoute(ticket) {
		this.meetings.unavailable(this.clients[ticket.memberId]?.channel, ticket);
	}

	repairDenied(ticket, node) {
		const channel = this.clients[ticket.memberId]?.channel;
		if (!channel) return;
		this.state.waitUntil(
			checkInterruption(this.meetings, this.env, channel, ticket.memberId, ticket.meetingId, node)
				.catch(() => {})
		);
	}

	clientScores(ticket) {
		return groupScores(this.meetings.rooms.get(this.clients[ticket.memberId]?.channel));
	}

	mediaMeta(ticket) {
		const channel = this.clients[ticket.memberId]?.channel;
		return mediaSeat(this.meetings.rooms.get(channel),ticket)?.meta;
	}

	persistMedia(ticket) {
		const channel = this.clients[ticket.memberId]?.channel;
		this.meetings.observe?.(this.meetings.rooms.get(channel));
		for (const id of this.meetings.rooms.get(channel)?.members.keys() || [])
			this._persistAttachment(id);
	}

	enforceLimit(id, blocked) {
		const channel = this.clients[id]?.channel;
		if (channel && providers(this.env).nodes.length) {
			const meta = this.meetings.rooms.get(channel)?.meta;
			if (blocked && meta?.mediaRoute === 'cloud')
				this.meetings.retireRoute(channel, meta.meetingId);
		} else if (channel) this.meetings.setDirectOnly(channel, blocked);
	}

	async checkLimit(channel) {
		const room = this.meetings.rooms.get(channel);
		if (
			!room ||
			!this.meetings.backend.metered ||
			room.checkedAt > Date.now() - (room.meta.mediaRoute ? 7000 : 20000)
		)
			return;
		room.checkedAt = Date.now();
 if (this.meetings.planActive(room)) return;
		this.meetings.observe?.(room);
		const pool = providers(this.env);
		if (pool.nodes.length) {
			const { mediaRoute, meetingId, mode } = room.meta;
			if (!meetingId && room.meta.unavailableMode) {
				const missing = room.meta.unavailableMode;
				const cloud = missing.endsWith('sfu')
					? this.env.SFU_APP_SECRET
					: this.env.TURN_KEY_API_TOKEN;
				const candidate = await chooseRoute(this.env, missing, !!cloud);
				if (
					candidate &&
					room === this.meetings.rooms.get(channel) &&
					room.meta.unavailableMode === missing &&
					!room.meta.meetingId
				)
					this.meetings.setDirectOnly(channel, false);
				return;
			}
			if (!mediaRoute || !meetingId) return;
			const replace = async (reason) => {
				if (room.meta.preparing?.reason === 'standby') {
					const list = await inspectPool(roomCandidates(pool, room));
					if (room.meta.meetingId !== meetingId || this.meetings.rooms.get(channel) !== room) return;
					const spare = readyTarget(room, list, mediaRoute, reason === 'unreachable' || reason === 'off');
					if (spare && this.meetings.migrate(channel, meetingId, mediaRoute, spare, reason)) return;
				}
				const next = await chooseRoute(
					this.env,
					mode,
					Boolean(mode.endsWith('sfu') ? this.env.SFU_APP_SECRET : this.env.TURN_KEY_API_TOKEN),
					meetingId,
					mediaRoute,
					Array.from(room.members.values()).filter((m) => m.lease).length,
					groupScores(room)
				);
				this.meetings.migrate(channel, meetingId, mediaRoute, next, reason);
			};
			if (mediaRoute === 'cloud') {
				try {
					const r = await budgetSnapshot(this.env);
					if (r.blocked || r.account.turnBytes + r.account.sfuBytes >= 900e9)
						await replace('budget');
				} catch {
					/* Missing analytics never enables issuance. */
				}
			} else {
				const activePool = roomCandidates(pool, room);
				const node = activePool.find((n) => n.id === mediaRoute);
				const split = routeSet(room);
				const all = split.size > 1 ? await inspectPool(activePool, { scope: meetingId }) : null;
				const health = all ? all.find((r) => r.id === mediaRoute) : node && (await inspectNode(node));
				if (this.meetings.rooms.get(channel)?.meta.meetingId !== meetingId) return;
				if (health?.maintenance || all?.some((n) => n.maintenance)) {
					const reports = all || await inspectPool(activePool, { known: health });
					const destination = maintenanceTarget(room, reports);
					if (destination) {
						this.meetings.migrate(channel, meetingId, mediaRoute, destination, 'maintenance', new Map());
						return;
					}
				}
				if (all && all.some((n) => split.has(n.id) && (!eligible(n, 'sfu', true) || n.bridgeFailure))) {
					if ((room.failures = (room.failures || 0) + 1) < 2) return;
					const target = recoveryTarget(room, all, undefined, true);
					if (target) this.meetings.migrate(channel, meetingId, mediaRoute, target, 'bridge', new Map());
					else await replace('unreachable');
					return;
				}
				if (health && eligible(health, mode.endsWith('sfu') ? 'sfu' : 'turn', true)) {
					room.failures = 0;
					if (split.size > 1) {
						const spare = cascadeStandby(room, all);
						if (spare) {
							reserveStandby(this.meetings, channel, room, all, spare);
							return;
						}
					}
					const group = groupScores(room);
					const retry = retryStandby(room);
					if (reconsider(room, group) || retry) {
						const reports = all || await inspectPool(activePool, { known: health });
						if (this.meetings.rooms.get(channel) !== room || room.meta.meetingId !== meetingId ||
							!group || room.meta.checkedSamples !== group.count || this.meetings.planActive(room)) return;
						const plan = !retry && topology(activePool, reports, room);
						if (plan) {
							this.meetings.migrate(channel, meetingId, mediaRoute, plan.primary, plan.reason, plan.routes);
							return;
						}
						if (split.size > 1) return;
						const preferred = !retry && groupUpgrade(reports, room, group);
						if (preferred) {
							this.meetings.migrate(channel, meetingId, mediaRoute, preferred, 'quality');
						} else {
							const standby = standbyTarget(room, reports, retry);
							if (standby) reserveStandby(this.meetings, channel, room, reports, standby);
						}
					}
				} else if (
					!node ||
					health?.state === 'off' ||
					health?.exhausted ||
					(room.failures = (room.failures || 0) + 1) >= 2
				)
					await replace(
						health?.state === 'off' ? 'off' : health?.exhausted ? 'limit' : 'unreachable'
					);
			}
			return;
		}
		let blocked = true;
		try {
			blocked = (await budgetSnapshot(this.env)).blocked;
		} catch {
			// A failed analytics request blocks issuance but cannot signal exhaustion.
			return;
		}
		if (this.meetings.rooms.get(channel) === room) this.meetings.setDirectOnly(channel, blocked);
	}

	activePermit(ticket) {
		const client = this.clients[ticket.memberId];
		if (ticket.objectId !== this.objectId || ticket.expires <= Date.now() || client?.connection?.readyState !== 1)
			return null;
		const seat=mediaSeat(this.meetings.rooms.get(client.channel),ticket);
 const lease=seat?.lease;
		if (!lease || lease.epoch !== ticket.epoch || lease.until !== ticket.expires ||
			seat.meta.meetingId !== ticket.meetingId || seat.meta.mode !== ticket.mode ||
			(!seat.meta.authorized && this.env.CALL_HOST_ACCESS !== 'public')) return null;
		return lease;
	}

	savePermit(ticket) {
		this._persistAttachment(ticket.memberId);
	}

	sourceRoute(ticket,sid){
 const src=findSource(this.meetings.rooms.get(this.clients[ticket.memberId]?.channel),ticket,sid);return src&&this.clients[src.member]?.connection.readyState===1?src:null;
 }
isRoomSession(ticket,sessionId){
 return !!this.sourceRoute(ticket,sessionId);
 }

	async fetch(request) {
		if (this.collect) return this.collect(request);
		const url = new URL(request.url);
		if (url.pathname.startsWith('/api/calls/')) {
			if (this.initPromise) await this.initPromise;
			return handleCallRequest(request, this.env, url, this);
		}
		const upgradeHeader = request.headers.get('Upgrade');
		if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
			return new Response('Expected WebSocket Upgrade', { status: 426 });
		}

		if (!isAllowedWebSocketOrigin(request, url)) {
			return new Response('Forbidden WebSocket Origin', { status: 403 });
		}

		if (this.initPromise) {
			try {
				await this.initPromise;
			} finally {
				this.initPromise = null;
			}
		}

		if (this.keyRotationPromise) {
			await this.keyRotationPromise;
		}

		// Clean up expired connections and finish any pending identity rotation BEFORE accepting
		await this.cleanupOldConnections();

		if (this.keyRotationPromise) {
			await this.keyRotationPromise;
		}

		if (!this.identity) {
			await this.initIdentity();
		}

		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);

		if (this.state && typeof this.state.acceptWebSocket === 'function') {
			this.state.acceptWebSocket(server);
			const registered = this._registerClient(server, { hibernated: true });
			if (registered) {
				this.sendMessage(server, registered.helloWire);
			}
		} else {
			this.handleSession(server);
		}

		return new Response(null, {
			status: 101,
			webSocket: client
		});
	}

	_registerClient(connection, { hibernated = false } = {}) {
		const clientId = generateClientId();
		if (!clientId || this.clients[clientId] || !this.identity) {
			this.closeConnection(connection);
			return null;
		}

		let hello;
		try {
			hello = createServerHello({ clientId, identity: this.identity });
		} catch (error) {
			logEvent('create-server-hello', [clientId, error], 'error');
			this.closeConnection(connection);
			return null;
		}

		logEvent('connection', clientId, 'debug');
		this.clients[clientId] = {
			connection,
			clientId,
			seen: getTime(),
			channel: null,
			pending: hello.pending,
			ephemeralMlkemSecret: hello.ephemeralMlkemSecret,
			c2sKey: null,
			s2cKey: null,
			sendSeq: 0,
			lastRecvSeq: 0,
			hibernated
		};
		this.socketToClientId.set(connection, clientId);

		if (hibernated) {
			this._persistAttachment(clientId);
		}

		return { clientId, helloWire: hello.wire };
	}

	// Non-hibernation WebSocket handler (direct mock sockets without state.acceptWebSocket)
	handleSession(connection) {
		connection.accept();

		const registered = this._registerClient(connection, { hibernated: false });
		if (!registered) {
			return;
		}
		const { clientId, helloWire } = registered;

		// Register listeners synchronously right after accept() so no early frame is dropped
		connection.addEventListener('message', async (event) => {
			await this._handleSocketMessage(clientId, event.data);
		});

		connection.addEventListener('close', (event) => {
			logEvent('close', [clientId, event], 'debug');
			this.removeClient(clientId);
		});

		connection.addEventListener('error', (event) => {
			logEvent('error', [clientId, event], 'error');
			this.removeClient(clientId, { closeSocket: true });
		});

		logEvent('sending-server-hello', clientId, 'debug');
		this.sendMessage(connection, helloWire);
	}

	// Durable Object WebSocket Hibernation lifecycle handlers
	async webSocketMessage(ws, message) {
		if (this.initPromise) {
			try {
				await this.initPromise;
			} finally {
				this.initPromise = null;
			}
		}
		const clientId = this.socketToClientId.get(ws);
		if (!clientId || !this.clients[clientId]) {
			this.closeConnection(ws);
			return;
		}
		await this._handleSocketMessage(clientId, message);
	}

	async webSocketClose(ws, code, reason, _wasClean) {
		if (this.initPromise) {
			try {
				await this.initPromise;
			} finally {
				this.initPromise = null;
			}
		}
		const clientId = this.socketToClientId.get(ws);
		logEvent('close', [clientId, code], 'debug');
		if (clientId) {
			this.removeClient(clientId);
		}
		// Under DO WebSocket Hibernation, the runtime requires explicitly echoing the
		// RFC 6455 Close control frame with a valid status code (1000 or 3000-4999).
		const echoCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
		try {
			ws.close(echoCode, typeof reason === 'string' ? reason : '');
		} catch (error) {
			logEvent('closeConnection', error, 'error');
		}
	}

	async webSocketError(ws, error) {
		if (this.initPromise) {
			try {
				await this.initPromise;
			} finally {
				this.initPromise = null;
			}
		}
		const clientId = this.socketToClientId.get(ws);
		logEvent('error', [clientId, error], 'error');
		if (clientId) {
			this.removeClient(clientId, { closeSocket: true });
		} else {
			this.closeConnection(ws);
		}
	}

	async _handleSocketMessage(clientId, message) {
		const client = this.clients[clientId];
		if (!isString(message) || !client) {
			return;
		}

		if (
			message.length > MAX_WS_MESSAGE_BYTES ||
			Buffer.byteLength(message, 'utf8') > MAX_WS_MESSAGE_BYTES
		) {
			return;
		}

		client.seen = getTime();

		if (message === 'ping') {
			this.sendMessage(client.connection, 'pong');
			return;
		}

		// Complete 1-RTT Relay PQ v3 handshake (client-hello)
		if (!client.c2sKey) {
			if (message.length > MAX_CLIENT_HELLO_BYTES || !client.pending) {
				this.removeClient(clientId, { closeSocket: true });
				return;
			}

			let clientHelloObj;
			try {
				clientHelloObj = JSON.parse(message);
			} catch {
				this.removeClient(clientId, { closeSocket: true });
				return;
			}

			const pending = client.pending;
			const ephemeralMlkemSecret = client.ephemeralMlkemSecret;
			client.pending = null;
			client.ephemeralMlkemSecret = null;

			const session = completeServerHandshake({
				clientId,
				pending,
				clientHelloObj,
				ephemeralMlkemSecret
			});

			if (!session || !this.clients[clientId]) {
				if (session) {
					zeroBytes(session.c2sKey, session.s2cKey);
				}
				this.removeClient(clientId, { closeSocket: true });
				return;
			}

			client.c2sKey = session.c2sKey;
			client.s2cKey = session.s2cKey;
			client.sendSeq = 0;
			client.lastRecvSeq = 0;
			this._persistAttachment(clientId);
			return;
		}

		this.processEncryptedMessage(clientId, message);
	}

	_sendEncryptedToClient(targetClientId, messageObj) {
		const client = this.clients[targetClientId];
		if (
			!client ||
			!client.connection ||
			!(client.s2cKey instanceof Uint8Array) ||
			client.connection.readyState !== 1
		) {
			return false;
		}
		try {
			const nextSeq = client.sendSeq + 1;
			const encrypted = encryptRelayMessage(messageObj, {
				key: client.s2cKey,
				seq: nextSeq,
				clientId: targetClientId,
				dir: 's2c'
			});
			client.connection.send(encrypted);
			client.sendSeq = nextSeq;
			this._persistAttachment(targetClientId);
			return true;
		} catch (error) {
			logEvent('sendEncryptedToClient', [targetClientId, error], 'error');
			return false;
		}
	}

	processEncryptedMessage(clientId, message) {
		const client = this.clients[clientId];
		if (!client || !(client.c2sKey instanceof Uint8Array)) {
			return;
		}

		let decrypted = null;
		try {
			const result = decryptRelayMessage(message, {
				key: client.c2sKey,
				lastRecvSeq: client.lastRecvSeq,
				clientId,
				dir: 'c2s'
			});
			if (!result) {
				return;
			}

			client.lastRecvSeq = result.seq;
			this._persistAttachment(clientId);
			decrypted = result.payload;

			if (!isObject(decrypted) || !isString(decrypted.a)) {
				return;
			}

			const action = decrypted.a;
			if (action === 'redeem' && !client.channel) {
				this.meetings.redeem(clientId, decrypted);
			} else if (action === 'j') {
				this.handleJoinChannel(clientId, decrypted);
			} else if (action === 'meeting') {
				if (decrypted.op === 'budget') {
					this.state.waitUntil(
						decrypted.interruption
							? checkInterruption(this.meetings, this.env, client.channel, clientId, decrypted.interruption)
							: this.checkLimit(client.channel)
					);
				} else if (decrypted.op === 'traffic') {
					const member = this.meetings.rooms.get(client.channel)?.members.get(clientId);
					const task = recordTraffic(this.env, member, decrypted.bytes);
					if (task) this.state.waitUntil(task.catch(() => {}));
				} else this.meetings.command(client.channel, clientId, decrypted);
			} else if (action === 'c') {
				this.handleClientMessage(clientId, decrypted);
			} else if (action === 'w') {
				this.handleChannelMessage(clientId, decrypted);
			}
		} catch (error) {
			logEvent('process-encrypted-message', [clientId, error], 'error');
		} finally {
			decrypted = null;
		}
	}

	handleJoinChannel(clientId, decrypted) {
		const client = this.clients[clientId];
		if (
			!client ||
			!isString(decrypted.p) ||
			Buffer.byteLength(decrypted.p, 'utf8') > MAX_CHANNEL_NAME_BYTES ||
			Buffer.byteLength(JSON.stringify(decrypted.p), 'utf8') > 512 ||
			client.channel
		) {
			return;
		}

		try {
			const channel = decrypted.p;
			client.channel = channel;

			if (!this.channels[channel]) {
				this.channels[channel] = [clientId];
			} else {
				this.channels[channel].push(clientId);
			}

			this._persistAttachment(clientId);
			this.broadcastMemberList(channel);
			this.meetings.connect(channel, clientId, decrypted);
		} catch (error) {
			logEvent('message-join', [clientId, error], 'error');
		}
	}

	handleClientMessage(clientId, decrypted) {
		const sender = this.clients[clientId];
		if (!sender || !isString(decrypted.p) || !isString(decrypted.c) || !sender.channel) {
			return;
		}

		try {
			const channel = sender.channel;
			const targetClient = this.clients[decrypted.c];

			if (this.isClientInChannel(targetClient, channel)) {
				const messageObj = {
					a: 'c',
					p: decrypted.p,
					c: clientId
				};
				this._sendEncryptedToClient(decrypted.c, messageObj);
				messageObj.p = null;
			}
		} catch (error) {
			logEvent('message-client', [clientId, error], 'error');
		}
	}

	handleChannelMessage(clientId, decrypted) {
		const sender = this.clients[clientId];
		if (!sender || !isObject(decrypted.p) || !sender.channel) {
			return;
		}

		try {
			const channel = sender.channel;
			const validMembers = Object.keys(decrypted.p).filter((member) => {
				const targetClient = this.clients[member];
				return isString(decrypted.p[member]) && this.isClientInChannel(targetClient, channel);
			});

			for (const member of validMembers) {
				const messageObj = {
					a: 'c',
					p: decrypted.p[member],
					c: clientId
				};
				this._sendEncryptedToClient(member, messageObj);
				messageObj.p = null;
			}
		} catch (error) {
			logEvent('message-channel', [clientId, error], 'error');
		}
	}

	broadcastMemberList(channel) {
		try {
			const members = this.channels[channel];
			if (!Array.isArray(members)) {
				return;
			}

			for (const member of members) {
				const client = this.clients[member];
				if (this.isClientInChannel(client, channel)) {
					const messageObj = {
						a: 'l',
						s: member,
						p: members.filter((value) => value !== member)
					};
					this._sendEncryptedToClient(member, messageObj);
					messageObj.p = null;
				}
			}
		} catch (error) {
			logEvent('broadcast-member-list', error, 'error');
		}
	}

	isClientInChannel(client, channel) {
		return Boolean(
			client &&
				client.connection &&
				client.c2sKey instanceof Uint8Array &&
				client.s2cKey instanceof Uint8Array &&
				client.channel &&
				client.channel === channel
		);
	}

	sendMessage(connection, message) {
		try {
			if (connection && connection.readyState === 1) {
				connection.send(message);
			}
		} catch (error) {
			logEvent('sendMessage', error, 'error');
		}
	}

	closeConnection(connection) {
		try {
			if (connection && typeof connection.close === 'function') {
				connection.close();
			}
		} catch (error) {
			logEvent('closeConnection', error, 'error');
		}
	}

	removeClient(clientId, { closeSocket = false } = {}) {
		const client = this.clients[clientId];
		if (!client) {
			return false;
		}

		const { channel, connection } = client;
		zeroBytes(client.ephemeralMlkemSecret, client.c2sKey, client.s2cKey);
		client.ephemeralMlkemSecret = null;
		client.pending = null;
		client.c2sKey = null;
		client.s2cKey = null;

		if (connection) {
			this.socketToClientId.delete(connection);
		}
		delete this.clients[clientId];
		this.meetings.disconnect(channel, clientId);

		if (channel && Array.isArray(this.channels[channel])) {
			const members = this.channels[channel];
			const memberIndex = members.indexOf(clientId);
			if (memberIndex !== -1) {
				members.splice(memberIndex, 1);
			}

			if (members.length === 0) {
				delete this.channels[channel];
			} else if (memberIndex !== -1) {
				this.broadcastMemberList(channel);
			}
		}

		if (closeSocket && connection) {
			this.closeConnection(connection);
		}

		if (Object.keys(this.clients).length === 0 && Object.keys(this.channels).length === 0) {
			const rotationPromise = this.checkPendingKeyRotation();
			if (this.state && typeof this.state.waitUntil === 'function') {
				this.state.waitUntil(rotationPromise);
			}
		}

		return true;
	}

	async checkPendingKeyRotation() {
		if (this.keyRotationPromise) {
			return this.keyRotationPromise;
		}

		if (
			Object.keys(this.clients).length !== 0 ||
			Object.keys(this.channels).length !== 0 ||
			!this.state ||
			!this.state.storage
		) {
			return;
		}

		this.keyRotationPromise = (async () => {
			try {
				const pendingRotation = await this.state.storage.get('pendingKeyRotation');
				if (
					pendingRotation &&
					Object.keys(this.clients).length === 0 &&
					Object.keys(this.channels).length === 0
				) {
					await this.state.storage.delete(IDENTITY_STORAGE_KEY);
					await this.state.storage.delete('pendingKeyRotation');
					if (this.identity) {
						zeroBytes(this.identity.secretKey);
					}
					this.identity = null;
					await this.initIdentity({ allowRotate: false });
				}
			} catch (error) {
				logEvent('pending-key-rotation', error, 'error');
			} finally {
				this.keyRotationPromise = null;
			}
		})();

		return this.keyRotationPromise;
	}

	async cleanupOldConnections() {
		const seenThreshold = getTime() - this.config.seenTimeout;
		const clientsToRemove = [];

		for (const clientId of Object.keys(this.clients)) {
			const client = this.clients[clientId];
			const isEstablished = Boolean(
				client.c2sKey instanceof Uint8Array && client.s2cKey instanceof Uint8Array
			);
			// Under DO WebSocket Hibernation, edge auto-response answers 'ping' without waking DO,
			// so only evict unauthenticated pending handshakes for idle `seen`.
			if ((this.hibernationEnabled || client.hibernated) && isEstablished) {
				continue;
			}
			if (client.seen < seenThreshold) {
				clientsToRemove.push(clientId);
			}
		}

		let removedCount = 0;
		for (const clientId of clientsToRemove) {
			logEvent('connection-seen', clientId, 'debug');
			if (this.removeClient(clientId, { closeSocket: true })) {
				removedCount += 1;
			}
		}

		if (Object.keys(this.clients).length === 0 && Object.keys(this.channels).length === 0) {
			await this.checkPendingKeyRotation();
		}

		return removedCount;
	}
}
