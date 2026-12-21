// Run only inside the disposable QA container. Capture devices are synthetic;
// signaling, encryption, media negotiation, decoding and playback are real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { chromium } = require('playwright-core');
const [count, failures, standby, expected, rich, grid, hold] = process.argv.slice(2).map(Number);
const ingress = fs.readFileSync('/tmp/lab-net', 'utf8').trim().split('\n');
const pages = [],
	browsers = [],
	failed = new Set(),
	http = {};
let phase = 'boot',
	pageErrors = 0;
const log = (event, data) => console.log(JSON.stringify({ event, phase, ...data }));

// This function runs in the browser. No captured media leaves the isolated lab.
function devices({ i, rich }) {
	const lab = (window.lab = { peers: [], tracks: [], ids: new WeakMap(), seq: 0 });
	const Peer = window.RTCPeerConnection;
	window.RTCPeerConnection = class extends Peer {
		constructor(...args) {
			super(...args);
			lab.peers.push(this);
		}
	};
	async function capture(options, display = false) {
		const s = new MediaStream();
		if (options.audio) {
			const ctx = new AudioContext(),
				src = ctx.createOscillator(),
				g = ctx.createGain(),
				out = ctx.createMediaStreamDestination();
			src.frequency.value = display ? 1040 : 285 + 27 * i;
			g.gain.value = 0.16;
			src.connect(g).connect(out);
			src.start();
			await ctx.resume();
			s.addTrack(out.stream.getAudioTracks()[0]);
		}
		if (options.video) {
			const c = document.createElement('canvas'),
				w = display ? 640 : 320,
				h = (w * 9) / 16,
				scale = rich ? 2 : 1;
			c.width = w * scale;
			c.height = h * scale;
			const g = c.getContext('2d', { alpha: false });
			g.scale(scale, scale);
			let tick = 0;
			const draw = () => {
				g.fillStyle = 'hsl(' + i * 19 + ' 60% 36%)';
				g.fillRect(0, 0, w, h);
				if (rich) {
					for (let j = 0; j < 20; j++) {
						g.fillStyle = 'hsl(' + ((i * 29 + j * 7 + tick / 2) % 360) + ' 45% ' + (30 + j) + '%)';
						g.fillRect(j * 3 + Math.cos(0.029 * tick + j * 0.6) * 53, (j * h) / 20, w, h / 20 + 1);
					}
					for (let k = 0; k < 7; k++) {
						g.strokeStyle = 'hsl(' + (k * 35 + 27) + ' 70% 85%)';
						g.beginPath();
						for (let j = 0; j < w; j += 4)
							g.lineTo(
								j,
								h *
									(0.55 +
										0.26 * Math.sin(0.04 * j + 0.02 * tick + k * 0.18) +
										0.07 * Math.cos(0.11 * j - 0.05 * tick + k * 0.11))
							);
						g.stroke();
					}
					g.fillStyle = 'white';
					g.font = '12px monospace';
					if (display)
						for (let k = 0; k < 13; k++)
							g.fillText(
								'Sample ' + k + '  0123456789  ' + (tick + k),
								28,
								120 + k * 16 + (tick % 16)
							);
				}
				g.fillStyle = 'white';
				g.fillRect((tick * 10) % (w - 28), h / 2, 28, 50);
				if (display)
					for (let bit = 0; bit < 12; bit++) {
						g.fillStyle = (tick >> bit) & 1 ? 'white' : 'black';
						g.fillRect(20 + bit * 50, 25, 40, 60);
					}
				tick++;
			};
			draw();
			const track = c.captureStream(rich ? 15 : 8).getVideoTracks()[0];
			const timer = setInterval(
				() => (track.readyState === 'ended' ? clearInterval(timer) : draw()),
				rich ? 67 : 125
			);
			s.addTrack(track);
		}
		lab.tracks.push(...s.getTracks());
		return s;
	}
	navigator.mediaDevices.getUserMedia = (opts) => capture(opts);
	navigator.mediaDevices.getDisplayMedia = (opts) => capture(opts, true);
}

