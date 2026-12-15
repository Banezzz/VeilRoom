// Optional browser check against a local Worker and the built client.
// Only the input device and interruptions are simulated. The meter uses Web Audio.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { browserOptions } from './browser-test-options.mjs';

const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
function syntheticMic() {
	const Native = window.AudioContext;
	const test = (window.micLab = {
		mode: 'pause',
		tracks: [],
		contexts: [],
		resumes: 0,
		playback: 0,
	});
	window.AudioContext = class extends Native {
		constructor(options) {
			super(options);
			test.contexts.push(this);
		}
		get state() {
			return test.frozen === this && super.state !== 'closed' ? 'running' : super.state;
		}
		resume() {
			test.resumes++;
			if (test.frozen === this) {
				if (test.mode === 'frozen') return new Promise(() => {});
				test.frozen = null;
			}
			if (test.mode === 'blocked' && test.hold) return new Promise(() => {});
			return super.resume();
		}
	};
	const connect = AudioNode.prototype.connect;
	AudioNode.prototype.connect = function (node, ...args) {
		if (node === this.context.destination) test.playback++;
		return connect.call(this, node, ...args);
	};
	navigator.mediaDevices.getUserMedia = async ({ audio, video }) => {
		if (!audio || video) throw Error('Expected microphone only');
		if (test.mode === 'denied') throw new DOMException('Blocked', 'NotAllowedError');
		const ctx = test.contexts.at(-1);
		test.source ||= new Native();
		const source = test.source;
		await source.resume();
		const tone = source.createOscillator();
		const gain = source.createGain();
		gain.gain.value = test.mode === 'silent' ? 0 : 0.01;
		const out = source.createMediaStreamDestination();
		test.gain = gain;
		tone.connect(gain).connect(out);
		tone.start();
		tone.stop(source.currentTime + 20);
		const track = out.stream.getAudioTracks()[0];
		if (test.mode === 'muted') Object.defineProperty(track, 'muted', { value: true });
		test.tracks.push(track);
		if (test.mode === 'late')
			await new Promise((resolve) => {
				test.grant = resolve;
			});
		if (test.mode === 'pause' || test.mode === 'blocked') {
			await ctx.suspend();
			test.hold = true;
		}
		return out.stream;
	};
}

