// Optional Chrome interoperability check. Install the same test-only dependencies
// as tests/unit/call-sfu-browser.js. No external STUN or Realtime service is used.
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'vite';
import assert from 'node:assert/strict';

const { chromium } = createRequire(resolve('.wrangler/proof/package.json'))('playwright-core');
const { output } = await build({
	configFile: false,
	base: './',
	build: {
		write: false,
		rollupOptions: { input: 'client/js/call-mesh.js', preserveEntrySignatures: 'strict' },
	},
});
const server = createServer((req, res) => {
	if (req.url === '/favicon.ico') {
		res.writeHead(204);
		return res.end();
	}
	if (req.url === '/') return res.end('<!doctype html><title>Local mesh test</title>');
	const file = output.find((f) => '/' + f.fileName === req.url);
	if (!file) {
		res.writeHead(404);
		return res.end();
	}
	res.setHeader('Content-Type', 'text/javascript');
	res.end(file.code || file.source);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
	browser = await chromium.launch({
		executablePath:
			process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		args: ['--autoplay-policy=no-user-gesture-required'],
	});
	const page = await browser.newPage();
	const pageErrors = [];
	page.on('pageerror', (e) => pageErrors.push(e));
	page.on('console', (m) => console.log(m.text()));
	await page.goto('http://127.0.0.1:' + server.address().port);
	await page.evaluate(
		async (entry) => {
			const { meshPeer } = await import('/' + entry);
			const errors = [];
			const until = async (predicate, label) => {
				const deadline = Date.now() + 12000;
				while (!(await predicate())) {
					if (errors.length) throw errors[0];
					if (Date.now() > deadline) throw Error('Timed out: ' + label);
					await new Promise((r) => setTimeout(r, 90));
				}
			};
			const ctx = new AudioContext();
			await ctx.resume();
			const tone = (frequency) => {
				const node = ctx.createOscillator();
				node.frequency.value = frequency;
				const sink = ctx.createMediaStreamDestination();
				node.connect(sink);
				node.start();
				return sink.stream.getAudioTracks()[0];
			};
			const camera = (width) => {
				const c = document.createElement('canvas');
				c.width = width;
				c.height = 180;
				const draw = c.getContext('2d');
				setInterval(() => {
					draw.fillStyle = 'hsl(' + (Math.floor(Date.now() / 10) % 360) + ' 80% 40%)';
					draw.fillRect(0, 0, width, 180);
				}, 50);
				return c.captureStream(15).getVideoTracks()[0];
			};
			const mic = tone(440),
				cam = camera(320);
			const screen = new MediaStream([camera(640), tone(860)]);
			const full = new MediaStream([mic, cam]);
			const pcs = [];
			window.RTCPeerConnection = class extends RTCPeerConnection {
				constructor(config) {
					super(config);
					pcs.push(this);
				}
			};
			const playback = () => {
				const video = document.createElement('video');
				video.autoplay = true;
				document.body.append(video);
				return video;
			};
			const a = playback(),
				b = playback(),
				presentation = playback();
			let left, right, report;
			let presentationAllowed = false;
			const common = {
				config: { iceServers: [] },
				onFailure: (e) => errors.push(e),
				onState: () => {},
			};
			left = meshPeer({
				...common,
				offerer: true,
				localSession: 'A',
				remoteSession: 'B',
				stream: full,
				send: (data) => queueMicrotask(() => right.receive(data)),
				onStream: (stream) => {
					a.srcObject = stream;
				},
			});
			right = meshPeer({
				...common,
				offerer: false,
				localSession: 'B',
				remoteSession: 'A',
				stream: new MediaStream(),
				send: (data) => queueMicrotask(() => left.receive(data)),
				onStream: (stream) => {
					b.srcObject = stream;
				},
				canReceiveScreen: () => presentationAllowed,
				onScreen: (stream) => {
					presentation.srcObject = stream;
				},
				onQuality: (r) => {
					report = r;
				},
			});
			await until(() => b.videoWidth === 320 && b.currentTime > 0.2, 'listener receiving');
			if (pcs[1].getSenders().some((s) => s.track)) throw Error('Listener published a track');
			console.log('Listen-only, no sender tracks');
			await right.setAudio(tone(340));
			await until(
				() => a.srcObject?.getAudioTracks().length === 1 && a.currentTime > 0.2,
				'hot microphone'
			);
			await left.setScreen(screen);
			if (pcs[0].getSenders().filter((s) => s.track).length !== 2)
				throw Error('Published presentation without consent');
			presentationAllowed = true;
			right.refreshSubscriptions();
			await until(
				() =>
					presentation.videoWidth === 640 && b.videoWidth === 320 && presentation.currentTime > 0.2,
				'concurrent screen and camera'
			);
			const inbound = async () =>
				Array.from((await pcs[1].getStats()).values()).filter((s) => s.type === 'inbound-rtp');
			await until(
				async () =>
					(await inbound()).filter((s) => s.kind === 'audio' && s.totalAudioEnergy > 0).length ===
					2,
				'two distinct audio tracks'
			);
			await until(
				() => report?.bytes.audio && report.bytes.camera && report.bytes.screen,
				'per-role diagnostics'
			);
			console.log('Four tracks decoded with per-role traffic', JSON.stringify(report));
			right.setVisible(false);
			await until(
				() => pcs[0].getSenders().filter((s) => s.track?.kind === 'video').length === 0,
				'background suspension'
			);
			right.setVisible(true);
			await until(
				() => presentation.videoWidth === 640 && b.videoWidth === 320,
				'foreground resumption'
			);
			left.setQuality('low');
			await until(
				() =>
					pcs[0]
						.getSenders()
						.find((s) => s.track === cam)
						.getParameters().encodings[0]?.maxBitrate === 250000,
				'low bitrate'
			);
			left.setQuality('high');
			await until(
				() =>
					pcs[0]
						.getSenders()
						.find((s) => s.track === cam)
						.getParameters().encodings[0]?.maxBitrate === 900000,
				'high bitrate'
			);
			console.log('Hidden video suspended and restored, bitrate caps applied');
			const before = pcs[0].localDescription.sdp.match(/a=ice-ufrag:(\S+)/)[1];
			const oldTransforms = pcs.flatMap((pc) => pc.getSenders().map((sender) => sender.transform));
			right.restart();
			await until(
				() =>
					!pcs[0].localDescription.sdp.includes('a=ice-ufrag:' + before) &&
					pcs.every((pc) => pc.connectionState === 'connected' && pc.signalingState === 'stable'),
				'ICE restart'
			);
			const oldTime = b.currentTime;
			await until(
				() =>
					b.currentTime > oldTime + 0.5 && b.videoWidth === 320 && presentation.videoWidth === 640,
				'continued playback'
			);
			if (
				!pcs
					.flatMap((pc) => pc.getSenders().map((sender) => sender.transform))
					.every((transform, i) => transform && transform === oldTransforms[i])
			)
				throw Error('Replaced crypto transform');
			// NetworkInformation can emit another change once a healthy path
			// settles. This must not close an already recovered connection.
			const resumedAt = b.currentTime;
			right.restart();
			await until(
				() => b.currentTime > resumedAt + 0.5 && pcs.every((pc) => pc.connectionState === 'connected'),
				'duplicate network change after recovery'
			);
			console.log('ICE restarted, repeat change handled, all sender transforms retained');
			presentationAllowed = false;
			right.refreshSubscriptions();
			if (presentation.srcObject?.getTracks().length) throw Error('Presenter revocation ignored');
			await left.setScreen(null);
			await until(
				() => presentation.srcObject?.getTracks().length === 0 && b.videoWidth === 320,
				'screen stopped'
			);
			await left.setVideo(camera(480));
			await until(() => b.videoWidth === 480, 'camera switch');
			// Inject only the RTT observation. ICE, encrypted RTP, codecs and playback stay real.
			await right.setVideo(camera(320));
			await until(() => a.videoWidth === 320 && b.videoWidth === 480, 'two cameras');
			for (const pc of pcs) {
				const getStats = pc.getStats.bind(pc);
				pc.getStats = async () => {
					const stats = new Map(await getStats());
					for (const [id, item] of stats) {
						if (item.type === 'candidate-pair')
							stats.set(id, { ...item, currentRoundTripTime: 0.62 });
					}
					return stats;
				};
			}
			await until(() => report?.rtt === 620 && report.quality === 'poor', 'high RTT detected');
			await until(() => a.videoWidth === 160 && b.videoWidth === 240, 'both cameras scaled down');
			const frames = (video) => video.getVideoPlaybackQuality().totalVideoFrames;
			const first = [frames(a), frames(b)];
			await until(
				() => frames(a) >= first[0] + 5 && frames(b) >= first[1] + 5,
				'remote video continues on both sides under sustained high RTT'
			);
			console.log('Both cameras continue at reduced resolution under high RTT');
			await right.setVideo(null);
			await right.setAudio(null);
			await until(() => a.srcObject?.getTracks().length === 0, 'listen-only restored');
			left.close();
			right.close();
			if (pcs.some((pc) => pc.connectionState !== 'closed') || errors.length)
				throw errors[0] || Error('Connections left open');
			console.log('Independent camera switch and teardown verified');
		},
		output.find((f) => f.isEntry).fileName
	);
	assert.deepEqual(pageErrors, []);
} finally {
	await browser?.close();
	server.close();
}
