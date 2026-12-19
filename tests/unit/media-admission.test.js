// @vitest-environment node
import { expect, it } from 'vitest';
import { admissions } from '../../media/admission.mjs';
import { pressureMonitor } from '../../media/pressure.mjs';

it('shares a node budget between TURN and SFU despite overlapping checks and slow creation', async () => {
	const launched = Promise.withResolvers(),
		resume = Promise.withResolvers();
	const owned = new Set();
	const gate = admissions(
		async () => ({ sessions: owned.size }),
		(_, report, issued) => report.sessions + issued < 48,
		async (msg) => {
			if (msg.id === 0) {
				launched.resolve();
				await resume.promise;
			}
			owned.add(msg.id);
			return msg.id;
		}
	);
	const first = gate.start({ id: 0, op: 'session' });
	await launched.promise;
	const wave = Promise.allSettled(
		Array.from({ length: 49 }, (_, i) => gate.start({ id: i + 1, op: i % 2 ? 'session' : 'turn' }))
	);
	resume.resolve();
	await first;
	expect((await wave).filter((r) => r.status === 'fulfilled')).toHaveLength(47);
	expect(owned.size).toBe(48);
	owned.delete(0);
	await expect(gate.start({ id: 50, op: 'turn' })).resolves.toBe(50);
	expect(owned.size).toBe(48);
});
it('does not issue a new session for a seat revoked while waiting for health', async () => {
	const read = Promise.withResolvers();
	const issued = [];
	const gate = admissions(
		() => read.promise,
		() => true,
		(msg) => issued.push(msg.owner)
	);
	const ticket = { scope: 'room', owner: 'leaving' };
	const old = gate.start(ticket);
	const next = gate.start({ ...ticket, owner: 'other' });
	gate.cancel(ticket);
	await expect(old).rejects.toThrow('Seat released');
	read.resolve({});
	await next;
	expect(issued).toEqual(['other']);
});
it('detects one saturated media loop even when host and coordinator are idle', () => {
	const guard = pressureMonitor();
	const sample = (i, n) =>
		guard.sample(
			8,
			i * 5000,
			{ used: i * 400000, cores: 2, scoped: true },
			{ active: i * 10, idle: i * 4990 },
			n
		);
	sample(0, 0);
	for (let i = 1; i <= 3; i++) sample(i, 98);
	expect(guard.current(15000)).toMatchObject({ loopBusy: 98, load: 1 });
	sample(4, 25);
	expect(guard.current(20000).load).toBe(1);
	sample(5, 25);
	expect(guard.current(25000).load).toBeLessThan(1);
});