async function verify(name, origin) {
	const browser = await pw[name].launch({
		headless: true,
		...browserOptions(name, dir),
	});
	try {
		const page = await browser.newPage({
			...pw.devices[{ webkit: 'iPhone 15', chromium: 'Pixel 7', firefox: 'Desktop Firefox' }[name]],
			locale: 'en-US',
		});
		const errors = [];
		page.on('pageerror', (e) => errors.push(e.name));
		page.setDefaultTimeout(12000);
		await page.addInitScript(syntheticMic);
		await page.goto(origin);
		await page.fill('#userName', 'MicCheck');
		await page.fill('#roomName', randomBytes(10).toString('hex'));
		await page.fill('#password', randomBytes(16).toString('hex'));
		await page.click('#login-form .login-btn');
		await page.click('#call-toggle');
		const quick = '#call-quick-mic';
		const waitStatus = (text) =>
			page.waitForFunction(
				(value) => document.querySelector('#call-quick-mic-result').textContent.includes(value),
				text
			);
		const stopped = () =>
			page.waitForFunction(
				() =>
					micLab.tracks.every((t) => t.readyState === 'ended') &&
					micLab.contexts.every((c) => c.state === 'closed')
			);
		const mode = (value) =>
			page.evaluate((value) => {
				micLab.mode = value;
				micLab.hold = false;
			}, value);
		await page.click(quick);
		await waitStatus('Sound detected');
		assert(
			await page.evaluate(
				() => micLab.contexts.length === 1 && document.querySelector('#call-quick-volume').value > 0
			)
		);
		await page.evaluate(() => micLab.contexts[0].suspend());
		await page.waitForFunction(() => micLab.contexts[0].state === 'running' && micLab.resumes >= 3);
		await page.click(quick);
		await stopped();
		console.log('PASS', name, 'post-grant and in-test resumption, quiet input, manual stop');
		// Drive real sample changes and inspect the painted level as well as
		// the accessible value. A single nonzero frame is not a working meter.
		await mode('normal');
		await page.click(quick);
		await waitStatus('Sound detected');
		await page.waitForSelector('#call-quick-volume');
		for (const level of [0, 0.08, 0, 0.04]) {
			await page.evaluate((v) => {
				micLab.gain.gain.value = v;
			}, level);
			await page.waitForFunction((active) => {
				const meter = document.querySelector('#call-quick-volume');
				const rail = meter.parentElement;
				const width = new DOMMatrix(getComputedStyle(rail, '::before').transform).a;
				return (
					rail.offsetWidth > 0 &&
					rail.offsetHeight > 0 &&
					(active ? meter.value > 0.45 && width > 0.45 : meter.value < 0.01 && width < 0.01)
				);
			}, level > 0);
		}
		await page.evaluate(() => {
			micLab.gain.gain.value = 0;
		});
		await waitStatus('Input went quiet');
		await waitStatus('No recent sound');
		await stopped();
		console.log('PASS', name, 'repeated changes and silence after initial input');
		for (const scenario of ['clock-recovery', 'frozen']) {
			await mode(scenario);
			await page.click(quick);
			await waitStatus('Sound detected');
			const grants = await page.evaluate(async () => {
				const ctx = micLab.contexts.at(-1);
				micLab.frozen = ctx;
				await ctx.suspend();
				micLab.at = ctx.currentTime;
				return micLab.tracks.length;
			});
			if (scenario === 'frozen') {
				await waitStatus('interrupted');
			} else {
				await page.waitForFunction(() => micLab.contexts.at(-1).currentTime > micLab.at + 0.3);
				await waitStatus('Sound detected');
				await page.click(quick);
			}
			assert.equal(await page.evaluate(() => micLab.tracks.length), grants);
			await stopped();
			console.log('PASS', name, scenario, 'without reopening capture');
		}
		for (const [scenario, result] of [
			['blocked', 'interrupted'],
			['muted', 'interrupted'],
			['denied', 'Allow microphone'],
			['silent', 'No sound detected'],
		]) {
			await mode(scenario);
			await page.click(quick);
			if (scenario === 'silent') await waitStatus('No sound yet');
			await waitStatus(result);
			await stopped();
			assert.equal(await page.innerText(quick), 'Retry mic');
			console.log('PASS', name, scenario, 'and retry');
		}
		await mode('normal');
		await page.click(quick);
		await waitStatus('Sound detected');
		await page.check('#call-listen');
		await stopped();
		assert(!(await page.isVisible(quick)));
		await page.uncheck('#call-listen');
		await mode('late');
		await page.click(quick);
		await page.waitForFunction(() => !!micLab.grant);
		await page.click('#call-toggle');
		await page.evaluate(() => micLab.grant());
		await stopped();
		await page.click('#call-toggle');
		await mode('normal');
		await page.click('#call-setup-devices');
		await page.click('#call-test-mic');
		await waitStatus('Sound detected');
		assert.match(await page.innerText('#call-mic-result'), /Sound detected/);
		await page.evaluate(() => micLab.tracks.at(-1).stop());
		await waitStatus('interrupted');
		await stopped();
		if (await page.isVisible('#call-noise')) {
			await page.check('#call-noise');
			await page.click('#call-test-mic');
			await page.waitForFunction(
				() =>
					!document.querySelector('#call-volume').hidden ||
					document
						.getElementById('call-mic-result')
						.textContent.includes('noise reduction could not start')
			);
			assert(await page.isVisible('#call-volume'), 'Expected the local filter to start');
			assert(
				await page.evaluate(() => micLab.contexts.filter((c) => c.state === 'running').length === 1)
			);
			console.log('PASS', name, 'noise filter startup with one running context');
			await page.uncheck('#call-noise');
			await stopped();
			// A failed model download must never open an unfiltered mic automatically.
			await page.route('**/effects/rnnoise.wasm', (route) => route.abort(), { times: 1 });
			await page.check('#call-noise');
			await page.click('#call-test-mic');
			await page.waitForFunction(() =>
				document
					.getElementById('call-mic-result')
					.textContent.includes('noise reduction could not start')
			);
			assert(await page.isChecked('#call-noise'));
			assert.match(await page.innerText('#call-test-mic'), /Turn off AI noise reduction and retry/);
			console.log('PASS', name, 'blocked filter stops capture and requires explicit opt-out');
			await stopped();
			await page.click('#call-test-mic');
			assert(!(await page.isChecked('#call-noise')));
			await waitStatus('Sound detected');
		} else await page.click('#call-test-mic');
		await page.click('#call-devices-dialog [data-close]');
		await stopped();
		await page.click(quick);
		await waitStatus('Sound detected');
		await page.waitForFunction(() => document.querySelector('#call-quick-volume').hidden, null, {
			timeout: 18000,
		});
		await stopped();
		assert.match(await page.innerText('#call-quick-mic-result'), /Sound detected/);
		console.log('PASS', name, 'automatic stop with final result');
		assert.equal(await page.evaluate(() => micLab.playback), 0);
		assert.deepEqual(errors, []);
		console.log('PASS', name, 'listen-only, late grant, device settings, cleanup, no playback');
	} finally {
		await browser.close();
	}
}

const dir = mkdtempSync(join(tmpdir(), 'veilroom-mic-'));
let local;
try {
	local = await (
		await import('wrangler')
	).unstable_dev('worker/index.js', {
		config: 'wrangler.toml',
		port: 0,
		ip: '127.0.0.1',
		local: true,
		persistTo: dir,
		logLevel: 'error',
		experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
	});
	const engines = process.argv.slice(2);
	for (const name of engines.length ? engines : ['webkit', 'chromium']) {
		assert(['webkit', 'chromium', 'firefox'].includes(name), 'Unknown engine: ' + name);
		await verify(name, 'http://127.0.0.1:' + local.port);
	}
} finally {
	await local?.stop();
	rmSync(dir, { recursive: true, force: true });
}
