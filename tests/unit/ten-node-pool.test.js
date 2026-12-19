// @vitest-environment node
import { serialize } from 'node:v8';
import { afterEach, expect, it, vi } from 'vitest';
import { measurePaths } from '../../client/js/path-probes.js';
import { mac } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import worker from '../../worker/index.js';
import { chooseRoute, providers } from '../../worker/providers.js';
import { topology, recoveryTarget } from '../../worker/topology.js';
import { managedFixture } from '../helpers/meeting.js';

const nodes = Array.from({ length: 10 }, (_, i) => ({
	id: 'n' + (i + 1),
	ingress: '192.0.2.' + (i + 1),
	control: 'https://gw' + (i + 1) + '.example.com',
	key: i.toString(16).repeat(64),
	turn: true,
	sfu: true,
	probe: true,
	links: Object.fromEntries(
		Array.from({ length: 10 }, (_, j) => ['n' + (j + 1), 15]).filter((_, j) => i !== j)
	),
}));
const env = () => ({
	MEDIA_PROVIDER: 'self-hosted',
	MEDIA_NODES: JSON.stringify(nodes),
	MEDIA_TICKET_KEY: 'c'.repeat(64),
	CALL_USAGE_CODE: 'a'.repeat(48),
	CALL_HOST_ACCESS: 'public',
	SFU_APP_SECRET: 'x'.repeat(32),
});
const health = {
	state: 'active',
	turn: true,
	sfu: true,
	rooms: 0,
	sessions: 0,
	maxSessions: 32,
	weight: 1,
	uptime: 10,
	capacity: 100,
	mbps: 0,
	load: 0.1,
	usedGB: 0,
	limitGB: 0,
	jitter: 0,
	loss: 0,
	artifact: MEDIA_DIGEST,
	originArtifact: MEDIA_DIGEST,
};
const send = (config, path, body, token) =>
	worker.fetch(
		new Request('https://room.example.com' + path, {
			method: token ? 'POST' : 'GET',
			headers: {
				Origin: 'https://room.example.com',
				Authorization: 'Bearer ' + token,
				'Content-Type': 'application/json',
			},
			body: body ? JSON.stringify(body) : undefined,
		}),
		config
	);
afterEach(() => {
	vi.unstubAllGlobals();
});
it('keeps pool discovery private, rejects an eleventh node and limits development HTTP to the lab', async () => {
	const config = env();
	expect(await (await send(config, '/api/calls')).json()).toMatchObject({
		probes: 10,
		sfu: true,
		relay: true,
	});
	expect(JSON.stringify(await (await send(config, '/api/calls')).json())).not.toContain(
		'example.com'
	);
	const excessive = nodes.concat({
		...nodes[0],
		id: 'n11',
		key: 'b'.repeat(64),
		control: 'https://gw11.example.com',
		ingress: '192.0.2.11',
	});
	expect(providers({ ...config, MEDIA_NODES: JSON.stringify(excessive) }).nodes).toHaveLength(0);
	const local = {
		...config,
		MEDIA_NODES: JSON.stringify(
			nodes.map((n, i) => ({ ...n, control: 'http://media-edge-' + (i + 1) + ':8090' }))
		),
	};
	expect(providers(local).nodes).toHaveLength(0);
	expect(providers({ ...local, PUBLIC_ORIGIN: 'http://localhost' }).nodes).toHaveLength(10);
});

