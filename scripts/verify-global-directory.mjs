// Synthetic public-shaped addresses are never contacted. Only local discovery
// runs in workerd. Use verify-cluster-proxy and ten-node-browser for transport.
import { unstable_dev } from 'wrangler';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { controllerSettings } from '../deploy/cluster/plan.mjs';
import { neighbors, recommend } from '../deploy/cluster/tuning.mjs';
import { providers } from '../worker/providers.js';
import { MAX_GLOBAL_NODES } from '../shared/media-pool.js';
import { candidates } from '../worker/directory.js';

const secret = () => randomBytes(32).toString('hex');
const pool = Array.from({ length: MAX_GLOBAL_NODES }, (_, i) => ({
	id: 'n' + (i + 1),
	ingress: '192.0.' + Math.floor(i / 240) + '.' + ((i % 240) + 1),
	control: 'https://gw' + i + '.example.invalid:41443',
	probe: true,
	turn: true,
	sfu: true,
	key: secret(),
	region: 'r' + (i % 20),
}));
const graph = neighbors(pool);
const links = Object.fromEntries(
	pool.map((n) => [n.id, Object.fromEntries(graph[n.id].map((k) => [k, 75]))])
);
const health = pool.map((n) => ({
	id: n.id,
	capacity: 150,
	sessions: 0,
	maxSessions: 32,
	mbps: 1,
	load: 0.1,
}));
const tuning = recommend(pool, health, links);
const ctx = {
	pool,
	inventory: {
		controller: 'worker',
		mesh: true,
		defaultRegion: 'r0',
		access: 'public',
		areas: { 'colo:SIN': 'r4' },
	},
	creds: { operator: secret(), tickets: secret(), calls: secret() },
};
const vars = controllerSettings(ctx, links, tuning);
const shards = Object.keys(vars).filter((k) => k.startsWith('MEDIA_POOL_'));
const max = Math.max(...Object.values(vars).map((s) => Buffer.byteLength(s)));
assert(max <= 5120);
const directory = providers(vars);
assert.equal(directory.nodes.length, pool.length);
for (const region of directory.regions.keys()) {
	const list = candidates(directory, { region, meeting: 'abc0000f', limit: 4 });
	assert.equal(list.length, 4);
	assert(list.some((n) => n.region === region) && list.some((n) => n.region !== region));
}
// A regional recommendation must not turn one gateway into the probe target
// for every meeting. Exercise the same signed snapshot with many room IDs.
const counts = new Map(directory.regions.get('r4').map((n) => [n.id, 0]));
for (let i = 0; i < 1000; i++) {
	const meeting = (Math.imul(i, 0x9e3779b1) >>> 0).toString(16).padStart(8, '0');
	const list = candidates(directory, { region: 'r4', meeting, limit: 4 });
	assert.equal(list.length, 4);
	for (const n of list) if (counts.has(n.id)) counts.set(n.id, counts.get(n.id) + 1);
}
const minLocal = Math.min(...counts.values());
const maxLocal = Math.max(...counts.values());
console.log('Regional browser probes per local endpoint in 1000 meetings', minLocal, maxLocal);
assert(minLocal > 0 && maxLocal <= 120, 'Regional probe hotspot');
const temp = mkdtempSync(join(tmpdir(), 'veilroom-directory-'));
let worker;
try {
	if (process.argv.includes('--dry-run')) {
		const file = join(temp, 'worker.json');
		writeFileSync(file, JSON.stringify(vars), { mode: 0o600 });
		const result = spawnSync(
			'node_modules/.bin/wrangler',
			[
				'deploy',
				'--dry-run',
				'--name',
				'veilroom-offline-lab',
				'--keep-vars',
				'--secrets-file',
				file,
			],
			{
				encoding: 'utf8',
				env: { ...process.env, WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false' },
			}
		);
		assert.equal(result.status, 0, 'Wrangler could not bundle synthetic directory secrets');
		assert(
			!Object.values(vars).some(
				(v) => v.length >= 64 && (result.stdout + result.stderr).includes(v)
			)
		);
		console.log('PASS Wrangler dry-run with private shards');
	}
	worker = await unstable_dev('worker/index.js', {
		config: 'wrangler.toml',
		ip: '127.0.0.1',
		port: 0,
		vars,
		local: true,
		logLevel: 'error',
		persistTo: temp,
		experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
	});
	for (let i = 0; i < 3; i++) {
		const res = await fetch('http://127.0.0.1:' + worker.port + '/api/calls');
		assert.equal(res.status, 200);
		const data = await res.json();
		assert.equal(data.probes, 4);
		assert(data.sfu && data.relay);
		assert(!JSON.stringify(data).includes('example.invalid'));
	}
	console.log(
		JSON.stringify({
			runtime: 'local workerd',
			nodes: pool.length,
			regions: directory.regions.size,
			shards: shards.length,
			largestValueBytes: max,
			reciprocalLinks: tuning.measuredPairs,
			perBrowser: 4,
		})
	);
} finally {
	await worker?.stop();
	rmSync(temp, { recursive: true, force: true });
}
