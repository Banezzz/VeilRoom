// Usage: node scripts/verify-chat-video.mjs http://127.0.0.1:8787 [--evidence-dir DIR]
// Drive three isolated browser contexts against a local Worker. Only media
// capture is synthetic. Signaling, encryption, decoding and playback are real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const args = process.argv.slice(2);
const url = new URL(args[0] === '--url' ? args[1] : args[0] || 'http://127.0.0.1:8787');
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Local Worker required');
assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
const evidence = args.includes('--evidence-dir') ? args[args.indexOf('--evidence-dir') + 1] : null;
if (evidence) mkdirSync(evidence, { recursive: true });

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = readFileSync('.agents/skills/verify-veilroom/scripts/verify-calls.mjs', 'utf8');
const start = source.indexOf('function syntheticDevices');
const end = source.indexOf('const click = (page, id)', start);
assert(start >= 0 && end > start, 'Missing synthetic media fixture');
const capture = '(' + source.slice(start, end) + ')';
const desktop = { width: 1360, height: 840 };
const phone = { width: 393, height: 759 };
const names = ['HostQA', 'NoraQA', 'KaiQA'];
const room = randomBytes(12).toString('hex');
const password = randomBytes(16).toString('hex');
const browser = await chromium.launch({
	headless: true,
	...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' }),
	args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream'],
});
const pages = [];
const errors = [];
let phase = 'join';
const preview = '#call-chat-preview';
const remote = '.call-tile[data-local="false"]';

async function enter(i) {
	const context = await browser.newContext({ viewport: desktop, locale: 'en-US' });
	const page = await context.newPage();
	pages.push(page);
	page.setDefaultTimeout(15000);
	page.on('pageerror', (e) => errors.push(e.name));
	await page.route('**/*', (r) =>
		new URL(r.request().url()).origin === url.origin ? r.continue() : r.abort()
	);
	await page.goto(url.origin);
	await page.evaluate(capture + '(' + (420 + i * 170) + ')');
	await page.fill('#userName', names[i]);
	await page.fill('#roomName', room);
	await page.fill('#password', password);
	if (!i) {
		await page.click('.room-policy-open');
		await page.selectOption('#room-mode', 'direct');
		await page.click('.room-policy [value=apply]');
	}
	await page.click('#login-form .login-btn');
	await page.click('#call-toggle');
	await page.waitForSelector('#call-ready');
	await page.check('#call-consent');
	await page.setChecked('#call-start-muted', i !== 1);
	if (i) await page.check('#call-video');
	await page.click('#call-join');
	await page.waitForSelector('#call-panel[data-phase=active]');
}

async function videoOf(speaker) {
	const name = names[speaker];
	const host = pages[0];
	assert.equal(await host.locator(preview).count(), 1, 'Expected a single #call-chat-preview');
	await host.locator(preview).waitFor({ timeout: 5000 });
	await host.waitForFunction(
		({ name, remote, preview }) => {
			const tile = [...document.querySelectorAll(remote)].find(
				(t) => t.querySelector('.call-name').textContent === name
			);
			const player = document.querySelector(preview + ' video[muted]');
			const track = player?.srcObject?.getVideoTracks()[0];
			return (
				tile?.classList.contains('is-speaking') &&
				document.querySelector(preview + ' bdi')?.textContent === name &&
				track?.readyState === 'live' &&
				track === tile.querySelector('video').srcObject?.getVideoTracks()[0] &&
				player.muted &&
				!player.paused &&
				player.videoWidth > 0
			);
		},
		{ name, remote, preview },
		{ timeout: 5000 }
	);
	const player = host.locator(preview + ' video');
	const rect = await player.boundingBox();
	const viewport = host.viewportSize();
	assert(
		rect &&
			rect.width > 0 &&
			rect.height > 0 &&
			rect.x >= -1 &&
			rect.y >= -1 &&
			rect.x + rect.width <= viewport.width + 1 &&
			rect.y + rect.height <= viewport.height + 1,
		'Speaker video is outside the viewport'
	);
	const frames = await player.evaluate((v) => v.getVideoPlaybackQuality().totalVideoFrames);
	await host.waitForFunction(
		({ frames, name, preview }) =>
			document.querySelector(preview + ' bdi')?.textContent === name &&
			document.querySelector(preview + ' video').getVideoPlaybackQuality().totalVideoFrames >
				frames,
		{ frames, name, preview },
		{ timeout: 5000 }
	);
	console.log('PASS', phase, 'playing', name, viewport.width + 'x' + viewport.height);
}

async function switchTo(speaker) {
	await pages[speaker === 1 ? 2 : 1].click('#call-mute');
	await pages[speaker].click('#call-mute');
	await videoOf(speaker);
}

async function released() {
	const host = pages[0];
	await host.locator(preview).waitFor({ state: 'hidden', timeout: 5000 });
	await host.waitForFunction((id) => !document.querySelector(id + ' video')?.srcObject, preview, {
		timeout: 5000,
	});
}

