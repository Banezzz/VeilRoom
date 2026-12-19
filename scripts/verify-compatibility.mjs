// Run after npm run build with an isolated Playwright installation.
// Only the local Worker and synthetic sources are used, with no external STUN.
// macOS WebKit direct tests require the verified mock-capture build shipped
// with Playwright 1.66.0 (WebKit 2405). Do not use a system browser here.
// Pass --mixed for Firefox and Chromium with both room creation orders.
// --upgrade starts Firefox in listen-only mode before explicitly opening devices.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { browserOptions } from './browser-test-options.mjs';

const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = readFileSync('.agents/skills/verify-veilroom/scripts/verify-calls.mjs', 'utf8');
const synthetic =
	'(function syntheticDevices' +
	source.split('function syntheticDevices')[1].split('const click = (page, id)')[0] +
	')()';
const late = process.argv[2] === '--late-upgrade';
const cameraFirst = process.argv[2] === '--camera-first';
const upgrade = late || cameraFirst || process.argv[2] === '--upgrade';
const mixed = upgrade || process.argv[2] === '--mixed';
const scenarios = mixed
	? [
			['firefox', 'Firefox to Chromium', 'chromium'],
			['chromium', 'Chromium to Firefox', 'firefox'],
		]
	: [
			['chromium', 'Desktop Chrome'],
			['firefox', 'Desktop Firefox'],
			['webkit', 'Desktop Safari'],
			['chromium', 'Pixel 7'],
			['webkit', 'iPhone 15'],
		];
const dir = mkdtempSync(join(tmpdir(), 'vr-compat-'));
const loopback = process.env.VEILROOM_TEST_LOOPBACK === '1';
const managed = process.env.VEILROOM_TEST_POOL;
const rescue = process.env.VEILROOM_TEST_TCP === '1';
if (upgrade && managed) throw Error('--upgrade requires a direct call');
if (rescue && (!managed || process.env.VEILROOM_TEST_MODE !== 'sfu'))
	throw Error('TCP rescue requires a dedicated self-hosted SFU test pool');
const vars = managed
	? {
			MEDIA_PROVIDER: 'self-hosted',
			MEDIA_NODES: readFileSync(managed, 'utf8'),
			MEDIA_TICKET_KEY: randomBytes(32).toString('hex'),
			CALL_HOST_ACCESS: 'public',
		}
	: {};
const local = loopback
	? { port: 80, stop() {} }
	: await (
			await import('wrangler')
		).unstable_dev('worker/index.js', {
			config: 'wrangler.toml',
			port: 0,
			vars,
			ip: '127.0.0.1',
			local: true,
			persistTo: dir,
			logLevel: 'error',
			experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
		});
const origin = loopback ? 'http://localhost' : 'http://127.0.0.1:' + local.port;
async function checkCollapsedCallBar(page) {
	await page.waitForSelector('#call-panel[data-phase="idle"] #call-toggle[aria-expanded="false"]');
	// A security notice can occupy a row for up to five seconds after a
	// peer leaves. Measure the actual empty state without hiding a real gap.
	await page.waitForSelector('#call-notice:empty', { state: 'attached', timeout: 6500 });
	const gap = await page.evaluate(() => {
		const chat = document.querySelector('#chat-area').getBoundingClientRect();
		const bar = document.querySelector('#call-panel .call-bar').getBoundingClientRect();
		return chat.top - bar.bottom;
	});
	assert(Math.abs(gap) <= 1.5, 'Unexpected gap below the collapsed call bar: ' + gap + 'px');
}

