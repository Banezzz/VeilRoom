// NodeCrypt core cryptographic client for secure chat (Full Post-Quantum E2EE v2 + Relay PQ v3)

import { persistItem } from './util.storage.js';
import {
	CIPHER_SUITE_LABEL,
	deriveRoomPasswordKey,
	createInitiatorKeys,
	respondToInitiator,
	completeInitiatorHandshake,
	derivePeerSessionKeys,
	encryptPeerMessage,
	decryptPeerMessage,
	encodePqInit,
	encodePqResp,
	parsePqHandshake
} from './crypto.pq.js';
import {
	sha256Hex,
	computeRoomShardKey,
	processServerHello,
	encryptRelayMessage,
	decryptRelayMessage,
	zeroBytes
} from '../../shared/relay-crypto.js';

// Keep each outbound frame within the Cloudflare Worker WebSocket frame cap (512 KB)
const MAX_SERVER_FRAME_BYTES = 512 * 1024;
// Account for AES-256-GCM tag + Base64 expansion (4/3) plus r3 header and IV overhead
const MAX_BATCH_PLAIN_BYTES = 380 * 1024;

function buildShardWsUrl(baseAddress, channelHash) {
	const shard = computeRoomShardKey(channelHash);
	const str = String(baseAddress || '');
	try {
		const parsed = new URL(str);
		parsed.searchParams.set('r', shard);
		return parsed.toString();
	} catch {
		try {
			const rel = new URL(str, 'https://placeholder.invalid');
			rel.searchParams.set('r', shard);
			return `${rel.pathname}${rel.search}${rel.hash}`;
		} catch {
			const hashIdx = str.indexOf('#');
			const withoutHash = hashIdx === -1 ? str : str.slice(0, hashIdx);
			const hashSuffix = hashIdx === -1 ? '' : str.slice(hashIdx);
			const sep = withoutHash.includes('?') ? '&' : '?';
			return `${withoutHash}${sep}r=${shard}${hashSuffix}`;
		}
	}
}

// Main NodeCrypt class for secure communication
class NodeCrypt {
	// Redeem over an authenticated relay connection before joining any room.
	// The fragment and password never enter this exchange.
	static redeem(config, channel, code) {
		return new Promise((resolve, reject) => {
			const client = new NodeCrypt(config);
			const finish = (share) => {
				clearTimeout(timer);
				client.redemption = null;
				client.destruct();
				if (typeof share === 'string' && /^[a-f0-9]{64}$/.test(share)) resolve(share);
				else reject(new Error('Invite unavailable'));
			};
			const timer = setTimeout(() => finish(null), 15000);
			client.credentials = { channel };
			client.redemption = { code, finish };
			client.callbacks.onServerClosed = () => finish(null);
			if (!client.connect()) finish(null);
		});
	}

	constructor(config = {}, callbacks = {}) {
		this.config = {
			serverSigPub: config.serverSigPub || '',
			meetingPolicy: config.meetingPolicy,
			onlineInvite: config.onlineInvite === true,
			wsAddress: config.wsAddress || '',
			reconnectDelay: config.reconnectDelay || 3000,
			pingInterval: config.pingInterval || 20000,
			debug: config.debug || false
		};
		// Exponential backoff reconnection settings
		this.reconnectAttempts = 0;
		this.maxReconnectAttempts = 10;
		this.baseReconnectDelay = 1000;
		this.maxReconnectDelay = 30000;
		this.callbacks = {
			chooseNickname: callbacks.chooseNickname || null,
			onNicknameChanged: callbacks.onNicknameChanged || null,
			onServerClosed: callbacks.onServerClosed || null,
			onServerSecured: callbacks.onServerSecured || null,
			onClientSecured: callbacks.onClientSecured || null,
			onClientList: callbacks.onClientList || null,
			onClientMessage: callbacks.onClientMessage || null,
			onCallSignal: callbacks.onCallSignal || null,
			onReaction: callbacks.onReaction || null,
			onMeeting: callbacks.onMeeting || null,
			onReconnectFailed: callbacks.onReconnectFailed || null,
			onClientDecryptFailed: callbacks.onClientDecryptFailed || null
		};
		this.SERVER_KEY_STORAGE = 'nodecrypt_server_key';
		this.serverC2sKey = null;
		this.serverS2cKey = null;
		this.serverSendSeq = 0;
		this.serverLastRecvSeq = 0;
		this.clientId = null;
		this.passwordKey = null;
		this.passwordKeyPromise = null;
		this._messageQueue = Promise.resolve();
		this.credentials = null;
		this.connection = null;
		this.reconnect = null;
		this.ping = null;
		this.closeNotified = false;
		this.channel = Object.create(null);

		this.setCredentials = this.setCredentials.bind(this);
		this.connect = this.connect.bind(this);
		this.destruct = this.destruct.bind(this);
		this.onOpen = this.onOpen.bind(this);
		this.onMessage = this.onMessage.bind(this);
		this.onError = this.onError.bind(this);
		this.onClose = this.onClose.bind(this);
		this.logEvent = this.logEvent.bind(this);
		this.isOpen = this.isOpen.bind(this);
		this.isClosed = this.isClosed.bind(this);
		this.startReconnect = this.startReconnect.bind(this);
		this.stopReconnect = this.stopReconnect.bind(this);
		this.startPing = this.startPing.bind(this);
		this.stopPing = this.stopPing.bind(this);
		this.disconnect = this.disconnect.bind(this);
		this.sendMessage = this.sendMessage.bind(this);
		this.sendChannelMessage = this.sendChannelMessage.bind(this);
		this.sendPrivateMessage = this.sendPrivateMessage.bind(this);
		this.isPeerSecured = this.isPeerSecured.bind(this);
		this.getPeerSafetyNumber = this.getPeerSafetyNumber.bind(this);
		this.encryptServerMessage = this.encryptServerMessage.bind(this);
		this.decryptServerMessage = this.decryptServerMessage.bind(this);
	}

