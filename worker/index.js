import { Buffer } from 'node:buffer';
import {
  MAX_WS_MESSAGE_BYTES,
  generateClientId,
  encryptMessage,
  decryptMessage,
  logEvent,
  isString,
  isObject,
  getTime
} from './utils.js';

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
  "connect-src 'self' wss: ws: https://cdn.jsdelivr.net https://cloudflareinsights.com"
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Permissions-Policy': 'accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()',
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

export default {
  async fetch(request, env, _ctx) {
    const url = new URL(request.url);

    // Handle WebSocket upgrade requests
    const upgradeHeader = request.headers.get('Upgrade');
    if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket') {
      if (!isAllowedWebSocketOrigin(request, url)) {
        return withSecurityHeaders(new Response('Forbidden WebSocket Origin', { status: 403 }));
      }
      const id = env.CHAT_ROOM.idFromName('chat-room');
      const stub = env.CHAT_ROOM.get(id);
      return stub.fetch(request);
    }

    // 处理API请求
    if (url.pathname.startsWith('/api/')) {
      return withSecurityHeaders(
        new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } })
      );
    }

    // 其余全部交给 ASSETS 处理（自动支持 hash 文件名和 SPA fallback）
    const assetResponse = await env.ASSETS.fetch(request);
    return withSecurityHeaders(assetResponse);
  }
};

export class ChatRoom {
  constructor(state, _env) {
    this.state = state;

    // Use objects like original server.js instead of Maps
    this.clients = {};
    this.channels = {};
    this.keyRotationPromise = null;
    
    this.config = {
      seenTimeout: 60000,
      debug: false
    };

    // Serialize cold-start RSA key pair initialization across concurrent upgrades
    if (this.state && typeof this.state.blockConcurrencyWhile === 'function') {
      this.state.blockConcurrencyWhile(async () => {
        await this.initRSAKeyPair();
      });
    } else {
      this.initPromise = this.initRSAKeyPair();
    }
  }