// Simulate separate keyboard resize and pan events, as on mobile Safari.
// A height-only correction places the editor above the visible bottom.
async function checkComposer(page) {
	await page.click('.input-message-input');
	const layout = await page.evaluate(async () => {
		const view = window.visualViewport;
		const height = view.height;
		const original = document.querySelector('.chat-input-area').getBoundingClientRect().bottom;
		const samples = [];
		async function change(values, event) {
			for (const [key, value] of Object.entries(values)) {
				Object.defineProperty(view, key, { configurable: true, value });
			}
			view.dispatchEvent(new Event(event));
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			const field = document.querySelector('.input-message-input').getBoundingClientRect();
			const bar = document.querySelector('.chat-input-area').getBoundingClientRect();
			const bottom = view.height + view.offsetTop;
			samples.push({
				gap: bottom - bar.bottom,
				visible: field.top >= view.offsetTop && field.bottom <= bottom && field.height > 0,
			});
		}
		try {
			await change({ height: height - 290, offsetTop: 0 }, 'resize');
			await change({ offsetTop: 290 }, 'scroll');
			await change({ height: height - 310, offsetTop: 195 }, 'resize');
			await change({ offsetTop: 74 }, 'scroll');
		} finally {
			delete view.offsetTop;
			delete view.height;
			document.activeElement.blur();
			view.dispatchEvent(new Event('resize'));
		}
		const restored = document.querySelector('.chat-input-area').getBoundingClientRect().bottom;
		return { samples, restored: Math.abs(restored - original) < 1.5 };
	});
	for (const row of layout.samples) {
		assert(row.visible && Math.abs(row.gap) < 1.5, 'Composer shifted by ' + row.gap + 'px');
	}
	assert(layout.restored, 'Closing the keyboard did not restore the room layout');
}

async function checkPhone(page) {
	await page.click('#call-flip');
	await page.click('#call-flip');
	assert.deepEqual(await page.evaluate(() => window.lensChanges), ['environment', 'user']);
	for (const [width, height] of [
		[320, 568],
		[393, 759],
		[844, 350],
	]) {
		await page.setViewportSize({ width, height });
		await page.waitForFunction(() =>
			['mute', 'camera', 'flip', 'devices', 'leave', 'people'].every((id) => {
				const button = document.getElementById('call-' + id);
				const rect = button.getBoundingClientRect();
				return (
					rect.width > 0 &&
					rect.height > 0 &&
					rect.left >= 0 &&
					rect.top >= 0 &&
					rect.right <= visualViewport.width &&
					rect.bottom <= visualViewport.height &&
					button.contains(
						document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
					)
				);
			})
		);
		await page.click('#call-devices');
		await page.waitForFunction(() => {
			const d = document.getElementById('call-devices-dialog');
			const r = d.getBoundingClientRect();
			return (
				d.open &&
				d.scrollWidth <= d.clientWidth + 1 &&
				r.left >= 0 &&
				r.top >= 0 &&
				r.bottom <= visualViewport.height &&
				r.right <= visualViewport.width &&
				parseFloat(getComputedStyle(document.getElementById('call-mic-id')).fontSize) >= 16
			);
		});
		await page.click('#call-devices-dialog [data-close]');
	}
	await page.setViewportSize({ width: 393, height: 759 });
	await page.click('#call-chat');
	await page.focus('.input-message-input');
	// Emulate a keyboard reducing and offsetting just the visual viewport.
	await page.evaluate(() => {
		for (const [key, value] of Object.entries({
			width: 369,
			height: 390,
			offsetTop: 40,
			offsetLeft: 8,
		}))
			Object.defineProperty(visualViewport, key, { value, configurable: true });
		visualViewport.dispatchEvent(new Event('resize'));
	});
	await page.waitForFunction(() =>
		['#call-mute', '#call-leave', '#call-chat-close', '.input-message-input'].every((selector) => {
			const r = document.querySelector(selector).getBoundingClientRect();
			return (
				r.width > 0 &&
				r.height > 0 &&
				r.left >= 8 &&
				r.top >= 40 &&
				r.right <= 377 &&
				r.bottom <= 430
			);
		})
	);
	await page.evaluate(() => {
		for (const key of ['width', 'height', 'offsetTop', 'offsetLeft']) delete visualViewport[key];
		visualViewport.dispatchEvent(new Event('resize'));
	});
	await page.click('#call-chat-close');
}
function launch(engine) {
	return pw[engine].launch({
		headless: true,
		...browserOptions(engine, dir),
		...(engine === 'chromium' ? { args: ['--autoplay-policy=no-user-gesture-required'] } : {}),
		...(engine === 'firefox'
			? {
					firefoxUserPrefs: {
						'media.autoplay.default': 0,
						'media.navigator.streams.fake': true,
						'media.navigator.permission.fake': true,
						'media.navigator.permission.disabled': true,
					},
				}
			: {}),
	});
}