	_hasServerSession() {
		return Boolean(
			this.serverC2sKey instanceof Uint8Array &&
				this.serverS2cKey instanceof Uint8Array &&
				this.isString(this.clientId)
		);
	}

	_wipeServerKeys() {
		zeroBytes(this.serverC2sKey, this.serverS2cKey);
		this.serverC2sKey = null;
		this.serverS2cKey = null;
		this.serverSendSeq = 0;
		this.serverLastRecvSeq = 0;
	}

	_isStaleSocket(socket, event) {
		const source = socket || (event && (event.currentTarget || event.target)) || null;
		return Boolean(source && this.connection !== source);
	}

	_detachAndCloseSocket(socket) {
		if (!socket) {
			return;
		}
		socket.onopen = null;
		socket.onmessage = null;
		socket.onerror = null;
		socket.onclose = null;
		try {
			if (typeof socket.removeAllListeners === 'function') {
				socket.removeAllListeners();
			}
		} catch (error) {
			this.logEvent('_detachAndCloseSocket', error, 'error');
		}
		try {
			if (typeof socket.close === 'function' && socket.readyState !== WebSocket.CLOSED) {
				socket.close();
			}
		} catch (error) {
			this.logEvent('_detachAndCloseSocket', error, 'error');
		}
	}

	// Zero ephemeral and session keys held for a single peer
	_wipePeer(peer) {
		if (!peer || typeof peer !== 'object') {
			return;
		}
		if (peer.initKeys) {
			zeroBytes(peer.initKeys.x25519Secret, peer.initKeys.mlkemSecret);
			peer.initKeys = null;
		}
		zeroBytes(peer.sendKey, peer.recvKey);
		peer.sendKey = null;
		peer.recvKey = null;
	}

	// Zero keys for all peers in the current channel
	_wipeAllPeers() {
		for (const peerId of Object.keys(this.channel)) {
			this._wipePeer(this.channel[peerId]);
		}
		this.channel = Object.create(null);
	}

	// Ensure the room PBKDF2 password key has resolved for the CURRENT credentials
	async ensurePasswordKey() {
		while (this.passwordKeyPromise) {
			const pending = this.passwordKeyPromise;
			const derived = await pending;
			if (!this.credentials) {
				if (derived instanceof Uint8Array) {
					zeroBytes(derived);
				}
				return null;
			}
			if (this.passwordKeyPromise === pending) {
				if (derived instanceof Uint8Array && derived.length === 32) {
					this.passwordKey = derived;
				}
				return this.passwordKey;
			}
			if (derived instanceof Uint8Array) {
				zeroBytes(derived);
			}
		}
		if (!this.credentials) {
			return null;
		}
		if (this.passwordKey instanceof Uint8Array && this.passwordKey.length === 32) {
			return this.passwordKey;
		}
		const emptyKey = new Uint8Array(32);
		this.passwordKey = emptyKey;
		return emptyKey;
	}

	// Set user credentials (username, channel, password)
	setCredentials(username, channel, password, generated = false) {
		this.logEvent('setCredentials');
		try {
			const channelHash = sha256Hex(channel);
			if (this.passwordKey instanceof Uint8Array) {
				zeroBytes(this.passwordKey);
			}
			this.passwordKey = null;
			this.credentials = {
				username,
				generated,
				channel: channelHash
			};
			const promise = deriveRoomPasswordKey(password || '', channelHash).then((key) => {
				if (this.credentials && this.passwordKeyPromise === promise) {
					this.passwordKey = key;
					return key;
				}
				if (key instanceof Uint8Array) {
					zeroBytes(key);
				}
				return null;
			});
			this.passwordKeyPromise = promise;
		} catch (error) {
			this.logEvent('setCredentials', error, 'error');
			return false;
		}
		return true;
	}

	// Connect to the relay server with per-room double-hashed shard query parameter
	connect() {
		if (!this.credentials) {
			return false;
		}
		const previousSocket = this.connection;
		this.connection = null;
		this._detachAndCloseSocket(previousSocket);

		// Reuse a bounded set of relay shards for short-lived invitation exchanges.
		// The URL identifies only a bucket, never the invite or its private channel.
		const routing = this.config.onlineInvite
			? sha256Hex('VeilRoom/online-invite/v1/bucket/' + this.credentials.channel.slice(0, 2))
			: this.credentials.channel;
		const targetUrl = buildShardWsUrl(this.config.wsAddress, routing);
		this.logEvent('connect', targetUrl);
		this.stopReconnect();
		this.stopPing();
		this._wipeServerKeys();
		this.clientId = null;
		this.closeNotified = false;
		this._messageQueue = Promise.resolve();
		this._wipeAllPeers();
		this._clearIntroduction();
		try {
			const socket = new WebSocket(targetUrl);
			this.connection = socket;
			socket.onopen = (event) => this.onOpen(event, socket);
			socket.onmessage = (event) => this.onMessage(event, socket);
			socket.onerror = (event) => this.onError(event, socket);
			socket.onclose = (event) => this.onClose(event, socket);
		} catch (error) {
			this.logEvent('connect', error, 'error');
			return false;
		}
		return true;
	}

