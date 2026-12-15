import { describe, it, expect, vi } from 'vitest';
import { sealInvite, openInvite, receiveInvitation } from '../../client/js/invitations.js';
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