// Firefox may limit ICE to the default route without an active capture or
// permission. A canvas/oscillator alone never exercises that browser path.
// Use native fake devices in the disposable profile. Never alter ICE candidates.
function useFirefoxFakeCapture() {
	const media = navigator.mediaDevices;
	media.getUserMedia = async (options) => {
		const stream = await MediaDevices.prototype.getUserMedia.call(media, {
			...options,
			fake: true,
		});
		window.checkMedia.captured.push(...stream.getTracks());
		return stream;
	};
}

// A canvas and oscillator do not enter WebKit's native capture state. In
// that state two local WebKit instances may only see unpaired mDNS hosts.
// Use the bundled headless mock cameras/microphones on explicit app capture.
// No permission, capture or ICE changes are made in the application.
function useWebKitMockCapture() {
	const media = navigator.mediaDevices;
	media.getUserMedia = async (options) => {
		const stream = await MediaDevices.prototype.getUserMedia.call(media, options);
		const tracks = stream.getTracks();
		if (tracks.some((t) => !/^Mock (audio|video) device \d+$/.test(t.label))) {
			for (const t of tracks) t.stop();
			throw Error('Expected the Playwright WebKit mock devices');
		}
		window.checkMedia.captured.push(...tracks);
		return stream;
	};
}

async function directHostPair() {
	for (const pc of window.checkMedia.peers) {
		if (pc.connectionState !== 'connected') continue;
		const stats = await pc.getStats();
		for (const pair of stats.values()) {
			if (
				pair.type === 'candidate-pair' &&
				pair.state === 'succeeded' &&
				pair.nominated &&
				stats.get(pair.localCandidateId)?.candidateType === 'host' &&
				stats.get(pair.remoteCandidateId)?.candidateType === 'host'
			)
				return true;
		}
	}
	return false;
}