	// Clean up and disconnect
	destruct() {
		this.logEvent('destruct');
		this.stopReconnect();
		this.stopPing();
		this.reconnect = null;
		this.ping = null;
		this.config = {
			serverSigPub: '',
			wsAddress: '',
			reconnectDelay: 3000,
			pingInterval: 15000,
			debug: false
		};
		this._clearIntroduction();
		this.callbacks.chooseNickname = null;
		this.callbacks.onNicknameChanged = null;
		this.callbacks.onServerClosed = null;
		this.callbacks.onServerSecured = null;
		this.callbacks.onClientSecured = null;
		this.callbacks.onClientList = null;
		this.callbacks.onClientMessage = null;
		this.callbacks.onCallSignal = null;
		this.callbacks.onReaction = null;
		this.callbacks.onMeeting = null;
		this.meetingResume = null;
		this.callbacks.onReconnectFailed = null;
		this.callbacks.onClientDecryptFailed = null;
		this.closeNotified = true;
		this._wipeServerKeys();
		this.clientId = null;
		if (this.passwordKey instanceof Uint8Array) {
			zeroBytes(this.passwordKey);
		}
		this.passwordKey = null;
		this.passwordKeyPromise = null;
		this._messageQueue = Promise.resolve();
		this.credentials = null;
		const previousSocket = this.connection;
		this.connection = null;
		this._detachAndCloseSocket(previousSocket);
		this._wipeAllPeers();
		return true;
	}

	// WebSocket open event handler
	async onOpen(event, socket = null) {
		if (this._isStaleSocket(socket, event)) {
			return;
		}
		const activeSocket = socket || this.connection;
		this.logEvent('onOpen');
		this.reconnectAttempts = 0;
		this.closeNotified = false;
		this.startPing();
		try {
			const passwordKey = await this.ensurePasswordKey();
			if (
				!this.credentials ||
				!passwordKey ||
				(activeSocket && this.connection !== activeSocket) ||
				!this.isOpen()
			) {
				return;
			}
		} catch (error) {
			this.logEvent('onOpen', error, 'error');
		}
	}

	// Serialize incoming WebSocket frames so async crypto steps never reorder handshakes or counters
	onMessage(event, socket = null) {
		if (this._isStaleSocket(socket, event)) {
			return Promise.resolve();
		}
		const activeSocket = socket || this.connection;
		this._messageQueue = this._messageQueue
			.then(() => this._processMessage(event, activeSocket))
			.catch((error) => {
				this.logEvent('onMessage', error, 'error');
			});
		return this._messageQueue;
	}

	// WebSocket message event handler (serialized)
	async _processMessage(event, activeSocket = null) {
		if (activeSocket && this.connection !== activeSocket) {
			return;
		}
		if (!event || !this.isString(event.data)) {
			return;
		}
		if (event.data === 'pong') {
			return;
		}
		this.logEvent('onMessage');

		// 1-RTT Relay PQ v3 handshake: server sends signed server-hello first
		if (!this._hasServerSession()) {
			if (!this.credentials) {
				return;
			}
			let data;
			try {
				data = JSON.parse(event.data);
			} catch {
				return;
			}
			const handshake = processServerHello(data);
			if (!handshake) {
				this.logEvent('onMessage-server-hello', 'Rejected invalid or tampered server-hello', 'error');
				return;
			}
			if (!this.credentials || (activeSocket && this.connection !== activeSocket) || !this.isOpen()) {
				zeroBytes(handshake.c2sKey, handshake.s2cKey);
				return;
			}

			this.clientId = handshake.clientId;
			this.serverC2sKey = handshake.c2sKey;
			this.serverS2cKey = handshake.s2cKey;
			this.serverSendSeq = 0;
			this.serverLastRecvSeq = 0;
			if (!this.config.onlineInvite) this._persistServerKey(handshake.sigPub);

			const sentHello = this.sendMessage(handshake.clientHelloWire);
			if (this.redemption) {
				if (!sentHello || !this._sendServerPayload({
					a: 'redeem', channel: this.credentials.channel, code: this.redemption.code
				})) this.redemption.finish(null);
				return;
			}
			const sentJoin = sentHello && this._sendServerPayload({
				a: 'j',
				p: this.credentials.channel,
				...(this.callbacks.onMeeting ? {
					meet: 1, policy: this.config.meetingPolicy, resume: this.meetingResume
				} : {})
			});
			if (sentJoin && this.callbacks.chooseNickname) this.introduction = { earlier: null };
			if (sentJoin && this.callbacks.onServerSecured) {
				try {
					this.callbacks.onServerSecured();
				} catch (error) {
					this.logEvent('onMessage-server-secured-callback', error, 'error');
				}
			}
			return;
		}

		// Strictly require authenticated r3| AES-256-GCM frames with monotonic sequence numbers
		const serverResult = decryptRelayMessage(event.data, {
			key: this.serverS2cKey,
			lastRecvSeq: this.serverLastRecvSeq,
			clientId: this.clientId,
			dir: 's2c'
		});
		if (!serverResult) {
			return;
		}
		this.serverLastRecvSeq = serverResult.seq;
		const serverDecrypted = serverResult.payload;
		this.logEvent('onMessage-server-decrypted');
		if (!this.isObject(serverDecrypted) || !this.isString(serverDecrypted.a)) {
			return;
		}

		if (this.redemption) {
			if (serverDecrypted.a === 'redeem') this.redemption.finish(serverDecrypted.share);
			return;
		}
		if (serverDecrypted.a === 'meeting' && this.callbacks.onMeeting) {
			if (typeof serverDecrypted.resume === 'string') this.meetingResume = serverDecrypted.resume;
			this.callbacks.onMeeting(serverDecrypted);
			return;
		}
		if (serverDecrypted.a === 'l' && this.isArray(serverDecrypted.p)) {
			this._handleMemberList(serverDecrypted);
			return;
		}

		if (
			serverDecrypted.a === 'c' &&
			this.isString(serverDecrypted.p) &&
			this.isString(serverDecrypted.c)
		) {
			await this._handlePeerFrame(serverDecrypted.c, serverDecrypted.p, activeSocket);
		}
	}