  async initRSAKeyPair() {
    try {
      let stored = await this.state.storage.get('rsaKeyPair');
      if (!stored) {
        console.log('Generating new RSA keypair...');
          const keyPair = await crypto.subtle.generateKey(
          {
            name: 'RSASSA-PKCS1-v1_5',
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: 'SHA-256'
          },
          true,
          ['sign', 'verify']
        );

        // 并行导出公钥和私钥以提高性能
        const [publicKeyBuffer, privateKeyBuffer] = await Promise.all([
          crypto.subtle.exportKey('spki', keyPair.publicKey),
          crypto.subtle.exportKey('pkcs8', keyPair.privateKey)
        ]);
        
        stored = {
          rsaPublic: btoa(String.fromCharCode(...new Uint8Array(publicKeyBuffer))),
          rsaPrivateData: Array.from(new Uint8Array(privateKeyBuffer)),
          createdAt: Date.now() // 记录密钥创建时间，用于后续判断是否需要轮换
        };
        
        await this.state.storage.put('rsaKeyPair', stored);
        console.log('RSA key pair generated and stored');
      }
      
      // Reconstruct the private key
      if (stored.rsaPrivateData) {
        const privateKeyBuffer = new Uint8Array(stored.rsaPrivateData);
        
        stored.rsaPrivate = await crypto.subtle.importKey(
          'pkcs8',
          privateKeyBuffer,
          {
            name: 'RSASSA-PKCS1-v1_5',
            hash: 'SHA-256'
          },
          false,
          ['sign']
        );      }
        this.keyPair = stored;
      
      // 检查密钥是否需要轮换（如果已创建超过24小时）
      if (stored.createdAt && (Date.now() - stored.createdAt > 24 * 60 * 60 * 1000)) {
        // 如果没有任何客户端，则执行密钥轮换
        if (Object.keys(this.clients).length === 0) {
          console.log('密钥已使用24小时，进行轮换...');
          await this.state.storage.delete('rsaKeyPair');
          this.keyPair = null;
          await this.initRSAKeyPair();
        } else {
          // 否则标记需要在客户端全部断开后进行轮换
          await this.state.storage.put('pendingKeyRotation', true);
        }
      }
    } catch (error) {
      console.error('Error initializing RSA key pair:', error);
      throw error;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    // Check for WebSocket upgrade
    const upgradeHeader = request.headers.get('Upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket Upgrade', { status: 426 });
    }

    if (!isAllowedWebSocketOrigin(request, url)) {
      return new Response('Forbidden WebSocket Origin', { status: 403 });
    }

    if (this.initPromise) {
      await this.initPromise;
      this.initPromise = null;
    }

    if (this.keyRotationPromise) {
      await this.keyRotationPromise;
    }

    // Clean up stale connections and finish any pending RSA key rotation BEFORE
    // returning 101 / accepting the new WebSocket so message listeners attach synchronously.
    await this.cleanupOldConnections();

    if (this.keyRotationPromise) {
      await this.keyRotationPromise;
    }

    // Ensure RSA keys are initialized
    if (!this.keyPair) {
      await this.initRSAKeyPair();
    }

    const webSocketPair = new WebSocketPair();
    const [client, server] = Object.values(webSocketPair);

    // Accept the WebSocket connection and synchronously register event listeners
    this.handleSession(server);

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  // WebSocket connection event handler
  handleSession(connection) {
    connection.accept();

    const clientId = generateClientId();

    if (!clientId || this.clients[clientId]) {
      this.closeConnection(connection);
      return;
    }

    logEvent('connection', clientId, 'debug');
    // Store client information
    this.clients[clientId] = {
      connection: connection,
      seen: getTime(),
      key: null,
      shared: null,
      channel: null
    };

    // Register WebSocket listeners synchronously right after accept() so no early frame can be dropped
    connection.addEventListener('message', async (event) => {
      const message = event.data;

      if (!isString(message) || !this.clients[clientId]) {
        return;
      }

      if (message.length > MAX_WS_MESSAGE_BYTES || Buffer.byteLength(message, 'utf8') > MAX_WS_MESSAGE_BYTES) {
        return;
      }

      this.clients[clientId].seen = getTime();

      if (message === 'ping') {
        this.sendMessage(connection, 'pong');
        return;
      }

      // Handle key exchange
      if (!this.clients[clientId].shared && message.length < 2048) {
        try {
          const clientPublicKeyHex = message;
          if (
            !clientPublicKeyHex ||
            typeof clientPublicKeyHex !== 'string' ||
            clientPublicKeyHex.length % 2 !== 0 ||
            !/^[0-9a-fA-F]+$/.test(clientPublicKeyHex)
          ) {
            this.removeClient(clientId, { closeSocket: true });
            return;
          }

          const hexPairs = clientPublicKeyHex.match(/.{1,2}/g);
          if (!hexPairs) {
            this.removeClient(clientId, { closeSocket: true });
            return;
          }

          // Generate ECDH key pair using P-384 curve (equivalent to secp384r1)
          const keys = await crypto.subtle.generateKey(
            {
              name: 'ECDH',
              namedCurve: 'P-384'
            },
            true,
            ['deriveBits', 'deriveKey']
          );

          const publicKeyBuffer = await crypto.subtle.exportKey('raw', keys.publicKey);
          
          // Sign the public key using PKCS1 padding (compatible with original)
          const signature = await crypto.subtle.sign(
            {
              name: 'RSASSA-PKCS1-v1_5'
            },
            this.keyPair.rsaPrivate,
            publicKeyBuffer
          );

          // Convert hex string to Uint8Array for client public key
          const clientPublicKeyBytes = new Uint8Array(hexPairs.map(byte => parseInt(byte, 16)));
          
          // Import client's public key
          const clientPublicKey = await crypto.subtle.importKey(
            'raw',
            clientPublicKeyBytes,
            { name: 'ECDH', namedCurve: 'P-384' },
            false,
            []
          );

          // Derive shared secret bits (equivalent to computeSecret in Node.js)
          const sharedSecretBits = await crypto.subtle.deriveBits(
            {
              name: 'ECDH',
              public: clientPublicKey
            },
            keys.privateKey,
            384 // P-384 produces 48 bytes (384 bits)
          );

          if (!this.clients[clientId]) {
            return;
          }

          // Take bytes 8-40 (32 bytes) for AES-256 key
          this.clients[clientId].shared = new Uint8Array(sharedSecretBits).slice(8, 40);

          const response = Array.from(new Uint8Array(publicKeyBuffer))
            .map(b => b.toString(16).padStart(2, '0')).join('') + 
            '|' + btoa(String.fromCharCode(...new Uint8Array(signature)));
          
          this.sendMessage(connection, response);

        } catch (error) {
          logEvent('message-key', [clientId, error], 'error');
          this.removeClient(clientId, { closeSocket: true });
        }

        return;
      }

      // Handle encrypted messages
      if (this.clients[clientId].shared && message.length <= MAX_WS_MESSAGE_BYTES) {
        this.processEncryptedMessage(clientId, message);
      }
    });

    // Handle connection close
    connection.addEventListener('close', (event) => {
      logEvent('close', [clientId, event], 'debug');
      this.removeClient(clientId);
    });

    // Handle connection error
    connection.addEventListener('error', (event) => {
      logEvent('error', [clientId, event], 'error');
      this.removeClient(clientId, { closeSocket: true });
    });

    // Send RSA public key after all listeners are attached synchronously
    try {
      logEvent('sending-public-key', clientId, 'debug');
      if (this.keyPair && this.keyPair.rsaPublic) {
        this.sendMessage(connection, JSON.stringify({
          type: 'server-key',
          key: this.keyPair.rsaPublic,
          clientId
        }));
      }
    } catch (error) {
      logEvent('sending-public-key', error, 'error');
    }
  }
  // Process encrypted messages
  processEncryptedMessage(clientId, message) {
    let decrypted = null;

    try {
      decrypted = decryptMessage(message, this.clients[clientId].shared);

      if (!isObject(decrypted) || !isString(decrypted.a)) {
        return;
      }

      const action = decrypted.a;

      if (action === 'j') {
        this.handleJoinChannel(clientId, decrypted);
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
  // Handle channel join requests
  handleJoinChannel(clientId, decrypted) {
    if (!isString(decrypted.p) || this.clients[clientId].channel) {
      return;
    }

    try {
      const channel = decrypted.p;

      this.clients[clientId].channel = channel;

      if (!this.channels[channel]) {
        this.channels[channel] = [clientId];
      } else {
        this.channels[channel].push(clientId);
      }

      this.broadcastMemberList(channel);

    } catch (error) {
      logEvent('message-join', [clientId, error], 'error');
    }
  }
  // Handle client messages
  handleClientMessage(clientId, decrypted) {
    if (!isString(decrypted.p) || !isString(decrypted.c) || !this.clients[clientId].channel) {
      return;
    }

    try {
      const channel = this.clients[clientId].channel;
      const targetClient = this.clients[decrypted.c];

      if (this.isClientInChannel(targetClient, channel)) {
        const messageObj = {
          a: 'c',
          p: decrypted.p,
          c: clientId
        };

        const encrypted = encryptMessage(messageObj, targetClient.shared);
        this.sendMessage(targetClient.connection, encrypted);

        messageObj.p = null;
      }

    } catch (error) {
      logEvent('message-client', [clientId, error], 'error');
    }
  }  // Handle channel messages
  handleChannelMessage(clientId, decrypted) {
    if (!isObject(decrypted.p) || !this.clients[clientId].channel) {
      return;
    }
    
    try {
      const channel = this.clients[clientId].channel;
      // 过滤有效的目标成员
      const validMembers = Object.keys(decrypted.p).filter(member => {
        const targetClient = this.clients[member];
        return isString(decrypted.p[member]) && this.isClientInChannel(targetClient, channel);
      });

      // 处理所有有效的目标成员
      for (const member of validMembers) {
        const targetClient = this.clients[member];
        const messageObj = {
          a: 'c',
          p: decrypted.p[member],
          c: clientId
        };        const encrypted = encryptMessage(messageObj, targetClient.shared);
        this.sendMessage(targetClient.connection, encrypted);

        messageObj.p = null;
      }

    } catch (error) {
      logEvent('message-channel', [clientId, error], 'error');
    }
  }
  // Broadcast member list to channel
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
            p: members.filter((value) => {
              return (value !== member ? true : false);
            })
          };

          const encrypted = encryptMessage(messageObj, client.shared);
          this.sendMessage(client.connection, encrypted);

          messageObj.p = null;
        }
      }
    } catch (error) {
      logEvent('broadcast-member-list', error, 'error');
    }
  }

  // Check if client is in channel
  isClientInChannel(client, channel) {
    return (
      client &&
      client.connection &&
      client.shared &&
      client.channel &&
      client.channel === channel ?
      true :
      false
    );
  }

  // Send message helper
  sendMessage(connection, message) {
    try {
      // In Cloudflare Workers, WebSocket.READY_STATE_OPEN is 1
      if (connection.readyState === 1) {
        connection.send(message);
      }
    } catch (error) {
      logEvent('sendMessage', error, 'error');
    }
  }

  // Close connection helper
  closeConnection(connection) {
    try {
      if (connection && typeof connection.close === 'function') {
        connection.close();
      }
    } catch (error) {
      logEvent('closeConnection', error, 'error');
    }
  }

  // Unified client cleanup across close, error, and stale connection sweeps
  removeClient(clientId, { closeSocket = false } = {}) {
    const client = this.clients[clientId];
    if (!client) {
      return false;
    }

    const { channel, connection } = client;
    delete this.clients[clientId];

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

  // Safely perform pending RSA key rotation when the room is empty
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
          console.log('没有活跃客户端或房间，执行密钥轮换...');
          await this.state.storage.delete('rsaKeyPair');
          await this.state.storage.delete('pendingKeyRotation');
          this.keyPair = null;
          await this.initRSAKeyPair();
        }
      } catch (error) {
        logEvent('pending-key-rotation', error, 'error');
      } finally {
        this.keyRotationPromise = null;
      }
    })();

    return this.keyRotationPromise;
  }

  // Clean up stale connections
  async cleanupOldConnections() {
    const seenThreshold = getTime() - this.config.seenTimeout;
    const clientsToRemove = [];

    // Collect stale client IDs first to avoid mutating while iterating
    for (const clientId of Object.keys(this.clients)) {
      if (this.clients[clientId].seen < seenThreshold) {
        clientsToRemove.push(clientId);
      }
    }

    // Remove all stale clients through the unified cleanup path
    let removedCount = 0;
    for (const clientId of clientsToRemove) {
      logEvent('connection-seen', clientId, 'debug');
      if (this.removeClient(clientId, { closeSocket: true })) {
        removedCount += 1;
      }
    }

    // Wait for pending key rotation if no active clients or channels remain
    if (Object.keys(this.clients).length === 0 && Object.keys(this.channels).length === 0) {
      await this.checkPendingKeyRotation();
    }

    return removedCount;
  }
}
