// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
	load,
	importLegacy,
	example,
	prepare,
	put,
	settings,
	validate,
} from '../../deploy/cluster/inventory.mjs';
import { makePlan, requireIdle, review } from '../../deploy/cluster/plan.mjs';
import { publish, destination } from '../../deploy/cluster/publish.mjs';
import { providers } from '../../worker/providers.js';
import { neighbors } from '../../deploy/cluster/tuning.mjs';
const secret = () => randomBytes(32).toString('hex');
const revision = 'a'.repeat(40);
let dir;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'vr-legacy-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function fixture() {
	const real = [443, 8443, 443].map((port, i) => ({
		id: 'n' + (i + 1),
		ingress: '1.1.1.' + (i + 1),
		control: 'https://edge' + i + '.example.org' + (port === 443 ? '' : ':' + port),
		key: secret(),
		probe: true,
		turn: true,
		sfu: true,
	}));
	const data = {
		name: 'example',
		site: 'https://chat.example.org',
		controller: 'worker',
		mesh: true,
		hosts: { n1: 'a', n2: 'b', n3: 'c' },
		regions: { n1: 'ap', n2: 'na', n3: 'eu' },
		MEDIA_NODES: JSON.stringify(real),
		MEDIA_TICKET_KEY: secret(),
		MEDIA_PROVIDER: 'hybrid',
		CALL_USAGE_CODE: secret(),
		TURN_KEY_API_TOKEN: secret(),
	};
	return { data, real };
}
const checked = async (ctx) =>
	ctx.pool.map((n, k) => ({
		id: n.id,
		capacity: k ? 180 : 150,
		maxSessions: 32,
		weight: 1,
		limitGB: [0, 25000, 18000][k % 3],
		sessions: 0,
		mbps: 0,
		load: 0.12,
		busy: false,
	}));
const links = async (pool) =>
	Object.fromEntries(
		Object.entries(neighbors(pool)).map(([id, n]) => [
			id,
			Object.fromEntries(n.map((k) => [k, 70])),
		])
	);
it('imports custom endpoints and keys without manufacturing node packages or exposing the operator', async () => {
	const { data, real } = fixture(),
		src = join(dir, 'input'),
		out = join(dir, 'bundle');
	put(src, JSON.stringify(data));
	const command = () =>
		spawnSync(process.execPath, ['deploy/cluster.mjs', 'import', src, out], { encoding: 'utf8' });
	const proc = command();
	expect(proc.status).toBe(0);
	expect(proc.stdout + proc.stderr).not.toMatch(/[a-f0-9]{64}/);
	expect(command().status).not.toBe(0);
	expect(readdirSync(out).sort()).toEqual(['control', 'inventory.json']);
	const ctx = load(out);
	expect(ctx.provider).toBe('hybrid');
	expect(ctx.pool.map((n) => n.control)).toEqual(real.map((n) => n.control));
	expect(ctx.pool.map((n) => n.key)).toEqual(real.map((n) => n.key));
	expect(ctx.creds.tickets).toBe(data.MEDIA_TICKET_KEY);
	expect(destination(ctx)).toBeNull();
	const { id, plan } = await makePlan(ctx, revision, checked, links);
	expect(plan).toMatchObject({ access: 'preserve', provider: 'hybrid', imported: true });
	expect(plan.changes).toHaveLength(6);
	expect(plan.health.map((h) => h.capacity)).toEqual([150, 180, 180]);
	await expect(publish(ctx, id, revision)).rejects.toThrow(/export-only/);
	const { env } = review(ctx, id, revision);
	expect(Object.keys(env)).toEqual(['MEDIA_NODES']);
	expect(JSON.parse(env.MEDIA_NODES)[1].control).toContain(':8443');
	expect(providers({ ...data, ...env }).mode).toBe('hybrid');
	for (const file of readdirSync(ctx.control)) {
		const raw = readFileSync(join(ctx.control, file), 'utf8');
		expect(raw).not.toContain(data.CALL_USAGE_CODE);
		expect(raw).not.toContain(data.TURN_KEY_API_TOKEN);
	}
	expect(existsSync(join(ctx.control, 'release-' + id))).toBe(false);
});
it('keeps old 443 packages byte-compatible when expanding to high ports', () => {
	const prev = example(1),
		file = join(dir, 'old.json'),
		a = join(dir, 'old'),
		b = join(dir, 'expanded');
	prev.nodes[0].ingress = '1.1.1.1';
	prev.nodes[0].https = 'caddy';
	delete prev.nodes[0].controlPort;
	delete prev.nodes[0].region;
	put(file, JSON.stringify(prev));
	prepare(file, a);
	const env = join(a, 'n1', 'node.env');
	writeFileSync(env, readFileSync(env, 'utf8').replace('CONTROL_PORT=41443\n', ''));
	const before = load(a);
	expect(before.pool[0].control).toBe('https://n1.example.org');
	const newer = example(2);
	newer.nodes[0] = prev.nodes[0];
	newer.nodes[1].ingress = '1.1.1.2';
	const updated = join(dir, 'expanded.json');
	put(updated, JSON.stringify(newer));
	prepare(updated, b, a);
	const next = load(b);
	expect(next.pool[0]).toEqual(before.pool[0]);
	expect(next.pool[1].control).toBe('https://n2.example.org:41443');
	expect(settings(newer.nodes[1]).HTTPS_MODE).toBe('external');
	for (const port of [0, 80, 3478, 8090, 8091, 51000, 51127, 52000, 52127, 65536]) {
		newer.nodes[1].controlPort = port;
		expect(() => validate(newer)).toThrow(/port/);
	}
});
it('reviews sparse route changes, blocks disconnected graphs, and rechecks policy rather than incidental load', async () => {
	const config = example(18);
	for (const [i, node] of config.nodes.entries()) {
		node.ingress = '1.1.1.' + (i + 1);
		node.region = i % 2 ? 'east' : 'west';
	}
	config.areas = { 'colo:SIN': 'east' };
	const file = join(dir, 'in'),
		out = join(dir, 'out');
	put(file, JSON.stringify(config));
	prepare(file, out);
	const ctx = load(out);
	await expect(makePlan(ctx, revision, checked, async () => ({}))).rejects.toThrow(/Incomplete/);
	const { plan, id } = await makePlan(ctx, revision, checked, links);
	expect(plan.tuning.regions).toHaveLength(2);
	expect(plan.tuning.expectedPairs).toBeLessThanOrEqual(54);
	const cfg = providers(review(ctx, id, revision).env);
	expect(cfg.nodes).toHaveLength(18);
	expect(cfg.preferred.size).toBe(2);
	const health = await checked(ctx);
	health[0].load = 0.3;
	await requireIdle(ctx, plan, async () => health);
	health[0].weight++;
	await expect(requireIdle(ctx, plan, async () => health)).rejects.toThrow(/policy/);
});

it('refuses an unpaired legacy route before writing a bundle', () => {
	const { real, data } = fixture(),
		src = join(dir, 'in.json'),
		out = join(dir, 'out');
	real[0].links = { n2: 120 };
	put(src, JSON.stringify({ ...data, MEDIA_NODES: real }));
	expect(() => importLegacy(src, out)).toThrow(/reciprocal/);
	expect(existsSync(out)).toBe(false);
});