	// Send a single r3|-encrypted control frame to the relay server with monotonic seq commit
	_sendServerPayload(messageObj) {
		if (!this._hasServerSession() || !this.isOpen()) {
			return false;
		}
		const nextSeq = this.serverSendSeq + 1;
		const frame = this.encryptServerMessage(messageObj, { seq: nextSeq });
		if (!frame || frame.length > MAX_SERVER_FRAME_BYTES) {
			return false;
		}
		const sent = this.sendMessage(frame);
		if (sent) {
			this.serverSendSeq = nextSeq;
		}
		return sent;
	}

	// Process encrypted member list broadcast from relay server
	_handleMemberList(serverDecrypted) {
		try {
			if (!this.clientId && this.isString(serverDecrypted.s)) {
				this.clientId = serverDecrypted.s;
			}

			const activePeerSet = new Set(serverDecrypted.p);
			for (const peerId of Object.keys(this.channel)) {
				if (!activePeerSet.has(peerId)) {
					this._wipePeer(this.channel[peerId]);
					delete this.channel[peerId];
				}
			}

			const outboundInits = [];
			for (const peerId of serverDecrypted.p) {
				if (!this.isString(peerId) || peerId === this.clientId) {
					continue;
				}
				if (!this.channel[peerId]) {
					// Deterministic role assignment: lexicographically smaller clientId is Initiator
					if (this.clientId && this.clientId < peerId) {
						const initKeys = createInitiatorKeys();
						this.channel[peerId] = {
							state: 'init_sent',
							role: 'initiator',
							initKeys,
							username: null,
							sendKey: null,
							recvKey: null,
							sendSeq: 0,
							lastRecvSeq: 0,
							safetyNumber: null,
							cipherSuite: CIPHER_SUITE_LABEL,
							decryptFailedNotified: false
						};
						outboundInits.push([peerId, encodePqInit(initKeys.x25519Public, initKeys.mlkemPublic)]);
					} else {
						this.channel[peerId] = {
							state: 'awaiting_init',
							role: 'responder',
							initKeys: null,
							username: null,
							sendKey: null,
							recvKey: null,
							sendSeq: 0,
							lastRecvSeq: 0,
							safetyNumber: null,
							cipherSuite: CIPHER_SUITE_LABEL,
							decryptFailedNotified: false
						};
					}
				}
			}

			// Both relays send the initial roster before forwarding peer frames.
			// Waiting only for that snapshot makes concurrent joins acyclic.
			const pending = this.introduction;
			if (pending && !pending.earlier) {
				pending.earlier = Object.keys(this.channel);
				// A silent socket must not block the entire room. Only authenticated
				// introductions can reserve a name, even when the wait expires.
				pending.timer = setTimeout(() => {
					if (this.introduction === pending) this._finishIntroduction(true);
				}, 5000);
			}
			this._finishIntroduction();
			if (outboundInits.length > 0) {
				this._sendBatchedChannelEntries(outboundInits);
			}
		} catch (error) {
			this.logEvent('onMessage-list', error, 'error');
		}

		if (this.callbacks.onClientList) {
			const clients = [];
			for (const peerId of Object.keys(this.channel)) {
				if (this.isPeerSecured(peerId)) {
					const peer = this.channel[peerId];
					clients.push({
						clientId: peerId,
						username: peer.username,
						safetyNumber: peer.safetyNumber,
						cipherSuite: peer.cipherSuite
					});
				}
			}
			try {
				this.callbacks.onClientList(clients, this.clientId);
			} catch (error) {
				this.logEvent('onMessage-client-list-callback', error, 'error');
			}
		}
	}

	_clearIntroduction() {
		clearTimeout(this.introduction?.timer);
		this.introduction = null;
	}

	_introduce(peerId) {
		if (this.introduction) return;
		// A single immutable E2EE name, including for clients joining much later.
		this._sendPeerPayload(peerId, { a: 'u', p: this.credentials.username });
	}

	_finishIntroduction(expired = false) {
		const pending = this.introduction;
		if (!pending?.earlier || !this.credentials || !this.isOpen()) return;
		const earlier = pending.earlier.map(id => this.channel[id]).filter(Boolean);
		const incomplete = earlier.some(peer => !peer.username && !peer.decryptFailedNotified);
		if (!expired && incomplete) return;
		const occupied = earlier.map(peer => peer.username).filter(Boolean);
		const previous = this.credentials.username;
		const name = this.callbacks.chooseNickname(previous, occupied, {
			generated: this.credentials.generated,
			incomplete
		});
		this._clearIntroduction();
		this.credentials.username = name;
		const peers = Object.entries(this.channel);
		// Publish the final name before callbacks can send chat, files or call signals.
		for (const [id, peer] of peers) {
			if (peer.state === 'established') this._introduce(id);
		}
		if (name !== previous) {
			this.credentials.generated = true;
			this.callbacks.onNicknameChanged?.(name, incomplete);
		}
		for (const [id, peer] of peers) {
			if (peer.username) this._notifySecured(id, peer);
		}
	}