async function hideAndRestore(speaker) {
	const host = pages[0];
	await host.click('#call-chat-hide');
	await released();
	const audio = host.locator(remote).filter({ hasText: names[speaker] }).locator('audio');
	const sample = () =>
		audio.evaluate(async (el) => {
			const track = el.srcObject?.getAudioTracks()[0];
			const receiver = window.checkMedia.peers
				.flatMap((pc) => pc.getReceivers())
				.find((rx) => rx.track === track);
			const stats = [...(await receiver.getStats()).values()];
			const packet = stats.find((v) => v.type === 'inbound-rtp' && v.kind === 'audio');
			return {
				clock: el.currentTime,
				playing: !el.paused && !el.muted && track.readyState === 'live',
				energy: packet?.totalAudioEnergy,
			};
		});
	const before = await sample();
	await host.waitForTimeout(1100);
	const after = await sample();
	assert(
		before.playing && after.playing && after.clock > before.clock && after.energy > before.energy,
		'Hiding the preview interrupted remote audio'
	);
	await released();
	assert(await host.isVisible('#call-chat-show'));
	console.log('PASS', phase, 'hidden preview released, audio continues', names[speaker]);
	await host.click('#call-chat-show');
	assert(await host.isHidden('#call-chat-show'));
	await videoOf(speaker);
}

async function screenshot(name) {
	if (evidence) await pages[0].screenshot({ path: join(evidence, name + '.png') });
}

try {
	for (let i = 0; i < 3; i++) await enter(i);
	const host = pages[0];
	phase = 'three-way encrypted media';
	await host.waitForFunction((selector) => {
		const tiles = [...document.querySelectorAll(selector)];
		return tiles.length === 2 && tiles.every((t) => t.querySelector('video').videoWidth > 0);
	}, remote);
	await screenshot('meeting');
	phase = 'desktop chat';
	await host.click('#call-chat');
	await host.waitForSelector('#call-chat-close');
	await screenshot('chat-open');
	await videoOf(1);
	await switchTo(2);
	await screenshot('chat-desktop');
	phase = 'phone chat';
	await host.setViewportSize(phone);
	await videoOf(2);
	await switchTo(1);
	await hideAndRestore(1);
	await screenshot('chat-phone');
	phase = 'keyboard and chat delivery';
	await host.locator('.input-message-input-init').focus();
	await host.keyboard.type('Keyboard test');
	await host.evaluate(() => {
		for (const [key, value] of Object.entries({
			height: 390,
			width: 369,
			offsetTop: 40,
			offsetLeft: 8,
		}))
			Object.defineProperty(visualViewport, key, { value, configurable: true });
		visualViewport.dispatchEvent(new Event('resize'));
	});
	await host.waitForFunction(() =>
		[
			'#call-chat-preview',
			'#call-chat-close',
			'#call-chat-hide',
			'#call-leave',
			'#chat-area',
			'.input-message-input-init',
		].every((selector) => {
			const el = document.querySelector(selector);
			const r = el.getBoundingClientRect();
			return (
				r.top >= 40 &&
				r.bottom <= 430 &&
				r.height > 0 &&
				el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
			);
		})
	);
	await screenshot('chat-keyboard');
	await host.keyboard.press('Enter');
	await pages[1].waitForFunction(() =>
		document.getElementById('chat-area').textContent.includes('Keyboard test')
	);
	await host.evaluate(() => {
		for (const key of ['height', 'width', 'offsetTop', 'offsetLeft']) delete visualViewport[key];
		visualViewport.dispatchEvent(new Event('resize'));
	});
	await videoOf(1);
	phase = 'screen preview';
	await pages[1].click('#call-share');
	await pages[1].click('#call-share-source');
	await host.click('#call-chat-source');
	await host.waitForFunction(
		() => document.querySelector('#call-chat-preview video').videoWidth === 640
	);
	await screenshot('chat-share');
	await pages[1].click('#call-pause');
	await host.waitForFunction(() => !document.querySelector('#call-chat-preview video').srcObject);
	await pages[1].click('#call-pause');
	await host.waitForFunction(
		() => document.querySelector('#call-chat-preview video').videoWidth === 640
	);
	await pages[1].click('#call-stop-share');
	await videoOf(1);
	phase = 'close chat';
	await host.click('#call-chat-close');
	await released();
	phase = 'compact meeting';
	await host.click('#call-toggle');
	await videoOf(1);
	await switchTo(2);
	await screenshot('compact-phone');
	assert(
		await host.evaluate(() => {
			const header = document.querySelector('#main-header');
			return header.scrollWidth <= header.clientWidth + 1;
		}),
		'Long room names must not push actions outside the header'
	);
	await host.setViewportSize(desktop);
	await hideAndRestore(2);
	await screenshot('compact-desktop');
	phase = 'leave';
	for (const page of pages) await page.click('#call-leave');
	await released();
	assert(await host.isHidden('#call-chat-show'));
	for (const page of pages) {
		await page.waitForFunction(
			() =>
				window.checkMedia.captured.every((t) => t.readyState === 'ended') &&
				window.checkMedia.peers.every((pc) => pc.connectionState === 'closed')
		);
	}
	assert.deepEqual(errors, []);
	console.log('PASS', browser.version(), 'hidden audio, speaker switches, restore and teardown');
} catch (error) {
	console.error('FAIL', phase, error.message.split('\n')[0]);
	if (pages.length) {
		await screenshot('failure').catch(() => {});
		console.error(
			await pages[0]
				.evaluate(() => {
					const panel = document.querySelector('#call-chat-preview');
					const video = panel?.querySelector('video');
					return {
						preview: panel?.hidden === false ? 'present' : panel ? 'hidden' : 'absent',
						playing: video ? !video.paused : false,
						width: video?.videoWidth,
						tiles: document.querySelectorAll('.call-tile').length,
						speaking: document.querySelectorAll('.call-tile.is-speaking').length,
					};
				})
				.catch(() => 'Room closed')
		);
	}
	process.exitCode = 1;
} finally {
	await browser.close();
}
