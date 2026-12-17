// Optional local browser proof. Run after npm run build and installing
// playwright-core in .wrangler/proof as in call-sfu-browser.js.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { browserOptions } from '../../scripts/browser-test-options.mjs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const pw = createRequire(resolve('.wrangler/proof/package.json'))(
	process.env.PLAYWRIGHT_MODULE || 'playwright-core'
);
const engine = process.argv[2] || 'chromium';
assert(['chromium', 'firefox', 'webkit'].includes(engine));
const security =
	"default-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; media-src 'self' blob:";
const runtime = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
const groups = readdirSync('dist/bundles');
assert.equal(groups.length, 1);
const effectsRoot = 'dist/bundles/' + groups[0];
const server = createServer((request, response) => {
	const url = request.url;
	response.setHeader(
		'Content-Security-Policy',
		url === '/effects/noise-engine.js'
			? "default-src 'none'; script-src 'wasm-unsafe-eval'; connect-src 'none'"
			: url === '/effects/blur-engine.js' ? runtime : security
	);
	if (url === '/') {
		response.writeHead(200, { 'Content-Type': 'text/html' });
		return response.end('<!doctype html><title>Media effects</title>');
	}
	if (url === '/favicon.ico') {
		response.writeHead(204);
		return response.end();
	}
	if (
		/^\/effects\/[\w.-]+$/.test(url) ||
		/^\/js\/(local-audio|local-effects|util.i18n)\.js$/.test(url)
	) {
		response.setHeader(
			'Content-Type',
			url.endsWith('.js')
				? 'text/javascript'
				: url.endsWith('.wasm')
					? 'application/wasm'
					: 'application/octet-stream'
		);
		return response.end(readFileSync((url.startsWith('/effects/') ? effectsRoot : 'client') + url));
	}
	response.writeHead(404);
	response.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const dir = mkdtempSync(resolve(tmpdir(), 'vr-effects-'));
let browser;
try {
	browser = await pw[engine].launch(engine === 'chromium' ? {
		executablePath:
			process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		args: ['--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader'],
	} : browserOptions(engine, dir));
	const page = await browser.newPage();
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	page.on('console', (m) => {
		if (m.type() === 'log') console.log(m.text());
		if (m.text().includes('Content Security Policy')) errors.push(m.text());
	});
	page.on('request', (r) => {
		if (new URL(r.url()).origin !== origin || r.method() !== 'GET')
			errors.push('Unexpected media egress');
	});
	await page.goto(origin + '/');
	await page.mouse.click(40, 40);
	await page.evaluate(async () => {
		const { createLocalAudio } = await import('/js/local-audio.js');
		const { blurredCamera, canBlur } = await import('/js/local-effects.js');
		const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		const require = (ok, msg) => {
			if (!ok) throw new Error(msg);
		};
		const abort = new AbortController();
		const ctx = new AudioContext({ sampleRate: 48000 });
		const source = ctx.createBufferSource();
		const buffer = ctx.createBuffer(1, 48000, 48000);
		let seed = 123;
		const samples = buffer.getChannelData(0);
		for (let i = 0; i < samples.length; i++) {
			seed = (seed * 16807) % 2147483647;
			samples[i] = (seed / 2147483647 - 0.5) * 0.4;
		}
		source.buffer = buffer;
		source.loop = true;
		const sink = ctx.createMediaStreamDestination();
		// Use speech-band noise so the test measures denoising in RNNoise's target range.
		const band = ctx.createBiquadFilter();
		band.type = 'lowpass';
		band.frequency.value = 3600;
		source.connect(band).connect(sink);
		source.start();
		await ctx.resume();
		const raw = sink.stream.getAudioTracks()[0];
		const notices = [];
		const device = await createLocalAudio(raw, {
			signal: abort.signal,
			muted: false,
			noise: true,
			mutedDetection: true,
			onNotice: (v) => notices.push(v),
			onFailure: () => {
				throw Error('Audio processor stopped');
			},
		});
		const analyze = (track) => {
			const meter = ctx.createAnalyser();
			ctx.createMediaStreamSource(new MediaStream([track])).connect(meter);
			return () => {
				const a = new Float32Array(meter.fftSize);
				meter.getFloatTimeDomainData(a);
				return Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);
			};
		};
		const dry = analyze(raw),
			wet = analyze(device.track);
		// Measure steady state across several source loops, not a single
		// noise-estimation window during graph startup.
		await wait(1800);
		const readings = 25;
		let before = 0,
			after = 0;
		for (let i = 0; i < readings; i++) {
			before += dry() / readings;
			after += wet() / readings;
			await wait(120);
		}
		console.log('Noise RMS', before, after);
		require(before > 0.035 &&
			after > 0 &&
			after < before * 0.8, 'Expected nonzero, attenuated noise');
		device.setMuted(true);
		await wait(1100);
		require(raw.enabled &&
			dry() > 0.05 &&
			notices.length === 1 &&
			wet() === 0, 'Muted speech escaped or reminder missing');
		device.disableDetection();
		await wait(250);
		require(!raw.enabled && wet() === 0, 'Detection opt-out did not disable capture');
		device.setMuted(false);
		await wait(400);
		require(wet() > 0, 'Failed to unmute');
		abort.abort();
		require(raw.readyState === 'ended' && device.track.readyState === 'ended', 'Capture leaked');
		await ctx.close();
		console.log('Local reminders, mute, unmute and cleanup passed');
		require(canBlur(), 'Segmentation unavailable');
		const src = document.createElement('canvas');
		src.width = 640;
		src.height = 360;
		const paint = src.getContext('2d');
		const stream = src.captureStream(15);
		const input = stream.getVideoTracks()[0];
		const draw = setInterval(() => {
			paint.fillStyle = '#000';
			paint.fillRect(0, 0, 640, 360);
			paint.fillStyle = '#fff';
			paint.fillRect(300, 0, 40, 360);
		}, 50);
		const replacement = document.createElement('canvas');
		replacement.width = 640;
		replacement.height = 360;
		const fill = replacement.getContext('2d');
		fill.fillStyle = '#43bd77';
		fill.fillRect(0, 0, 640, 360);
		const picture = new File([await new Promise((r) => replacement.toBlob(r))], 'custom.png', {
			type: 'image/png',
		});
		const video = document.createElement('video');
		video.autoplay = video.muted = true;
		document.body.append(video);
		const output = document.createElement('canvas');
		output.width = 640;
		output.height = 360;
		const result = output.getContext('2d', { willReadFrequently: true });
		const pixel = () => {
			result.drawImage(video, 0, 0);
			return result.getImageData(320, 180, 1, 1).data;
		};
		const filterAbort = new AbortController();
		const fail = () => {
			throw new Error('Effect failed');
		};
		const blur = await blurredCamera(input, filterAbort.signal, fail, {
			blur: true,
			blurLevel: 'light',
		});
		video.srcObject = new MediaStream([blur.track]);
		await video.play();
		await wait(480);
		const light = pixel()[0];
		blur.setLevel('strong');
		await wait(600);
		const strong = pixel()[0];
		console.log('Blur center at two levels', light, strong);
		require(light < 254 && light > strong + 20 && strong > 15, 'Blur levels not distinguishable');
		blur.close();
		const bg = await blurredCamera(input, filterAbort.signal, fail, {
			background: picture,
			autoFrame: true,
		});
		video.srcObject = new MediaStream([bg.track]);
		await video.play();
		await wait(420);
		const [r, g, b] = pixel();
		console.log('Replacement RGB', r, g, b);
		require(g > 160 && r < 95 && b < 145, 'Background not applied');
		filterAbort.abort();
		require(bg.track.readyState === 'ended', 'Effect output leaked');
		let stopped = false;
		const shield = await blurredCamera(
			input,
			new AbortController().signal,
			() => {
				stopped = true;
			},
			{ blur: true }
		);
		clearInterval(draw);
		input.stop();
		for (let i = 0; i < 40 && !stopped; i++) await wait(100);
		require(stopped &&
			shield.track.readyState === 'ended', 'Capture failure exposed a fallback track');
		console.log('Segmentation, replacement, framing and effect teardown passed');
	});
	assert.deepEqual(errors, []);
} finally {
	await browser?.close();
	rmSync(dir, { recursive: true, force: true });
	server.close();
}