	_notifySecured(peerId, peer) {
		try {
			this.callbacks.onClientSecured?.({
				clientId: peerId,
				username: peer.username,
				safetyNumber: peer.safetyNumber,
				cipherSuite: peer.cipherSuite
			});
		} catch (error) {
			this.logEvent('onMessage-client-secured-callback', error, 'error');
		}
	}

	// Process peer-to-peer handshake or AEAD-encrypted application frame
	async _handlePeerFrame(peerId, rawPayload, activeSocket = null) {
		if (!this.isString(peerId) || peerId === this.clientId) {
			return;
		}

		let peer = this.channel[peerId];

		// Pre-establishment: accept ONLY PQ v2 handshake frames (zero downgrade to v1)
		if (!peer || peer.state !== 'established') {
			const handshake = parsePqHandshake(rawPayload);
			if (!handshake) {
				return;
			}
			if (!this.clientId || !this.credentials) {
				return;
			}

			const passwordKey = await this.ensurePasswordKey();
			if (
				!this._hasServerSession() ||
				!this.credentials ||
				(activeSocket && this.connection !== activeSocket)
			) {
				return;
			}
			peer = this.channel[peerId];

			try {
				if (handshake.type === 'pq-init') {
					// Only Responder (peerId < selfId) may accept pq-init before establishment
					if (peer && peer.state !== 'awaiting_init') {
						return;
					}
					if (!(peerId < this.clientId)) {
						return;
					}

					const resp = respondToInitiator(handshake.x25519Public, handshake.mlkemPublic);
					const session = derivePeerSessionKeys({
						channelHash: this.credentials.channel,
						initiatorId: peerId,
						responderId: this.clientId,
						initiatorX25519Pub: handshake.x25519Public,
						responderX25519Pub: resp.x25519Public,
						initiatorMlkemPub: handshake.mlkemPublic,
						mlkemCipherText: resp.mlkemCipherText,
						x25519Shared: resp.x25519Shared,
						mlkemShared: resp.mlkemShared,
						passwordKey
					});

					this.channel[peerId] = {
						state: 'established',
						role: 'responder',
						initKeys: null,
						username: null,
						sendKey: session.respToInitKey,
						recvKey: session.initToRespKey,
						sendSeq: 0,
						lastRecvSeq: 0,
						safetyNumber: session.safetyNumber,
						cipherSuite: session.cipherSuite,
						decryptFailedNotified: false
					};

					this._sendServerPayload({
						a: 'c',
						p: encodePqResp(resp.x25519Public, resp.mlkemCipherText),
						c: peerId
					});

					this._introduce(peerId);
					return;
				}

				if (handshake.type === 'pq-resp') {
					// Only Initiator (selfId < peerId) waiting in init_sent may accept pq-resp
					if (!peer || peer.state !== 'init_sent' || !peer.initKeys) {
						return;
					}
					if (!(this.clientId < peerId)) {
						return;
					}

					const initiatorX25519Pub = peer.initKeys.x25519Public;
					const initiatorMlkemPub = peer.initKeys.mlkemPublic;
					const shared = completeInitiatorHandshake(
						peer.initKeys,
						handshake.x25519Public,
						handshake.mlkemCipherText
					);
					const session = derivePeerSessionKeys({
						channelHash: this.credentials.channel,
						initiatorId: this.clientId,
						responderId: peerId,
						initiatorX25519Pub,
						responderX25519Pub: handshake.x25519Public,
						initiatorMlkemPub,
						mlkemCipherText: handshake.mlkemCipherText,
						x25519Shared: shared.x25519Shared,
						mlkemShared: shared.mlkemShared,
						passwordKey
					});

					peer.initKeys = null;
					peer.state = 'established';
					peer.sendKey = session.initToRespKey;
					peer.recvKey = session.respToInitKey;
					peer.sendSeq = 0;
					peer.lastRecvSeq = 0;
					peer.safetyNumber = session.safetyNumber;
					peer.cipherSuite = session.cipherSuite;

					this._introduce(peerId);
					return;
				}
			} catch (error) {
				this.logEvent('onMessage-client-handshake', error, 'error');
			}
			return;
		}

		// Established session: ignore duplicate/replayed handshake frames (prevent key overwrite)
		if (parsePqHandshake(rawPayload)) {
			return;
		}

		if (!this.clientId || !(peer.recvKey instanceof Uint8Array)) {
			return;
		}

		const decrypted = decryptPeerMessage(rawPayload, {
			key: peer.recvKey,
			expectedSenderId: peerId,
			expectedRecipientId: this.clientId,
			lastRecvSeq: peer.lastRecvSeq
		});
		// Never log decrypted application payloads, including media keys and ICE addresses.

		if (!decrypted || !this.isObject(decrypted.payload) || !this.isString(decrypted.payload.a)) {
			if (!peer.username && !peer.decryptFailedNotified) {
				peer.decryptFailedNotified = true;
				this._finishIntroduction();
				if (this.callbacks.onClientDecryptFailed) {
					try {
						this.callbacks.onClientDecryptFailed({
							clientId: peerId
						});
					} catch (error) {
						this.logEvent('onMessage-client-decrypt-failed-callback', error, 'error');
					}
				}
			}
			return;
		}

		peer.lastRecvSeq = decrypted.seq;
		const clientDecrypted = decrypted.payload;

		if (
			clientDecrypted.a === 'u' &&
			this.isString(clientDecrypted.p) &&
			/\S+/.test(clientDecrypted.p) &&
			!peer.username
		) {
			peer.username = clientDecrypted.p.trim();
			if (this.introduction) this._finishIntroduction();
			else this._notifySecured(peerId, peer);
			return;
		}

		if (!peer.username || this.introduction) {
			return;
		}

		// A distinct action keeps signaling out of history and invisible to legacy clients.
		if (clientDecrypted.a === 'reaction1') {
			this.callbacks.onReaction?.(peerId, clientDecrypted.d);
			return;
		}
		if (clientDecrypted.a === 'rtc1' && this.isObject(clientDecrypted.d)) {
			this.callbacks.onCallSignal?.(peerId, clientDecrypted.d);
			return;
		}

		if (
			clientDecrypted.a === 'm' &&
			this.isString(clientDecrypted.t) &&
			(this.isString(clientDecrypted.d) || this.isObject(clientDecrypted.d))
		) {
			if (this.callbacks.onClientMessage) {
				try {
					this.callbacks.onClientMessage({
						clientId: peerId,
						username: peer.username,
						type: clientDecrypted.t,
						...(Number.isSafeInteger(clientDecrypted.sentAt) ? { sentAt: clientDecrypted.sentAt } : {}),
						...(clientDecrypted.note ? { note: clientDecrypted.note } : {}),
						data: clientDecrypted.d
					});
				} catch (error) {
					this.logEvent('onMessage-client-message-callback', error, 'error');
				}
			}
		}
	}

