// Optional Chrome/werift loopback test. Install media dependencies with
// npm ci --prefix media and use the same Playwright setup as local-effects-browser.js.
// All endpoints have independent keys and ports but share the loopback address.
// No camera, microphone, public ICE server or production credential is used.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { serve } from '../../media/control.mjs';
import { echoProbe } from '../../media/probe.mjs';
import { candidates, regionFor } from '../../worker/directory.js';
import { providers, inspectPool } from '../../worker/providers.js';
import { startProbes, saveMeasurements } from '../../worker/probes.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
const pw = createRequire(resolve('.wrangler/proof/package.json'))(
	process.env.PLAYWRIGHT_MODULE || 'playwright-core'
);
const root = process.cwd();
const servers = [];
// With --global, construct the real directory and route it first, then open
// independent loopback endpoints only for the selected browser candidates.
const globalTest = process.argv.includes('--global');
let chosen;
if (globalTest) {
	const { example } = await import('../../deploy/cluster/inventory.mjs');
	const { neighbors, recommend } = await import('../../deploy/cluster/tuning.mjs');
	const { controllerSettings } = await import('../../deploy/cluster/plan.mjs');
	const inventory = example(1000);
	inventory.areas = { 'colo:SIN': 'r3' };
	const pool = inventory.nodes.map((n, i) => ({
		id: n.id,
		ingress: '192.0.' + Math.floor(i / 240) + '.' + ((i % 240) + 1),
		control: 'https://' + n.host + ':41443',
		region: 'r' + (i % 20),
		key: randomBytes(32).toString('hex'),
		probe: true,
		sfu: true,
		turn: true,
	}));
	const links = Object.fromEntries(
		Object.entries(neighbors(pool)).map(([id, others]) => [
			id,
			Object.fromEntries(others.map((other) => [other, 85])),
		])
	);
	const health = pool.map((n) => ({
		id: n.id,
		load: 0.12,
		mbps: 0,
		capacity: 150,
		sessions: 0,
		maxSessions: 32,
	}));
	const config = controllerSettings(
		{ inventory, pool, creds: { tickets: randomBytes(32).toString('hex') } },
		links,
		recommend(pool, health, links)
	);
	const directory = providers(config);
	chosen = candidates(directory, {
		region: regionFor(directory, { colo: 'SIN' }),
		meeting: '0123456789abcdef',
	});
	assert.equal(directory.nodes.length, 1000);
	assert.equal(chosen.length, 4);
	assert.equal(chosen.filter((n) => n.region === 'r3').length, 3);
	console.log(
		'Registered',
		directory.nodes.length,
		'selected',
		chosen.map((n) => n.id),
		'private shards',
		Object.keys(config).filter((k) => k.startsWith('MEDIA_POOL_')).length
	);
}
const count = chosen?.length ?? 10;
let b;
try {
	const nodes = [],
		lease = {};
	let active = 0,
		peak = 0,
		offers = 0;
	for (let n = 1; n <= count; n++) {
		const key = chosen?.[n - 1].key ?? randomBytes(32).toString('hex'),
			ingress = '127.0.0.1';
		const edge = serve({
			host: '127.0.0.1',
			key,
			port: 0,
			processRequest: async (payload) => {
				active++;
				peak = Math.max(peak, active);
				try {
					if (payload.op === 'probe') {
						offers++;
						return await echoProbe(ingress, ingress, payload.hello);
					}
					assert.equal(payload.op, 'health');
					await new Promise((r) => setTimeout(r, 35));
					return {
						ingress,
						turn: true,
						sfu: true,
						load: 0.33,
						mbps: 0,
						capacity: 150,
						usedGB: 0,
						limitGB: 500,
						rooms: 0,
						sessions: 0,
						maxSessions: 32,
						weight: 1,
						uptime: 30,
						loss: 0,
						jitter: 0,
						artifact: MEDIA_DIGEST,
						originArtifact: MEDIA_DIGEST,
						state: 'active',
					};
				} finally {
					active--;
				}
			},
		});
		servers.push(edge);
		await once(edge, 'listening');
		nodes.push({
			id: chosen?.[n - 1].id ?? 'n' + n,
			key,
			control: 'http://127.0.0.1:' + edge.address().port,
			ingress,
			turn: true,
			sfu: true,
			probe: true,
		});
	}
	const health = await inspectPool(nodes);
	console.log('signed health', health.filter((n) => n.ok && n.verified).length, 'peak', peak);
	assert.equal(health.length, count);
	assert(peak <= 5 && health.every((n) => n.verified));
	peak = 0;
	const server = createServer(async (req, res) => {
		if (req.url === '/') {
			res.end('<!DOCTYPE html><body>test</body>');
			return;
		}
		if (
			req.method === 'GET' &&
			['/client/js/path-probes.js', '/shared/media-pool.js'].includes(req.url)
		) {
			res.writeHead(200, { 'Content-Type': 'text/javascript' });
			res.end(readFileSync(root + req.url));
			return;
		}
		if (
			req.method !== 'POST' ||
			!['/api/calls/probe', '/api/calls/probe/report'].includes(req.url) ||
			req.headers.origin !== 'http://127.0.0.1:' + server.address().port
		) {
			res.writeHead(404);
			res.end();
			return;
		}
		let body = '';
		for await (const c of req) body += c;
		if (body.length > 4096) {
			res.writeHead(413);
			res.end();
			return;
		}
		const { values } = JSON.parse(body);
		if (req.url.endsWith('report')) {
			res.end(JSON.stringify({ ok: saveMeasurements(lease, values) }));
			return;
		}
		const answers = await startProbes(
			nodes,
			{ expires: Date.now() + 180000 },
			lease,
			values,
			() => {}
		);
		console.log(
			'SDP offers',
			offers,
			'answers',
			answers.filter(Boolean).length,
			'peak',
			peak,
			'body',
			body.length
		);
		res.end(JSON.stringify({ answers }));
	});
	servers.push(server);
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	b = await pw.chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN });
	const p = await b.newPage();
	await p.goto('http://127.0.0.1:' + server.address().port);
	const start = Date.now();
	await p.evaluate(async (size) => {
		const m = await import('/client/js/path-probes.js');
		await m.measurePaths(size, 'dummy', new AbortController().signal);
	}, count);
	console.log(
		'Chrome',
		b.version(),
		'elapsed',
		Date.now() - start,
		'measurements',
		Object.keys(lease.scores || {}).length
	);
	assert.equal(Object.keys(lease.scores || {}).length, count);
	assert(peak <= 5);
} finally {
	await b?.close();
	for (const s of servers) {
		s.closeAllConnections();
		s.close();
	}
}
