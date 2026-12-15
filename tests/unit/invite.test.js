import { describe, it, expect, vi } from 'vitest';
import {
	sealInvite,
	openInvite,
	receiveInvitation,
	refreshInvitation,
	showInvitations,
} from '../../client/js/invitations.js';
import { sha256Hex } from '../../shared/relay-crypto.js';

describe('encrypted invitations', () => {
	it('separates the fragment key from the grant redeemed at the relay', async () => {
		const details = { room: '讨论室', password: 'example-only', kind: 'voice', muted: true };
		const grant = { k: 'a'.repeat(64), i: 'b'.repeat(32) };
		const fragment = await sealInvite(details, grant);
		expect(fragment).not.toContain(details.password);
		expect(fragment).not.toContain(grant.k);
		const redeem = vi.fn(async () => grant.k);
		expect(await openInvite(fragment, redeem)).toEqual(details);
		expect(redeem).toHaveBeenCalledExactlyOnceWith(sha256Hex(details.room), grant.i);
		await expect(openInvite(fragment, async () => 'd'.repeat(64))).rejects.toThrow();
		await expect(openInvite(fragment.replace('.voice.', '.chat.'), redeem)).rejects.toThrow();
	});

	it('does not require a relay grant to share a room name only', async () => {
		const details = { room: '空房间', password: '', kind: 'chat', muted: false };
		const lookup = vi.fn();
		const fragment = await sealInvite(details);
		expect(await openInvite(fragment, lookup)).toEqual(details);
		expect(lookup).not.toHaveBeenCalled();
	});
});

it.each([
	['included', 'shared', false],
	['omitted', '', true],
	['unprotected', '', false],
])('requests a password only for an omitted secret (%s)', async (_, password, needsPassword) => {
	const grant = { k: 'a'.repeat(64), i: 'b'.repeat(32) };
	const fragment = await sealInvite(
		{ room: 'Room', password, needsPassword, kind: 'chat', muted: false },
		grant
	);
	const redeem = vi.fn(async () => grant.k);
	const joinRoom = vi.fn();
	vi.stubGlobal('NodeCrypt', { redeem });
	vi.stubGlobal('joinRoom', joinRoom);
	try {
		receiveInvitation(fragment, 'Guest');
		const form = document.querySelector('.invite-sheet[open] form');
		const confirm = () => form.onsubmit({ preventDefault() {} });
		expect(form.querySelector('input[type=password]')).toBeNull();
		expect(redeem).not.toHaveBeenCalled();
		await confirm();
		if (needsPassword) {
			expect(joinRoom).not.toHaveBeenCalled();
			const input = form.querySelector('input[type=password]');
			expect(input.required).toBe(true);
			input.value = 'separate';
			await confirm();
		}
		expect(redeem).toHaveBeenCalledTimes(1);
		expect(joinRoom).toHaveBeenCalledTimes(1);
		expect(joinRoom.mock.calls[0].slice(0, 3)).toEqual([
			'Guest',
			'Room',
			needsPassword ? 'separate' : password,
		]);
	} finally {
		document.querySelectorAll('.invite-sheet').forEach((el) => el.remove());
		vi.unstubAllGlobals();
	}
});

it('discards the invitation when the host withdraws password sharing during approval', async () => {
	const grant = { k: 'a'.repeat(64), i: 'b'.repeat(32) };
	const approval = Promise.withResolvers();
	const call = {
		state: () => ({ isOwner: true, meeting: { policy: {} } }),
		invite: () => approval.promise,
	};
	showInvitations({ call, roomName: 'Lab', password: 'not-for-sharing' });
	const dialog = document.querySelector('.invite-sheet[open]');
	try {
		const form = dialog.querySelector('form');
		const pending = form.onsubmit({ preventDefault() {} });
		form.elements.include.checked = false;
		form.elements.include.dispatchEvent(new Event('change', { bubbles: true }));
		approval.resolve({ grant });
		await pending;
		expect(dialog.querySelector('.invite-result').hidden).toBe(true);
		expect(dialog.querySelector('#invite-url').value).toBe('');
		expect(dialog.querySelector('#create-invite').disabled).toBe(false);
		await form.onsubmit({ preventDefault() {} });
		const fragment = dialog.querySelector('#invite-url').value.split('#invite=')[1];
		expect(await openInvite(fragment, async () => grant.k)).toMatchObject({
			password: '',
			needsPassword: true,
		});
	} finally {
		dialog.remove();
	}
});

