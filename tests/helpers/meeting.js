// Request fixtures use real room transitions, ticket signing, Worker routing,
// ownership and revocation. The relay crypto boundary is exercised separately
// by worker.test.js with encrypted WebSockets.
import { ChatRoom } from '../../worker/index.js';

const objectId = 'b'.repeat(64);
const member = (index) => String(index + 1).padStart(16, '0');

export function managedFixture(env) {
	const sent = new Map();
	const background = [];
	const room = new ChatRoom(
		{
			id: objectId,
			blockConcurrencyWhile() {},
			waitUntil(task) {
				background.push(task);
			},
		},
		env
	);
	room._sendEncryptedToClient = (id, frame) => sent.set(id, frame);
	env.CHAT_ROOM = {
		idFromString: (id) => id,
		get(id) {
			if (id !== objectId) throw new Error('Wrong room');
			return room;
		},
	};
	const channel = (mode) => 'room-' + mode;
	function command(mode, index, op, args = {}) {
		const id = member((mode === 'relay' ? 100 : 0) + index);
		room.meetings.command(channel(mode), id, { requestId: crypto.randomUUID(), op, ...args });
		return sent.get(id);
	}
	const tickets = {};
	for (const mode of ['sfu', 'relay']) {
		const available = mode === 'sfu' ? env.SFU_APP_SECRET : env.TURN_KEY_API_TOKEN;
		if (!available) continue;
		const list = [];
		for (let i = 0; i < (mode === 'relay' ? 12 : 16); i++) {
			const id = member((mode === 'relay' ? 100 : 0) + i);
			room.clients[id] = { channel: channel(mode), connection: { readyState: 1 } };
			room.meetings.connect(channel(mode), id, { meet: 1, policy: { voiceOnly: true } });
			if (!i) command(mode, 0, 'authorize', { accessCode: env.CALL_ACCESS_CODE });
			else command(mode, 0, 'admit', { target: id });
			const { meetingId } = sent.get(id).state;
			const result = command(mode, i, 'join', { mode: 'voice-' + mode, meetingId });
			if (!result.ok) throw new Error(result.error);
			list.push(result.token);
		}
		if (mode === 'sfu') tickets.sfu = list;
		else tickets.relay = list;
	}
	return { tickets, command, room, background };
}
