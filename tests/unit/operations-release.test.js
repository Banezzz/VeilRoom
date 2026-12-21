// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { runningDigest } from '../../media/release.mjs';
import { nodeRequest } from '../../worker/providers.js';
import { mac } from '../../shared/media-gateway.js';
import { handleCallRequest } from '../../worker/calls.js';
import { forecast, incidents } from '../../client/usage/forecast.js';
import { maintenanceTarget } from '../../worker/topology.js';
import { encoding } from '../../client/js/call-network.js';
import { diagnosis, selectSpeaker } from '../../client/js/call-insights.js';

afterEach(() => vi.unstubAllGlobals());
const gateway = {
	id: 'n1',
	ingress: '192.0.2.17',
	key: 'a'.repeat(64),
	control: 'https://one.example.org',
	turn: true,
	sfu: true,
};
const report = {
	state: 'active',
	turn: true,
	sfu: true,
	rooms: 0,
	sessions: 0,
	maxSessions: 32,
	weight: 1,
	uptime: 10,
	capacity: 100,
	mbps: 2,
	load: 0,
	usedGB: 3,
	limitGB: 10,
	jitter: 0,
	loss: 0,
	ingress: gateway.ingress,
};
it('only counts fresh authenticated startup reports with matching runtime files on both sides', async () => {
	expect(MEDIA_DIGEST).toBe(runningDigest);
	let old;
	for (const mode of ['ok', 'replayed', 'changed', 'unsigned']) {
		const env = {
			MEDIA_PROVIDER: 'self-hosted',
			MEDIA_NODES: JSON.stringify([gateway]),
			MEDIA_TICKET_KEY: 'b'.repeat(64),
		};
		vi.stubGlobal('fetch', async (url, opts) => {
			const data = JSON.stringify({
				...report,
				artifact: MEDIA_DIGEST,
				originArtifact: mode === 'changed' ? 'd'.repeat(64) : MEDIA_DIGEST,
			});
			const nonce = JSON.parse(opts.body).nonce;
			const signature = mac(gateway.key, 'reply:' + nonce + ':' + data);
			const r = new Response(data, {
				headers: {
					'x-veil-response': mode === 'unsigned' ? '' : mode === 'replayed' ? old : signature,
				},
			});
			old = signature;
			return r;
		});
		const url = new URL('https://room.example.org/api/calls/release');
		const res = await handleCallRequest(new Request(url), env, url);
		const proof = await res.json();
		expect(proof).toMatchObject({
			digest: MEDIA_DIGEST,
			total: 1,
			matching: mode === 'ok' ? 1 : 0,
		});
		expect(JSON.stringify(proof)).not.toContain(gateway.ingress);
		expect(JSON.stringify(proof)).not.toContain(gateway.control);
	}
});
it('offers evacuation only if a healthy replacement has room for the entire roster', () => {
	const room = {
		meta: { mode: 'sfu', mediaRoute: 'n1' },
		members: new Map(
			Array.from({ length: 6 }, (_, k) => [
				k,
				{ lease: { warm: true, until: Date.now() + 300000 } },
			])
		),
	};
	const current = { ...report, id: 'n1', maintenance: true, state: 'drain', ok: true };
	const spare = { ...report, id: 'n2', ok: true };
	expect(maintenanceTarget(room, [current, { ...spare, maxSessions: 11 }])).toBeUndefined();
	expect(maintenanceTarget(room, [current, spare])).toBe('n2');
	room.members.get(0).lease.warm = false;
	expect(maintenanceTarget(room, [current, spare])).toBeUndefined();
});
it('predicts from observed intervals and flags missing counters, saturation and spikes', () => {
	const now = Date.UTC(2026, 1, 15, 12),
		day = Math.floor(now / 86400000);
	const n = {
		...report,
		id: 'n1',
		ok: true,
		verified: true,
		current: { measured: true },
		history: {
			days: { [day - 1]: { intervals: 17000, tx: 2e9 }, [day]: { intervals: 8400, tx: 4e9 } },
			hours: { [day * 24]: { tx: 1e8, intervals: 720 } },
		},
	};
	expect(forecast(n, now).estimate).toBeGreaterThan(10);
	expect(forecast(n, now).spike).toBe(true);
	expect(incidents([n], (_a, b) => b, now).join(' ')).toContain('Traffic spike');
	expect(
		incidents([{ ...n, mbps: 99, current: { measured: false } }], (_a, b) => b, now).length
	).toBeGreaterThanOrEqual(4);
	expect(forecast(report, now).estimate).toBeNull();
});
it('retains pins and suppresses brief speaker bursts while preserving low layers', () => {
	const people = [
		{ video: true, id: 'a' },
		{ video: true, id: 'b', speaking: true, speakingSince: 200 },
	];
	expect(selectSpeaker(people, 'a', null, 420)).toBe('a');
	expect(selectSpeaker(people, 'a', null, 1300)).toBe('b');
	expect(selectSpeaker(people, 'b', 'a', 1300)).toBe('a');
	expect(selectSpeaker(people, 'a', null, 1300, 2000)).toBe('a');
	expect(selectSpeaker(people, 'a', 'b', 1300, 2000)).toBe('b');
	expect(selectSpeaker(people.slice(1), 'a', null, 1300, 2000)).toBe('b');
	expect(selectSpeaker(people, 'a', null, 2000, 2000)).toBe('b');
	people[0].lastVoice = 1200;
	expect(selectSpeaker(people, 'a', null, 2000)).toBe('a');
	expect(selectSpeaker(people, 'a', 'b', 2000)).toBe('b');
	expect(selectSpeaker(people, 'a', null, 2800)).toBe('b');
	expect(encoding('preview').maxBitrate).toBeLessThan(encoding('camera').maxBitrate);
	expect(diagnosis({ uplinkLoss: 7 }, false)).toContain('Uplink');
});

it('tells the remote subscriber it controls ICE without exposing internal address information', async () => {
	const sdp =
		'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-lite\r\na=candidate:2 1 udp 22 10.0.0.2 51003 typ host\r\n';
	vi.stubGlobal('fetch', async () => Response.json({ sessionDescription: { type: 'offer', sdp } }));
	const { sessionDescription } = await nodeRequest(gateway, {}, 'tracks/new', 'sid', {});
	expect(sessionDescription.sdp).toContain('a=ice-lite\r\nm=audio');
	expect(sessionDescription.sdp.match(/a=ice-lite/g)).toHaveLength(1);
	expect(sessionDescription.sdp).not.toContain('10.0.0.2');
});

it('does not flag an intentionally disabled service and still flags the enabled one if unhealthy', async () => {
	const { inspectNode } = await import('../../worker/providers.js');
	const probeAlerts = (n) =>
		incidents([n], (_zh, en) => en).filter((msg) => msg.includes('Media probe failed'));
	for (const kind of ['turn', 'sfu']) {
		const configured = { ...gateway, turn: kind === 'turn', sfu: kind === 'sfu' };
		vi.stubGlobal('fetch', async () => Response.json(report));
		const available = await inspectNode(configured);
		expect(available[kind]).toBe(true);
		expect(probeAlerts(available)).toHaveLength(0);
		vi.stubGlobal('fetch', async () => Response.json({ ...report, [kind]: false }));
		const failed = await inspectNode(configured);
		expect(probeAlerts(failed)).toHaveLength(1);
	}
	expect(probeAlerts({ ...report, ok: true, turn: false })).toHaveLength(1);
});
