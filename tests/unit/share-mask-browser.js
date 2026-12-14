// Browser acceptance. Install playwright-core under .wrangler/proof as in call-mesh-browser.js.
// Uses synthetic color bars and a Web Audio oscillator, never a physical capture device.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'vite';

const { chromium } = createRequire(resolve('.wrangler/proof/package.json'))('playwright-core');
const { output } = await build({
	configFile: false,
	base: './',
	build: {
		write: false,
		rollupOptions: { input: 'client/js/share-mask.js', preserveEntrySignatures: 'strict' },
	},
});
const js = output.find((f) => f.isEntry).fileName;
const css = output.find((f) => f.fileName.endsWith('.css')).fileName;
const server = createServer((req, res) => {
	res.setHeader(
		'Content-Security-Policy',
		"default-src 'self'; style-src 'self'; script-src 'self'; media-src 'self' blob:"
	);
	if (req.url === '/') {
		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		return res.end(
			'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/' +
				css +
				'">'
		);
	}
	const file = output.find((f) => '/' + f.fileName === req.url);
	if (!file) {
		res.writeHead(404);
		return res.end();
	}
	res.setHeader('Content-Type', file.fileName.endsWith('.css') ? 'text/css' : 'text/javascript');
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
	const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
	page.setDefaultTimeout(6500);
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto('http://127.0.0.1:' + server.address().port + '/');
	await page.evaluate(async (entry) => {
		const { maskShare } = await import('/' + entry);
		const context = new AudioContext();
		const sound = context.createOscillator();
		const audio = context.createMediaStreamDestination();
		sound.connect(audio);
		sound.start();
		window.source = () => {
			const canvas = document.createElement('canvas');
			canvas.width = 640;
			canvas.height = 360;
			const ctx = canvas.getContext('2d');
			let fill = '#e83419';
			const tracks = canvas.captureStream(20);
			tracks.addTrack(audio.stream.getAudioTracks()[0].clone());
			const abort = new AbortController();
			const obj = (window.session = { tracks, canvas, abort, failures: 0 });
			const timer = setInterval(() => {
				if (tracks.getVideoTracks()[0].readyState === 'ended') {
					clearInterval(timer);
					return;
				}
				ctx.fillStyle = fill;
				ctx.fillRect(0, 0, canvas.width, canvas.height);
			}, 32);
			obj.change = () => {
				fill = '#05c653';
			};
			obj.done = maskShare(tracks, abort.signal, () => obj.failures++).then(
				(result) => {
					obj.result = result;
					const video = document.createElement('video');
					video.muted = true;
					video.autoplay = true;
					video.srcObject = result.stream;
					document.body.append(video);
					const sample = document.createElement('canvas');
					sample.width = 640;
					sample.height = 360;
					const c = sample.getContext('2d', { willReadFrequently: true });
					obj.pixel = (x, y) => {
						if (!video.videoWidth) return [];
						c.drawImage(video, 0, 0);
						return Array.from(c.getImageData(x, y, 1, 1).data);
					};
					return 'active';
				},
				(e) => e.name
			);
		};
		window.stopped = () =>
			[...session.tracks.getTracks(), ...(session.result?.stream.getTracks() || [])].every(
				(t) => t.readyState === 'ended'
			);
	}, js);
	const begin = async () => {
		await page.evaluate(() => window.source());
		await page.waitForSelector('.share-mask canvas');
		assert(await page.isDisabled('#share-mask-apply'));
	};
	const region = async (x0, y0, x1, y1) => {
		const box = await page.locator('.share-mask canvas').boundingBox();
		const viewport = page.viewportSize();
		assert(box.x >= 0 && box.x + box.width <= viewport.width);
		assert(Math.abs(box.width / box.height - 640 / 360) < 0.01);
		await page.mouse.move(box.x + box.width * x0, box.y + box.height * y0);
		await page.mouse.down();
		await page.mouse.move(box.x + box.width * x1, box.y + box.height * y1, { steps: 4 });
		await page.mouse.up();
	};
	const confirm = async () => {
		assert.equal(await page.evaluate(() => !!session.result), false);
		await page.click('#share-mask-apply');
		assert.equal(await page.evaluate(() => session.done), 'active');
		assert(
			await page.evaluate(
				() =>
					session.result.stream.getVideoTracks()[0] !== session.tracks.getVideoTracks()[0] &&
					session.result.stream.getAudioTracks()[0] === session.tracks.getAudioTracks()[0]
			)
		);
	};
	await begin();
	await region(0.1, 0.1, 0.5, 0.5);
	await page.click('#share-mask-undo');
	assert(await page.isDisabled('#share-mask-apply'));
	await region(0.1, 0.1, 0.6, 0.6);
	await page.click('#share-mask-reset');
	assert(await page.isDisabled('#share-mask-apply'));
	await region(0.1, 0.1, 0.6, 0.6);
	await region(0.9, 0.9, 0.4, 0.4);
	await page.evaluate(() => {
		window.staleEditor = document.querySelector('#share-mask-reset');
	});
	await confirm();
	await page.waitForFunction(() => session.pixel(12, 12)[0] > 150);
	const checkPixels = async () => {
		for (const point of [
			[100, 60],
			[320, 180],
			[480, 260],
		]) {
			const rgba = await page.evaluate(([x, y]) => session.pixel(x, y), point);
			assert.deepEqual(rgba, [0, 0, 0, 255]);
		}
	};
	await checkPixels();
	await page.evaluate(() => {
		window.staleEditor.click();
		session.change();
	});
	await page.waitForFunction(() => session.pixel(12, 12)[1] > 150);
	await checkPixels();
	console.log('Opaque masks, overlapping regions, audio and live source updates verified');
	await page.evaluate(() => {
		session.canvas.width = 660;
	});
	await page.waitForFunction(() => session.failures === 1 && window.stopped());
	console.log('Frame size change terminated both source and output');
	await page.setViewportSize({ width: 375, height: 750 });
	await begin();
	await region(0.1, 0.1, 0.4, 0.4);
	await page.keyboard.press('Escape');
	assert.equal(await page.evaluate(() => session.done), 'AbortError');
	assert(await page.evaluate(() => window.stopped()));
	await begin();
	await page.evaluate(() => session.abort.abort());
	assert.equal(await page.evaluate(() => session.done), 'AbortError');
	assert(await page.evaluate(() => window.stopped()));
	assert.equal(await page.locator('.share-mask').count(), 0);
	await page.evaluate(() =>
		Object.defineProperty(window, 'MediaStreamTrackProcessor', { value: undefined })
	);
	await begin();
	await region(0.15, 0.15, 0.4, 0.4);
	await confirm();
	await page.waitForFunction(() => session.pixel(12, 12)[0] > 150);
	assert.deepEqual(await page.evaluate(() => session.pixel(150, 75)), [0, 0, 0, 255]);
	await page.evaluate(() =>
		session.tracks.getVideoTracks()[0].dispatchEvent(new Event('capturehandlechange'))
	);
	assert(await page.evaluate(() => session.failures === 1 && window.stopped()));
	console.log('Mobile scaling, preview cancellation, fallback renderer and source switch verified');
	await begin();
	await region(0.1, 0.1, 0.4, 0.4);
	await confirm();
	await page.evaluate(() => {
		session.result.close();
		session.abort.abort();
	});
	assert(await page.evaluate(() => session.failures === 0 && window.stopped()));
	console.log('Explicit close released both media streams');
	await begin();
	await region(0.1, 0.1, 0.4, 0.4);
	await confirm();
	await page.evaluate(() => {
		const fill = CanvasRenderingContext2D.prototype.fillRect;
		CanvasRenderingContext2D.prototype.fillRect = function (...args) {
			if (this.fillStyle === '#000000') {
				CanvasRenderingContext2D.prototype.fillRect = fill;
				throw Error('Composite unavailable');
			}
			return fill.apply(this, args);
		};
	});
	await page.waitForFunction(() => session.failures === 1 && window.stopped());
	console.log('Compositing error stopped sharing without raw fallback');
	assert.deepEqual(errors, []);
} finally {
	await browser?.close();
	server.close();
}
