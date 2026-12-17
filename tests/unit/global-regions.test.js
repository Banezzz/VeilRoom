// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
	directoryBindings,
	regionFor,
	candidates,
	roomCandidates,
} from '../../worker/directory.js';
import { providers, chooseRoute } from '../../worker/providers.js';
import { neighbors } from '../../deploy/cluster/tuning.mjs';
import { mac } from '../../shared/media-gateway.js';
import worker from '../../worker/index.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';

const secret = () => randomBytes(32).toString('hex');
function fixture(count = 1000, file = false) {
	const nodes = Array.from({ length: count }, (_, i) => ({
		id: 'n' + (i + 1),
		control: 'https://edge' + (i + 1) + '.example.org:41443',
		ingress: '192.0.' + Math.floor(i / 240) + '.' + ((i % 240) + 1),
		key: secret(),
		region: ['ap', 'eu', 'na'][i % 3],
		probe: true,
		sfu: true,
		turn: true,
	}));
	const graph = neighbors(nodes);
	for (const node of nodes) node.links = Object.fromEntries(graph[node.id].map((k) => [k, 123]));
	const key = secret(),
		bindings = directoryBindings(nodes, key, {
			file,
			defaultRegion: 'eu',
			areas: { 'colo:SIN': 'ap', 'country:US': 'na', 'continent:AS': 'ap' },
		});
	const env = {
		MEDIA_TICKET_KEY: key,
		MEDIA_PROVIDER: 'self-hosted',
		CALL_HOST_ACCESS: 'public',
		CALL_USAGE_CODE: secret(),
		...bindings,
	};
	return { env, nodes, bindings };
}
const get = (env, path) => worker.fetch(new Request('https://room.example.org' + path), env);
const health = {
	state: 'active',
	turn: true,
	sfu: true,
	rooms: 0,
	sessions: 0,
	maxSessions: 32,
	weight: 1,
	uptime: 60,
	capacity: 150,
	mbps: 1,
	load: 0.1,
	turnLoad: 0.1,
	usedGB: 3,
	limitGB: 500,
	jitter: 0,
	loss: 0,
	artifact: MEDIA_DIGEST,
	originArtifact: MEDIA_DIGEST,
};
function endpoints(nodes, disable) {
	const log = [];
	const urls = new Map(nodes.map((n) => [n.control + '/v1/control', n]));
	vi.stubGlobal('fetch', async (url, options) => {
		const node = urls.get(url);
		log.push(node.id);
		if (disable?.(node)) throw Error('offline');
		const { nonce } = JSON.parse(options.body);
		const bytes = JSON.stringify({ ...health, ingress: node.ingress });
		return new Response(bytes, {
			headers: { 'x-veil-response': mac(node.key, 'reply:' + nonce + ':' + bytes) },
		});
	});
	return log;
}
afterEach(() => vi.unstubAllGlobals());
it('round trips 1000 nodes in private shards and refuses missing, swapped and stale data', async () => {
	const { env, bindings, nodes } = fixture();
	expect(Object.keys(bindings).length).toBeLessThanOrEqual(41);
	expect(Object.values(bindings).every((s) => Buffer.byteLength(s) < 5120)).toBe(true);
	expect(providers(env).nodes).toEqual(nodes);
	const first = env.MEDIA_POOL_01;
	env.MEDIA_POOL_01 = env.MEDIA_POOL_02;
	expect(providers(env).nodes).toEqual([]);
	env.MEDIA_POOL_01 = first;
	expect(providers(env).nodes).toHaveLength(1000);
	expect(providers({ ...env, MEDIA_TICKET_KEY: secret() }).nodes).toEqual([]);
	delete env.MEDIA_POOL_01;
	expect(providers(env).nodes).toEqual([]);
});
it('reads a standalone file transport with the same signed routing contract', () => {
	const { env, nodes } = fixture(1000, true);
	expect(providers(env).nodes).toEqual(nodes);
});
it('keeps regional probes, backup admission, release checks and pinned rooms bounded', async () => {
	const { env, nodes } = fixture();
	const pool = providers(env);
	expect(regionFor(pool, { colo: 'SIN', country: 'US' })).toBe('ap');
	expect(regionFor(pool, { country: 'US' })).toBe('na');
	expect(regionFor(pool, {})).toBe('eu');
	const probe = candidates(pool, { region: 'na', meeting: 'abcdef12', limit: 4 });
	expect(probe).toHaveLength(4);
	expect(probe.filter((n) => n.region === 'na')).toHaveLength(3);
	const client = await (await get(env, '/api/calls')).json();
	expect(client.probes).toBe(4);
	expect(JSON.stringify(client)).not.toMatch(/example|192\.0|region|[a-f0-9]{64}/);
	const room = {
		meta: { mediaRoute: 'n1000', meetingId: 'abcd' },
		members: new Map([['x', { lease: { route: 'n916' } }]]),
	};
	const checked = roomCandidates(pool, room);
	expect(checked.map((n) => n.id)).toEqual(expect.arrayContaining(['n1000', 'n916']));
	expect(checked.length).toBeLessThanOrEqual(10);
	let fail = false;
	const log = endpoints(nodes, (n) => fail && n.region === 'na');
	const choose = () => chooseRoute(env, 'sfu', false, 'abcdef12', undefined, 1, null, 'na');
	expect(pool.byId.get(await choose()).region).toBe('na');
	expect(log.length).toBeLessThanOrEqual(8);
	fail = true;
	log.length = 0;
	expect(pool.byId.get(await choose()).region).not.toBe('na');
	expect(log.length).toBeLessThanOrEqual(8);
	fail = false;
	log.length = 0;
	expect(await (await get(env, '/api/calls/release')).json()).toMatchObject({
		configured: 1000,
		total: 10,
		matching: 10,
	});
	expect(log.length).toBe(10);
});