	// Send an AEAD-encrypted v2 frame to a single established peer with monotonic seq commit/rollback
	_sendPeerPayload(peerId, payloadObj) {
		const peer = this.channel[peerId];
		if (
			!peer ||
			peer.state !== 'established' ||
			!(peer.sendKey instanceof Uint8Array) ||
			!this._hasServerSession() ||
			!this.isOpen()
		) {
			return false;
		}
		try {
			const nextPeerSeq = peer.sendSeq + 1;
			const encryptedClient = encryptPeerMessage(payloadObj, {
				key: peer.sendKey,
				seq: nextPeerSeq,
				senderId: this.clientId,
				recipientId: peerId
			});
			if (!encryptedClient) {
				return false;
			}
			const nextServerSeq = this.serverSendSeq + 1;
			const encryptedServer = this.encryptServerMessage(
				{
					a: 'c',
					p: encryptedClient,
					c: peerId
				},
				{ seq: nextServerSeq }
			);
			if (!encryptedServer || encryptedServer.length > MAX_SERVER_FRAME_BYTES) {
				return false;
			}
			const sent = this.sendMessage(encryptedServer);
			if (sent) {
				this.serverSendSeq = nextServerSeq;
				peer.sendSeq = nextPeerSeq;
			}
			return sent;
		} catch (error) {
			this.logEvent('_sendPeerPayload', error, 'error');
			return false;
		}
	}

	// Send batched { a: 'w', p: { peerId: wireStr } } frames respecting the 512 KB cap
	_sendBatchedChannelEntries(entries) {
		if (!this._hasServerSession() || !this.isOpen() || entries.length === 0) {
			return false;
		}
		const batches = [];
		let currentBatch = {};
		let currentCount = 0;
		let currentPlainBytes = 16;

		for (const [peerId, payloadStr] of entries) {
			const entryBytes = peerId.length + payloadStr.length + 6;
			if (currentCount > 0 && currentPlainBytes + entryBytes > MAX_BATCH_PLAIN_BYTES) {
				batches.push(currentBatch);
				currentBatch = {};
				currentCount = 0;
				currentPlainBytes = 16;
			}
			currentBatch[peerId] = payloadStr;
			currentCount += 1;
			currentPlainBytes += entryBytes;
		}
		if (currentCount > 0) {
			batches.push(currentBatch);
		}

		const frames = [];
		let tentativeServerSeq = this.serverSendSeq;
		for (const batch of batches) {
			tentativeServerSeq += 1;
			const payload = this.encryptServerMessage(
				{
					a: 'w',
					p: batch
				},
				{ seq: tentativeServerSeq }
			);
			if (!this.isOpen() || payload.length === 0 || payload.length > MAX_SERVER_FRAME_BYTES) {
				return false;
			}
			frames.push({ payload, serverSeq: tentativeServerSeq });
		}

		for (const frame of frames) {
			this.connection.send(frame.payload);
			this.serverSendSeq = frame.serverSeq;
		}
		return true;
	}

	// Check whether a peer has completed PQ handshake and authenticated username exchange
	isPeerSecured(targetClientId) {
		if (this.introduction || !this.isString(targetClientId)) {
			return false;
		}
		const peer = this.channel[targetClientId];
		return Boolean(
			peer &&
				peer.state === 'established' &&
				peer.sendKey instanceof Uint8Array &&
				peer.recvKey instanceof Uint8Array &&
				peer.username
		);
	}

	// Retrieve the formatted 128-bit Safety Number for an established peer
	getPeerSafetyNumber(targetClientId) {
		if (!this.isString(targetClientId)) {
			return null;
		}
		const peer = this.channel[targetClientId];
		if (!peer || peer.state !== 'established' || !this.isString(peer.safetyNumber)) {
			return null;
		}
		return peer.safetyNumber;
	}

