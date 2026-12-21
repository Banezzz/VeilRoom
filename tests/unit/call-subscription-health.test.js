import { afterEach, expect, it, vi } from 'vitest';
import { subscriptionHealth } from '../../client/js/call-subscription-health.js';
import { networkMonitor } from '../../client/js/call-network.js';

afterEach(() => vi.useRealTimers());

function fixture() {
	vi.useFakeTimers();
	const screen = {
		tag: 's',
		id: 'presenter',
		role: 'screen',
		trackName: crypto.randomUUID(),
		transceiver: { mid: '0' },
		track: { id: 'a' },
	};
	const mic = {
		tag: 'm',
		id: 'speaker',
		role: 'mic',
		trackName: crypto.randomUUID(),
		transceiver: { mid: '1' },
		track: { id: 'b' },
	};
	const receiving = new Map([
		[screen.tag, screen],
		[mic.tag, mic],
	]);
	const send = vi.fn(),
		repair = vi.fn();
	const health = subscriptionHealth({
		active: () => true,
		send,
		receiving,
		expected: (e) => !e.paused,
		repair,
	});
	function tick(frames, packets) {
		const stats = new Map([
			[
				'v',
				{ type: 'inbound-rtp', trackIdentifier: 'a', framesDecoded: frames, packetsReceived: 100 },
			],
			['a', { type: 'inbound-rtp', mid: '1', packetsReceived: packets, totalAudioEnergy: 0 }],
		]);
		health.sample(stats, [screen, mic]);
		vi.advanceTimersByTime(2500);
	}
	return { screen, mic, health, send, repair, tick, receiving };
}

it('requires a fresh reply from the same publisher before repairing a stalled receiver', () => {
	const { screen, health, tick, send, repair } = fixture();
	tick(8, 10);
	tick(8, 20);
	tick(8, 30);
	expect(send).toHaveBeenCalledTimes(1);
	const [id, { check }] = send.mock.calls[0];
	expect(id).toBe(screen.id);
	expect(check.trackName).toBe(screen.trackName);
	health.confirm('other', check.nonce);
	tick(8, 40);
	expect(repair).not.toHaveBeenCalled();
	health.confirm(id, check.nonce);
	tick(8, 50);
	expect(repair).toHaveBeenCalledWith([screen], false);
	health.confirm(id, check.nonce);
	for (let i = 0; i < 6; i++) tick(8, 60 + i);
	expect(repair).toHaveBeenCalledTimes(1);
	expect(send).toHaveBeenCalledTimes(1);
});

it.each(['pause', 'resume', 'removed', 'late'])('cancels an obsolete repair after %s', (reason) => {
	const { health, screen, tick, repair, send, receiving } = fixture();
	tick(4, 1);
	tick(4, 2);
	tick(4, 3);
	const [id, { check }] = send.mock.calls[0];
	if (reason === 'pause') screen.paused = true;
	if (reason === 'removed') receiving.delete(screen.tag);
	if (reason === 'late') vi.advanceTimersByTime(6000);
	health.confirm(id, check.nonce);
	tick(reason === 'resume' ? 5 : 4, 4);
	expect(repair).not.toHaveBeenCalled();
});

it('does not mistake a muted microphone, paused display, or silent audio samples for a delivery outage', () => {
	const { mic, screen, tick, send, repair } = fixture();
	screen.paused = true;
	mic.paused = true;
	for (let i = 0; i < 8; i++) tick(0, 5);
	mic.paused = false;
	for (let i = 0; i < 8; i++) tick(0, 6 + i);
	expect(send).not.toHaveBeenCalled();
	expect(repair).not.toHaveBeenCalled();
});

it('answers only when the current, active sender encoded new frames after a probe', async () => {
	vi.useFakeTimers();
	const send = vi.fn(),
		track = { enabled: true, readyState: 'live' };
	let frames = 3;
	const sender = {
		track,
		getStats: async () =>
			new Map([['video', { type: 'outbound-rtp', mid: '2', framesEncoded: frames }]]),
	};
	const screen = {
		trackName: crypto.randomUUID(),
		role: 'screen',
		live: true,
		transceiver: { sender, mid: '2' },
	};
	const publications = new Map([['screen', screen]]);
	const health = subscriptionHealth({ active: () => true, send, publications });
	const check = { nonce: crypto.randomUUID(), trackName: screen.trackName };
	const probe = async (advance = 0) => {
		const task = health.respond('bob', check);
		await vi.advanceTimersByTimeAsync(50);
		frames += advance;
		await vi.advanceTimersByTimeAsync(2500);
		await task;
	};
	await probe();
	await probe(1);
	track.enabled = false;
	await probe(10);
	expect(send).not.toHaveBeenCalled();
	track.enabled = true;
	await probe(3);
	expect(send).toHaveBeenCalledWith('bob', { flow: check.nonce });
	const task = probe(5);
	publications.clear();
	await task;
	expect(send).toHaveBeenCalledTimes(1);
});

