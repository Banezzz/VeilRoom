// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { turnLeases } from '../../media/turn-leases.mjs';
import { nodeRequest } from '../../worker/providers.js';

const start = Date.UTC(2026, 11, 20);
function scenario() {
	vi.useFakeTimers();
	vi.setSystemTime(start);
	const slots = turnLeases('1'.repeat(64));
	const seat = {
		op: 'turn',
		scope: 'a'.repeat(32),
		owner: 'b'.repeat(32),
		expires: start + 55 * 60000,
		body: { shortTurn: true },
	};
	const at = (ms) => {
		vi.setSystemTime(start + ms);
		slots.sweep();
	};
	return { slots, seat, at };
}
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('reserves the entire REST window after leave, blocks late issuance and isolates room and owner', () => {
	const { slots, seat, at } = scenario();
	const otherRoom = { ...seat, scope: 'c'.repeat(32) };
	const otherOwner = { ...seat, owner: 'd'.repeat(32) };
	const first = slots.issue(seat);
	expect(first.ttl).toBe(120);
	expect(Number(first.username.split(':')[0])).toBe(start / 1000 + 120);
	slots.issue(otherRoom);
	slots.issue(otherOwner);
	slots.release(seat);
	at(60000);
	expect(() => slots.issue(seat)).toThrow('Seat released');
	at(120999);
	expect(slots.size).toBe(3);
	at(121000);
	expect(slots.size).toBe(2);
	slots.release(otherOwner);
	slots.release(otherOwner);
	expect(slots.size).toBe(1);
	slots.release(otherRoom);
	expect(slots.size).toBe(0);
});

it('reuses an active seat only when its previous REST admission has ended', () => {
	const { slots, seat, at } = scenario();
	const first = slots.issue(seat);
	at(111000);
	expect(slots.canReuse(seat)).toBe(false);
	const second = slots.issue(seat);
	expect(second.username).not.toBe(first.username);
	expect(slots.size).toBe(2);
	at(121000);
	expect(slots.canReuse(seat)).toBe(true);
	expect(slots.canReuse({ ...seat, scope: 'e'.repeat(32) })).toBe(false);
	slots.issue(seat);
	expect(slots.canReuse(seat)).toBe(false);
	expect(slots.size).toBe(2);
	at(300000);
	expect(slots.size).toBe(1);
	slots.release(seat);
	expect(slots.size).toBe(0);
});

it('never extends the signed grant or reclaims an unexpired legacy credential', () => {
	const { slots, seat, at } = scenario();
	const almostDone = { ...seat, expires: start + 61000 };
	expect(slots.issue(almostDone).ttl).toBe(61);
	const full = slots.issue({ ...seat, body: undefined });
	expect(full).not.toHaveProperty('shortTurn');
	expect(full.ttl).toBe(3300);
	slots.release(seat);
	at(122000);
	expect(slots.size).toBe(1);
	at(3301000);
	expect(slots.size).toBe(0);
});

it('keeps the Worker compatible with gateways that ignore short admission requests', async () => {
	const { seat } = scenario();
	const node = { key: '1'.repeat(64), control: 'https://media.example.org', ingress: '192.0.2.1' };
	const ticket = { meetingId: seat.scope, epoch: seat.owner, expires: seat.expires };
	const make = () => nodeRequest(node, ticket, 'turn', undefined, { shortTurn: true });
	vi.stubGlobal('fetch', async () =>
		Response.json({ username: '1:' + '2'.repeat(32), credential: 'stub', ttl: 3300 })
	);
	expect(await make()).not.toHaveProperty('shortTurn');
	const slots = turnLeases('1'.repeat(64));
	vi.stubGlobal('fetch', async (url, { body }) =>
		Response.json(slots.issue(JSON.parse(body).payload))
	);
	expect(await make()).toMatchObject({ shortTurn: true, ttl: 120 });
});

it('carries only the active reservation through an SFU renewal without reopening expired REST admission', () => {
	const { slots, seat, at } = scenario();
	const other = { ...seat, owner: '3'.repeat(32) };
	slots.issue(seat);
	slots.issue(seat);
	slots.issue(other);
	at(61000);
	expect(slots.size).toBe(3);
	at(121000);
	expect(slots.size).toBe(2);
	at(46 * 60000);
	slots.renew(seat, start + 101 * 60000);
	at(56 * 60000);
	expect(slots.size).toBe(1);
	expect(slots.canReuse(seat)).toBe(true);
	expect(slots.canReuse(other)).toBe(false);
	slots.release(seat);
	expect(slots.size).toBe(0);
});

it('cannot resurrect a released seat with a late renewal during the REST grace period', () => {
	const { slots, seat, at } = scenario();
	slots.issue(seat);
	slots.release(seat);
	at(90000);
	slots.renew(seat, start + 100 * 60000);
	expect(slots.size).toBe(1);
	at(121000);
	expect(slots.size).toBe(0);
});