	// Send an encrypted private message to a single secured peer
	sendMeeting(op, requestId, fields = {}) {
		return this._sendServerPayload({ ...fields, a: 'meeting', op, requestId });
	}

	sendCallSignal(peerId, data) {
		return this.isPeerSecured(peerId) && this._sendPeerPayload(peerId, { a: 'rtc1', d: data });
	}

	sendReaction(peerId, reaction) {
		return this.isPeerSecured(peerId) && this._sendPeerPayload(peerId, { a: 'reaction1', d: reaction });
	}

	sendPrivateMessage(targetClientId, type, data, note) {
		if (!this.isPeerSecured(targetClientId)) {
			return false;
		}
		return this._sendPeerPayload(targetClientId, {
			a: 'm',
			sentAt: Date.now(),
			...(note ? { note } : {}),
			t: type,
			d: data
		});
	}

	// Unified connection drop handler (deduplicates onError + onClose for the same drop)
	handleConnectionDrop(source, event) {
		if (this.closeNotified) {
			return;
		}
		this.closeNotified = true;
		this.logEvent(source, event, source === 'onError' ? 'error' : undefined);
		this.disconnect();
		const hasCredentials = Boolean(this.credentials);
		const willReconnect = hasCredentials && this.reconnectAttempts < this.maxReconnectAttempts;
		const maxRetriesReached = hasCredentials && this.reconnectAttempts >= this.maxReconnectAttempts;
		if (this.callbacks.onServerClosed) {
			try {
				this.callbacks.onServerClosed({
					reconnecting: willReconnect,
					maxRetriesReached
				});
			} catch (error) {
				this.logEvent(`${source}-server-closed-callback`, error, 'error');
			}
		}
		if (this.credentials) {
			this.startReconnect();
		}
	}

	// WebSocket error event handler
	async onError(event, socket = null) {
		if (this._isStaleSocket(socket, event)) {
			return;
		}
		this.handleConnectionDrop('onError', event);
	}

	// WebSocket close event handler
	async onClose(event, socket = null) {
		if (this._isStaleSocket(socket, event)) {
			return;
		}
		this.handleConnectionDrop('onClose', event);
	}

	logEvent(source, message, level) {
		if (this.config.debug) {
			const date = new Date();
			const dateString =
				date.getFullYear() +
				'-' +
				('0' + (date.getMonth() + 1)).slice(-2) +
				'-' +
				('0' + date.getDate()).slice(-2) +
				' ' +
				('0' + date.getHours()).slice(-2) +
				':' +
				('0' + date.getMinutes()).slice(-2) +
				':' +
				('0' + date.getSeconds()).slice(-2);
			console.log(
				'[' + dateString + ']',
				level ? level.toUpperCase() : 'INFO',
				source + (message ? ':' : ''),
				message ? message : ''
			);
		}
	}

	isOpen() {
		return Boolean(
			this.connection && this.connection.readyState && this.connection.readyState === WebSocket.OPEN
		);
	}

	isClosed() {
		return Boolean(
			!this.connection ||
			typeof this.connection.readyState !== 'number' ||
			this.connection.readyState === WebSocket.CLOSED
		);
	}

	// An online event can precede the close callback by many seconds. Retire
	// the dead socket through the ordinary cleanup path before reconnecting.
	resumeNetwork() {
		if (!this.credentials || this.isOpen()) return;
		const state = this.connection?.readyState;
		if (state === WebSocket.CLOSING || state === WebSocket.CLOSED) {
			this.handleConnectionDrop('networkRestored');
		}
		if (!this.reconnect || !this.credentials) return;
		this.stopReconnect();
		if (!this.connect()) this.startReconnect();
	}

	// Start reconnect timer with exponential backoff
	startReconnect() {
		if (this.reconnectAttempts >= this.maxReconnectAttempts) {
			this.logEvent('startReconnect', 'Max reconnect attempts reached');
			if (this.callbacks.onReconnectFailed) {
				try {
					this.callbacks.onReconnectFailed();
				} catch (error) {
					this.logEvent('startReconnect-callback', error, 'error');
				}
			}
			return;
		}
		this.stopReconnect();
		const delay = Math.min(
			this.baseReconnectDelay * Math.pow(2, this.reconnectAttempts),
			this.maxReconnectDelay
		);
		this.logEvent(
			'startReconnect',
			`Attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts}, delay: ${delay}ms`
		);
		this.reconnect = setTimeout(() => {
			this.reconnect = null;
			this.reconnectAttempts++;
			this.connect();
		}, delay);
	}

	stopReconnect() {
		if (this.reconnect) {
			this.logEvent('stopReconnect');
			clearTimeout(this.reconnect);
			this.reconnect = null;
		}
	}

	startPing() {
		this.stopPing();
		this.logEvent('startPing');
		this.ping = setInterval(() => {
			this.sendMessage('ping');
		}, this.config.pingInterval);
	}

	stopPing() {
		if (this.ping) {
			this.logEvent('stopPing');
			clearInterval(this.ping);
			this.ping = null;
		}
	}

	disconnect() {
		this._clearIntroduction();
		this.stopReconnect();
		this.stopPing();
		if (!this.isClosed()) {
			try {
				this.logEvent('disconnect');
				this.connection.close();
			} catch (error) {
				this.logEvent('disconnect', error, 'error');
			}
		}
	}

	sendMessage(message) {
		try {
			if (this.isOpen()) {
				this.connection.send(message);
				return true;
			}
		} catch (error) {
			this.logEvent('sendMessage', error, 'error');
		}
		return false;
	}

