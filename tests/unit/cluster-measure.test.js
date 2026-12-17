// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createServer } from 'node:https';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureLinks } from '../../deploy/cluster/measure.mjs';
import { mac } from '../../shared/media-gateway.js';

vi.mock('node:child_process', async (original) => ({ ...(await original()), spawn: vi.fn() }));
afterEach(() => vi.resetAllMocks());

function pool(size) {
	return Array.from({ length: size }, (_, i) => ({
		id: 'n' + (i + 1),
		control: 'https://n' + (i + 1) + '.example.invalid',
		key: (i + 1).toString(16).repeat(64),
		ingress: '192.0.2.' + (i + 1),
		probe: true,
		sfu: true,
		turn: true,
	}));
}

it('needs no SSH for a single node and refuses unsafe input before remote execution', async () => {
	expect(await measureLinks(pool(1))).toEqual({ n1: {} });
	for (const n2 of ['-oProxyCommand=id', 'root@-bad', 'host;id', 'user\nname', 'a b', undefined]) {
		await expect(measureLinks(pool(2), { n1: 'first', n2 })).rejects.toThrow('SSH');
	}
	const nodes = pool(2);
	nodes[1].control = 'https://user:password@example.invalid';
	await expect(measureLinks(nodes, { n1: 'first', n2: 'second' })).rejects.toThrow('Invalid');
	await expect(measureLinks(pool(1001), {})).rejects.toThrow('Invalid');
	expect(spawn).not.toHaveBeenCalled();
});

it('probes flat and sparse pools over local HTTPS and removes invalid or asymmetric links', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'veilroom-probe-'));
	const tlsKey = join(dir, 'key.pem'),
		cert = join(dir, 'cert.pem');
	const nodes = pool(10);
	const hosts = Object.fromEntries(nodes.map(({ id }) => [id, 'tester@' + id]));
	const seen = new Set();
	const hits = Array(10).fill(0);
	let invalid = 0,
		systemCalls = 0;
	let server;
	try {
		execFileSync(
			'openssl',
			[
				'req',
				'-x509',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-keyout',
				tlsKey,
				'-out',
				cert,
				'-days',
				'1',
				'-subj',
				'/CN=*.example.invalid',
				'-addext',
				'subjectAltName=DNS:*.example.invalid',
			],
			{ stdio: 'ignore' }
		);
		server = createServer(
			{ key: readFileSync(tlsKey), cert: readFileSync(cert) },
			async (req, res) => {
				const i = nodes.findIndex((n) => new URL(n.control).host === req.headers.host);
				if (i < 0 || req.method !== 'POST' || req.url !== '/v1/control') {
					invalid++;
					return res.end();
				}
				const node = nodes[i];
				hits[i]++;
				let raw = '';
				for await (const chunk of req) raw += chunk;
				const { nonce, payload } = JSON.parse(raw);
				if (
					seen.has(nonce) ||
					mac(node.key, raw) !== req.headers['x-veil-mac'] ||
					payload.op !== 'health'
				)
					invalid++;
				seen.add(nonce);
				const body = JSON.stringify({
					ingress: i === 3 ? nodes[0].ingress : node.ingress,
					sfu: i !== 4,
					bridge: { failed: i === 5 },
				});
				const echo = i === 2 ? 'stale-nonce' : nonce;
				res.setHeader('x-veil-response', mac(node.key, 'reply:' + echo + ':' + body));
				if (i === 6) res.writeHead(302, { Location: '/do-not-follow' });
				res.end(body);
			}
		);
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const port = server.address().port;
		for (const n of nodes) n.control += ':' + port;
		// Only DNS and the physical test destination are substituted. The real
		// helper still performs TCP, TLS, POST, response parsing and authentication.
		const localPython = `
import sys, socket, ssl
def guard(event, args):
    if event == 'socket.connect' and args[1] != ('127.0.0.1', ${port}):
        raise PermissionError()
sys.addaudithook(guard)
def resolve(host, port, *args):
    ip = '127.0.0.1' if host.startswith('n8.') else '1.1.1.1'
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (ip, port))]
socket.getaddrinfo = resolve
connect = socket.socket.connect
socket.socket.connect = lambda s, addr: connect(s, ('127.0.0.1', addr[1]))
create_context = ssl.create_default_context
ssl.create_default_context = lambda: create_context(cafile=${JSON.stringify(cert)})
`;
		const { spawn: local } = await vi.importActual('node:child_process');
		vi.mocked(spawn).mockImplementation((file, args) => {
			systemCalls++;
			expect(file).toBe('ssh');
			expect(args).toContain('-oStrictHostKeyChecking=yes');
			expect(args).toContain('-oBatchMode=yes');
			expect(args.at(-2)).toMatch(/^tester@n\d+$/);
			const program = readFileSync('deploy/cluster/probe.py', 'utf8');
			expect(args.at(-1)).toBe("python3 -I -B -c '" + program.replaceAll("'", "'\\''") + "'");
			const child = local('python3', ['-I', '-B', '-c', localPython + program], {
				stdio: ['pipe', 'pipe', 'ignore'],
			});
			const end = child.stdin.end.bind(child.stdin);
			child.stdin.end = (data) => {
				expect(nodes.every((n) => !data.includes(n.key))).toBe(true);
				const requests = JSON.parse(data);
				const source = args.at(-2).split('@')[1];
				expect(requests).toHaveLength(nodes.length === 10 ? 27 : 18);
				expect(requests.some((t) => new URL(t.url).hostname.startsWith(source + '.'))).toBe(false);
				return end(data);
			};
			return child;
		});
		nodes[8].control = 'https://other.invalid:' + port;
		const links = await measureLinks(nodes, hosts);
		expect(systemCalls).toBe(10);
		expect(invalid).toBe(0);
		expect(hits).toEqual([27, 27, 27, 27, 27, 27, 27, 0, 0, 27]);
		expect(seen.size).toBe(216);
		const healthy = ['n1', 'n2', 'n10'];
		for (const { id } of nodes) {
			const expected = healthy.includes(id) ? healthy.filter((n) => n !== id) : [];
			expect(Object.keys(links[id])).toEqual(expected);
			for (const ms of Object.values(links[id])) {
				expect(Number.isInteger(ms) && ms > 0 && ms <= 2000).toBe(true);
			}
		}
		// Repeat the same signed HTTPS exchange after crossing the flat-pool
		// limit. The private address and invalid certificate remain excluded.
		for (const node of pool(12).slice(10)) {
			nodes.push({ ...node, control: node.control + ':' + port });
			hosts[node.id] = 'tester@' + node.id;
		}
		nodes.forEach((node, i) => {
			node.region = i < 6 ? 'west' : 'east';
		});
		hits.splice(0, hits.length, ...Array(12).fill(0));
		const sparse = await measureLinks(nodes, hosts);
		expect(systemCalls).toBe(22);
		expect(invalid).toBe(0);
		expect(hits).toEqual([18, 18, 18, 18, 18, 18, 18, 0, 0, 18, 18, 18]);
		expect(seen.size).toBe(216 + 180);
		expect(sparse.n1.n2).toBeGreaterThan(0);
		expect(sparse.n11.n12).toBeGreaterThan(0);
		for (const id of ['n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9']) expect(sparse[id]).toEqual({});
	} finally {
		server?.close();
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);

