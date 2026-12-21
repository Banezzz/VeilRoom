import { afterEach, expect, it, vi } from 'vitest';
import { networkMonitor, trafficMeter, watchReception } from '../../client/js/call-network.js';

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
	const report = vi.fn();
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
	expect(
		sender.setParameters.mock.calls.map(([params]) => params.encodings[0].maxFramerate)
	).toEqual([5, 24]);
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

it('distinguishes camera from screen resolution, and reserves voice under uplink pressure', async () => {
	vi.useFakeTimers();
	const outgoing = ['camera', 'screen', 'mic'].map((role) => ({
		role,
		transceiver: {
			sender: {
				track: {},
				getParameters: () => ({ encodings: [{}] }),
				setParameters: vi.fn().mockResolvedValue(undefined),
			},
		},
	}));
	const publisher = { connectionState: 'connected', getStats: vi.fn() };
	const subscriber = { connectionState: 'connected', getStats: vi.fn() };
	const incoming = [track('Alice', 'camera', '0'), track('Alice', 'screen', '1')];
	const report = vi.fn();
	const monitor = networkMonitor({
		links: () => [
			{ pc: publisher, outgoing },
			{ pc: subscriber, incoming },
		],
		onQuality: report,
	});
	try {
		for (const i of [1, 2]) {
			publisher.getStats.mockResolvedValue(
				snapshot(
					{
						id: 'route',
						type: 'candidate-pair',
						state: 'succeeded',
						nominated: true,
						availableOutgoingBitrate: 200000,
					},
					{
						id: 'send',
						type: 'outbound-rtp',
						kind: 'video',
						bytesSent: 50000 * i,
						timestamp: i * 2500,
						qualityLimitationReason: 'bandwidth',
					},
					{ id: 'loss', type: 'remote-inbound-rtp', fractionLost: 0.02 }
				)
			);
			subscriber.getStats.mockResolvedValue(
				snapshot(
					packet('0', i * 10000, {
						timestamp: i * 2500,
						frameWidth: 640,
						frameHeight: 360,
						framesPerSecond: 24,
					}),
					packet('1', i * 20000, {
						timestamp: i * 2500,
						frameWidth: 1920,
						frameHeight: 1080,
						framesPerSecond: 8,
					})
				)
			);
			await vi.advanceTimersByTimeAsync(2500);
		}
		expect(report.mock.lastCall[1]).toMatchObject({
			width: 640,
			height: 360,
			fps: 24,
			screenWidth: 1920,
			screenHeight: 1080,
			screenFps: 8,
			uplink: 160,
			availableKbps: 200,
			uplinkLoss: 2,
			quality: 'poor',
		});
		const [camera, screen, mic] = outgoing.map(
			(item) => item.transceiver.sender.setParameters.mock.lastCall[0].encodings[0].maxBitrate
		);
		expect(screen).toBeGreaterThan(camera);
		expect(mic).toBeGreaterThanOrEqual(24000);
		expect(screen + camera + mic).toBeLessThanOrEqual(200000);
	} finally {
		monitor.close();
	}
});

it('recovers after a presenter stops sharing even if the browser keeps the old RTCP reports', async () => {
	vi.useFakeTimers();
	const sender = () => ({
		track: { readyState: 'live' },
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	});
	const camera = sender(),
		system = sender(),
		screen = sender();
	const outgoing = [camera, screen, system].map((s, i) => ({
		role: ['camera', 'screen', 'system'][i],
		transceiver: { mid: String(i + 1), sender: s },
	}));
	const onQuality = vi.fn();
	const pc = { connectionState: 'connected', getStats: vi.fn() };
	const incoming = [track('A', 'mic', '0'), track('A', 'screen', '2')];
	const monitor = networkMonitor({
		links: () => [{ pc, incoming, outgoing }],
		onQuality,
		mesh: true,
	});
	const tick = async (i) => {
		pc.getStats.mockResolvedValue(
			snapshot(
				{
					id: 'ice',
					type: 'candidate-pair',
					state: 'succeeded',
					nominated: true,
					currentRoundTripTime: 0.11,
					availableOutgoingBitrate: 180000,
				},
				{ id: 'cam', type: 'outbound-rtp', mid: '1', bytesSent: 5000 * i, timestamp: i * 2500 },
				{
					id: 'screen',
					type: 'outbound-rtp',
					kind: 'video',
					mid: '2',
					bytesSent: 751644,
					qualityLimitationReason: 'bandwidth',
					timestamp: i * 2500,
				},
				{ id: 'tab', type: 'outbound-rtp', mid: '3', bytesSent: 280322, timestamp: i * 2500 },
				{
					id: 'old',
					type: 'remote-inbound-rtp',
					localId: 'tab',
					roundTripTime: 0.526,
					fractionLost: 0.1,
				},
				{
					id: 'live',
					type: 'remote-inbound-rtp',
					localId: 'cam',
					roundTripTime: 0.117,
					fractionLost: 0,
				},
				packet('0', i * 1000, { timestamp: i * 2500, jitter: 0.003 }),
				packet('2', 10000, { timestamp: i * 2500, jitter: 0.18 })
			)
		);
		await vi.advanceTimersByTimeAsync(2500);
	};
	try {
		await tick(1);
		expect(onQuality.mock.lastCall[1].quality).toBe('poor');
		system.track = screen.track = null;
		await tick(2);
		expect(onQuality.mock.lastCall[1]).toMatchObject({
			quality: 'good',
			rtt: 117,
			uplinkLoss: 0,
			jitter: 3,
			bytes: { screen: 10000 },
		});
		await tick(3);
		expect(camera.setParameters.mock.lastCall[0].encodings[0].maxFramerate).toBe(5);
		await tick(4);
		expect(camera.setParameters.mock.lastCall[0].encodings[0]).toMatchObject({
			maxBitrate: 650000,
			maxFramerate: 24,
			scaleResolutionDownBy: 1,
		});
	} finally {
		monitor.close();
	}
});

