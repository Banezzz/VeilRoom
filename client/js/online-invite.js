import { hexToBytes } from '@noble/hashes/utils.js';
import { sha256Hex } from '../../shared/relay-crypto.js';
import { inviteKind } from './invite-codec.js';

// v3 contains a new 256-bit random secret for every invitation. Commit to the
// entire sealed fragment so even another link holder cannot substitute a grant.
// The short URL contains one version/destination byte and this commitment.
const domain = 'VeilRoom/online-invite/v1/';
const kinds = ['chat', 'voice', 'video'];
const messageType = 'sealed-invite-v1';
const publishers = new WeakMap();

export function shortToken(fragment) {
	const kind = inviteKind(fragment);
	if (!kind || fragment.includes('.')) throw Error('Expected a sealed v3 invitation');
	const digest = hexToBytes(sha256Hex(domain + 'commit/' + fragment));
	return btoa(String.fromCharCode(0x40 + kinds.indexOf(kind), ...digest))
		.replaceAll('+', '-')
		.replaceAll('/', '_');
}

export function shortKind(token) {
	if (typeof token !== 'string' || !/^[\w-]{44}$/.test(token)) return null;
	const tag = atob(token.replaceAll('-', '+').replaceAll('_', '/')).charCodeAt(0);
	return kinds[tag - 0x40] || null;
}

// Only the name of a separate rendezvous channel is visible to the relay.
// Its password and the commitment are never sent to it. Do not reuse room
// names, participant identities, meeting policy, or the main chat's callbacks.
function transport(token, role, callbacks) {
	if (!shortKind(token)) throw Error('Invalid short invitation');
	const chat = new window.NodeCrypt(
		{
			wsAddress: window.config.wsAddress,
			onlineInvite: true,
		},
		callbacks
	);
	const topic = sha256Hex(domain + 'topic/' + token);
	const auth = sha256Hex(domain + 'auth/' + token);
	if (!chat.setCredentials(role, topic, auth)) {
		chat.destruct();
		throw Error('Invitation channel unavailable');
	}
	return chat;
}

export function stopSharing(room) {
	publishers.get(room)?.stop();
}

export function refreshSharing(room) {
	const item = publishers.get(room);
	if (item && !item.valid()) item.stop();
}

// Keep one sealed invitation per room, in the issuing tab only. The auxiliary
// socket lives beyond the dialog but never beyond the room or its time limit.
export function publishInvite(room, fragment, deadline, onStopped) {
	stopSharing(room);
	const token = shortToken(fragment);
	const until = deadline || Date.now() + 3600000;
	return new Promise((resolve, reject) => {
		let chat,
			timer,
			ready = false;
		const item = {
			valid() {
				return (
					Date.now() < until &&
					room.chat?.isOpen() &&
					(!deadline || room.call?.state().meeting?.inviteUntil === deadline)
				);
			},
			stop() {
				if (publishers.get(room) !== item) return;
				publishers.delete(room);
				clearTimeout(timer);
				window.removeEventListener('pagehide', item.stop);
				chat?.destruct();
				fragment = '';
				if (!ready) reject(Error('Invitation channel unavailable'));
				else onStopped?.(room, token);
			},
		};
		publishers.set(room, item);
		window.addEventListener('pagehide', item.stop, { once: true });
		try {
			chat = transport(token, 'sender', {
				onClientList() {
					if (ready || publishers.get(room) !== item) return;
					if (!item.valid()) return item.stop();
					ready = true;
					clearTimeout(timer);
					timer = setTimeout(item.stop, until - Date.now());
					resolve(token);
				},
				onClientSecured({ clientId, username }) {
					if (!item.valid()) return item.stop();
					if (username === 'receiver' && ready && publishers.get(room) === item)
						chat.sendPrivateMessage(clientId, messageType, fragment);
				},
				onServerClosed: item.stop,
			});
			timer = setTimeout(item.stop, 10000);
			if (!item.valid() || !chat.connect()) item.stop();
		} catch {
			item.stop();
		}
	});
}

// Called only after explicit confirmation. Do not redeem any grant until the
// entire received invitation matches the token, including its destination.
export function collectInvite(token, signal) {
	return new Promise((resolve, reject) => {
		let chat,
			timer,
			settled = false;
		const unavailable = () => finish();
		function finish(value) {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', unavailable);
			chat?.destruct();
			if (value) resolve(value);
			else reject(Error('Invitation unavailable'));
		}
		if (signal?.aborted) return unavailable();
		try {
			chat = transport(token, 'receiver', {
				onClientMessage({ username, type, data }) {
					if (
						username !== 'sender' ||
						type !== messageType ||
						typeof data !== 'string' ||
						data.length > 520
					)
						return;
					try {
						if (shortToken(data) === token) finish(data);
					} catch {
						// Ignore unrelated or malformed data, never consume a grant.
					}
				},
				onClientList() {
					// The list callback follows processing of the relay roster.
					if (!Object.keys(chat.channel).length) unavailable();
				},
				onServerClosed: unavailable,
			});
			signal?.addEventListener('abort', unavailable, { once: true });
			timer = setTimeout(unavailable, 15000);
			if (!chat.connect()) unavailable();
		} catch {
			unavailable();
		}
	});
}