it('uses the median, counts each nonce once and needs two valid samples per direction', async () => {
	const nodes = pool(2);
	let fail = false;
	vi.mocked(spawn).mockImplementation((file, args) => {
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
		});
		child.stdin.on('data', (data) => {
			const sends = JSON.parse(data.toString());
			const index = args.at(-2) === 'first' ? 1 : 0;
			const node = nodes.at(index);
			const raw = JSON.stringify({ ingress: node.ingress, sfu: true, bridge: { failed: false } });
			for (const [i, ms] of (index ? [10, 800, 15] : [11, 16, 3001]).entries()) {
				const nonce = JSON.parse(sends[i].body).nonce;
				const valid = mac(node.key, 'reply:' + nonce + ':' + raw);
				const signature = fail && !index && i === 1 ? 'invalid' : valid;
				child.stdout.write(JSON.stringify([i, ms, signature, raw]) + '\n');
				child.stdout.write(JSON.stringify([i, 1, signature, raw]) + '\n');
			}
			child.stdout.end();
			child.emit('close', 0);
		});
		return child;
	});
	const hosts = { n1: 'first', n2: 'second' };
	expect(await measureLinks(nodes, hosts)).toEqual({ n1: { n2: 15 }, n2: { n1: 14 } });
	fail = true;
	expect(await measureLinks(nodes, hosts)).toEqual({ n1: {}, n2: {} });
});

it('sends only bounded signed jobs on sparse edges and drops both directions of a failed source', async () => {
	const nodes = pool(120).map((n, i) => ({
		...n,
		region: 'r' + (i % 10),
		control: n.control + ':41443',
		key: (i + 1).toString(16).padStart(64, '0'),
	}));
	const hosts = Object.fromEntries(nodes.map((n) => [n.id, n.id]));
	const byUri = new Map(nodes.map((n) => [n.control + '/v1/control', n]));
	const seen = new Set();
	let active = 0,
		peak = 0,
		attempts = 0;
	vi.mocked(spawn).mockImplementation((file, args) => {
		active++;
		peak = Math.max(peak, active);
		const source = args.at(-2);
		const child = Object.assign(new EventEmitter(), {
			stdin: new PassThrough(),
			stdout: new PassThrough(),
		});
		child.stdin.on('data', (data) => {
			const jobs = JSON.parse(data);
			expect(jobs.length).toBeLessThanOrEqual(18);
			attempts += jobs.length;
			for (const [i, { url, body, signature }] of jobs.entries()) {
				const target = byUri.get(url);
				expect(target.id).not.toBe(source);
				const { nonce, payload } = JSON.parse(body);
				expect(payload).toEqual({ op: 'health' });
				expect(signature).toBe(mac(target.key, body));
				expect(seen.has(nonce)).toBe(false);
				seen.add(nonce);
				if (source === 'n7') continue;
				const res = JSON.stringify({
					ingress: target.ingress,
					sfu: true,
					bridge: { failed: false },
				});
				const digest = mac(target.key, 'reply:' + nonce + ':' + res);
				child.stdout.write(JSON.stringify([i, 40, digest, res]) + '\n');
			}
			setImmediate(() => {
				active--;
				child.stdout.end();
				child.emit('close', 0);
			});
		});
		return child;
	});
	const links = await measureLinks(nodes, hosts);
	expect(peak).toBeLessThanOrEqual(8);
	expect(peak).toBeGreaterThan(1);
	expect(attempts).toBe(120 * 6 * 3);
	expect(links.n7).toEqual({});
	expect(Object.values(links).every((peers) => !peers.n7)).toBe(true);
	expect(Object.values(links).reduce((sum, row) => sum + Object.keys(row).length, 0)).toBe(
		120 * 6 - 12
	);
});
