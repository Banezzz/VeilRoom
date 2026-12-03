// NodeCrypt core cryptographic client for secure chat (Post-Quantum Hybrid E2EE v2)
// NodeCrypt 安全聊天的核心加密客户端（后量子混合端到端加密 v2）

import {
	sha256
} from 'js-sha256';
import {
	ModeOfOperation
} from 'aes-js';
import {
	Buffer
} from 'buffer';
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
	parsePqHandshake,
	zeroBytes
} from './crypto.pq.js';

if (typeof window !== 'undefined') {
	window.Buffer = Buffer;
}

// Keep each outbound frame within the Cloudflare Worker WebSocket frame cap (512 KB)
const MAX_SERVER_FRAME_BYTES = 512 * 1024;
// Account for AES-CBC + Base64 expansion (4/3) plus IV and padding overhead
const MAX_BATCH_PLAIN_BYTES = 380 * 1024;

// Main NodeCrypt class for secure communication
// 用于安全通信的 NodeCrypt 主类
class NodeCrypt {
	// Initialize NodeCrypt instance
	// 初始化 NodeCrypt 实例
	constructor(config = {}, callbacks = {}) {
		this.config = {
			rsaPublic: config.rsaPublic || '',
			wsAddress: config.wsAddress || '',
			reconnectDelay: config.reconnectDelay || 3000,
			pingInterval: config.pingInterval || 20000,
			debug: config.debug || false,
		};
		// Exponential backoff reconnection settings
		this.reconnectAttempts = 0;
		this.maxReconnectAttempts = 10;
		this.baseReconnectDelay = 1000;
		this.maxReconnectDelay = 30000;
		this.callbacks = {
			onServerClosed: callbacks.onServerClosed || null,
			onServerSecured: callbacks.onServerSecured || null,
			onClientSecured: callbacks.onClientSecured || null,
			onClientList: callbacks.onClientList || null,
			onClientMessage: callbacks.onClientMessage || null,
			onReconnectFailed: callbacks.onReconnectFailed || null,
			onClientDecryptFailed: callbacks.onClientDecryptFailed || null,
		};
		this.SERVER_KEY_STORAGE = 'nodecrypt_server_key';
		this.serverKeys = null;
		this.serverShared = null;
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
	// 设置用户凭证（用户名、频道、密码）
	setCredentials(username, channel, password) {
		this.logEvent('setCredentials');
		try {
			const channelHash = sha256(channel);
			if (this.passwordKey instanceof Uint8Array) {
				zeroBytes(this.passwordKey);
			}
			this.passwordKey = null;
			this.credentials = {
				username: username,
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

	// Connect to the server
	// 连接到服务器
	connect() {
		if (!this.credentials) {
			return false;
		}
		this.logEvent('connect', this.config.wsAddress);
		this.stopReconnect();
		this.stopPing();
		this.serverKeys = null;
		this.serverShared = null;
		this.clientId = null;
		this.closeNotified = false;
		this._messageQueue = Promise.resolve();
		this._wipeAllPeers();
		try {
			this.connection = new WebSocket(this.config.wsAddress);
			this.connection.onopen = this.onOpen;
			this.connection.onmessage = this.onMessage;
			this.connection.onerror = this.onError;
			this.connection.onclose = this.onClose;
		} catch (error) {
			this.logEvent('connect', error, 'error');
			return false;
		}
		return true;
	}

	// Clean up and disconnect
	// 清理并断开连接
	destruct() {
		this.logEvent('destruct');
		this.stopReconnect();
		this.stopPing();
		this.reconnect = null;
		this.ping = null;
		this.config = {
			rsaPublic: '',
			wsAddress: '',
			reconnectDelay: 3000,
			pingInterval: 15000,
			debug: false,
		};
		this.callbacks.onServerClosed = null;
		this.callbacks.onServerSecured = null;
		this.callbacks.onClientSecured = null;
		this.callbacks.onClientList = null;
		this.callbacks.onClientMessage = null;
		this.callbacks.onReconnectFailed = null;
		this.callbacks.onClientDecryptFailed = null;
		this.closeNotified = true;
		this.serverKeys = null;
		if (this.serverShared instanceof Uint8Array) {
			zeroBytes(this.serverShared);
		}
		this.serverShared = null;
		this.clientId = null;
		if (this.passwordKey instanceof Uint8Array) {
			zeroBytes(this.passwordKey);
		}
		this.passwordKey = null;
		this.passwordKeyPromise = null;
		this._messageQueue = Promise.resolve();
		this.credentials = null;
		if (this.connection) {
			this.connection.onopen = null;
			this.connection.onmessage = null;
			this.connection.onerror = null;
			this.connection.onclose = null;
			try {
				if (typeof this.connection.removeAllListeners === 'function') {
					this.connection.removeAllListeners();
				}
			} catch (error) {
				this.logEvent('destruct', error, 'error');
			}
			try {
				this.connection.close();
			} catch (error) {
				this.logEvent('destruct', error, 'error');
			}
		}
		this.connection = null;
		this._wipeAllPeers();
		return true;
	}

	// WebSocket open event handler
	// WebSocket 连接打开事件处理
	async onOpen() {
		this.logEvent('onOpen');
		// Reset reconnect attempts on successful connection
		this.reconnectAttempts = 0;
		this.closeNotified = false;
		this.startPing();
		try {
			const [serverKeys, passwordKey] = await Promise.all([
				crypto.subtle.generateKey({
					name: 'ECDH',
					namedCurve: 'P-384'
				}, false, ['deriveKey', 'deriveBits']),
				this.ensurePasswordKey()
			]);
			if (!this.credentials || !passwordKey || !this.isOpen()) {
				return;
			}
			this.serverKeys = serverKeys;
			this.serverShared = null;
			const exportedPublic = await crypto.subtle.exportKey('raw', this.serverKeys.publicKey);
			if (!this.credentials || !this.isOpen()) {
				this.serverKeys = null;
				return;
			}
			this.sendMessage(Buffer.from(exportedPublic).toString('hex'));
		} catch (error) {
			this.logEvent('onOpen', error, 'error');
		}
	}

	// Serialize incoming WebSocket frames so async crypto steps never reorder peer handshakes or counters
	onMessage(event) {
		this._messageQueue = this._messageQueue
			.then(() => this._processMessage(event))
			.catch((error) => {
				this.logEvent('onMessage', error, 'error');
			});
		return this._messageQueue;
	}

	// WebSocket message event handler (serialized)
	// WebSocket 消息事件处理（串行化）
	async _processMessage(event) {
		if (!event || !this.isString(event.data)) {
			return;
		}
		if (event.data === 'pong') {
			return;
		}
		this.logEvent('onMessage', event.data);

		try {
			const data = JSON.parse(event.data);
			if (this.isObject(data) && data.type === 'server-key') {
				await this.handleServerKey(data.key, data.clientId);
				return;
			}
		} catch { /* ignore JSON parse errors */ }

		if (!this.serverShared) {
			const parts = event.data.split('|');
			if (!parts[0] || !parts[1]) {
				return;
			}
			try {
				const verified = await crypto.subtle.verify(
					{ name: 'RSASSA-PKCS1-v1_5' },
					await crypto.subtle.importKey(
						'spki',
						Buffer.from(this.config.rsaPublic, 'base64'),
						{ name: 'RSASSA-PKCS1-v1_5', hash: { name: 'SHA-256' } },
						false,
						['verify']
					),
					Buffer.from(parts[1], 'base64'),
					Buffer.from(parts[0], 'hex')
				);
				if (verified === true) {
					this.serverShared = Buffer.from(
						await crypto.subtle.deriveBits(
							{
								name: 'ECDH',
								namedCurve: 'P-384',
								public: await crypto.subtle.importKey(
									'raw',
									Buffer.from(parts[0], 'hex'),
									{ name: 'ECDH', namedCurve: 'P-384' },
									true,
									[]
								)
							},
							this.serverKeys.privateKey,
							384
						)
					).slice(8, 40);
					this.sendMessage(this.encryptServerMessage({
						a: 'j',
						p: this.credentials.channel
					}, this.serverShared));
					if (this.callbacks.onServerSecured) {
						try {
							this.callbacks.onServerSecured();
						} catch (error) {
							this.logEvent('onMessage-server-secured-callback', error, 'error');
						}
					}
				}
			} catch (error) {
				this.logEvent('onMessage', error, 'error');
			}
			return;
		}

		const serverDecrypted = this.decryptServerMessage(event.data, this.serverShared);
		this.logEvent('onMessage-server-decrypted', serverDecrypted);
		if (!this.isObject(serverDecrypted) || !this.isString(serverDecrypted.a)) {
			return;
		}

		if (serverDecrypted.a === 'l' && this.isArray(serverDecrypted.p)) {
			this._handleMemberList(serverDecrypted);
			return;
		}

		if (serverDecrypted.a === 'c' && this.isString(serverDecrypted.p) && this.isString(serverDecrypted.c)) {
			await this._handlePeerFrame(serverDecrypted.c, serverDecrypted.p);
		}
	}

	// Process encrypted member list broadcast from relay server
	_handleMemberList(serverDecrypted) {
		try {
			if (this.isString(serverDecrypted.s)) {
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

	// Process peer-to-peer handshake or AEAD-encrypted application frame
	async _handlePeerFrame(peerId, rawPayload) {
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
			if (!this.serverShared || !this.credentials) {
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

					this.sendMessage(this.encryptServerMessage({
						a: 'c',
						p: encodePqResp(resp.x25519Public, resp.mlkemCipherText),
						c: peerId
					}, this.serverShared));

					this._sendPeerPayload(peerId, {
						a: 'u',
						p: this.credentials.username
					});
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

					this._sendPeerPayload(peerId, {
						a: 'u',
						p: this.credentials.username
					});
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
		this.logEvent('onMessage-client-decrypted', decrypted ? decrypted.payload : null);

		if (!decrypted || !this.isObject(decrypted.payload) || !this.isString(decrypted.payload.a)) {
			if (!peer.username && !peer.decryptFailedNotified) {
				peer.decryptFailedNotified = true;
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
			if (this.callbacks.onClientSecured) {
				try {
					this.callbacks.onClientSecured({
						clientId: peerId,
						username: peer.username,
						safetyNumber: peer.safetyNumber,
						cipherSuite: peer.cipherSuite
					});
				} catch (error) {
					this.logEvent('onMessage-client-secured-callback', error, 'error');
				}
			}
			return;
		}

		if (!peer.username) {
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
						data: clientDecrypted.d
					});
				} catch (error) {
					this.logEvent('onMessage-client-message-callback', error, 'error');
				}
			}
		}
	}

	// Send an AEAD-encrypted v2 frame to a single established peer with monotonic sequence commit
	_sendPeerPayload(peerId, payloadObj) {
		const peer = this.channel[peerId];
		if (
			!peer ||
			peer.state !== 'established' ||
			!(peer.sendKey instanceof Uint8Array) ||
			!this.serverShared ||
			!this.clientId ||
			!this.isOpen()
		) {
			return false;
		}
		try {
			const nextSeq = peer.sendSeq + 1;
			const encryptedClient = encryptPeerMessage(payloadObj, {
				key: peer.sendKey,
				seq: nextSeq,
				senderId: this.clientId,
				recipientId: peerId
			});
			if (!encryptedClient) {
				return false;
			}
			const encryptedServer = this.encryptServerMessage({
				a: 'c',
				p: encryptedClient,
				c: peerId
			}, this.serverShared);
			if (!encryptedServer || encryptedServer.length > MAX_SERVER_FRAME_BYTES) {
				return false;
			}
			const sent = this.sendMessage(encryptedServer);
			if (sent) {
				peer.sendSeq = nextSeq;
			}
			return sent;
		} catch (error) {
			this.logEvent('_sendPeerPayload', error, 'error');
			return false;
		}
	}

	// Send batched { a: 'w', p: { peerId: wireStr } } frames respecting the 512 KB cap
	_sendBatchedChannelEntries(entries) {
		if (!this.serverShared || !this.isOpen() || entries.length === 0) {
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
		for (const batch of batches) {
			const frame = this.encryptServerMessage({
				a: 'w',
				p: batch
			}, this.serverShared);
			if (!this.isOpen() || frame.length === 0 || frame.length > MAX_SERVER_FRAME_BYTES) {
				return false;
			}
			frames.push(frame);
		}

		for (const frame of frames) {
			this.connection.send(frame);
		}
		return true;
	}

	// Check whether a peer has completed PQ handshake and authenticated username exchange
	isPeerSecured(targetClientId) {
		if (!this.isString(targetClientId)) {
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
	sendPrivateMessage(targetClientId, type, data) {
		if (!this.isPeerSecured(targetClientId)) {
			return false;
		}
		return this._sendPeerPayload(targetClientId, {
			a: 'm',
			t: type,
			d: data
		});
	}

	// Unified connection drop handler (deduplicates onError + onClose for the same drop)
	// 统一处理连接断开（避免同一次断开同时触发 onError 和 onClose 导致重复回调）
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
	// WebSocket 错误事件处理
	async onError(event) {
		this.handleConnectionDrop('onError', event);
	}

	// WebSocket close event handler
	// WebSocket 关闭事件处理
	async onClose(event) {
		this.handleConnectionDrop('onClose', event);
	}

	// Log events for debugging
	// 记录事件日志用于调试
	logEvent(source, message, level) {
		if (this.config.debug) {
			const date = new Date(),
				dateString = date.getFullYear() + '-' + ('0' + (date.getMonth() + 1)).slice(-2) + '-' + ('0' + date.getDate()).slice(-2) + ' ' + ('0' + date.getHours()).slice(-2) + ':' + ('0' + date.getMinutes()).slice(-2) + ':' + ('0' + date.getSeconds()).slice(-2);
			console.log('[' + dateString + ']', (level ? level.toUpperCase() : 'INFO'), source + (message ? ':' : ''), (message ? message : ''));
		}
	}

	// Check if connection is open
	// 检查连接是否已打开
	isOpen() {
		return (this.connection && this.connection.readyState && this.connection.readyState === WebSocket.OPEN ? true : false);
	}

	// Check if connection is closed
	// 检查连接是否已关闭
	isClosed() {
		return (!this.connection || !this.connection.readyState || this.connection.readyState === WebSocket.CLOSED ? true : false);
	}

	// Start reconnect timer with exponential backoff
	// 启动带指数退避的重连定时器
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
		this.logEvent('startReconnect', `Attempt ${this.reconnectAttempts + 1}/${this.maxReconnectAttempts}, delay: ${delay}ms`);
		this.reconnect = setTimeout(() => {
			this.reconnect = null;
			this.reconnectAttempts++;
			this.connect();
		}, delay);
	}

	// Stop reconnect timer
	// 停止重连定时器
	stopReconnect() {
		if (this.reconnect) {
			this.logEvent('stopReconnect');
			clearTimeout(this.reconnect);
			this.reconnect = null;
		}
	}

	// Start ping timer
	// 启动心跳定时器
	startPing() {
		this.stopPing();
		this.logEvent('startPing');
		this.ping = setInterval(() => {
			this.sendMessage('ping');
		}, this.config.pingInterval);
	}

	// Stop ping timer
	// 停止心跳定时器
	stopPing() {
		if (this.ping) {
			this.logEvent('stopPing');
			clearInterval(this.ping);
			this.ping = null;
		}
	}

	// Disconnect from server
	// 从服务器断开连接
	disconnect() {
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

	// Send a message to the server
	// 向服务器发送消息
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

	// Send a message to all secured peers in the channel
	// 向频道内所有已完成安全握手的成员发送消息
	sendChannelMessage(type, data) {
		if (!this.serverShared || !this.clientId || !this.isOpen()) {
			return false;
		}
		try {
			const prepared = [];
			for (const peerId of Object.keys(this.channel)) {
				if (!this.isPeerSecured(peerId)) {
					continue;
				}
				const peer = this.channel[peerId];
				const nextSeq = peer.sendSeq + 1;
				const encryptedClient = encryptPeerMessage(
					{
						a: 'm',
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
			for (const batch of batches) {
				const payload = this.encryptServerMessage({
					a: 'w',
					p: batch.map
				}, this.serverShared);
				if (!this.isOpen() || payload.length === 0 || payload.length > MAX_SERVER_FRAME_BYTES) {
					return false;
				}
				frames.push({ payload, peers: batch.peers });
			}

			// Commit sendSeq only when each pre-validated frame is actually sent
			for (const frame of frames) {
				this.connection.send(frame.payload);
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

	// Encrypt a message for the server (relay signaling layer, AES-256-CBC compatible with worker/utils.js)
	// 加密发送给服务器的消息
	encryptServerMessage(message, key) {
		let encrypted = '';
		try {
			message = Buffer.from(JSON.stringify(message), 'utf8');
			if ((message.length % 16) !== 0) {
				message = Buffer.from([...message, ...Buffer.alloc(16 - (message.length % 16))]);
			}
			const iv = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));
			const cipher = new ModeOfOperation.cbc(key, iv);
			encrypted = iv.toString('base64') + '|' + Buffer.from(cipher.encrypt(message)).toString('base64');
		} catch (error) {
			this.logEvent('encryptServerMessage', error, 'error');
		}
		return encrypted;
	}

	// Decrypt a message from the server (relay signaling layer, AES-256-CBC compatible with worker/utils.js)
	// 解密来自服务器的消息
	decryptServerMessage(message, key) {
		let decrypted = {};
		try {
			const parts = message.split('|');
			const decipher = new ModeOfOperation.cbc(key, Buffer.from(parts[0], 'base64'));
			decrypted = JSON.parse(Buffer.from(decipher.decrypt(Buffer.from(parts[1], 'base64'))).toString('utf8').replace(/\0+$/, ''));
		} catch (error) {
			this.logEvent('decryptServerMessage', error, 'error');
		}
		return decrypted;
	}

	// Check if value is a string
	// 检查值是否为字符串
	isString(value) {
		return (value && Object.prototype.toString.call(value) === '[object String]' ? true : false);
	}

	// Check if value is an array
	// 检查值是否为数组
	isArray(value) {
		return (value && Object.prototype.toString.call(value) === '[object Array]' ? true : false);
	}

	// Check if value is an object
	// 检查值是否为对象
	isObject(value) {
		return (value && Object.prototype.toString.call(value) === '[object Object]' ? true : false);
	}

	// Handle server public key (and optional relay-assigned clientId)
	// 处理服务器公钥及中继分配的 clientId
	async handleServerKey(serverKey, clientId = null) {
		this.logEvent('handleServerKey', 'Received server key');
		if (typeof localStorage !== 'undefined') {
			try {
				localStorage.removeItem(this.SERVER_KEY_STORAGE);
				localStorage.setItem(this.SERVER_KEY_STORAGE, serverKey);
			} catch { /* ignore storage errors */ }
		}
		this.config.rsaPublic = serverKey;
		if (this.isString(clientId)) {
			this.clientId = clientId;
		}
		return true;
	}
}

if (typeof window !== 'undefined') {
	window.NodeCrypt = NodeCrypt;
}

export { NodeCrypt, MAX_SERVER_FRAME_BYTES, CIPHER_SUITE_LABEL };