async function sample(ingress) {
	const lab = window.lab,
		stats = new Map(),
		paths = [];
	for (const pc of lab.peers) {
		if (pc.connectionState !== 'connected' || !pc.getTransceivers().length) continue;
		const m = await pc.getStats(),
			list = [...m.values()];
		if (pc.connectionState !== 'connected') continue;
		const pair = m.get(
			list.find((t) => t.type === 'transport' && t.selectedCandidatePairId)?.selectedCandidatePairId
		);
		const remote = m.get(pair?.remoteCandidateId);
		const index = ingress.indexOf(remote?.address);
		let sent = 0,
			received = 0;
		for (const v of list) {
			if (v.type === 'outbound-rtp') sent += v.bytesSent || 0;
			if (v.type === 'inbound-rtp') {
				received += v.bytesReceived || 0;
				if (v.trackIdentifier) stats.set(v.trackIdentifier, v);
			}
		}
		const tcp = m.get(pair?.localCandidateId)?.relayProtocol === 'tcp';
		paths.push({ node: index + 1, sent, received, tcp });
	}
	function media(el, screen = false) {
		const video = el?.tagName === 'VIDEO';
		const track = video
			? el.srcObject?.getVideoTracks()?.[0]
			: el?.srcObject?.getAudioTracks()?.[0];
		if (!track || track.readyState !== 'live' || track.muted || el.paused) return null;
		if (!lab.ids.has(track)) lab.ids.set(track, ++lab.seq);
		const stat = stats.get(track.id);
		const value = video ? stat?.framesDecoded : stat?.totalAudioEnergy;
		const row = { id: lab.ids.get(track), value, time: el.currentTime };
		if (screen && el.videoWidth && el.readyState >= 2) {
			const c = (lab.canvas ??= document.createElement('canvas'));
			c.width = 128;
			c.height = 72;
			const g = c.getContext('2d', { willReadFrequently: true });
			g.drawImage(el, 0, 0, 128, 72);
			const pixels = g.getImageData(0, 11, 128, 1).data;
			row.token = Array.from({ length: 12 }, (_, bit) =>
				pixels[4 * (8 + bit * 10)] > 128 ? 1 : 0
			).join('');
		}
		return row;
	}
	const remote = [...document.querySelectorAll('.call-tile[data-local=false]')];
	return {
		active: document.querySelector('#call-panel')?.dataset.phase === 'active',
		paths,
		audio: remote.map((t) => media(t.querySelector('audio'))).filter(Boolean),
		video: remote.map((t) => media(t.querySelector('video'))).filter(Boolean),
		screen: media(document.querySelector('#call-content video'), true),
		tab: media(document.querySelector('#call-content audio')),
	};
}
function moving(a, b) {
	return a && b && a.id === b.id && b.value > a.value && b.time > a.time;
}
function advancing(a, b) {
	return new Set(b.filter((x) => a.some((y) => moving(y, x))).map((x) => x.id)).size;
}
function status(previous, current) {
	const routes = new Set();
	let tcpReceivers = 0,
		tcpPublishers = 0;
	let audio = 0,
		video = 0,
		cameras = 0,
		screen = 0,
		tab = 0,
		connected = 0;
	const spareSets = [];
	for (const [i, s] of current.entries()) {
		const old = previous[i];
		// Bound each receiver independently. Extra elements on one page can
		// never compensate for a missing track on another.
		audio += Math.min(count - 1, advancing(old.audio, s.audio));
		const frames = advancing(old.video, s.video);
		video += Math.min(count - 1, frames);
		if (frames) cameras++;
		if (
			i &&
			moving(old.screen, s.screen) &&
			old.screen.token &&
			s.screen.token &&
			old.screen.token !== s.screen.token
		)
			screen++;
		if (i && moving(old.tab, s.tab)) tab++;
		const live = s.paths.filter((p) => p.sent || p.received);
		if (live.some((p) => p.tcp && p.received)) tcpReceivers++;
		if (live.some((p) => p.tcp && p.sent)) tcpPublishers++;
		const nodes = new Set(live.map((p) => p.node));
		for (const n of nodes) routes.add(n);
		if (
			s.active &&
			nodes.size === 1 &&
			live.every((p) => p.node > 0 && !failed.has(p.node)) &&
			live.some((p) => p.sent) &&
			live.some((p) => p.received)
		)
			connected++;
		const idle = s.paths.filter((p) => !p.sent && !p.received && !failed.has(p.node) && p.node > 0);
		spareSets.push(
			ingress
				.map((_, j) => j + 1)
				.filter((n) => !nodes.has(n) && idle.filter((p) => p.node === n).length === 2)
		);
	}
	const spares = spareSets[0].filter((n) => spareSets.every((ss) => ss.includes(n)));
	const route = routes.size === 1 && connected === count ? [...routes][0] : null;
	return {
		connected,
		route,
		spares,
		audio,
		video,
		cameras,
		screen,
		tab,
		tcpReceivers,
		tcpPublishers,
	};
}
// Compare each new track with its earliest sample in the same rolling
// window. Never use counters from the previous gateway or count a first
// frame without subsequent decoded progress. Keep the full-window check.
function firstOnRoute(history, current, route) {
	return current.map((s, i) => {
		const samples = history.filter((x) => x.route === route).map((x) => x.frames[i]);
		// A live receiver can precede its first stats report or decoded
		// image. An absent counter or marker cannot be a baseline.
		const first = (role, v) =>
			v &&
			samples
				.map((x) => x[role])
				.find((x) => x?.id === v.id && Number.isFinite(x.value) && (role !== 'screen' || x.token));
		return {
			audio: samples.flatMap((x) => x.audio),
			video: samples.flatMap((x) => x.video),
			screen: first('screen', s.screen),
			tab: first('tab', s.tab),
		};
	});
}
const read = () => Promise.all(pages.map((p) => p.evaluate(sample, ingress)));
async function stable(
	label,
	{ sharing = false, gallery = false, minSpares = 0, timeout = 50000, start = Date.now() } = {}
) {
	phase = label;
	const all = count * (count - 1),
		history = [];
	// Use the same per-track progress check on presentation transitions
	// and failover. Always keep the original full-window acceptance check.
	const stopped = phase === 'post-share';
	const transition = sharing || stopped;
	let playbackSince = 0;
	let mediaSince = 0,
		activeRoute = null,
		since = 0,
		linked = 0,
		lastLog = 0,
		current;
	while (Date.now() - start < timeout + hold - 5500) {
		const frames = await read(),
			t = Date.now();
		// A blocked renderer cannot prove sustained playback during a gap.
		if (history.length && t - history.at(-1).t > 2500) {
			playbackSince = mediaSince = since = 0;
			history.length = 0;
		}
		history.push({ frames, t });
		while (history.length > 1 && t - history[1].t >= 1600) history.shift();
		current = status(history[0].frames, frames);
		if (current.route && !linked) linked = t - start;
		if (activeRoute !== current.route) {
			playbackSince = mediaSince = since = 0;
			activeRoute = current.route;
		}
		history.at(-1).route = current.route;
		const progress =
			transition && current.route
				? status(firstOnRoute(history, frames, current.route), frames)
				: null;
		if (
			progress &&
			progress.audio === all &&
			progress.cameras === count &&
			(stopped
				? frames.slice(1).every((f) => !f.screen && !f.tab)
				: progress.screen === count - 1 && progress.tab === count - 1)
		)
			playbackSince ||= t;
		else playbackSince = 0;
		const playing =
			current.route &&
			current.audio === all &&
			current.cameras === count &&
			(!gallery || current.video === all) &&
			(!stopped || frames.slice(1).every((f) => !f.screen && !f.tab)) &&
			(standby || current.spares.length === 0) &&
			(!sharing || (current.screen === count - 1 && current.tab === count - 1));
		// Do not charge an otherwise uninterrupted media window for the
		// asynchronous spare setup. Still require the full combined hold.
		if (playing) mediaSince ||= t;
		else mediaSince = 0;
		const pass = playing && current.spares.length >= minSpares;
		if (t - lastLog > 4500 || (transition && t - start < 5000)) {
			log('sample', {
				elapsed: t - start,
				...current,
				http,
				...(progress
					? { playback: [progress.audio, progress.cameras, progress.screen, progress.tab] }
					: {}),
			});
			lastLog = t;
		}
		if (pass) {
			since ||= t;
			if (t - since >= hold) {
				log('sustained', {
					...current,
					linkedMs: linked,
					...(transition
						? {
								playbackMs: playbackSince ? playbackSince - start : null,
								playbackHeldMs: playbackSince ? t - playbackSince : 0,
							}
						: {}),
					mediaMs: mediaSince - start,
					completeMs: since - start,
					heldMs: t - since,
				});
				return current;
			}
		} else since = 0;
		await wait(transition && t - start < 5500 ? 120 : 430);
	}
	log('timeout', { ...current, http });
	throw Error('media deadline');
}
async function run() {
	const room = randomBytes(12).toString('hex'),
		secret = randomBytes(24).toString('hex');
	const proof = await (await fetch('http://localhost/api/calls/release')).json();
	assert.equal(proof.total, 3);
	assert.equal(proof.matching, 3);
	phase = 'lobby';
	for (let i = 0; i < count; i++) {
		if (i % 4 === 0)
			browsers.push(
				await chromium.launch({
					executablePath: '/usr/bin/chromium',
					headless: true,
					args: [
						'--no-sandbox',
						'--disable-dev-shm-usage',
						'--disable-background-timer-throttling',
						'--disable-renderer-backgrounding',
						'--disable-backgrounding-occluded-windows',
						'--use-fake-device-for-media-stream',
						'--autoplay-policy=no-user-gesture-required',
					],
				})
			);
		const p = await browsers
			.at(-1)
			.newPage({ locale: 'en-US', viewport: { width: 1440, height: 900 } });
		pages.push(p);
		p.on('pageerror', () => pageErrors++);
		p.on('response', async (res) => {
			const path = new URL(res.url()).pathname;
			if (path === '/api/calls/probe') {
				const answers = res.ok() ? await res.json().catch(() => null) : null;
				log('probe', { i, code: res.status(), slots: answers?.answers?.map(Boolean) });
			}
			if (path === '/api/calls/probe/report') {
				log('report', {
					i,
					code: res.status(),
					slots: res.request().postDataJSON()?.values?.map(Boolean),
				});
			}

			if (!res.ok() && new URL(res.url()).pathname.startsWith('/api/calls/'))
				http[res.status()] = (http[res.status()] || 0) + 1;
		});
		await p.addInitScript(devices, { i, rich });
		await p.goto('http://localhost');
		if (i) await p.click('[data-tab=join]');
		for (const [id, v] of [
			['userName', 'Peer' + i],
			['roomName', room],
			['password', secret],
		])
			await p.fill('#' + id, v);
		if (!i) {
			await p.click('.room-policy-open');
			await p.selectOption('#room-mode', 'sfu');
			await p.click('.room-policy [value=apply]');
		}
		await p.click('#login-form .login-btn');
		await p.waitForSelector('#call-toggle');
		if (!(await p.isVisible('#call-ready'))) await p.click('#call-toggle');
		await p.waitForSelector('#call-ready');
		await p.check('#call-measure');
		await p.setChecked('#call-standby', !!standby);
		await p.setChecked('#call-start-muted', false);
		await p.check('#call-video');
	}
	phase = 'admission';
	const join = async (p) => {
		await p.click('#call-join');
		await p.waitForSelector('#call-panel[data-phase=active]', { timeout: 55000 });
	};
	const [host, ...guests] = pages;
	await join(host);
	await Promise.all(
		guests.map(async (p, i) => {
			await wait(i * 1000);
			await join(p);
		})
	);
	log('joined', { count });
	await stable('speaker', { minSpares: expected, timeout: 75000 });
	if (grid) {
		await Promise.all(pages.map((p) => p.click('#call-focus')));
		await stable('grid', { gallery: true });
		await Promise.all(pages.map((p) => p.click('#call-speaker')));
		await stable('speaker-after-grid');
	}
	phase = 'share';
	await host.click('#call-share');
	await host.check('#call-share-audio');
	const click = Date.now();
	await host.click('#call-share-source');
	await host.waitForSelector('#call-stop-share');
	log('share-local', { elapsed: Date.now() - click });
	let active = await stable('sharing', { sharing: true, minSpares: expected });
	for (let k = 1; k <= failures; k++) {
		const id = active.route;
		assert(id && !failed.has(id));
		failed.add(id);
		phase = 'outage-' + k;
		log('cut', { id, standbys: active.spares });
		const start = Date.now();
		fs.writeFileSync('/tmp/request', String(id));
		fs.renameSync('/tmp/request', '/tmp/cut-' + k);
		while (!fs.existsSync('/tmp/down-' + k)) {
			assert(Date.now() - start < 7000, 'missing outage acknowledgment');
			await wait(50);
		}
		log('cut-ack', { elapsed: Date.now() - start });
		const prior = active;
		active = await stable('recovery-' + k, { sharing: true, start, timeout: 65000 });
		log('takeover', { id: active.route, reserved: prior.spares.includes(active.route) });
	}
	phase = 'stop-share';
	const stopStart = Date.now();
	await host.click('#call-stop-share');
	await Promise.all(
		guests.map((p) =>
			p.waitForFunction(
				() =>
					!document.querySelector('#call-content video')?.srcObject &&
					!document.querySelector('#call-content audio')?.srcObject
			)
		)
	);
	await stable('post-share', { start: stopStart });
	assert.equal(pageErrors, 0);
}
async function close() {
	const ended = await Promise.allSettled(
		pages.map(async (p) => {
			if (await p.isVisible('#call-leave')) await p.click('#call-leave', { timeout: 5000 });
			await p.waitForFunction(
				() =>
					window.lab.tracks.every((t) => t.readyState === 'ended') &&
					window.lab.peers.every((pc) => pc.connectionState === 'closed'),
				null,
				{ timeout: 9000 }
			);
		})
	);
	await Promise.all(browsers.map((b) => b.close()));
	const released = ended.filter((r) => r.status === 'fulfilled').length;
	log('closed', { released, count: ended.length, http, pageErrors });
	assert.equal(released, ended.length);
}
run()
	.catch((err) => {
		log('FAIL', { error: err.name, http, pageErrors });
		process.exitCode = 1;
	})
	.finally(close)
	.catch((err) => {
		log('FAIL cleanup', { error: err.name });
		process.exitCode = 1;
	});
