// Run after npm run build with an isolated Playwright installation.
// Only the local Worker and synthetic sources are used, with no external STUN.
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
const scenarios = [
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
let failed = false;
try {
	for (const [name, device] of scenarios) {
		if (process.argv[2] && !device.includes(process.argv[2])) continue;
		const mobile = !device.startsWith('Desktop');
		let browser,
			phase = 'launch';
		const pages = [];
		try {
			browser = await pw[name].launch({
				headless: true,
				...browserOptions(name, dir),
				...(name === 'chromium' ? { args: ['--autoplay-policy=no-user-gesture-required'] } : {}),
				...(name === 'firefox'
					? {
							firefoxUserPrefs: {
								'media.autoplay.default': 0,
								'media.peerconnection.ice.obfuscate_host_addresses': false,
							},
						}
					: {}),
			});
			const room = randomBytes(12).toString('hex'),
				password = randomBytes(16).toString('hex');
			for (let i = 0; i < 2; i++) {
				phase = 'open lobby ' + i;
				const ctx = await browser.newContext({
					...(mobile ? pw.devices[device] : { viewport: { width: 1340, height: 840 } }),
					locale: 'en-US',
				});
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
				await p.click('#call-toggle');
				if (!support) {
					await p.waitForFunction(() => document.querySelector('#call-join').disabled);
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
				if (!rescue) await p.check('#call-video');
				if (!managed) await p.check('#call-consent');
				phase = 'start call ' + i;
				await p.click('#call-join');
				await p.waitForSelector('#call-panel[data-phase=active]', {
					timeout: rescue ? 43000 : 20000,
				});
			}
			if (pages.length < 2) continue;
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
			console.log('PASS', name, device, browser.version(), mobile ? 'emulation' : 'desktop engine');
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
			await browser?.close();
		}
	}
} finally {
	await local.stop();
	rmSync(dir, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
