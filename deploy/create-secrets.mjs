// Prepare private deployment files outside the repository. No terminal secrets.
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { join, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { MAX_MEDIA_NODES } from '../shared/media-pool.js';
const [, , dir, file] = process.argv;
if (!dir || !file) throw Error('Expected a new external directory and a private inventory file');
const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const outside = (name) => name !== root && !name.startsWith(root + sep);
const out = join(realpathSync(dirname(resolve(dir))), resolve(dir).split(sep).pop());
if (!outside(out) || !outside(realpathSync(file)))
	throw Error('Keep deployment material outside the checkout');
const { readFileSync } = await import('node:fs');
const entries = JSON.parse(readFileSync(file, 'utf8'));
if (!Array.isArray(entries) || !entries.length || entries.length > MAX_MEDIA_NODES)
	throw Error('Use 1 to ' + MAX_MEDIA_NODES + ' private entries');
const seen = new Set();
for (const e of entries) {
	if (
		!isIPv4(e.ingress) ||
		(e.probe !== undefined && typeof e.probe !== 'boolean') ||
		(e.overlay !== 'local-sfu' && !isIPv4(e.overlay)) ||
		e.overlay === e.ingress ||
		(e.overlay !== 'local-sfu' &&
			!/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(e.overlay)) ||
		!/^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(e.control) ||
		new URL(e.control).origin !== e.control ||
		seen.has(e.ingress) ||
		seen.has(e.control)
	)
		throw Error('Invalid or duplicate gateway');
	seen.add(e.ingress);
	seen.add(e.control);
}
for (const [index, e] of entries.entries()) {
	if (e.links === undefined) continue;
	if (!e.probe || !e.links || Array.isArray(e.links) || typeof e.links !== 'object')
		throw Error('Links require browser probes');
	for (const [id, ms] of Object.entries(e.links)) {
		const target = Number(id.slice(1)) - 1;
		if (
			!/^n[1-9][0-9]?$/.test(id) ||
			target >= entries.length ||
			target === index ||
			!Number.isInteger(ms) ||
			ms < 1 ||
			ms > 2000 ||
			!entries[target]?.links?.['n' + (index + 1)]
		)
			throw Error('Use explicit reciprocal link RTTs in milliseconds');
	}
}
const secret = () => randomBytes(32).toString('hex');
// Directories are owner-only. Compose bind-mounts individual read-only files to non-root users.
const create = (p) => mkdirSync(p, { mode: 0o700 });
const put = (dir, name, value) =>
	writeFileSync(join(dir, name), value + '\n', { mode: 0o444, flag: 'wx' });
create(out);
create(join(out, 'control'));
for (const name of ['tickets', 'operator', 'calls']) put(join(out, 'control'), name, secret());
const pool = entries.map(({ ingress, overlay, control, probe, links }, i) => {
	const id = 'n' + (i + 1),
		dir = join(out, id),
		edge = join(dir, 'edge'),
		origin = join(dir, 'origin');
	create(dir);
	create(edge);
	create(origin);
	const key = secret(),
		shared = secret();
	put(edge, 'edge', key);
	put(edge, 'turn', secret());
	put(edge, 'origin', shared);
	put(origin, 'origin', shared);
	const common =
		'ENTRY_ADDRESS=' +
		ingress +
		'\nORIGIN_PRIVATE_ADDR=' +
		overlay +
		'\nORIGIN_KEY_FILE=/etc/veilroom/origin';
	put(origin, 'node.env', common);
	put(
		edge,
		'node.env',
		common + '\nEDGE_KEY_FILE=/etc/veilroom/edge\nTURN_SECRET_FILE=/etc/veilroom/turn'
	);
	return {
		id,
		ingress,
		control,
		key,
		sfu: true,
		turn: true,
		probe: probe === true,
		...(links ? { links } : {}),
	};
});
put(join(out, 'control'), 'pool', JSON.stringify(pool));
put(
	join(out, 'control'),
	'web.env',
	'MEDIA_PROVIDER=self-hosted\nPOOL_FILE=/etc/veilroom/pool\nTICKET_KEY_FILE=/etc/veilroom/tickets\nOPERATOR_FILE=/etc/veilroom/operator\nCALLS_FILE=/etc/veilroom/calls'
);
console.log(
	'Private bundles prepared. Use a separate /etc/veilroom directory on each destination.'
);