	// Only peer IDs and public fingerprints are retained across asynchronous file reads.
	fileAudience() {
		const recipients = Object.keys(this.channel)
			.filter(id => this.isPeerSecured(id))
			.sort()
			.map(id => [id, this.getPeerSafetyNumber(id)]);
		return recipients.length ? JSON.stringify(recipients) : null;
	}

	// Send a message to all secured peers in the channel with atomic pre-flight seq validation
	sendChannelMessage(type, data, note, expectedAudience) {
		if (!this._hasServerSession() || !this.isOpen()) {
			return false;
		}
		try {
			if (expectedAudience !== undefined && (!expectedAudience || this.fileAudience() !== expectedAudience))
				return false;
			const prepared = [];
			const sentAt = Date.now();
			for (const peerId of Object.keys(this.channel)) {
				if (!this.isPeerSecured(peerId)) {
					continue;
				}
				const peer = this.channel[peerId];
				const nextSeq = peer.sendSeq + 1;
				const encryptedClient = encryptPeerMessage(
					{
						a: 'm',
						sentAt,
						...(note ? { note } : {}),
						t: type,
						d: data
					},
					{
						key: peer.sendKey,
						seq: nextSeq,
						senderId: this.clientId,
						recipientId: peerId
					}
				);
				if (!encryptedClient) {
					return false;
				}
				prepared.push({ peerId, peer, nextSeq, encryptedClient });
			}

			if (prepared.length === 0) {
				return true;
			}

			// Split recipients across batches so every encrypted server frame stays <= 512 KB
			const batches = [];
			let currentMap = {};
			let currentPeers = [];
			let currentPlainBytes = 16; // {"a":"w","p":{}}

			for (const item of prepared) {
				const entryBytes = item.peerId.length + item.encryptedClient.length + 6;
				if (currentPeers.length > 0 && currentPlainBytes + entryBytes > MAX_BATCH_PLAIN_BYTES) {
					batches.push({ map: currentMap, peers: currentPeers });
					currentMap = {};
					currentPeers = [];
					currentPlainBytes = 16;
				}
				currentMap[item.peerId] = item.encryptedClient;
				currentPeers.push({ peer: item.peer, nextSeq: item.nextSeq });
				currentPlainBytes += entryBytes;
			}
			if (currentPeers.length > 0) {
				batches.push({ map: currentMap, peers: currentPeers });
			}

			const frames = [];
			let tentativeServerSeq = this.serverSendSeq;
			for (const batch of batches) {
				tentativeServerSeq += 1;
				const payload = this.encryptServerMessage(
					{
						a: 'w',
						p: batch.map
					},
					{ seq: tentativeServerSeq }
				);
				if (!this.isOpen() || payload.length === 0 || payload.length > MAX_SERVER_FRAME_BYTES) {
					return false;
				}
				frames.push({ payload, serverSeq: tentativeServerSeq, peers: batch.peers });
			}

			// Commit both serverSendSeq and peer sendSeq only as each validated frame is sent
			for (const frame of frames) {
				this.connection.send(frame.payload);
				this.serverSendSeq = frame.serverSeq;
				for (const item of frame.peers) {
					item.peer.sendSeq = item.nextSeq;
				}
			}
			return true;
		} catch (error) {
			this.logEvent('sendChannelMessage', error, 'error');
		}
		return false;
	}

	// Encrypt a message for the relay server (PQ v3 AES-256-GCM r3| framing)
	encryptServerMessage(message, opts = {}) {
		try {
			const key = opts.key || this.serverC2sKey;
			const seq = opts.seq !== undefined ? opts.seq : this.serverSendSeq + 1;
			const clientId = opts.clientId || this.clientId;
			const dir = opts.dir || 'c2s';
			return encryptRelayMessage(message, { key, seq, clientId, dir });
		} catch (error) {
			this.logEvent('encryptServerMessage', error, 'error');
			return '';
		}
	}

	// Decrypt a message from the relay server (PQ v3 AES-256-GCM r3| framing, no CBC fallback)
	decryptServerMessage(message, opts = {}) {
		try {
			const key = opts.key || this.serverS2cKey;
			const lastRecvSeq = opts.lastRecvSeq !== undefined ? opts.lastRecvSeq : this.serverLastRecvSeq;
			const clientId = opts.clientId || this.clientId;
			const dir = opts.dir || 's2c';
			return decryptRelayMessage(message, { key, lastRecvSeq, clientId, dir });
		} catch (error) {
			this.logEvent('decryptServerMessage', error, 'error');
			return null;
		}
	}

	isString(value) {
		return Boolean(value && Object.prototype.toString.call(value) === '[object String]');
	}

	isArray(value) {
		return Boolean(value && Object.prototype.toString.call(value) === '[object Array]');
	}

	isObject(value) {
		return Boolean(value && Object.prototype.toString.call(value) === '[object Object]');
	}

	_persistServerKey(serverSigPub) {
		this.config.serverSigPub = serverSigPub;
		if (persistItem(this.SERVER_KEY_STORAGE, serverSigPub)) {
			this.logEvent('persistServerKey', 'Stored server ML-DSA-65 public key');
		}
	}
}

if (typeof window !== 'undefined') {
	window.NodeCrypt = NodeCrypt;
}

export { NodeCrypt, MAX_SERVER_FRAME_BYTES, CIPHER_SUITE_LABEL, buildShardWsUrl };
