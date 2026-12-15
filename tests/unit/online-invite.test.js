import { afterEach, describe, expect, it, vi } from 'vitest';
import { sealInvite } from '../../client/js/invite-codec.js';
import {
	collectInvite,
	publishInvite,
	refreshSharing,
	shortKind,
	shortToken,
	stopSharing,
} from '../../client/js/online-invite.js';

const grant = { k: 'a'.repeat(64), i: 'b'.repeat(32) };
const details = { room: '房'.repeat(32), password: '密'.repeat(64), kind: 'video', muted: true };

function setup() {
	const connections = [];
	vi.stubGlobal('config', { wsAddress: 'wss://example.invalid' });
	vi.stubGlobal(
		'NodeCrypt',
		class {
			constructor(config, callbacks) {
				this.events = callbacks;
				connections.push(this);
			}
			setCredentials = () => true;
			connect = () => true;
			destruct = vi.fn();
			sendPrivateMessage = vi.fn();
		}
	);
	return connections;
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('online invitations', () => {
	it('keeps the whole URL at 76 characters even at the UTF-8 limit', async () => {
		for (const kind of ['voice', 'video', 'chat']) {
			const sealed = await sealInvite({ ...details, kind }, grant);
			const token = shortToken(sealed);
			expect(('https://privacy.curvlabs.xyz/#i=' + token).length).toBe(76);
			expect(shortKind(token)).toBe(kind);
			expect(shortKind(token.slice(1))).toBeNull();
			expect(shortKind(token + '=')).toBeNull();
			expect(shortKind('A'.repeat(44))).toBeNull();
		}
		const guest = await sealInvite({ room: 'a', password: '', kind: 'chat' }, null);
		expect(shortToken(guest)).toHaveLength(44);
	});

	it('ignores even a valid substitute with identical settings and the same grant', async () => {
		const [original, substitute] = await Promise.all([
			sealInvite(details, grant),
			sealInvite(details, grant),
		]);
		const connections = setup();
		const result = collectInvite(shortToken(original));
		const [receiver] = connections;
		const deliver = (data, username = 'sender') =>
			receiver.events.onClientMessage({ username, type: 'sealed-invite-v1', data });
		deliver(substitute);
		deliver('broken');
		deliver(original, 'receiver');
		expect(receiver.destruct).not.toHaveBeenCalled();
		deliver(original);
		expect((await result) === original).toBe(true);
		expect(receiver.destruct).toHaveBeenCalledOnce();
	});

	it('tears down cancelled and stalled requests', async () => {
		const token = shortToken(await sealInvite(details, grant));
		const connections = setup();
		vi.useFakeTimers();
		const controller = new AbortController();
		const pending = collectInvite(token, controller.signal);
		controller.abort();
		await expect(pending).rejects.toThrow(/unavailable/);
		const stalled = collectInvite(token);
		vi.advanceTimersByTime(16000);
		await expect(stalled).rejects.toThrow(/unavailable/);
		for (const client of connections) expect(client.destruct).toHaveBeenCalledOnce();
	});

	it.each(['expired', 'revoked', 'offline', 'hidden'])(
		'stops delivery when %s, even before a suspended timer runs',
		async (reason) => {
			const sealed = await sealInvite(details, grant);
			const connections = setup();
			vi.useFakeTimers();
			const meeting = { inviteUntil: Date.now() + 600000 };
			const room = { chat: { isOpen: () => true }, call: { state: () => ({ meeting }) } };
			const pending = publishInvite(room, sealed, meeting.inviteUntil);
			const [sender] = connections;
			sender.events.onClientList();
			await pending;
			const send = () => sender.events.onClientSecured({ clientId: 'peer', username: 'receiver' });
			send();
			expect(sender.sendPrivateMessage).toHaveBeenCalledOnce();
			if (reason === 'expired') vi.setSystemTime(meeting.inviteUntil);
			if (reason === 'revoked') meeting.inviteUntil = 0;
			if (reason === 'offline') room.chat.isOpen = () => false;
			if (reason === 'hidden') window.dispatchEvent(new Event('pagehide'));
			send();
			refreshSharing(room);
			stopSharing(room);
			expect(sender.sendPrivateMessage).toHaveBeenCalledOnce();
			expect(sender.destruct).toHaveBeenCalledOnce();
		}
	);
});