it('bounds in-flight health calls, redacts admin snapshots, and finds the last healthy gateway', async () => {
	const config = env();
	let active = 0,
		peak = 0;
	vi.stubGlobal('fetch', async (url, init) => {
		const n = nodes.find((n) => url === n.control + '/v1/control');
		peak = Math.max(peak, ++active);
		await new Promise((r) => setTimeout(r, n.id === 'n1' ? 15 : 1));
		active--;
		if (n.id === 'n3') throw Error('offline');
		const body = JSON.stringify({
			...health,
			ingress: n.ingress,
			state: n.id === 'n10' ? 'active' : 'drain',
			debug: n.key,
			current: { address: n.ingress },
			history: { hours: {} },
		});
		const { nonce } = JSON.parse(init.body);
		return new Response(body, {
			headers: { 'x-veil-response': mac(n.key, 'reply:' + nonce + ':' + body) },
		});
	});
	expect(await chooseRoute(config, 'sfu', true)).toBe('n10');
	expect(await (await send(config, '/api/calls/release')).json()).toMatchObject({
		total: 10,
		matching: 9,
	});
	const data = await (await send(config, '/stats/api/usage', null, config.CALL_USAGE_CODE)).json();
	expect(data.nodes.map((n) => n.id)).toEqual(nodes.map((n) => n.id));
	expect(data.nodes[2]).toEqual({ id: 'n3', ok: false });
	expect(data.nodes[9].verified).toBe(true);
	expect(JSON.stringify(data)).not.toMatch(/example\.com|192\.0\.2\.|9{64}/);
	expect(peak).toBeLessThanOrEqual(5);
});

it('runs the browser probe through signed room endpoints with maximum-sized offers in stable slots', async () => {
	const config = env(),
		{ tickets, room } = managedFixture(config);
	const sdp =
		'a=ice-ufrag:' +
		'a'.repeat(128) +
		'\r\na=ice-pwd:' +
		'b'.repeat(128) +
		'\r\na=fingerprint:sha-256 ' +
		Array(32).fill('ab').join(':') +
		'\r\na=candidate:private';
	let submitted,
		slot = 0,
		closed = 0,
		active = 0,
		peak = 0;
	const matched = [];
	const attachments = [];
	const client = room.clients['0000000000000001'];
	client.c2sKey = crypto.getRandomValues(new Uint8Array(32));
	client.s2cKey = crypto.getRandomValues(new Uint8Array(32));
	client.connection.serializeAttachment = (value) => attachments.push(serialize(value).byteLength);
	vi.stubGlobal(
		'RTCPeerConnection',
		class {
			id = slot++;
			createDataChannel() {
				return (this.dc = {
					readyState: 'open',
					send: (data) => queueMicrotask(() => this.dc.onmessage({ data })),
				});
			}
			async createOffer() {
				return { sdp };
			}
			async setLocalDescription() {}
			async setRemoteDescription(answer) {
				matched.push([this.id, answer.sdp.split(' ')[4]]);
				this.dc.onopen();
			}
			close() {
				closed++;
			}
		}
	);
	vi.stubGlobal('fetch', async (url, init) => {
		if (url.startsWith('/api/')) {
			if (url.endsWith('/probe')) submitted = init.body;
			return send(config, url, JSON.parse(init.body), init.headers.Authorization.slice(7));
		}
		const n = nodes.find((n) => url === n.control + '/v1/control');
		peak = Math.max(peak, ++active);
		await new Promise((r) => setTimeout(r, n.id === 'n1' ? 10 : 1));
		active--;
		if (n.id === 'n2') return new Response(null, { status: 503 });
		return Response.json({
			type: 'answer',
			sdp: 'v=0\r\na=candidate:1 1 udp 1 10.0.0.2 51001 typ host\r\n',
		});
	});
	const signal = new AbortController().signal;
	await measurePaths(11, tickets.sfu[0], signal);
	expect(slot).toBe(0);
	await measurePaths(10, tickets.sfu[0], signal);
	expect(closed).toBe(10);
	expect(peak).toBeLessThanOrEqual(5);
	expect(Buffer.byteLength(submitted)).toBeLessThanOrEqual(4096);
	expect(submitted).not.toContain('candidate');
	expect(matched).toEqual(nodes.map((n, i) => [i, n.ingress]).filter((_, i) => i !== 1));
	const first = [...room.meetings.rooms.get('room-sfu').members.values()][0];
	expect(first.lease.scores).toHaveProperty('n10');
	expect(first.lease.scores).not.toHaveProperty('n2');
	expect(attachments.length).toBeGreaterThanOrEqual(3);
	expect(Math.max(...attachments)).toBeLessThan(2048);
});

