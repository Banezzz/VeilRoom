// Usage: node deploy/roll-media.mjs /secure/pool n1 -- <upgrade> [args...]
// The upgrade command must target the selected gateway only and preserve its volume.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { control } from '../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../shared/media-release.js';

const [file, id, sep, exe, ...args] = process.argv.slice(2);
if (!file || !/^n[1-9][0-9]{0,3}$/.test(id) || sep !== '--' || !exe)
	throw Error('Specify pool, node, -- and an upgrade executable');
const pool = JSON.parse(readFileSync(file, 'utf8'));
const target = pool.find((n) => n.id === id);
if (
	!target ||
	new Set(pool.map((n) => n.ingress)).size !== pool.length ||
	pool.some((n) => new URL(n.control).protocol !== 'https:')
)
	throw Error('Independent HTTPS gateways required');
const status = async (n) => {
	try {
		const h = await control(n, { op: 'health' }, 4500);
		if (h.ingress !== n.ingress || !h.signatureValid) return;
		return h;
	} catch {
		return;
	}
};
const spare = async () =>
	(await Promise.all(pool.filter((n) => n !== target).map(status))).some(
		(x) =>
			x &&
			x.state === 'active' &&
			!x.exhausted &&
			x.turn &&
			x.sfu &&
			!x.maintenance &&
			x.sessions < x.maxSessions &&
			x.load < 1 &&
			(x.turnLoad ?? x.load) < 1 &&
			x.mbps < x.capacity
	);
async function ready() {
	const h = await status(target);
	return (
		h?.maintenance &&
		h.state === 'drain' &&
		!h.sessions &&
		!h.rooms &&
		!h.bridge?.incoming &&
		!h.bridge?.outgoing
	);
}
const prior = await status(target);
if (!prior || prior.state === 'off' || !(await spare()))
	throw Error('Need authenticated target and a healthy spare');
await control(target, { op: 'maintenance', enabled: true });
console.log(id + ' draining. Existing relay allocations may require up to one lease window.');
const end = Date.now() + 70 * 60000;
let empty = 0;
while (Date.now() < end) {
	if (!(await spare())) throw Error('Spare unavailable. Target stays drained.');
	empty = (await ready()) ? empty + 1 : 0;
	if (empty >= 3) break;
	await wait(5000);
}
if (empty < 3 || !(await ready()))
	throw Error('Not empty. Upgrade cancelled, keep target drained.');
const child = spawnSync(exe, args, {
	stdio: 'inherit',
	shell: false,
	env: { ...process.env, MEDIA_NODE_ID: id },
});
if (child.status !== 0) throw Error('Upgrade failed. Restore the saved image before reactivation.');
for (let i = 0; i < 24; i++) {
	const h = await status(target);
	if (
		h?.maintenance &&
		h.sfu &&
		h.turn &&
		h.artifact === MEDIA_DIGEST &&
		h.originArtifact === MEDIA_DIGEST &&
		!h.exhausted &&
		h.current?.measured
	) {
		await control(target, { op: 'maintenance', enabled: false });
		const live = await status(target);
		if (live && !live.maintenance && live.state === (prior.previous || prior.state)) {
			console.log(id + ' verified and restored');
			process.exit(0);
		}
		break;
	}
	await wait(5000);
}
throw Error('Recovery check failed. Check node policy and restore the last good release.');
