#!/usr/bin/env node
import { createServer } from 'node:http';

import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { WebSocketServer, WebSocket } from 'ws';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { MeetingDirectory } from '../shared/meeting.js';
import { createRelayCrypto } from '../shared/relay-crypto-core.js';

const {
	generateServerIdentity,
	createServerHello,
	completeServerHandshake,
	encryptRelayMessage,
	decryptRelayMessage,
	zeroBytes
} = createRelayCrypto({ ml_dsa65, ml_kem768, x25519, gcm, hkdf, sha256 });

const MAX_WS_MESSAGE_BYTES = 512 * 1024;
const MAX_CLIENT_HELLO_BYTES = 4096;
const MAX_CHANNEL_NAME_BYTES = 256;

const identity = generateServerIdentity();
console.log('ML-DSA-65 server identity generated successfully');

const rawPort = process.env.WS_PORT;
const parsedPort = rawPort !== undefined && rawPort.trim() !== '' ? Number(rawPort) : 8088;
const config = {
	identity,
	wsHost: process.env.WS_HOST || '127.0.0.1',
	wsPort: Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8088,
	seenTimeout: 60000,
	debug: false
};

const enabled = process.env.MEDIA_PROVIDER === 'self-hosted';
const http = createServer((req, res) => {
	if (enabled && (req.url.startsWith('/api/calls') || req.url.startsWith('/stats/api/')))
		return managed.handle(req, res);
	res.writeHead(404);
	res.end();
});
const wss = new WebSocketServer({
	server: http,
	verifyClient: ({ origin }) => !enabled || origin === managed.origin,
	perMessageDeflate: false,
	maxPayload: MAX_WS_MESSAGE_BYTES,
});

wss.on('listening', () => {
	const addr = wss.address();
	if (addr && typeof addr === 'object') {
		console.log('server started', addr.address, addr.port);
	} else {
		console.log('server started', config.wsHost, config.wsPort);
	}
});

const clients = Object.create(null);
const channels = Object.create(null);

const decodeTextFrame = (raw) => {
	if (typeof raw === 'string') {
		return raw;
	}
	if (Buffer.isBuffer(raw)) {
		if (raw.byteLength > MAX_WS_MESSAGE_BYTES) {
			return null;
		}
		return raw.toString('utf8');
	}
	if (Array.isArray(raw)) {
		let total = 0;
		for (const chunk of raw) {
			total += chunk.byteLength;
			if (total > MAX_WS_MESSAGE_BYTES) {
				return null;
			}
		}
		return Buffer.concat(raw).toString('utf8');
	}
	if (raw instanceof ArrayBuffer) {
		if (raw.byteLength > MAX_WS_MESSAGE_BYTES) {
			return null;
		}
		return Buffer.from(raw).toString('utf8');
	}
	return null;
};

wss.on('connection', (connection) => {
	if (!connection) {
		return;
	}

	const seenThreshold = getTime() - config.seenTimeout;
	for (const existingId of Object.keys(clients)) {
		if (clients[existingId].seen < seenThreshold) {
			logEvent('connection-seen', existingId, 'debug');
			removeClient(existingId, { terminateSocket: true });
		}
	}

	const clientId = generateClientId();
	if (!clientId || clients[clientId]) {
		closeConnection(connection);
		return;
	}

	let hello;
	try {
		hello = createServerHello({ clientId, identity: config.identity });
	} catch (error) {
		logEvent('create-server-hello', [clientId, error], 'error');
		closeConnection(connection);
		return;
	}

	logEvent('connection', clientId, 'debug');
	clients[clientId] = {
		connection,
		seen: getTime(),
		channel: null,
		pending: hello.pending,
		ephemeralMlkemSecret: hello.ephemeralMlkemSecret,
		c2sKey: null,
		s2cKey: null,
		sendSeq: 0,
		lastRecvSeq: 0
	};

	connection.on('message', (data, isBinary) => {
		const client = clients[clientId];
		if (isBinary || !client) {
			return;
		}

		const message = decodeTextFrame(data);
		if (!isString(message)) {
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
			sendMessage(connection, 'pong');
			return;
		}

		if (!client.c2sKey) {
			if (message.length > MAX_CLIENT_HELLO_BYTES || !client.pending) {
				removeClient(clientId, { closeSocket: true });
				return;
			}

			let clientHelloObj;
			try {
				clientHelloObj = JSON.parse(message);
			} catch {
				removeClient(clientId, { closeSocket: true });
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
			if (!session || !clients[clientId]) {
				if (session) {
					zeroBytes(session.c2sKey, session.s2cKey);
				}
				removeClient(clientId, { closeSocket: true });
				return;
			}

			client.c2sKey = session.c2sKey;
			client.s2cKey = session.s2cKey;
			client.sendSeq = 0;
			client.lastRecvSeq = 0;
			return;
		}

		processEncryptedMessage(clientId, message);
	});

	connection.on('close', (code) => {
		logEvent('close', [clientId, code], 'debug');
		removeClient(clientId);
	});

	connection.on('error', (error) => {
		logEvent('error', [clientId, error], 'error');
		removeClient(clientId, { closeSocket: true });
	});

	logEvent('sending-server-hello', clientId, 'debug');
	sendMessage(connection, hello.wire);
});

const sendEncryptedToClient = (targetClientId, messageObj) => {
	const client = clients[targetClientId];
	if (
		!client ||
		!client.connection ||
		!(client.s2cKey instanceof Uint8Array) ||
		client.connection.readyState !== WebSocket.OPEN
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
		return true;
	} catch (error) {
		logEvent('sendEncryptedToClient', [targetClientId, error], 'error');
		return false;
	}
};

const managed = enabled
	? (await import('./managed.js')).managedBackend(clients, sendEncryptedToClient)
	: null;
const meetings = managed?.meetings || new MeetingDirectory({ send: sendEncryptedToClient });
http.listen(config.wsPort, config.wsHost);

const processEncryptedMessage = (clientId, message) => {
	const client = clients[clientId];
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
		decrypted = result.payload;

		if (!isObject(decrypted) || !isString(decrypted.a)) {
			return;
		}

		const action = decrypted.a;
		if (action === 'redeem' && !client.channel) {
			meetings.redeem(clientId, decrypted);
		} else if (action === 'j') {
			handleJoinChannel(clientId, decrypted);
		} else if (action === 'meeting') {
			meetings.command(client.channel, clientId, decrypted);
		} else if (action === 'c') {
			handleClientMessage(clientId, decrypted);
		} else if (action === 'w') {
			handleChannelMessage(clientId, decrypted);
		}
	} catch (error) {
		logEvent('process-encrypted-message', [clientId, error], 'error');
	} finally {
		decrypted = null;
	}
};