it('keeps presentation priority and limits preview load for 16 people without lowering explicit quality', async () => {
	let seats = 16;
	const monitor = networkMonitor({ links: () => [], conferenceSize: () => seats });
	try {
		expect(monitor.initial('preview').maxBitrate).toBe(28000);
		expect(monitor.initial('mic').maxBitrate).toBe(24000);
		expect(monitor.initial('screen').maxBitrate).toBeGreaterThan(
			monitor.initial('camera').maxBitrate
		);
		seats = 2;
		expect(monitor.initial('screen').maxBitrate).toBe(1200000);
		seats = 16;
		await monitor.setQuality('high');
		expect(monitor.initial('screen').maxBitrate).toBe(2600000);
	} finally {
		monitor.close();
	}
});

it('groups confirmed losses on an otherwise silent subscriber into a single transport action', () => {
	const { health, send, repair, screen, mic, tick } = fixture();
	tick(5, 10);
	tick(5, 10);
	tick(5, 10);
	expect(send).toHaveBeenCalledTimes(2);
	for (const [id, { check }] of send.mock.calls) health.confirm(id, check.nonce);
	tick(5, 10);
	tick(5, 10);
	expect(repair).toHaveBeenCalledTimes(1);
	expect(repair).toHaveBeenCalledWith([screen, mic], true);
});

