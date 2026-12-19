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
import { validRegions } from '../../worker/directory.js';
import { DEFAULT_CONTROL_PORT, MAX_GLOBAL_NODES, REGION } from '../../shared/media-pool.js';

export const root = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
export function requireThat(ok, message) {
	if (!ok) throw Object.assign(new Error(message), { code: 'VR_CLUSTER' });
}
const ID = /^n[1-9][0-9]{0,3}$/;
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
	requireThat(bounded(count, 1, MAX_GLOBAL_NODES), 'Expected 1–1000 nodes');
	return {
		controller: 'worker',
		name: 'veilroom',
		site: 'https://room.example.org',
		access: 'restricted',
		mesh: count > 1,
		nodes: Array.from({ length: count }, (_, k) => ({
			id: 'n' + (k + 1),
			host: 'n' + (k + 1) + '.example.org',
			ingress: '192.0.2.' + ((k % 240) + 10),
			region: 'global',
			controlPort: DEFAULT_CONTROL_PORT,
			ssh: 'node-' + (k + 1),
			https: 'external',
			limitGB: 500,
		})),
	};
}
export function validate(value) {
	fields(value, [
		'controller',
		'name',
		'site',
		'access',
		'mesh',
		'nodes',
		'areas',
		'defaultRegion',
	]);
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
		Array.isArray(nodes) && bounded(nodes.length, 1, MAX_GLOBAL_NODES),
		'Expected 1–1000 nodes'
	);
	const ids = new Set();
	const hosts = new Set([site.slice(8)]),
		ips = new Set(),
		aliases = new Set();
	for (const n of nodes) {
		fields(n, [
			'id',
			'region',
			'controlPort',
			'host',
			'ingress',
			'ssh',
			'https',
			'limitGB',
			'uplinkMbps',
			'capacityMbps',
			'maxSessions',
			'sfuWorkers',
			'turnBps',
			'turnMaxBps',
		]);
		requireThat(
			typeof n.id === 'string' && ID.test(n.id) && !ids.has(n.id),
			'Use unique stable node IDs n1 through n9999'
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
		ids.add(n.id);
		const port = n.controlPort ?? DEFAULT_CONTROL_PORT;
		requireThat(
			n.controlPort !== null &&
				(port === 443 ||
					(bounded(port, 1024, 65535) &&
						![3478, 8090, 8091].includes(port) &&
						!bounded(port, 51000, 51127) &&
						!bounded(port, 52000, 52127))),
			'Invalid control port'
		);
		requireThat(
			n.region === undefined || (typeof n.region === 'string' && REGION.test(n.region)),
			'Invalid region'
		);
		hosts.add(n.host);
		ips.add(n.ingress);
		requireThat(
			['external', 'caddy'].includes(n.https) && bounded(n.limitGB, 0, 1e6),
			'Invalid HTTPS mode or monthly limit'
		);
		for (const [k, hi] of Object.entries({
			maxSessions: 64,
			sfuWorkers: 4,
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
	const regions = new Set(nodes.map((n) => n.region || 'global'));
	requireThat(
		validRegions(regions, value.defaultRegion ?? (nodes[0].region || 'global'), value.areas ?? {}),
		'Invalid region map'
	);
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
		CONTROL_PORT: n.controlPort ?? DEFAULT_CONTROL_PORT,
		ENTRY_ADDRESS: n.ingress,
		ORIGIN_PRIVATE_ADDR: 'local-sfu',
		HTTPS_MODE: n.https,
		TURN_BPS: pool,
		TURN_MAX_BPS:
			n.turnMaxBps ?? Math.min(pool, Math.max(300000, Math.min(600000, Math.floor(pool / 96)))),
		CAPACITY_MBPS: capacity,
		MAX_SESSIONS: n.maxSessions ?? 48,
		...(n.sfuWorkers ? { SFU_WORKERS: n.sfuWorkers } : {}),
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
	if (existsSync(join(control, 'import.json'))) return readImport(inventory, dir, control);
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
		const body = read(join(bundle, 'node.env'));
		// Prior releases omitted an explicit inventory limit but wrote 32
		// to node.env. The full body still has to match the packaged settings.
		if (n.maxSessions === undefined && body.split('\n').includes('MAX_SESSIONS=32'))
			n.maxSessions = 32;
		if (n.controlPort === undefined && !body.includes('CONTROL_PORT=')) {
			n.controlPort = 443;
			requireThat(
				body === env(n).replace('CONTROL_PORT=443\n', ''),
				'Legacy node settings changed'
			);
		} else requireThat(body === env(n), 'Node settings changed. Prepare a new bundle.');
		const sub = privateFile(join(bundle, 'secrets'), true);
		key(sub, 'origin_key');
		key(sub, 'turn_secret');
		return {
			id: n.id,
			control: endpoint(n),
			region: n.region || 'global',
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
		requireThat(
			!prior.legacy,
			'Imported bundles cannot be re-provisioned. Append nodes to a new import.'
		);
		const last = prior.inventory;
		requireThat(
			last.controller === inventory.controller &&
				last.site === inventory.site &&
				last.name === inventory.name &&
				last.nodes.length <= inventory.nodes.length,
			'Cannot switch deployments or remove existing nodes'
		);
		for (const [i, old] of last.nodes.entries()) {
			if (inventory.nodes[i].maxSessions === undefined && old.maxSessions !== undefined)
				inventory.nodes[i].maxSessions = old.maxSessions;
			if (inventory.nodes[i].controlPort === undefined)
				inventory.nodes[i].controlPort = old.controlPort;
			requireThat(
				env(old) === env(inventory.nodes[i]),
				'Preserve the ID and installed settings of ' + old.id
			);
		}
	}
	// Persist the new default explicitly so future upgrades can distinguish
	// a legacy omission from a changed node settings file.
	for (const node of inventory.nodes) node.maxSessions ??= 48;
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

function endpoint(n) {
	const port = n.controlPort ?? DEFAULT_CONTROL_PORT;
	return 'https://' + n.host + (port === 443 ? '' : ':' + port);
}

// Bring the controller's existing identity into a management-only bundle.
// No origin, TURN, DNS or host login secrets are needed to import an edge.
function normalizeImport(data) {
	const { MEDIA_TICKET_KEY: tickets, MEDIA_PROVIDER: provider, MEDIA_NODES: encoded } = data;
	requireThat(
		['self-hosted', 'hybrid'].includes(provider) && /^[a-f0-9]{64}$/.test(tickets),
		'Need original provider and ticket key'
	);
	const nodes = typeof encoded === 'string' ? JSON.parse(encoded) : encoded;
	requireThat(
		Array.isArray(nodes) && bounded(nodes.length, 1, MAX_GLOBAL_NODES),
		'Invalid legacy inventory'
	);
	const keys = new Set([tickets]);
	const pool = nodes.map((n) => {
		fields(n, ['id', 'control', 'ingress', 'key', 'sfu', 'turn', 'probe', 'links', 'region']);
		const url = new URL(n.control);
		requireThat(
			url.protocol === 'https:' &&
				url.origin === n.control &&
				typeof n.key === 'string' &&
				/^[a-f0-9]{64}$/.test(n.key) &&
				!keys.has(n.key),
			'Invalid legacy control or key'
		);
		keys.add(n.key);
		requireThat(
			typeof n.sfu === 'boolean' &&
				typeof n.turn === 'boolean' &&
				(n.sfu || n.turn) &&
				[undefined, true, false].includes(n.probe),
			'Invalid legacy services'
		);
		return { ...n, probe: n.probe === true };
	});
	const byId = new Map(pool.map((n) => [n.id, n]));
	for (const n of pool) {
		if (n.links === undefined) continue;
		requireThat(
			n.links && typeof n.links === 'object' && !Array.isArray(n.links),
			'Invalid legacy links'
		);
		for (const [dest, cost] of Object.entries(n.links)) {
			requireThat(
				dest !== n.id && bounded(cost, 1, 2000) && bounded(byId.get(dest)?.links?.[n.id], 1, 2000),
				'Expected reciprocal legacy links'
			);
		}
	}
	return { tickets, provider, pool };
}
function readImport(inventory, dir, control) {
	const { tickets, provider, pool } = normalizeImport(
		JSON.parse(read(join(control, 'import.json')))
	);
	const plan_key = read(join(control, 'plan_key'));
	requireThat(
		/^[a-f0-9]{64}$/.test(plan_key) && inventory.nodes.length === pool.length,
		'Incomplete import'
	);
	const nodes = pool.map((n, i) => {
		const meta = inventory.nodes[i];
		requireThat(
			meta.id === n.id && meta.ingress === n.ingress && endpoint(meta) === n.control,
			'Legacy identity or endpoint changed'
		);
		return { ...n, region: meta.region || 'global' };
	});
	return {
		inventory,
		dir,
		control,
		creds: { tickets, plan_key },
		pool: nodes,
		legacy: true,
		provider,
	};
}
export function importLegacy(source, output) {
	const input = JSON.parse(read(outside(source)));
	const { tickets, provider, pool } = normalizeImport(input);
	const {
		name,
		site,
		controller = 'worker',
		mesh = false,
		hosts = {},
		regions = {},
		areas = {},
		defaultRegion,
	} = input;
	const inventory = validate({
		name,
		site,
		controller,
		mesh,
		areas,
		defaultRegion,
		access: 'restricted',
		nodes: pool.map((n) => {
			const u = new URL(n.control);
			return {
				id: n.id,
				host: u.hostname,
				ingress: n.ingress,
				ssh: hosts[n.id],
				region: regions[n.id] || n.region || 'global',
				controlPort: Number(u.port || 443),
				https: 'external',
				limitGB: 0,
			};
		}),
	});
	const target = outside(output);
	requireThat(!existsSync(target), 'Refusing to overwrite an existing directory');
	const temp = mkdtempSync(join(dirname(target), '.veilroom-import-'));
	try {
		const control = join(temp, 'control');
		mkdirSync(control, { mode: 0o700 });
		put(join(temp, 'inventory.json'), JSON.stringify(inventory, null, 2));
		put(join(control, 'plan_key'), randomBytes(32).toString('hex'));
		put(
			join(control, 'import.json'),
			JSON.stringify({ MEDIA_TICKET_KEY: tickets, MEDIA_PROVIDER: provider, MEDIA_NODES: pool })
		);
		load(temp);
		renameSync(temp, target);
	} catch (error) {
		rmSync(temp, { recursive: true, force: true });
		throw error;
	}
}
