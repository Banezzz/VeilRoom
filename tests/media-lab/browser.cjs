const { chromium } = require('playwright-core'),
	fs = require('node:fs'),
	{ randomBytes } = require('node:crypto'),
	assert = require('node:assert/strict');
async function untilVerified(page, verify, arg, timeout = 26000) {
	const until = Date.now() + timeout;
	while (Date.now() < until) {
		if ((await page.evaluate(verify, arg)) === true) return;
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	throw Error('No verified media after ' + timeout + ' ms');
}
const mode = process.argv[2],
	count = Number(process.argv[3] || 2);
const [primary, backup, ...origins] = fs.readFileSync('/tmp/lab-net', 'utf8').trim().split('\n');
const cascade = process.argv[4] === 'cascade';
const gateways = [primary, backup];
if (cascade) gateways.push(origins.shift());
let ingress = process.argv[4] === 'backup' ? backup : primary;
const synthetic = fs.readFileSync('/qa/devices', 'utf8');
(async () => {
	const launch = () =>
		chromium.launch({
			executablePath: '/usr/bin/chromium',
			args: [
				'--no-sandbox',
				'--autoplay-policy=no-user-gesture-required',
				'--disable-dev-shm-usage',
			],
		});
	const browsers = [await launch()];
	let measured = 0;
	const renewed = new Set();
	const pages = [],
		bad = [],
		errors = [];
	try {
		const room = randomBytes(10).toString('hex'),
			pw = randomBytes(14).toString('hex');
		for (let i = 0; i < count; i++) {
			if (i && count > 10 && i % 4 === 0) browsers.push(await launch());
			const p = await browsers
				.at(-1)
				.newPage({ viewport: { width: 1300, height: 850 }, locale: 'en-US' });
			pages.push(p);
			if (process.argv[4] === 'recover')
				await p.addInitScript(() => {
					const Socket = window.WebSocket;
					window.WebSocket = class extends Socket {
						constructor(...args) {
							super(...args);
							window.labSocket = this;
						}
					};
				});
			p.setDefaultTimeout(22000);
			p.on('pageerror', (e) => errors.push(e.name));
			p.on('response', async (r) => {
				if (!r.url().includes('/api/calls')) return;
				if (r.url().endsWith('/renew') && r.ok()) renewed.add(i);
				const path = r.url().split('/').at(-1);
				if (!r.ok())
					console.log(
						'response',
						i,
						r.url().includes('/tracks/') ? 'track' : 'seat',
						path,
						r.status()
					);
				try {
					const raw = await r.text();
					if (
						origins.some((origin) => raw.includes(origin)) ||
						raw.includes('media-edge') ||
						raw.includes('ORIGIN_KEY')
					)
						bad.push(path);
					const data = JSON.parse(raw);
					if (path === 'report' && data.ok) {
						const values = r.request().postDataJSON().values;
						if (values.some((v) => v && v[2] < 8)) measured++;
					}
					if (
						data.answers &&
						data.answers.filter(Boolean).some((d) =>
							d.sdp
								.split('\r\n')
								.filter((l) => l.startsWith('a=candidate:'))
								.some((l) => !gateways.includes(l.split(' ')[4]))
						)
					)
						bad.push('probe address');
					if (data.sessionDescription) {
						const candidates = data.sessionDescription.sdp
							.split('\r\n')
							.filter((l) => l.startsWith('a=candidate:'));
						if (
							!candidates.length ||
							candidates.some(
								(l) =>
									!gateways.includes(l.split(' ')[4]) ||
									(!cascade && process.argv[4] !== 'handover' && l.split(' ')[4] !== ingress)
							)
						)
							bad.push('not ingress');
					}
				} catch {}
			});
			if (cascade)
				await p.addInitScript(() => {
					window.peakConnected = 0;
					setInterval(() => {
						window.peakConnected = Math.max(
							window.peakConnected,
							window.checkMedia?.peers?.filter((p) => p.connectionState === 'connected').length || 0
						);
					}, 20);
				});
			if (cascade)
				await p.route('**/api/calls/probe/report', (route) => {
					// Emulate three geographic clusters only in the reported path estimates.
					const values = gateways.map((_, j) => (j === i % 3 ? [15, 1, 0] : [300, 10, 0]));
					return route.continue({ postData: JSON.stringify({ values }) });
				});
			await p.goto('http://localhost');
			await p.evaluate('(function syntheticDevices' + synthetic + ')()');
			await p.fill('#userName', 'Peer' + i);
			await p.fill('#roomName', room);
			await p.fill('#password', pw);
			if (!i && count !== 6) {
				await p.click('.room-policy-open');
				await p.selectOption('#room-mode', mode);
				await p.selectOption('#room-kind', 'standard');
				await p.click('.room-policy [value=apply]');
			}
			await p.click('#login-form .login-btn');
			await p.click('#call-toggle');
			await p.waitForSelector('#call-ready');
			await p.check('#call-video');
			await p.click('#call-join');
			await p.waitForSelector('#call-panel[data-phase=active]');
			console.log('joined', i);
			if (count === 6 && i === 3) {
				for (const member of pages)
					await untilVerified(
						member,
						async () => (await checkMedia.audio()).filter((v) => v > 0).length >= 3
					);
				console.log('PASS four callers before two late arrivals');
			}
		}
		if (cascade) {
			for (const [i, p] of pages.entries()) {
				await untilVerified(
					p,
					async (addr) => {
						const pcs = checkMedia.peers.filter((pc) => pc.connectionState === 'connected');
						if (pcs.length < 2) return false;
						let heard = 0;
						for (const pc of pcs) {
							const stats = await pc.getStats();
							const pair = [...stats.values()].find(
								(r) => r.type === 'transport' && r.selectedCandidatePairId
							);
							if (
								stats.get(stats.get(pair?.selectedCandidatePairId)?.remoteCandidateId)?.address !==
								addr
							)
								return false;
							heard += [...stats.values()].filter(
								(r) => r.type === 'inbound-rtp' && r.kind === 'audio' && r.totalAudioEnergy > 0
							).length;
						}
						return heard >= 5;
					},
					gateways[i % 3],
					65000
				);
			}
			for (const page of pages)
				assert(
					await page.evaluate(() => window.peakConnected >= 3),
					'Old and new connections must overlap'
				);
			console.log(
				'PASS three actual ICE gateways, 30 decoded audio paths and overlapping transports'
			);
		}
		for (const p of pages) {
			await p.waitForFunction(() =>
				Array.from(document.querySelectorAll('.call-tile[data-local=false] video')).some(
					(v) => v.videoWidth > 0 && v.currentTime > 0.5
				)
			);
			await untilVerified(
				p,
				async (n) => (await checkMedia.audio()).filter((x) => x > 0).length >= n,
				count - 1
			);
			if (count >= 10) {
				await untilVerified(
					p,
					async (n) => {
						let received = 0;
						for (const pc of checkMedia.peers.filter((c) => c.connectionState === 'connected')) {
							for (const item of (await pc.getStats()).values()) {
								if (
									item.kind === 'audio' &&
									item.type === 'inbound-rtp' &&
									item.totalAudioEnergy > 0
								)
									received++;
							}
						}
						return received >= n;
					},
					count - 1
				);
			}
			const info = await p.evaluate(async () => {
				const results = [];
				for (const pc of checkMedia.peers.filter((p) => p.connectionState === 'connected')) {
					const stats = await pc.getStats();
					const selected = [...stats.values()].find(
						(v) => v.type === 'transport' && v.selectedCandidatePairId
					);
					const pair = stats.get(selected?.selectedCandidatePairId);
					results.push([
						stats.get(pair?.localCandidateId)?.candidateType,
						stats.get(pair?.remoteCandidateId)?.address,
					]);
				}
				return results;
			});
			assert(info.length);
			assert(
				info.every(
					([type, addr]) =>
						(mode !== 'relay' || type === 'relay') &&
						addr === (cascade ? gateways[pages.indexOf(p) % 3] : ingress)
				),
				'unexpected ICE path'
			);
		}
		console.log(
			'received camera and microphone in both directions, only expected ingress visible',
			count
		);
		if (process.argv[4] === 'soak') {
			const start = Date.now();
			for (let i = 1; i <= 56; i++) {
				await new Promise((r) => setTimeout(r, 60000));
				for (const page of pages) {
					assert.equal(await page.getAttribute('#call-panel', 'data-phase'), 'active');
					await untilVerified(page, async () => {
						const sum = async () => (await checkMedia.audio()).reduce((s, x) => s + (x || 0), 0);
						const v = document.querySelector('.call-tile[data-local=false] video');
						const a = await sum(),
							t = v?.currentTime;
						await new Promise((r) => setTimeout(r, 400));
						return v?.currentTime > t && (await sum()) > a;
					});
				}
				if (i % 5 === 0 || i === 56)
					console.log('verified minutes', mode, i, 'renewals', renewed.size);
			}
			assert.equal(renewed.size, count);
			console.log('PASS lease boundary', mode, Math.round((Date.now() - start) / 1000));
		}
		const [a, z] = pages;
		if (process.argv[4] === 'layers') {
			await untilVerified(a, async () => {
				for (const pc of checkMedia.peers)
					if (pc.connectionState === 'connected') {
						const sizes = [...(await pc.getStats()).values()]
							.filter((v) => v.type === 'outbound-rtp' && v.kind === 'video' && v.framesEncoded > 0)
							.map((v) => v.frameWidth);
						if (sizes.length === 2 && Math.max(...sizes) > Math.min(...sizes)) return true;
					}
				return false;
			});
			await a.click('#call-focus');
			await a.waitForFunction(
				() =>
					[...document.querySelectorAll('.call-tile[data-local=false] video')].filter(
						(v) => v.videoWidth > 0 && v.videoWidth <= 160
					).length === 3
			);
			await a.click('#call-speaker');
			await a.waitForFunction(() =>
				[...document.querySelectorAll('.call-tile[data-local=false] video')].some(
					(v) => v.videoWidth >= 300
				)
			);
			console.log('PASS dual senders, gallery previews and full speaker video');
		}

		await a.click('#call-share');
		await a.check('#call-share-audio');
		await a.click('#call-share-source');
		await z.waitForFunction(
			() => document.querySelector('#call-content video')?.videoWidth === 640
		);
		await a.waitForFunction(
			(n) => document.querySelector('.delivery-receipt')?.textContent.includes(n + '/' + n),
			count - 1
		);
		if (process.argv[4] === 'handover') {
			ingress = backup;
			assert.notEqual(primary, backup);
			fs.writeFileSync('/tmp/ready-' + mode + count, 'ready');
			for (const page of pages)
				await untilVerified(
					page,
					async (addr) => {
						const connected = checkMedia.peers.filter((pc) => pc.connectionState === 'connected');
						if (!connected.length) return false;
						let incoming = false;
						for (const pc of connected) {
							const stats = await pc.getStats();
							if (
								[...stats.values()].some(
									(x) => x.type === 'inbound-rtp' && x.kind === 'audio' && x.totalAudioEnergy > 0
								)
							)
								incoming = true;
							const pair = [...stats.values()].find(
								(v) => v.type === 'transport' && v.selectedCandidatePairId
							);
							if (
								stats.get(stats.get(pair?.selectedCandidatePairId)?.remoteCandidateId)?.address !==
								addr
							)
								return false;
						}
						return (
							incoming &&
							Array.from(document.querySelectorAll('.call-tile[data-local=false] video')).some(
								(v) => v.videoWidth > 0 && v.currentTime > 0.5
							)
						);
					},
					backup,
					49000
				);
			await z.waitForFunction(
				() => document.querySelector('#call-content video')?.videoWidth === 640
			);
			console.log('PASS live handover', mode);
		}
		if (process.argv[4] === 'recover') {
			const before = await a.evaluate(() => checkMedia.captured.length);
			await a.click('#call-mute');
			await a.evaluate(() => window.labSocket.close(1000));
			await a.waitForFunction(() => !document.querySelector('#call-reconnect').hidden);
			await a.waitForFunction(
				() =>
					document.querySelector('#call-panel').dataset.phase === 'active' &&
					document.querySelector('#call-reconnect').hidden
			);
			await untilVerified(
				z,
				async () => {
					const video = document.querySelector('#call-content video');
					if (!video?.srcObject) return false;
					const t = video.currentTime;
					await new Promise((r) => setTimeout(r, 400));
					return video.videoWidth === 640 && video.currentTime > t;
				},
				35000
			);
			assert.equal(await a.evaluate(() => checkMedia.captured.length), before);
			assert(
				await a.evaluate(() =>
					checkMedia.captured
						.filter((t) => t.kind === 'audio' && t.readyState === 'live')
						.some((t) => !t.enabled)
				)
			);
			await a.click('#call-mute');
			console.log('PASS interrupted signaling and same-call recovery with muted input and screen');
			await a.evaluate(() => {
				const raw = checkMedia.captured.find((t) => t.kind === 'audio' && t.readyState === 'live');
				raw.stop();
				raw.dispatchEvent(new Event('ended'));
				navigator.mediaDevices.enumerateDevices = async () => [
					{ kind: 'audioinput', deviceId: 'replacement' },
				];
				navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
			});
			await a.waitForFunction(
				(size) =>
					checkMedia.captured.length > size &&
					checkMedia.captured.at(-1).kind === 'audio' &&
					!checkMedia.captured.at(-1).enabled,
				before
			);
			await a.waitForFunction(() => !document.querySelector('#call-mute').disabled);
			await a.click('#call-mute');
			await untilVerified(z, async () => {
				const sum = async () => (await checkMedia.audio()).reduce((a, v) => a + (v || 0), 0);
				const old = await sum();
				await new Promise((r) => setTimeout(r, 450));
				return (await sum()) > old;
			});
			console.log('PASS replacement microphone starts muted and resumes sound on demand');
		}
		await a.click('#call-pause');
		await z.waitForFunction(
			() =>
				!document.querySelector('#call-content video')?.srcObject &&
				!document.querySelector('#call-content audio')?.srcObject
		);
		await a.click('#call-pause');
		await z.waitForFunction(
			() => document.querySelector('#call-content video')?.videoWidth === 640
		);
		await a.click('#call-stop-share');
		await z.waitForFunction(() => !document.querySelector('#call-content video')?.srcObject);
		console.log('screen with audio, pause and restore OK');
		if (process.env.TEST_PROBES === '1')
			assert.equal(measured, count, 'Each caller must measure at least one active path');
		assert.equal(bad.length, 0);
		assert.equal(errors.length, 0);
		for (const [i, p] of pages.entries()) {
			console.log('leaving', i);
			await p.click('#call-leave', { timeout: 2000 });
			await new Promise((r) => setTimeout(r, 1500));
			for (const peer of pages.slice(i + 1))
				assert.equal(await peer.getAttribute('#call-panel', 'data-phase'), 'active');
		}
		console.log('PASS', mode, count);
	} catch (e) {
		console.error(
			'Media verification failed:',
			mode,
			count,
			e.name,
			bad.length,
			errors.length,
			e.stack?.split('\n').find((l) => l.includes('browser.cjs'))
		);
		for (const p of pages)
			console.error(
				'decoded',
				await p
					.evaluate(async () => {
						const audio = await checkMedia.audio();
						const q = await Promise.all(
							checkMedia.peers
								.filter((pc) => pc.connectionState === 'connected')
								.map(async (pc) =>
									[...(await pc.getStats()).values()]
										.filter((v) => v.type === 'inbound-rtp' && v.kind === 'audio')
										.map((a) => a.packetsReceived)
								)
						);
						const tx = [];
						for (const pc of checkMedia.peers.filter((p) => p.connectionState === 'connected')) {
							const st = await pc.getStats();
							tx.push(
								[...st.values()]
									.filter((x) => x.type === 'outbound-rtp' && x.kind === 'audio')
									.map((x) => x.packetsSent)
							);
						}
						return [
							audio.length,
							audio.filter((v) => v > 0).length,
							q.flat().filter((n) => n > 0).length,
							document.querySelectorAll('.call-tile').length,
							tx.flat().join(),
							checkMedia.captured.map((t) => t.readyState).join(),
						];
					})
					.catch(() => null)
			);
		for (const page of pages)
			console.error(
				await page
					.evaluate(() => [
						document.querySelector('#call-panel')?.dataset.phase,
						checkMedia.peers.map((p) => p.connectionState),
						document.querySelector('#call-reconnect')?.hidden,
					])
					.catch(() => null)
			);
		process.exitCode = 1;
	} finally {
		await Promise.all(browsers.map((b) => b.close()));
	}
})();