it('sizes large-room display keyframes before capture attachment and restores text detail after good samples', async () => {
	vi.useFakeTimers();
	const track = { getSettings: () => ({ width: 1280, height: 720 }) };
	const sender = {
		track,
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const pc = { connectionState: 'connected', getStats: async () => new Map() };
	const links = () => [{ pc, outgoing: [{ role: 'screen', transceiver: { sender, mid: '4' } }] }];
	const monitor = networkMonitor({ links, conferenceSize: () => 16 });
	try {
		monitor.beginPresentation();
		const initial = monitor.initial('screen', track);
		expect(initial.maxBitrate).toBe(520000);
		expect(1280 / initial.scaleResolutionDownBy).toBe(960);
		await monitor.setQuality('auto', true);
		await vi.advanceTimersByTimeAsync(5000);
		expect(
			sender.setParameters.mock.lastCall[0].encodings[0].scaleResolutionDownBy
		).toBeGreaterThan(1);
		await vi.advanceTimersByTimeAsync(2500);
		expect(sender.setParameters.mock.lastCall[0].encodings[0]).toMatchObject({
			maxFramerate: 8,
			scaleResolutionDownBy: 1,
		});
		monitor.beginPresentation();
		await monitor.setQuality('high');
		expect(monitor.initial('screen', track)).toMatchObject({
			maxBitrate: 2600000,
			scaleResolutionDownBy: 1,
		});
	} finally {
		monitor.close();
	}
});

it.each([
	[16, true],
	[16, false],
	[10, true],
	[8, false],
])(
	'keeps a %i-person presentation moving while its encoder is limited (recovery %s)',
	async (seats, resuming) => {
		vi.useFakeTimers();
		const track = { getSettings: () => ({ width: 1280, height: 720 }) };
		const sender = {
			track,
			getParameters: () => ({ encodings: [{ priority: 'low' }] }),
			setParameters: vi.fn().mockResolvedValue(undefined),
		};
		let targetBitrate = 135833;
		const pc = {
			connectionState: 'connected',
			getStats: async () =>
				new Map([
					['tx', { id: 'tx', type: 'outbound-rtp', kind: 'video', mid: '4', targetBitrate }],
				]),
		};
		const monitor = networkMonitor({
			links: () => [{ pc, outgoing: [{ role: 'screen', transceiver: { sender, mid: '4' } }] }],
			conferenceSize: () => seats,
		});
		try {
			monitor.beginPresentation(resuming);
			await monitor.apply();
			if (!resuming) await vi.advanceTimersByTimeAsync(2500);
			expect(sender.setParameters.mock.lastCall[0].degradationPreference).toBe(
				'maintain-framerate'
			);
			await vi.advanceTimersByTimeAsync(10000);
			expect(monitor.initial('screen', track).scaleResolutionDownBy).toBe(2);
			targetBitrate = 375000;
			await vi.advanceTimersByTimeAsync(5000);
			expect(monitor.initial('screen', track).scaleResolutionDownBy).toBe(2);
			await vi.advanceTimersByTimeAsync(2500);
			expect(monitor.initial('screen', track).scaleResolutionDownBy).toBe(1);
			monitor.beginPresentation(true);
			targetBitrate = 136000;
			await monitor.setQuality('auto', true);
			await vi.advanceTimersByTimeAsync(12500);
			expect(1280 / monitor.initial('screen', track).scaleResolutionDownBy).toBe(768);
			expect(sender.setParameters.mock.lastCall[0].degradationPreference).toBe(
				'maintain-resolution'
			);
		} finally {
			monitor.close();
			vi.useRealTimers();
		}
	}
);

it('bounds the simultaneous restart burst and restores the camera independently of screen pressure', async () => {
	vi.useFakeTimers();
	const layers = (width) => ({
		track: { getSettings: () => ({ width, height: (width * 9) / 16 }) },
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	});
	const camera = layers(640),
		screen = layers(1280);
	const outgoing = [
		{ role: 'camera', transceiver: { sender: camera, mid: '1' } },
		{ role: 'screen', transceiver: { sender: screen, mid: '2' } },
	];
	const pc = {
		connectionState: 'connected',
		getStats: async () =>
			new Map([
				['tx', { id: 'tx', type: 'outbound-rtp', kind: 'video', mid: '2', targetBitrate: 136000 }],
			]),
	};
	const monitor = networkMonitor({ links: () => [{ pc, outgoing }], conferenceSize: () => 16 });
	try {
		await monitor.setQuality('auto', true);
		monitor.beginPresentation(true);
		const cam = monitor.initial('camera', camera.track);
		expect(640 / cam.scaleResolutionDownBy).toBe(320);
		expect(cam.maxBitrate).toBeLessThan(150000);
		expect(1280 / monitor.initial('screen', screen.track).scaleResolutionDownBy).toBe(512);
		expect(monitor.initial('preview', camera.track).scaleResolutionDownBy).toBe(4);
		await monitor.apply();
		await vi.advanceTimersByTimeAsync(5000);
		expect(camera.setParameters.mock.lastCall[0].encodings[0]).toMatchObject({
			scaleResolutionDownBy: 1,
			maxBitrate: 150000,
		});
		expect(1280 / screen.setParameters.mock.lastCall[0].encodings[0].scaleResolutionDownBy).toBe(
			768
		);
		monitor.beginPresentation(true);
		await monitor.setQuality('high');
		expect(monitor.initial('screen', screen.track)).toMatchObject({
			maxBitrate: 2600000,
			scaleResolutionDownBy: 1,
		});
	} finally {
		monitor.close();
	}
});

it('budgets the active speaker in place for a large presentation and restores it on withdrawal', async () => {
	vi.useFakeTimers();
	let sharing = true;
	const sender = {
		track: { getSettings: () => ({ width: 640, height: 360 }) },
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const display = { getSettings: () => ({ width: 1280, height: 720 }) };
	const monitor = networkMonitor({
		conferenceSize: () => 16,
		presentationActive: () => sharing,
		links: () => [{ outgoing: [{ role: 'camera', transceiver: { sender } }] }],
	});
	try {
		monitor.beginPresentation(false, true);
		expect(1280 / monitor.initial('screen', display).scaleResolutionDownBy).toBe(384);
		await monitor.apply();
		const current = () => sender.setParameters.mock.lastCall[0].encodings[0];
		expect(current()).toMatchObject({ maxBitrate: 64000, scaleResolutionDownBy: 4 });
		await vi.advanceTimersByTimeAsync(1500);
		expect(monitor.initial('screen', display).scaleResolutionDownBy).toBe(2.5);
		await vi.advanceTimersByTimeAsync(1100);
		expect(monitor.initial('screen', display).scaleResolutionDownBy).toBe(2);
		await monitor.setQuality('high');
		expect(current().maxBitrate).toBeGreaterThan(320000);
		sharing = false;
		await monitor.setQuality('auto');
		expect(current()).toMatchObject({ maxBitrate: 320000, scaleResolutionDownBy: 1 });
	} finally {
		monitor.close();
		vi.useRealTimers();
	}
});

it('keeps a 30 kbps presentation moving and rejects a single bandwidth spike as a recovery', async () => {
	vi.useFakeTimers();
	let targetBitrate = 30000;
	const pc = {
		connectionState: 'connected',
		getStats: async () =>
			new Map([
				['send', { id: 'send', type: 'outbound-rtp', kind: 'video', mid: '4', targetBitrate }],
			]),
	};
	const track = { getSettings: () => ({ width: 1280, height: 720 }) };
	const sender = {
		track,
		getParameters: () => ({ encodings: [{}] }),
		setParameters: vi.fn().mockResolvedValue(undefined),
	};
	const monitor = networkMonitor({
		links: () => [{ pc, outgoing: [{ role: 'screen', transceiver: { mid: '4', sender } }] }],
		conferenceSize: () => 16,
	});
	const width = () => 1280 / monitor.initial('screen', track).scaleResolutionDownBy;
	try {
		await monitor.setQuality('auto', true);
		monitor.beginPresentation(true);
		await vi.advanceTimersByTimeAsync(5000);
		expect(width()).toBe(320);
		targetBitrate = 375000;
		await vi.advanceTimersByTimeAsync(2500);
		expect(width()).toBe(320);
		targetBitrate = 95000;
		await vi.advanceTimersByTimeAsync(2500);
		expect(width()).toBe(320);
		targetBitrate = 375000;
		await vi.advanceTimersByTimeAsync(7500);
		expect(width()).toBe(1280);
	} finally {
		monitor.close();
		vi.useRealTimers();
	}
});