const handleJoinChannel = (clientId, decrypted) => {
	const client = clients[clientId];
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

		if (!channels[channel]) {
			channels[channel] = [clientId];
		} else {
			channels[channel].push(clientId);
		}

		broadcastMemberList(channel);
		meetings.connect(channel, clientId, decrypted);
	} catch (error) {
		logEvent('message-join', [clientId, error], 'error');
	}
};

const handleClientMessage = (clientId, decrypted) => {
	const sender = clients[clientId];
	if (!sender || !isString(decrypted.p) || !isString(decrypted.c) || !sender.channel) {
		return;
	}

	try {
		const channel = sender.channel;
		const targetClient = clients[decrypted.c];

		if (isClientInChannel(targetClient, channel)) {
			const messageObj = {
				a: 'c',
				p: decrypted.p,
				c: clientId
			};
			sendEncryptedToClient(decrypted.c, messageObj);
			messageObj.p = null;
		}
	} catch (error) {
		logEvent('message-client', [clientId, error], 'error');
	}
};

const handleChannelMessage = (clientId, decrypted) => {
	const sender = clients[clientId];
	if (!sender || !isObject(decrypted.p) || !sender.channel) {
		return;
	}

	try {
		const channel = sender.channel;
		for (const member of Object.keys(decrypted.p)) {
			const targetClient = clients[member];
			if (isString(decrypted.p[member]) && isClientInChannel(targetClient, channel)) {
				const messageObj = {
					a: 'c',
					p: decrypted.p[member],
					c: clientId
				};
				sendEncryptedToClient(member, messageObj);
				messageObj.p = null;
			}
		}
	} catch (error) {
		logEvent('message-channel', [clientId, error], 'error');
	}
};

const broadcastMemberList = (channel) => {
	try {
		const members = channels[channel];
		if (!Array.isArray(members)) {
			return;
		}

		for (const member of members) {
			const client = clients[member];
			if (isClientInChannel(client, channel)) {
				const listObj = {
					a: 'l',
					s: member,
					p: members.filter((value) => value !== member)
				};
				sendEncryptedToClient(member, listObj);
				listObj.p = null;
			}
		}
	} catch (error) {
		logEvent('broadcast-member-list', error, 'error');
	}
};

const removeClient = (clientId, { closeSocket = false, terminateSocket = false } = {}) => {
	const client = clients[clientId];
	if (!client) {
		return false;
	}

	const { channel, connection } = client;
	zeroBytes(client.ephemeralMlkemSecret, client.c2sKey, client.s2cKey);
	client.ephemeralMlkemSecret = null;
	client.pending = null;
	client.c2sKey = null;
	client.s2cKey = null;
	delete clients[clientId];
	meetings.disconnect(channel, clientId);

	if (channel && Array.isArray(channels[channel])) {
		const members = channels[channel];
		const idx = members.indexOf(clientId);
		if (idx !== -1) {
			members.splice(idx, 1);
		}
		if (members.length === 0) {
			delete channels[channel];
		} else if (idx !== -1) {
			broadcastMemberList(channel);
		}
	}

	if (connection) {
		if (terminateSocket && typeof connection.terminate === 'function') {
			try {
				connection.terminate();
			} catch (error) {
				logEvent('terminateConnection', error, 'error');
			}
		} else if (closeSocket) {
			closeConnection(connection);
		}
	}

	return true;
};

const logEvent = (source, message, level) => {
	if (level !== 'debug' || config.debug) {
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
};

const generateClientId = () => {
	try {
		return crypto.randomBytes(8).toString('hex');
	} catch (error) {
		logEvent('generateClientId', error, 'error');
		return null;
	}
};

const closeConnection = (connection) => {
	try {
		connection.close();
	} catch (error) {
		logEvent('closeConnection', error, 'error');
	}
};

const isClientInChannel = (client, channel) => {
	return Boolean(
		client &&
			client.connection &&
			client.c2sKey instanceof Uint8Array &&
			client.s2cKey instanceof Uint8Array &&
			client.channel &&
			client.channel === channel
	);
};

const sendMessage = (connection, message) => {
	try {
		if (connection && connection.readyState === WebSocket.OPEN) {
			connection.send(message);
		}
	} catch (error) {
		logEvent('sendMessage', error, 'error');
	}
};

const getTime = () => {
	return new Date().getTime();
};

const isString = (value) => {
	return Boolean(value && Object.prototype.toString.call(value) === '[object String]');
};

const isObject = (value) => {
	return Boolean(value && Object.prototype.toString.call(value) === '[object Object]');
};

setInterval(() => {
	if (global.gc) {
		global.gc();
	}
}, 30000).unref();
