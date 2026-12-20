import { control } from './shared/media-gateway.js';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
const [, , id, addr, expected] = process.argv;
const node = (name, url) => ({
	key: readFileSync('/run/secrets/' + name, 'utf8'),
	control: 'http://' + url,
});
const origin = node('key', addr + ':8091'),
	edge = node('edge', '127.0.0.1:8090');
async function verify() {
	// An issued REST admission remains usable for up to two minutes.
	// Allow its whole-second boundary and the next five-second gateway sweep.
	const deadline = Date.now() + 135000;
	do {
		const [a, b] = await Promise.all([origin, edge].map((n) => control(n, { op: 'health' }, 4000)));
		if (!a.signatureValid || !b.signatureValid || b.maxSessions !== Number(expected)) throw Error();
		const counts = {
			id: 'n' + id,
			maxSessions: b.maxSessions,
			rooms: a.rooms,
			people: a.people,
			sessions: a.sessions,
			turn: b.turnLeases,
			incoming: a.bridge?.incoming,
			outgoing: a.bridge?.outgoing,
		};
		console.log('cleanup', JSON.stringify(counts));
		if (
			[a.rooms, a.people, a.sessions, b.turnLeases, a.bridge?.incoming, a.bridge?.outgoing].every(
				(x) => x === 0
			)
		)
			return;
		await wait(1900);
	} while (Date.now() < deadline);
	throw Error();
}
verify().catch(() => {
	console.error('FAIL release n' + id);
	process.exitCode = 1;
});
