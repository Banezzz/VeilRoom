// Run after npm run build with an isolated Playwright installation.
// Only the local Worker and synthetic sources are used, with no external STUN.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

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
				...(name === 'chromium'
					? {
							args: ['--autoplay-policy=no-user-gesture-required'],
							...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}),
						}
					: {}),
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
				if (!managed) assert.equal(await p.isDisabled('#call-join'), true);
				await p.check('#call-video');
				if (!managed) await p.check('#call-consent');
				phase = 'start call ' + i;
				await p.click('#call-join');
				await p.waitForSelector('#call-panel[data-phase=active]');
			}
			if (pages.length < 2) continue;
			phase = 'receive audio and video';
			for (const p of pages) {
				await p.waitForFunction(
					() =>
						Array.from(document.querySelectorAll('.call-tile[data-local=false] video')).some(
							(v) => v.videoWidth > 0 && v.currentTime > 0.5
						),
					null,
					{ timeout: 30000 }
				);
				await p.waitForFunction(
					() =>
						Array.from(document.querySelectorAll('.call-tile[data-local=false] audio')).some((a) =>
							a.srcObject?.getAudioTracks().some((t) => !t.muted && t.readyState === 'live')
						),
					null,
					{ timeout: 17000 }
				);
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
