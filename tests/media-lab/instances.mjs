// Run after npm ci --prefix media. Uses the real forwarding instances,
// not a mocked session directory. Negotiation is covered by the Docker lab.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { instances, workerCount } from '../../media/instances.mjs';

const id = () => randomBytes(16).toString('hex');
const scope = id(),
	expires = Date.now() + 120000;
const seats = Array.from({ length: 16 }, () => ({ scope, expires, owner: id() }));
assert.ok(workerCount('auto') >= 1);
assert.throws(() => workerCount('0'));
assert.throws(() => workerCount('5'));
const pool = await instances({ bind: '127.0.0.1', ingress: '192.0.2.12', size: 4 });
try {
	const all = await Promise.allSettled([
		...seats.flatMap((seat) =>
			Array.from({ length: 4 }, () => pool.handle({ ...seat, op: 'session' }))
		),
		pool.handle({ ...seats[0], op: 'session' }),
	]);
	assert.equal(all.filter((r) => r.status === 'fulfilled').length, 64);
	assert.equal(all.at(-1).status, 'rejected');
	pool.sample();
	const active = pool.health();
	assert.equal(active.rooms, 1);
	assert.equal(active.people, 16);
	assert.deepEqual(active.workerSessions, [16, 16, 16, 16]);
	assert.equal(active.workerLoops.length, 4);
	const retire = { ...seats[0], sessionId: all[0].value.sessionId, op: 'retire' };
	await assert.rejects(pool.handle({ ...retire, scope: id() }));
	await assert.rejects(pool.handle({ ...retire, owner: seats[1].owner }));
	assert.equal(pool.health().sessions, 64);
	await pool.handle(retire);
	await pool.handle(retire);
	assert.equal(pool.health().sessions, 63);
	assert.equal(pool.health().people, 16);
	const replacement = await pool.handle({ ...seats[0], op: 'session' });
	assert.notEqual(replacement.sessionId, retire.sessionId);
	await pool.handle(retire);
	assert.equal(pool.health().sessions, 64);
	// A failed negotiation must not consume a slot or revoke sibling sessions.
	await assert.rejects(
		pool.handle({
			...seats[0],
			op: 'tracks/new',
			sessionId: replacement.sessionId,
			body: { tracks: [] },
		})
	);
	assert.equal(pool.health().sessions, 63);
	await pool.handle({ ...retire, sessionId: replacement.sessionId });
	assert.equal(pool.health().sessions, 63);
	await pool.handle({ ...seats[0], op: 'release' });
	assert.equal(pool.health().sessions, 60);
	assert.equal(pool.health().people, 15);
	await Promise.all(seats.map((seat) => pool.handle({ ...seat, op: 'release' })));
	assert.equal(pool.health().rooms, 0);
	assert.deepEqual(pool.health().workerSessions, [0, 0, 0, 0]);
	console.log('PASS 16 seats, 64 sessions, 4 instances, per-session retirement and room cleanup');
} finally {
	await pool.close();
}