it('distinguishes static screen content from incoming frames the decoder cannot render', () => {
	const incoming = [track('A', 'screen', '2')];
	const meter = trafficMeter();
	function sample(time, bytes, frames) {
		return meter
			.sample(snapshot(packet('2', bytes, { timestamp: time, framesDecoded: frames })), incoming)
			.results.get('A');
	}
	sample(1, 100, 1);
	expect(sample(30000, 100, 1).screenStalled).toBe(false);
	expect(sample(32500, 200, 1).screenStalled).toBe(false);
	expect(sample(35000, 300, 1).screenStalled).toBe(false);
	expect(sample(37500, 400, 1).screenStalled).toBe(true);
	expect(sample(40000, 500, 2).screenStalled).toBe(false);
});

it('limits mobile video and reports real sent screen dimensions independently of the camera', async () => {
	vi.useFakeTimers();
	const sender = {
		track: { contentHint: 'motion' },
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const outgoing = [{ role: 'screen', transceiver: { mid: '2', sender } }];
	const pc = {
		connectionState: 'connected',
		getStats: async () =>
			snapshot(
				{ type: 'outbound-rtp', id: 'cam', mid: '1', frameWidth: 320, frameHeight: 180 },
				{
					type: 'outbound-rtp',
					id: 'share',
					mid: '2',
					frameWidth: 1280,
					frameHeight: 720,
					framesPerSecond: 7,
				}
			),
	};
	const onPublishing = vi.fn();
	const monitor = networkMonitor({ links: () => [{ pc, outgoing }], onPublishing });
	try {
		await monitor.setQuality('eco');
		expect(monitor.initial('camera')).toMatchObject({ maxFramerate: 5, maxBitrate: 110000 });
		expect(sender.setParameters.mock.lastCall[0].degradationPreference).toBe('maintain-framerate');
		await monitor.setQuality('standard', true);
		expect(sender.setParameters.mock.lastCall[0]).toMatchObject({
			degradationPreference: 'maintain-resolution',
			encodings: [{ maxFramerate: 8 }],
		});
		await vi.advanceTimersByTimeAsync(2500);
		expect(onPublishing).toHaveBeenCalledWith({ width: 1280, height: 720, fps: 7 });
	} finally {
		monitor.close();
	}
});

it('reduces large automatic SFU screen frames under severe pressure and restores detail after recovery', async () => {
	vi.useFakeTimers();
	let rtt = 0.68;
	const sender = {
		track: { getSettings: () => ({ width: 1280, height: 720 }) },
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const pc = {
		connectionState: 'connected',
		getStats: async () =>
			snapshot({
				id: 'pair',
				type: 'candidate-pair',
				state: 'succeeded',
				nominated: true,
				currentRoundTripTime: rtt,
			}),
	};
	const outgoing = [{ role: 'screen', transceiver: { sender, mid: '2' } }];
	const monitor = networkMonitor({ links: () => [{ pc, outgoing }] });
	const scale = () => sender.setParameters.mock.lastCall[0].encodings[0].scaleResolutionDownBy;
	try {
		await vi.advanceTimersByTimeAsync(2500);
		expect(scale()).toBe(1.5);
		await monitor.setQuality('high', true);
		expect(scale()).toBe(1);
		await monitor.setQuality('auto', true);
		expect(scale()).toBe(1.5);
		rtt = 0.08;
		await vi.advanceTimersByTimeAsync(5000);
		expect(scale()).toBe(1.5);
		await vi.advanceTimersByTimeAsync(2500);
		expect(scale()).toBe(1);
	} finally {
		monitor.close();
	}
});

it('reports a sustained loss once, re-arms on reception and stops when closed', async () => {
	vi.useFakeTimers();
	let packets = 0;
	const pc = {
		connectionState: 'connected',
		getStats: async () => new Map([[1, { type: 'inbound-rtp', packetsReceived: packets }]]),
	};
	const notify = vi.fn();
	const stop = watchReception(() => [{ pc, incoming: [{}] }], notify);
	await vi.advanceTimersByTimeAsync(2000);
	expect(notify).not.toHaveBeenCalled();
	packets = 100;
	await vi.advanceTimersByTimeAsync(500);
	packets++;
	await vi.advanceTimersByTimeAsync(500);
	expect(notify).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(6000);
	expect(notify).toHaveBeenCalledTimes(1);
	packets += 20;
	await vi.advanceTimersByTimeAsync(1500);
	expect(notify).toHaveBeenCalledTimes(2);
	stop();
	packets++;
	await vi.advanceTimersByTimeAsync(3500);
	expect(notify).toHaveBeenCalledTimes(2);
});

it('does not churn the private speaker layer during uplink spikes or short recoveries', async () => {
	vi.useFakeTimers();
	let receive = 0.1;
	const connection = (rtt) => ({
		connectionState: 'connected',
		getStats: async () =>
			snapshot({
				type: 'candidate-pair',
				id: 'pair',
				nominated: true,
				state: 'succeeded',
				currentRoundTripTime: rtt(),
			}),
	});
	const up = connection(() => 0.8),
		down = connection(() => receive);
	const onPressure = vi.fn();
	const monitor = networkMonitor({
		links: () => [{ pc: up }, { pc: down, incoming: [{ transceiver: { mid: '0' } }] }],
		conferenceSize: () => 16,
		onPressure,
	});
	try {
		await vi.advanceTimersByTimeAsync(7500);
		expect(onPressure).not.toHaveBeenCalled();
		receive = 0.513;
		await vi.advanceTimersByTimeAsync(2500);
		receive = 0.244;
		await vi.advanceTimersByTimeAsync(2500);
		expect(onPressure).not.toHaveBeenCalled();
		receive = 0.7;
		await vi.advanceTimersByTimeAsync(2500);
		expect(onPressure.mock.calls).toEqual([[2]]);
		receive = 0.1;
		await vi.advanceTimersByTimeAsync(12500);
		expect(onPressure.mock.calls).toEqual([[2]]);
		await vi.advanceTimersByTimeAsync(2500);
		expect(onPressure.mock.calls).toEqual([[2], [0]]);
		receive = 0.513;
		await vi.advanceTimersByTimeAsync(5000);
		expect(onPressure.mock.calls).toEqual([[2], [0], [2]]);
	} finally {
		monitor.close();
		vi.useRealTimers();
	}
});

it('alarms promptly on simultaneous loss of a busy private conference without polling full stats', async () => {
	vi.useFakeTimers();
	let timestamp = 1;
	const source = {
		transceiver: { receiver: { getSynchronizationSources: () => [{ timestamp }] } },
	};
	const pc = { connectionState: 'connected', getStats: vi.fn() };
	const notify = vi.fn();
	const stop = watchReception(
		() => [{ pc, incoming: Array(8).fill(source) }],
		notify,
		() => true
	);
	try {
		for (let i = 0; i < 6; i++) {
			timestamp += 120;
			await vi.advanceTimersByTimeAsync(120);
		}
		expect(notify).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(490);
		expect(notify).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(2000);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(pc.getStats).not.toHaveBeenCalled();
	} finally {
		stop();
	}
});
it('does not use mixed presentation congestion to switch the camera on withdrawal', async () => {
	vi.useFakeTimers();
	let presenting = true,
		rtt = 0.75;
	const onPressure = vi.fn();
	const pc = {
		connectionState: 'connected',
		getStats: async () =>
			snapshot({
				type: 'candidate-pair',
				id: 'pair',
				nominated: true,
				state: 'succeeded',
				currentRoundTripTime: rtt,
			}),
	};
	const monitor = networkMonitor({
		links: () => [{ pc, incoming: [{ transceiver: { mid: '0' } }] }],
		conferenceSize: () => 16,
		presentationActive: () => presenting,
		onPressure,
	});
	try {
		await vi.advanceTimersByTimeAsync(15000);
		expect(onPressure).not.toHaveBeenCalled();
		presenting = false;
		rtt = 0.12;
		await vi.advanceTimersByTimeAsync(5000);
		expect(onPressure).not.toHaveBeenCalled();
		rtt = 0.75;
		await vi.advanceTimersByTimeAsync(2500);
		expect(onPressure.mock.calls).toEqual([[2]]);
		presenting = true;
		rtt = 0.12;
		await vi.advanceTimersByTimeAsync(17500);
		expect(onPressure.mock.calls).toEqual([[2]]);
		presenting = false;
		await vi.advanceTimersByTimeAsync(15000);
		expect(onPressure.mock.calls).toEqual([[2], [0]]);
	} finally {
		monitor.close();
		vi.useRealTimers();
	}
});
