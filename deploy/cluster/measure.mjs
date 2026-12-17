// Run a fixed program on each operator-selected SSH host. Only short-lived,
// single-use health requests travel over stdin, never a gateway signing key.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { MAX_GLOBAL_NODES, MAX_MEDIA_NODES } from '../../shared/media-pool.js';
import { neighbors } from './tuning.mjs';
import { mac, signedRequest } from '../../shared/media-gateway.js';

const probe = readFileSync(new URL('./probe.py', import.meta.url), 'utf8');
const command = "python3 -I -B -c '" + probe.replaceAll("'", "'\\''") + "'";
const hostPattern = /^(?:[a-zA-Z_][a-zA-Z0-9_.-]{0,63}@)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/;
const idPattern = /^n[1-9]\d{0,3}$/;

function validTarget(node) {
	try {
		const url = new URL(node.control);
		return (
			idPattern.test(node.id) &&
			isIPv4(node.ingress) &&
			/^[a-f0-9]{64}$/.test(node.key) &&
			url.protocol === 'https:' &&
			url.origin === node.control &&
			/^[a-z0-9.-]+$/.test(url.hostname) &&
			(!url.port || Number(url.port) > 0)
		);
	} catch {
		return false;
	}
}

function run(host, jobs) {
	return new Promise((resolve) => {
		const child = spawn(
			'ssh',
			[
				'-T',
				'-S',
				'none',
				'-oBatchMode=yes',
				'-oStrictHostKeyChecking=yes',
				'-oUpdateHostKeys=no',
				'-oConnectTimeout=6',
				'-oConnectionAttempts=1',
				'-oClearAllForwardings=yes',
				'-oForwardAgent=no',
				'-oForwardX11=no',
				'-oPermitLocalCommand=no',
				'--',
				host,
				command,
			],
			{ stdio: ['pipe', 'pipe', 'ignore'] }
		);
		let buffer = '';
		const timeout = setTimeout(() => child.kill('SIGKILL'), 26000);
		child.on('error', () => {
			clearTimeout(timeout);
			resolve('');
		});
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk) => {
			buffer += chunk;
			if (buffer.length > 1024 * 1024) {
				child.stdout.destroy();
				child.kill('SIGKILL');
			}
		});
		child.on('close', () => {
			clearTimeout(timeout);
			resolve(buffer.length > 1024 * 1024 ? '' : buffer);
		});
		child.stdin.on('error', () => {});
		child.stdin.end(JSON.stringify(jobs.map((job) => job.request)));
	});
}

async function measureFrom(host, targets) {
	// Sign only when this source gets a worker slot. A nonce expires in 30s.
	// Interleave destinations to avoid three simultaneous probes of one link.
	const jobs = [];
	for (let i = 0; i < 3; i++) {
		for (const node of targets) jobs.push({ node, request: signedRequest(node, { op: 'health' }) });
	}
	const replies = await run(host, jobs);
	const samples = new Map(targets.map((n) => [n.id, []]));
	const seen = new Set();
	for (const row of replies.split('\n')) {
		if (!row) continue;
		try {
			const [index, ms, signature, raw] = JSON.parse(row);
			if (!Number.isInteger(index) || index < 0 || index >= jobs.length || seen.has(index))
				continue;
			// Consume the attempt even when the source reports an invalid RTT.
			seen.add(index);
			if (!Number.isFinite(ms) || ms <= 0 || ms > 2000 || typeof raw !== 'string') continue;
			const { node, request } = jobs.at(index);
			const { nonce } = JSON.parse(request.body);
			if (signature !== mac(node.key, 'reply:' + nonce + ':' + raw)) continue;
			const reply = JSON.parse(raw);
			if (
				reply.ingress !== node.ingress ||
				reply.sfu !== true ||
				!reply.bridge ||
				reply.bridge.failed
			)
				continue;
			samples.get(node.id).push(ms);
		} catch {
			// Ignore malformed output, SSH banners and incomplete samples.
		}
	}
	const links = {};
	for (const [id, values] of samples) {
		if (values.length < 2) continue;
		values.sort((a, b) => a - b);
		const median = values.length === 2 ? (values[0] + values[1]) / 2 : values[1];
		links[id] = Math.ceil(median);
	}
	return links;
}

export async function measureLinks(pool, hosts) {
	if (
		!Array.isArray(pool) ||
		pool.length < 1 ||
		pool.length > MAX_GLOBAL_NODES ||
		!pool.every(validTarget) ||
		['id', 'control', 'ingress', 'key'].some(
			(k) => new Set(pool.map((n) => n[k])).size !== pool.length
		)
	)
		throw Error('Invalid measurement targets');
	const links = Object.fromEntries(pool.map((n) => [n.id, {}]));
	if (pool.length === 1) return links;
	for (const { id } of pool) {
		if (typeof hosts?.[id] !== 'string' || !hostPattern.test(hosts[id]))
			throw Error('Expected an SSH alias or user@host for ' + id);
	}
	const graph = neighbors(pool);
	const nodes = new Map(pool.map((node) => [node.id, node]));
	let cursor = 0;
	async function scan() {
		while (cursor < pool.length) {
			const source = pool[cursor++];
			links[source.id] = await measureFrom(
				hosts[source.id],
				graph[source.id].map((id) => nodes.get(id))
			);
		}
	}
	// Each helper opens at most three sockets. Never launch an SSH session
	// per node simultaneously or sign jobs while they wait in the queue.
	const concurrency = pool.length > MAX_MEDIA_NODES ? 8 : 2;
	await Promise.all(Array.from({ length: concurrency }, scan));
	for (const [source, targets] of Object.entries(links)) {
		for (const target of Object.keys(targets)) {
			if (!links[target][source]) delete targets[target];
		}
	}
	return links;
}
