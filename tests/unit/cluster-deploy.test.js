// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
	example,
	load,
	prepare,
	put,
	validate,
	settings,
} from '../../deploy/cluster/inventory.mjs';
import { controllerSettings, makePlan, review, requireIdle } from '../../deploy/cluster/plan.mjs';
import { publish } from '../../deploy/cluster/publish.mjs';
import { mac } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';

let dir;
const commit = 'd'.repeat(40);
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'veilroom-plan-'));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});
function inventory(count = 3) {
	const sample = example(count);
	for (const [i, node] of sample.nodes.entries()) node.ingress = '1.1.1.' + (i + 1);
	return sample;
}
function bundle(config, previous) {
	const file = join(dir, config.nodes.length + '.json'),
		out = join(dir, 'out-' + config.nodes.length);
	put(file, JSON.stringify(config));
	prepare(file, out, previous);
	return load(out);
}
function linkMap(pool) {
	return Object.fromEntries(
		pool.map(({ id }) => [
			id,
			Object.fromEntries(pool.filter((n) => n.id !== id).map((n) => [n.id, 65])),
		])
	);
}
function mockHealth(ctx) {
	const state = {
		turn: true,
		sfu: true,
		current: { measured: true },
		artifact: MEDIA_DIGEST,
		originArtifact: MEDIA_DIGEST,
		state: 'active',
		load: 0.15,
		turnLoad: 0.1,
		mbps: 0,
		capacity: 100,
		weight: 1,
		limitGB: 500,
		people: 0,
		rooms: 0,
		sessions: 0,
		turnLeases: 0,
		maxSessions: 32,
		bridge: { incoming: 0, outgoing: 0 },
	};
	const calls = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url, init) => {
			const node = ctx.pool.find((n) => n.control + '/v1/control' === url);
			const { nonce, payload } = JSON.parse(init.body);
			calls.push(payload.op);
			const raw = JSON.stringify({ ...state, ingress: node.ingress });
			return new Response(raw, {
				headers: { 'x-veil-response': mac(node.key, 'reply:' + nonce + ':' + raw) },
			});
		})
	);
	return { state, calls };
}
it('provisions independent private packages, preserving credentials when expanding from 1 to 3 to 10', () => {
	const single = bundle(inventory(1)),
		three = bundle(inventory(3), single.dir),
		ten = bundle(inventory(10), three.dir);
	expect(ten.creds).toEqual(single.creds);
	expect(ten.pool.slice(0, 3)).toEqual(three.pool);
	expect(ten.pool[0].key).toBe(single.pool[0].key);
	const files = readdirSync(join(ten.dir, 'n10', 'secrets'));
	expect(files.sort()).toEqual(['edge_key', 'origin_key', 'turn_secret']);
	for (const f of files)
		expect(statSync(join(ten.dir, 'n10', 'secrets', f)).mode & 0o777).toBe(0o600);
	expect(statSync(ten.dir).mode & 0o777).toBe(0o700);
	expect(() => prepare(join(dir, '10.json'), ten.dir)).toThrow(/replace/);
	expect(() => prepare(join(dir, '3.json'), join(dir, 'reduced'), ten.dir)).toThrow(/remove/);
	chmodSync(join(ten.control, 'tickets'), 0o644);
	expect(() => load(ten.dir)).toThrow(/owner-only/);
});
it('rejects duplicate and over-limit inventories and derives a capped starting budget from declared speed', () => {
	const x = inventory(10);
	x.nodes[0].uplinkMbps = 240;
	expect(settings(validate(x).nodes[0])).toMatchObject({ CAPACITY_MBPS: 180, TURN_BPS: 24000000 });
	x.nodes[1].ingress = x.nodes[2].ingress;
	expect(() => validate(x)).toThrow(/distinct/);
	expect(() => validate(example(1))).toThrow(/public/);
	expect(() => example(1001)).toThrow();
	const oversized = inventory(10);
	for (const n of oversized.nodes) n.host = n.id + '.' + ('d'.repeat(60) + '.').repeat(4) + 'net';
	const ctx = bundle(oversized);
	const longLinks = linkMap(ctx.pool);
	for (const links of Object.values(longLinks))
		for (const id of Object.keys(links)) links[id] = 2000;
	expect(() => controllerSettings(ctx, longLinks)).toThrow(/size/);
});
it('fails closed on incomplete links, bad signatures, active calls, or changed settings', async () => {
	const ctx = bundle(inventory()),
		{ state, calls } = mockHealth(ctx);
	await expect(makePlan(ctx, commit, undefined, async () => ({}))).rejects.toThrow(/Incomplete/);
	const { plan, id } = await makePlan(ctx, commit, undefined, linkMap);
	expect(calls.every((x) => x === 'health')).toBe(true);
	state.sessions = 1;
	await expect(publish(ctx, id, commit, true)).rejects.toThrow(/drain/);
	state.sessions = 0;
	state.capacity = 120;
	await expect(requireIdle(ctx, plan)).rejects.toThrow(/changed/);
	state.capacity = 100;
	vi.stubGlobal('fetch', async () => Response.json(state));
	await expect(requireIdle(ctx, plan)).rejects.toThrow(/signature/);
});
it('binds approval to the release, time, topology and secret inventory, without printing keys', async () => {
	const ctx = bundle(inventory(10));
	const { calls } = mockHealth(ctx);
	const { id } = await makePlan(ctx, commit, undefined, linkMap);
	const file = join(ctx.control, 'plan-' + id + '.json');
	const raw = readFileSync(file, 'utf8');
	expect(raw).not.toContain(ctx.creds.tickets);
	expect(raw).not.toContain(ctx.pool[0].key);
	expect(readdirSync(ctx.control).some((x) => x.startsWith('release-'))).toBe(false);
	expect(() => review(ctx, id, 'b'.repeat(40))).toThrow(/expired/);
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60000);
	expect(() => review(ctx, id, commit)).toThrow(/expired/);
	now.mockRestore();
	writeFileSync(file, raw.replace('"capacity": 100', '"capacity": 200'));
	expect(() => review(ctx, id, commit)).toThrow(/changed/);
	writeFileSync(file, raw);
	ctx.inventory.access = 'public';
	expect(() => review(ctx, id, commit)).toThrow(/changed/);
	ctx.inventory.access = 'restricted';
	await expect(publish(ctx, id, commit)).rejects.toThrow(/Target/);
	await publish(ctx, id, commit, true);
	const env = JSON.parse(readFileSync(join(ctx.control, 'release-' + id, 'worker.json')));
	expect(JSON.parse(env.MEDIA_NODES)[9].links.n1).toBe(65);
	expect(env.MEDIA_TICKET_KEY).toBe(ctx.creds.tickets);
	expect(env.MEDIA_PROVIDER).toBe('self-hosted');
	expect(env.CALL_HOST_ACCESS).toBe('restricted');
	expect(calls.every((x) => x === 'health')).toBe(true);
	await expect(publish(ctx, id, commit, true)).rejects.toThrow(/already/);
});
it('CLI refuses to touch a controller without explicit approval', () => {
	const ctx = bundle(inventory(1));
	const proc = spawnSync(process.execPath, ['deploy/cluster.mjs', 'apply', ctx.dir], {
		encoding: 'utf8',
	});
	expect(proc.status).toBe(1);
	expect(proc.stderr).toMatch(/No action/);
	expect(proc.stderr + proc.stdout).not.toContain(ctx.pool[0].key);
});

it('uses 48 on new installs and keeps legacy 32-seat bundles intact during expansion', () => {
	const one = bundle(inventory(1));
	const file = join(one.dir, 'n1', 'node.env');
	const original = readFileSync(file, 'utf8');
	expect(original).toContain('MAX_SESSIONS=48');
	writeFileSync(file, original.replace('MAX_SESSIONS=48', 'MAX_SESSIONS=32'));
	expect(() => load(one.dir)).toThrow();
	writeFileSync(join(one.dir, 'inventory.json'), JSON.stringify(inventory(1)));
	const next = inventory(2);
	next.nodes[1].sfuWorkers = 3;
	const expanded = bundle(next, one.dir);
	expect(readFileSync(join(expanded.dir, 'n1', 'node.env'), 'utf8')).toContain('MAX_SESSIONS=32');
	expect(readFileSync(join(expanded.dir, 'n2', 'node.env'), 'utf8')).toContain('SFU_WORKERS=3');
	next.nodes[1].sfuWorkers = 5;
	expect(() => validate(next)).toThrow();
});