let failed = false;
try {
	for (const [host, device, guest = host] of scenarios) {
		if (!mixed && process.argv[2] && !device.includes(process.argv[2])) continue;
		const webkitDirect = host === 'webkit' && !managed && process.platform === 'darwin';
		const mobile = !mixed && !device.startsWith('Desktop');
		const browsers = new Map();
		let phase = 'launch';
		const pages = [];
		try {
			const room = randomBytes(12).toString('hex'),
				password = randomBytes(16).toString('hex');
			for (let i = 0; i < 2; i++) {
				const engine = i ? guest : host;
				phase = 'launch ' + engine;
				// WebKit mutes the first tab's mock tracks when another context
				// captures in the same browser. Use one browser per caller.
				if (webkitDirect)
					assert(
						pw.webkit.executablePath().endsWith('/webkit-2405/pw_run.sh'),
						'Use Playwright 1.66.0 with its bundled mock WebKit for macOS direct calls'
					);
				const key = webkitDirect ? engine + '-' + i : engine;
				if (!browsers.has(key)) browsers.set(key, await launch(engine));
				const browser = browsers.get(key);
				phase = 'open lobby ' + i;
				const ctx = await browser.newContext({
					...(mobile ? pw.devices[device] : { viewport: { width: 1340, height: 840 } }),
					locale: 'en-US',
				});
				if (webkitDirect) await ctx.grantPermissions(['camera', 'microphone'], { origin });
				const p = await ctx.newPage();
				pages.push(p);
				p.setDefaultTimeout(15500);
				await p.route('**/*', (r) =>
					new URL(r.request().url()).origin === origin ? r.continue() : r.abort()
				);
				await p.goto(origin, { waitUntil: 'domcontentloaded' });
				await p.waitForSelector('.door-invite', { state: 'attached' });
				assert.equal(await p.locator('.door-scenes').count(), 0);
				assert.equal(
					await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
					true
				);
				const support = await p.evaluate(
					() =>
						!!(
							navigator.mediaDevices?.getUserMedia &&
							window.RTCRtpScriptTransform &&
							window.RTCPeerConnection &&
							window.crypto.subtle
						)
				);
				if (support)
					await p.evaluate(
						managed
							? synthetic.replace('super({ ...config, iceServers: [] });', 'super(config);')
							: synthetic
					);
				if (support && webkitDirect) await p.evaluate(useWebKitMockCapture);
				if (support && engine === 'firefox') await p.evaluate(useFirefoxFakeCapture);
				if (support && mobile && i)
					await p.evaluate(() => {
						const media = navigator.mediaDevices;
						media.enumerateDevices = async () => [
							{ kind: 'videoinput', deviceId: 'single', label: 'Camera' },
						];
						const capture = media.getUserMedia;
						window.lensChanges = [];
						media.getUserMedia = async (opts) => {
							const lens = opts.video?.facingMode?.exact;
							if (lens) window.lensChanges.push(lens);
							return capture(opts);
						};
					});
				if (rescue && i)
					await p.evaluate(() => {
						const Peer = window.RTCPeerConnection;
						window.RTCPeerConnection = class extends Peer {
							constructor(config) {
								super({ ...config, iceTransportPolicy: 'relay' });
							}
						};
					});
				phase = 'join encrypted room ' + i;
				await p.fill('#userName', 'Peer' + i);
				await p.fill('#roomName', room);
				await p.fill('#password', password);
				if (managed && !i) {
					await p.click('.room-policy-open');
					await p.selectOption('#room-mode', process.env.VEILROOM_TEST_MODE || 'relay');
					await p.click('.room-policy [value=apply]');
				}
				await p.click('#login-form .login-btn');
				await p.waitForSelector('#call-toggle');
				if (!i) {
					if (mobile) {
						phase = 'chat keyboard pan';
						await checkComposer(p);
					}
					phase = 'collapsed call bar';
					await checkCollapsedCallBar(p);
					await p.click('#call-toggle');
					await p.waitForSelector('#call-body');
					await p.click('#call-toggle');
					await checkCollapsedCallBar(p);
				}
				await p.click('#call-toggle');
				if (!support) {
					await p.waitForFunction(() => document.querySelector('#call-join').disabled);
					if (mixed) throw Error('Required media support unavailable in ' + engine);
					console.log('SAFE FALLBACK', device, browser.version());
					break;
				}
				phase = 'explicit consent ' + i;
				await p.waitForSelector('#call-ready');
				if (mobile) {
					await p.waitForFunction(() => {
						const input = document.querySelector('.input-message-input');
						const panel = document.querySelector('#call-panel');
						return (
							input.getBoundingClientRect().bottom <= visualViewport.height + 1 &&
							panel.scrollWidth <= panel.clientWidth + 1
						);
					});
				}
				if (!managed) assert.equal(await p.isDisabled('#call-join'), true);
				if (upgrade && engine === 'firefox') await p.check('#call-listen');
				else if (!rescue) await p.check('#call-video');
				if (!managed) await p.check('#call-consent');
				phase = 'start call ' + i;
				await p.click('#call-join');
				await p.waitForSelector('#call-panel[data-phase=active]', {
					timeout: rescue ? 43000 : 20000,
				});
			}
			if (pages.length < 2) continue;
			if (upgrade) {
				phase = 'listen-only before user consent';
				const listener = pages[host === 'firefox' ? 0 : 1];
				await listener.waitForFunction(() =>
					window.checkMedia.peers.some(
						(pc) => pc.localDescription && pc.remoteDescription && pc.signalingState === 'stable'
					)
				);
				if (late) {
					phase = 'wait for unavailable listener route to time out';
					await listener.waitForFunction(
						() => window.checkMedia.peers.some((pc) => pc.connectionState === 'closed'),
						null,
						{ timeout: 45000 }
					);
				}
				assert.equal(await listener.evaluate(() => window.checkMedia.captured.length), 0);
				phase = 'enable microphone and camera after listen-only negotiation';
				if (cameraFirst) {
					const other = pages[host === 'firefox' ? 1 : 0];
					await listener.click('#call-camera');
					await other.waitForFunction(
						() => document.querySelector('.call-tile[data-local=false] video')?.videoWidth > 0,
						null,
						{ timeout: 30000 }
					);
					assert(
						await listener.evaluate(() =>
							window.checkMedia.captured.every((t) => t.kind === 'video')
						)
					);
				}
				await listener.click('#call-mute');
				await listener.waitForFunction(() =>
					window.checkMedia.captured.some(
						(t) => t.kind === 'audio' && t.enabled && t.readyState === 'live'
					)
				);
				if (!cameraFirst) await listener.click('#call-camera');
			}
			if (rescue) {
				phase = 'audio first over TCP relay';
				for (const p of pages) {
					await p.waitForFunction(() =>
						Array.from(document.querySelectorAll('.call-tile[data-local=false] audio')).some(
							(a) => a.currentTime > 0.2
						)
					);
					await p.click('#call-camera');
				}
			}
			phase = 'receive audio and video';
			for (const p of pages) {
				await p.waitForFunction(
					() => document.querySelector('.call-tile[data-local=false] video')?.videoWidth > 0,
					null,
					{ timeout: 30000 }
				);
				if (await p.isVisible('#call-play')) await p.click('#call-play');
				// An unmuted live track can still be silent or paused. Check the
				// decoded samples and both playback clocks over a common interval.
				const sample = async () =>
					p.evaluate(async () => {
						const tile = document.querySelector('.call-tile[data-local=false]');
						const audio = tile.querySelector('audio');
						const video = tile.querySelector('video');
						let energy = 0,
							frames = 0;
						for (const pc of window.checkMedia.peers) {
							if (pc.connectionState !== 'connected') continue;
							for (const item of (await pc.getStats()).values()) {
								if (item.type !== 'inbound-rtp') continue;
								energy += item.totalAudioEnergy || 0;
								frames += item.framesDecoded || 0;
							}
						}
						return {
							energy,
							frames,
							audio: audio.currentTime,
							video: video.currentTime,
							playing: !audio.paused && !video.paused && video.videoWidth > 0,
						};
					});
				const before = await sample();
				await new Promise((resolve) => setTimeout(resolve, 2000));
				const after = await sample();
				if (webkitDirect)
					assert(await p.evaluate(directHostPair), 'Expected a direct WebKit host pair');
				assert(
					after.playing && after.audio > before.audio && after.video > before.video,
					'Remote playback stalled'
				);
				assert(
					after.frames > before.frames && after.energy > before.energy,
					'Expected newly decoded video and audible samples'
				);
			}
			if (mobile) {
				phase = 'phone controls and camera directions';
				await checkPhone(pages[1]);
			}
			phase = 'leave';
			for (const p of pages) await p.evaluate(() => document.querySelector('#call-leave').click());
			for (const p of pages)
				await p.waitForFunction(
					() =>
						window.checkMedia.captured.every((track) => track.readyState === 'ended') &&
						window.checkMedia.peers.every((pc) => pc.connectionState === 'closed')
				);
			await checkCollapsedCallBar(pages[0]);
			const versions = [...browsers].map(([engine, browser]) => engine + ' ' + browser.version());
			console.log(
				'PASS',
				device,
				versions.join(' / '),
				late
					? 'expired listener upgrade'
					: upgrade
						? 'listen-only upgrade'
						: mobile
							? 'emulation'
							: 'desktop engine'
			);
		} catch (error) {
			failed = true;
			console.log('FAIL', device, phase, error.name, error.message.split('\n')[0].slice(0, 110));
			for (const p of pages)
				console.log(
					await p
						.evaluate(() => [
							document.querySelector('#call-panel')?.dataset.phase,
							document.querySelector('#call-error')?.textContent?.slice(0, 90),
							window.checkMedia?.peers.map((pc) => [
								pc.connectionState,
								(pc.localDescription?.sdp.match(/^a=candidate/gm) || []).length,
								(pc.remoteDescription?.sdp.match(/^a=candidate/gm) || []).length,
							]),
						])
						.catch(() => [])
				);
		} finally {
			await Promise.all([...browsers.values()].map((browser) => browser.close()));
		}
	}
} finally {
	await local.stop();
	rmSync(dir, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