it('ignores a late redemption failure after the invitation was dismissed', async () => {
	const grant = { k: 'a'.repeat(64), i: 'b'.repeat(32) };
	const fragment = await sealInvite({ room: 'Lab', kind: 'chat', password: '' }, grant);
	const pending = Promise.withResolvers();
	vi.stubGlobal('NodeCrypt', { redeem: () => pending.promise });
	try {
		receiveInvitation(fragment, 'Guest');
		const dialog = document.querySelector('.invite-sheet[open]');
		const result = dialog.querySelector('form').onsubmit({ preventDefault() {} });
		dialog.close();
		dialog.dispatchEvent(new Event('close'));
		pending.reject(new Error('Expired'));
		await expect(result).resolves.toBeUndefined();
		expect(dialog.isConnected).toBe(false);
	} finally {
		document.querySelectorAll('.invite-sheet').forEach((el) => el.remove());
		vi.unstubAllGlobals();
	}
});

it.each(['used', 'expired'])(
	'removes a stale %s link and QR while the host dialog stays open',
	async (reason) => {
		vi.useFakeTimers();
		const grant = { i: 'b'.repeat(32), k: 'a'.repeat(64), e: Date.now() + 60_000 };
		const meeting = { policy: {}, inviteUntil: grant.e };
		const room = {
			roomName: 'Lab',
			password: '',
			call: {
				state: () => ({ isOwner: true, meeting }),
				invite: async () => ({ grant }),
			},
		};
		showInvitations(room);
		const dialog = document.querySelector('.invite-sheet[open]');
		try {
			await dialog.querySelector('form').onsubmit({ preventDefault() {} });
			expect(dialog.querySelector('#invite-url').value).toContain('#invite=');
			if (reason === 'used') {
				meeting.inviteUntil = 0;
				refreshInvitation(room);
			} else vi.advanceTimersByTime(60000);
			expect(dialog.querySelector('#invite-url').value).toBe('');
			expect(dialog.querySelector('canvas').width).toBe(0);
			expect(dialog.querySelector('.invite-result').hidden).toBe(true);
			expect(dialog.querySelector('#revoke-invite').hidden).toBe(true);
			expect(dialog.querySelector('#create-invite').disabled).toBe(false);
		} finally {
			dialog.close();
			dialog.remove();
			vi.useRealTimers();
		}
	}
);

it('retries a failed join without spending a one-use grant again', async () => {
	const grant = { i: 'a'.repeat(32), k: 'b'.repeat(64) };
	const fragment = await sealInvite({ room: 'Lab', kind: 'voice', password: 'test' }, grant);
	const redeem = vi.fn(async () => grant.k);
	const cancel = vi.fn();
	const joinRoom = vi.fn(() => cancel);
	vi.stubGlobal('NodeCrypt', { redeem });
	vi.stubGlobal('joinRoom', joinRoom);
	try {
		receiveInvitation(fragment, 'Guest');
		const dialog = document.querySelector('.invite-sheet[open]');
		const form = dialog.querySelector('form');
		const submit = () => form.onsubmit({ preventDefault() {} });
		await submit();
		expect(dialog.open).toBe(true);
		joinRoom.mock.calls[0][4](false);
		expect(form.querySelector('button').disabled).toBe(false);
		expect(dialog.open).toBe(true);
		await submit();
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(redeem).toHaveBeenCalledTimes(1);
		expect(joinRoom).toHaveBeenCalledTimes(2);
		joinRoom.mock.calls[1][4](true);
		expect(dialog.open).toBe(false);
	} finally {
		document.querySelectorAll('.invite-sheet').forEach((el) => el.remove());
		vi.unstubAllGlobals();
	}
});
