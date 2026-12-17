import { randomBytes } from 'node:crypto';
import {
	lstatSync,
	readFileSync,
	writeFileSync,
	realpathSync,
	mkdirSync,
	existsSync,
	renameSync,
	rmSync,
	mkdtempSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import { MAX_MEDIA_NODES } from '../../shared/media-pool.js';

export const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
export function requireThat(ok, message) {
	if (!ok) throw Object.assign(new Error(message), { code: 'VR_CLUSTER' });
}
const ID = /^n(?:[1-9]|10)$/;
const DNS =
	/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SSH = /^(?:[a-zA-Z_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/;
const fields = (value, keys) =>
	requireThat(
		value &&
			typeof value === 'object' &&
			!Array.isArray(value) &&
			Object.keys(value).every((k) => keys.includes(k)),
		'Unexpected inventory field'
	);
const bounded = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi;
function publicIP(ip) {
	if (!isIPv4(ip)) return false;
	const [a, b, c] = ip.split('.').map(Number);
	return !(
		a === 0 ||
		a === 10 ||
		a === 127 ||
		a >= 224 ||
		(a === 100 && b >= 64 && b < 128) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b < 32) ||
		(a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113)
	);
}
export function example(count) {
	requireThat(bounded(count, 1, MAX_MEDIA_NODES), 'Expected 1–10 nodes');
	return {
		controller: 'worker',
		name: 'veilroom',
		site: 'https://room.example.org',
		access: 'restricted',
		mesh: count > 1,
		nodes: Array.from({ length: count }, (_, k) => ({
			id: 'n' + (k + 1),
			host: 'n' + (k + 1) + '.example.org',
			ingress: '192.0.2.' + (k + 10),
			ssh: 'node-' + (k + 1),
			https: 'caddy',
			limitGB: 500,
		})),
	};
}
export function validate(value) {
	fields(value, ['controller', 'name', 'site', 'access', 'mesh', 'nodes']);
	const { controller, name, site, access, mesh, nodes } = value;
	requireThat(
		['worker', 'docker'].includes(controller) &&
			typeof name === 'string' &&
			/^[a-z][a-z0-9-]{0,45}$/.test(name),
		'Invalid controller or service name'
	);
	requireThat(
		typeof site === 'string' && site.startsWith('https://') && DNS.test(site.slice(8)),
		'Use a canonical HTTPS site without path or port'
	);
	requireThat(
		['restricted', 'public'].includes(access) && typeof mesh === 'boolean',
		'Invalid access or mesh setting'
	);
	requireThat(
		Array.isArray(nodes) && bounded(nodes.length, 1, MAX_MEDIA_NODES),
		'Expected 1–10 nodes'
	);
	const hosts = new Set([site.slice(8)]),
		ips = new Set(),
		aliases = new Set();
	for (const [idx, n] of nodes.entries()) {
		fields(n, [
			'id',
			'host',
			'ingress',
			'ssh',
			'https',
			'limitGB',
			'uplinkMbps',
			'capacityMbps',
			'maxSessions',
			'turnBps',
			'turnMaxBps',
		]);
		requireThat(
			n.id === 'n' + (idx + 1) && ID.test(n.id),
			'Use stable sequential IDs n1 through n10'
		);
		requireThat(
			typeof n.host === 'string' &&
				DNS.test(n.host) &&
				!hosts.has(n.host) &&
				publicIP(n.ingress) &&
				!ips.has(n.ingress),
			'Each node requires a distinct control hostname and public IPv4 (' + n.id + ')'
		);
		if ((mesh && nodes.length > 1) || n.ssh !== undefined) {
			requireThat(
				typeof n.ssh === 'string' && SSH.test(n.ssh) && !aliases.has(n.ssh),
				'Use separate trusted SSH aliases'
			);
			aliases.add(n.ssh);
		}
		hosts.add(n.host);
		ips.add(n.ingress);
		requireThat(
			['external', 'caddy'].includes(n.https) && bounded(n.limitGB, 0, 1e6),
			'Invalid HTTPS mode or monthly limit'
		);
		for (const [k, hi] of Object.entries({
			maxSessions: 64,
			capacityMbps: 100000,
			uplinkMbps: 100000,
			turnBps: 2147483647,
			turnMaxBps: 2147483647,
		})) {
			if (n[k] !== undefined) requireThat(bounded(n[k], 1, hi), 'Invalid ' + k);
		}
		const cfg = settings(n);
		requireThat(cfg.TURN_BPS >= cfg.TURN_MAX_BPS, 'Per-allocation TURN limit exceeds the pool');
		requireThat(
			!n.uplinkMbps || cfg.CAPACITY_MBPS <= n.uplinkMbps,
			'Admission threshold exceeds declared uplink'
		);
	}
	return value;
}
export function settings(n) {
	// Do not infer link throughput from CPU count, RTT or network-interface speed.
	const capacity =
		n.capacityMbps ?? (n.uplinkMbps ? Math.max(1, Math.floor(n.uplinkMbps * 0.75)) : 100);
	const pool = n.turnBps ?? (n.uplinkMbps ? Math.min(60000000, n.uplinkMbps * 100000) : 6000000);
	return {
		NODE_ID: n.id,
		CONTROL_HOST: n.host,
		ENTRY_ADDRESS: n.ingress,
		ORIGIN_PRIVATE_ADDR: 'local-sfu',
		HTTPS_MODE: n.https,
		TURN_BPS: pool,
		TURN_MAX_BPS:
			n.turnMaxBps ?? Math.min(pool, Math.max(300000, Math.min(600000, Math.floor(pool / 96)))),
		CAPACITY_MBPS: capacity,
		MAX_SESSIONS: n.maxSessions ?? 32,
		LIMIT_GB: n.limitGB,
	};
}
export function outside(input) {
	const p = resolve(input);
	const target = join(realpathSync(dirname(p)), basename(p));
	requireThat(
		target !== root && !target.startsWith(root + sep),
		'Keep inventory and packages outside the checkout'
	);
	let parent = dirname(target);
	while (dirname(parent) !== parent) {
		requireThat(!existsSync(join(parent, '.git')), 'Use a location outside Git');
		parent = dirname(parent);
	}
	return target;
}
export function privateFile(path, dir = false) {
	const s = lstatSync(path);
	requireThat(
		(dir ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
			!(s.mode & 0o077) &&
			s.uid === process.getuid(),
		'Require owner-only directories and files, without links'
	);
	return path;
}
export const read = (path) => readFileSync(privateFile(path), 'utf8').trim();
export function load(path) {
	const dir = privateFile(outside(path), true);
	const inventory = validate(JSON.parse(read(join(dir, 'inventory.json'))));
	const control = privateFile(join(dir, 'control'), true);
	const secrets = new Set();
	function key(folder, name) {
		const v = read(join(folder, name));
		requireThat(/^[0-9a-f]{64}$/.test(v) && !secrets.has(v), 'Invalid or reused secret');
		secrets.add(v);
		return v;
	}
	const creds = Object.fromEntries(
		['tickets', 'operator', 'calls', 'plan_key'].map((n) => [n, key(control, n)])
	);
	const pool = inventory.nodes.map((n) => {
		const bundle = privateFile(join(dir, n.id), true);
		requireThat(
			read(join(bundle, 'node.env')) === env(n),
			'Node settings changed. Prepare a new bundle.'
		);
		const sub = privateFile(join(bundle, 'secrets'), true);
		key(sub, 'origin_key');
		key(sub, 'turn_secret');
		return {
			id: n.id,
			control: 'https://' + n.host,
			ingress: n.ingress,
			key: key(sub, 'edge_key'),
			probe: true,
			turn: true,
			sfu: true,
		};
	});
	return { dir, control, inventory, pool, creds };
}
export function put(path, value) {
	writeFileSync(path, value + '\n', { mode: 0o600, flag: 'wx' });
}
export const env = (n) =>
	Object.entries(settings(n))
		.map(([k, v]) => k + '=' + v)
		.join('\n');
export function prepare(input, output, previous) {
	const inventory = validate(JSON.parse(read(outside(input))));
	const prior = previous ? load(previous) : null;
	if (prior) {
		const last = prior.inventory;
		requireThat(
			last.controller === inventory.controller &&
				last.site === inventory.site &&
				last.name === inventory.name &&
				last.nodes.length <= inventory.nodes.length,
			'Cannot switch deployments or remove existing nodes'
		);
		for (const [i, old] of last.nodes.entries())
			requireThat(
				env(old) === env(inventory.nodes[i]),
				'Preserve the ID and installed settings of ' + old.id
			);
	}
	const target = outside(output);
	requireThat(!existsSync(target), 'Refusing to replace a bundle');
	const temp = mkdtempSync(join(dirname(target), '.veilroom-'));
	const fresh = (dir, name, relative) =>
		put(
			join(dir, name),
			prior &&
				(!relative.startsWith('n') || prior.pool.some((n) => relative.startsWith(n.id + '/')))
				? read(join(prior.dir, relative, name))
				: randomBytes(32).toString('hex')
		);
	try {
		const control = join(temp, 'control');
		mkdirSync(control, { mode: 0o700 });
		for (const name of ['tickets', 'operator', 'calls', 'plan_key'])
			fresh(control, name, 'control');
		put(join(temp, 'inventory.json'), JSON.stringify(inventory, null, 2));
		for (const n of inventory.nodes) {
			const bundle = join(temp, n.id);
			mkdirSync(bundle, { mode: 0o700 });
			mkdirSync(join(bundle, 'secrets'), { mode: 0o700 });
			put(join(bundle, 'node.env'), env(n));
			for (const name of ['edge_key', 'origin_key', 'turn_secret'])
				fresh(join(bundle, 'secrets'), name, n.id + '/secrets');
		}
		load(temp);
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { force: true, recursive: true });
		throw error;
	}
}
