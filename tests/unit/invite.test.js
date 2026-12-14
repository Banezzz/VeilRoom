import { describe, it, expect, vi } from 'vitest';
import { sealInvite, openInvite } from '../../client/js/invitations.js';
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
