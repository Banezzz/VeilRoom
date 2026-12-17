// @vitest-environment node
import { afterEach, it, expect, vi } from 'vitest';
import { handleCallRequest } from '../../worker/calls.js';
import { mac } from '../../shared/media-gateway.js';

const directory = vi.hoisted(() => ({ nodes: [], mode: 'self-hosted' }));
vi.mock('../../worker/providers.js', async (original) => ({
	...(await original()),
	providers: () => directory,
}));
const access = 'o'.repeat(48);
const env = { CALL_USAGE_CODE: access };
afterEach(() => vi.unstubAllGlobals());

function mount(size) {
	directory.nodes = Array.from({ length: size }, (_, i) => ({
		id: 'n' + (i + 1),
		key: (i + 1).toString(16).padStart(64, '0'),
		control: 'https://edge-' + (i + 1) + '.invalid',
		ingress: '10.0.' + Math.floor(i / 250) + '.' + ((i % 250) + 1),
		turn: true,
		sfu: true,
		region: i % 2 ? 'west-1' : 'secret.invalid',
	}));
	const traffic = [];
	vi.stubGlobal('fetch', async (url, options) => {
		const entry = directory.nodes.find((n) => url === n.control + '/v1/control');
		const { payload, nonce } = JSON.parse(options.body);
		expect(options.headers['x-veil-mac']).toBe(mac(entry.key, options.body));
		traffic.push([entry.id, payload.op]);
		const raw = JSON.stringify({
			ingress: entry.ingress,
			state: 'active',
			turn: true,
			sfu: true,
			load: 0,
			mbps: 1,
			maxSessions: 32,
			capacity: 100,
			weight: 1,
			uptime: 100,
			jitter: 0,
			loss: 0,
			limitGB: 0,
			usedGB: 1,
			sessions: 0,
			rooms: 0,
			region: 'arbitrary-message',
			control: entry.control,
			key: entry.key,
			current: { measured: true },
		});
		return new Response(raw, {
			headers: { 'x-veil-response': mac(entry.key, 'reply:' + nonce + ':' + raw) },
		});
	});
	return traffic;
}
function request(path, body, code = access) {
	const url = new URL('https://site.invalid/stats/api/' + path);
	return handleCallRequest(
		new Request(url, {
			method: 'POST',
			headers: {
				origin: url.origin,
				authorization: 'Bearer ' + code,
				'content-type': 'application/json',
			},
			body: body ? JSON.stringify(body) : undefined,
		}),
		env,
		url
	);
}

it('bounds a thousand-node read, handles an edit on the last page, and exposes only valid region labels', async () => {
	const calls = mount(1000);
	const snapshot = await (await request('usage', { page: 100 })).json();
	expect(snapshot.nodePage).toEqual({ number: 100, total: 1000, size: 10 });
	expect(snapshot.nodes.map((n) => n.id)).toEqual(directory.nodes.slice(990).map((n) => n.id));
	expect(snapshot.nodes[9].region).toBe('west-1');
	expect(snapshot.nodes.every((n) => n.ok)).toBe(true);
	expect(JSON.stringify(snapshot)).not.toMatch(/invalid|10\.0\.|arbitrary-message|control|"key"/);
	expect(calls).toHaveLength(10);
	calls.length = 0;
	const changed = await (
		await request('nodes', {
			id: 'n997',
			state: 'active',
			weight: 1,
			capacity: 100,
			limitGB: 0,
			maxSessions: 32,
		})
	).json();
	expect(changed.nodePage.number).toBe(100);
	expect(calls.filter(([, op]) => op === 'policy')).toEqual([['n997', 'policy']]);
	expect(calls.filter(([, op]) => op === 'health')).toHaveLength(10);
});
it('keeps a legacy small response and returns the last available page after pool shrink', async () => {
	const calls = mount(10);
	expect((await (await request('usage')).json()).nodePage).toBeUndefined();
	expect(calls).toHaveLength(10);
	const large = mount(13);
	const refreshed = await (await request('nodes', { page: 100 })).json();
	expect(refreshed.nodePage).toEqual({ number: 2, total: 13, size: 10 });
	expect(large).toEqual([
		['n11', 'health'],
		['n12', 'health'],
		['n13', 'health'],
	]);
});
it('rejects unauthorized, malformed and extra-field navigation before any node access', async () => {
	const calls = mount(12);
	expect((await request('usage', { page: 1 }, 'wrong')).status).toBe(401);
	expect((await request('nodes', { page: 1 }, 'wrong')).status).toBe(401);
	for (const page of [-1, 1.2, 101, null, '2'])
		expect((await request('usage', { page })).status).toBe(400);
	expect((await request('nodes', { page: 1, state: 'off' })).status).toBe(400);
	expect(calls).toEqual([]);
});
