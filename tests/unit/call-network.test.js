import { afterEach, expect, it, vi } from 'vitest';
import { networkMonitor, trafficMeter } from '../../client/js/call-network.js';

const snapshot = (...items) => new Map(items.map((item) => [item.id, item]));
const packet = (mid, bytesReceived, extra = {}) => ({
	id: 'stream-' + mid,
	mid,
	type: 'inbound-rtp',
	bytesReceived,
	timestamp: 1000,
	packetsReceived: 100,
	packetsLost: 0,
	...extra,
});
const track = (id, role, mid) => ({
	id,
	role,
	transceiver: { mid, receiver: { track: { id: mid } } },
});

afterEach(() => vi.useRealTimers());

it('allocates receiving bytes by participant and role across SSRC resets and resubscriptions', () => {
	const meter = trafficMeter();
	const incoming = [
		track('Bob', 'mic', '0'),
		track('Bob', 'camera', '1'),
		track('Bob', 'screen', '2'),
		track('Bob', 'system', '3'),
		track('Eve', 'mic', '4'),
	];
	const first = meter.sample(
		snapshot(
			packet('0', 200),
			packet('1', 800),
			packet('2', 6000),
			packet('3', 200),
			packet('4', 500)
		),
		incoming
	);
	expect(first.results.get('Bob').bytes).toEqual({ audio: 200, camera: 800, screen: 6200 });
	expect(first.results.get('Eve').bytes).toEqual({ audio: 500, camera: 0, screen: 0 });
	const next = meter.sample(
		snapshot(
			packet('0', 1200, { timestamp: 2000 }),
			packet('1', 20),
			packet('2', 6000),
			packet('3', 200),
			packet('4', 500)
		),
		incoming
	);
	expect(next.results.get('Bob')).toMatchObject({
		bitrate: 8,
		bytes: { audio: 1200, camera: 820, screen: 6200 },
	});
	const resumed = meter.sample(snapshot(packet('2', 7000)), [track('Bob', 'screen', '2')]);
	expect(resumed.results.get('Bob').bytes.screen).toBe(13200);
	expect(meter.reconnecting('Bob').bytes.screen).toBe(13200);
	meter.forget('Bob');
	expect(meter.reconnecting('Bob').bytes.screen).toBe(0);
});

it('backs off on high loss, retains speech, and waits for stable recovery before raising bitrate', async () => {
	vi.useFakeTimers();
	const report = vi.fn(),
		change = vi.fn();
	const sender = {
		track: {},
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const pc = { connectionState: 'connected', getStats: vi.fn() };
	const incoming = [track('A', 'mic', '0')];
	const outgoing = [{ transceiver: { sender }, role: 'camera' }];
	const monitor = networkMonitor({
		links: () => [{ pc, incoming, outgoing }],
		onQuality: report,
		onLevel: change,
	});
	let received = 0,
		lost = 0;
	async function tick(missing) {
		lost += missing;
		received += 100 - missing;
		pc.getStats.mockResolvedValue(
			snapshot(
				packet('0', received * 100, {
					packetsReceived: received,
					packetsLost: lost,
					jitter: 0.016,
				}),
				{
					type: 'candidate-pair',
					id: 'active',
					currentRoundTripTime: 0.025,
					nominated: true,
					state: 'succeeded',
				}
			)
		);
		await vi.advanceTimersByTimeAsync(2500);
	}
	await tick(12);
	expect(report).toHaveBeenCalledWith(
		'A',
		expect.objectContaining({ rtt: 25, jitter: 16, loss: 12, quality: 'poor' })
	);
	const rate = () => sender.setParameters.mock.lastCall[0].encodings[0].maxBitrate;
	const reduced = rate();
	expect(monitor.initial('mic').maxBitrate).toBeGreaterThan(0);
	await tick(0);
	await tick(0);
	expect(rate()).toBe(reduced);
	await tick(0);
	expect(rate()).toBeGreaterThan(reduced);
	expect(change.mock.calls).toEqual([[2], [0]]);
	monitor.close();
	await vi.advanceTimersByTimeAsync(10000);
	expect(report).toHaveBeenCalledTimes(4);
});

it('keeps the most recent device quality when browser parameter writes finish asynchronously', async () => {
	const applied = [];
	let running = false;
	const sender = {
		track: {},
		getParameters: () => ({ encodings: [{}] }),
		async setParameters(params) {
			if (running) throw new Error('Another bitrate update is pending');
			running = true;
			await Promise.resolve();
			applied.push(params.encodings[0].maxBitrate);
			running = false;
		},
	};
	const links = () => [{ outgoing: [{ transceiver: { sender }, role: 'camera' }] }];
	const monitor = networkMonitor({ links, mesh: true });
	try {
		monitor.setQuality('low');
		await monitor.setQuality('high');
		expect(applied.at(-1)).toBe(900000);
	} finally {
		monitor.close();
	}
});