it('allows reciprocal measured routes through n10 while retaining the 16-seat SFU ceiling', () => {
	const reports = nodes.map((n) => ({ ...health, id: n.id, ok: true, ms: 1, bridgeReady: true }));
	const members = new Map(
		Array.from({ length: 16 }, (_, i) => [
			'user' + i,
			{
				lease: {
					sampledAt: Date.now(),
					paths: Object.fromEntries(nodes.map((n, j) => [n.id, i % 10 === j ? 1 : 350])),
				},
			},
		])
	);
	const room = { members, meta: { mode: 'sfu', mediaRoute: 'n1' } };
	const plan = topology(nodes, reports, room);
	expect(plan.reason).toBe('cascade');
	expect(new Set(plan.routes.values())).toEqual(new Set(nodes.map((n) => n.id)));
	expect(
		recoveryTarget(
			room,
			reports.map((n) => ({ ...n, sessions: n.id === 'n10' ? 0 : 1 }))
		)
	).toBe('n10');
});

it('still reaches a working late gateway when the first five never answer', async () => {
	let expired = 0;
	vi.stubGlobal('fetch', async (url, { signal }) => {
		const n = nodes.find((n) => url === n.control + '/v1/control');
		if (nodes.indexOf(n) < 5)
			return new Promise((_, reject) => {
				signal.addEventListener(
					'abort',
					() => {
						expired++;
						reject(signal.reason);
					},
					{ once: true }
				);
			});
		return Response.json({
			...health,
			ingress: n.ingress,
			state: n.id === 'n10' ? 'active' : 'drain',
		});
	});
	expect(await chooseRoute(env(), 'relay', true)).toBe('n10');
	expect(expired).toBe(5);
});

it('restores both isolated standby generations within the socket attachment budget', () => {
	const config = env();
	const { room } = managedFixture(config);
	const channel = 'room-sfu',
		r = room.meetings.rooms.get(channel);
	r.meta.mediaRoute = 'n1';
	for (const { lease } of r.members.values()) {
		Object.assign(lease, {
			warm: true,
			standby: true,
			dual: true,
			sampledAt: Date.now(),
			paths: Object.fromEntries(nodes.map((n, i) => [n.id, 155 + i * 19])),
			scores: Object.fromEntries(nodes.map((n, i) => [n.id, 31 + i * 4])),
		});
	}
	expect(
		room.meetings.migrate(channel, r.meta.meetingId, 'n1', 'n2', 'standby', undefined, 'n3')
	).toBe(true);
	const id = '0000000000000001',
		client = room.clients[id];
	const member = r.members.get(id);
	for (const lease of [member.lease, member.next, member.alternate]) {
		for (let i = 0; i < 2; i++)
			lease.sessions.push(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex'));
	}
	let saved;
	client.sendSeq = 9;
	client.lastRecvSeq = 12;
	client.c2sKey = crypto.getRandomValues(new Uint8Array(32));
	client.s2cKey = crypto.getRandomValues(new Uint8Array(32));
	client.connection.serializeAttachment = (value) => {
		saved = value;
	};
	room._persistAttachment(id);
	expect(saved).toBeDefined();
	expect(serialize(saved).byteLength).toBeLessThan(2048);
	const restored = managedFixture(env()).room;
	restored.meetings.rooms.delete(channel);
	delete restored.clients[id];
	restored.state.getWebSockets = () => [
		{ deserializeAttachment: () => structuredClone(saved), readyState: 1 },
	];
	restored.restoreHibernatedSockets();
	const m = restored.meetings.rooms.get(channel).members.get(id);
	expect(m.next.sessions).toEqual(member.next.sessions);
	expect(m.alternate.sessions).toEqual(member.alternate.sessions);
});
