import assert from 'node:assert/strict';

// Only replace capture devices. Real Chrome WebRTC, encryption, ICE, codecs, audio
// playback, room membership, and the Worker relay run through their production paths.
function syntheticDevices() {
	const captured = [];
	const peers = [];
	const Peer = window.RTCPeerConnection;
	window.RTCPeerConnection = class extends Peer {
		constructor(config) {
			// No external STUN traffic for this loopback-only test.
			super({ ...config, iceServers: [] });
			peers.push(this);
		}
	};
	async function capture({ audio, video }, screen = false) {
		const stream = new MediaStream();
		if (audio) {
			const ctx = new AudioContext();
			const src = ctx.createOscillator();
			const output = ctx.createMediaStreamDestination();
			src.connect(output);
			src.start();
			stream.addTrack(output.stream.getAudioTracks()[0]);
		}
		if (video) {
			const canvas = document.createElement('canvas');
			canvas.width = screen ? 640 : 320;
			canvas.height = 180;
			const ctx = canvas.getContext('2d');
			const track = canvas.captureStream(12).getVideoTracks()[0];
			const timer = setInterval(() => {
				if (track.readyState !== 'live') return clearInterval(timer);
				ctx.fillStyle = screen ? '#87592a' : '#205061';
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				ctx.fillStyle = '#fff';
				ctx.fillRect((Date.now() / 8) % 300, 40, 30, 100);
			}, 80);
			stream.addTrack(track);
		}
		captured.push(...stream.getTracks());
		return stream;
	}
	navigator.mediaDevices.getUserMedia = (options) => capture(options);
	navigator.mediaDevices.getDisplayMedia = (options) => capture(options, true);
	window.checkMedia = {
		captured,
		peers,
		async audio() {
			const results = [];
			for (const pc of peers) {
				for (const item of (await pc.getStats()).values()) {
					if (item.type === 'inbound-rtp' && item.kind === 'audio')
						results.push(item.totalAudioEnergy);
				}
			}
			return results;
		},
	};
}

export async function verifyCalls(pages, timeout, screenshot) {
	const [alice, bob, carol] = pages;
	const click = (page, id) => page.eval(`document.getElementById('call-${id}').click()`);
	const wait = (page, test) => page.waitFor(test, timeout, test);
	const remote = '.call-tile[data-local=false]';
	for (const page of pages) {
		await page.eval(`(${syntheticDevices.toString()})()`);
	}
	for (const page of pages) {
		await click(page, 'toggle');
		assert.equal(await page.eval("document.querySelector('#call-mode').value"), 'direct');
		assert.equal(await page.eval("document.querySelector('#call-join').disabled"), true);
		assert.equal(await page.eval('checkMedia.captured.length + checkMedia.peers.length'), 0);
		await click(page, 'consent');
		await click(page, 'join');
		await wait(page, "document.querySelector('#call-panel').dataset.phase === 'active'");
		if (page === alice) await wait(bob, "document.querySelector('#call-mode').disabled");
	}
	const audio = [];
	for (const page of pages) {
		await wait(page, `document.querySelectorAll('${remote}[data-connected=true]').length === 2`);
		await wait(
			page,
			`[...document.querySelectorAll('${remote} audio')].every(el => el.currentTime > 0.3)`
		);
		const energy = await page.eval('checkMedia.audio()');
		assert.equal(energy.length, 2);
		assert.ok(energy.every((e) => e > 0));
		audio.push(energy);
	}
	await click(alice, 'mute');
	await wait(
		bob,
		`[...document.querySelectorAll('${remote}')].some(el => el.innerText.includes('AliceE2E') && /muted/i.test(el.innerText))`
	);
	assert.equal(await alice.eval('checkMedia.captured[0].enabled'), false);
	await click(alice, 'mute');
	for (const page of pages) await click(page, 'camera');
	// Exercise both the offerer and answerer, including late camera activation.
	for (const page of pages) {
		await wait(
			page,
			`[...document.querySelectorAll('${remote} video')].filter(el => el.videoWidth === 320 && el.currentTime > 0).length === 2`
		);
	}
	await click(bob, 'camera');
	await click(carol, 'camera');
	await wait(
		bob,
		`[...document.querySelectorAll('${remote} video')].some(el => el.videoWidth === 320 && el.currentTime > 0)`
	);
	await click(alice, 'share');
	await wait(
		carol,
		`[...document.querySelectorAll('${remote} video')].some(el => el.videoWidth === 640)`
	);
	if (screenshot) await bob.screenshot(screenshot);
	await click(alice, 'share');
	await wait(bob, `[...document.querySelectorAll('${remote} video')].every(el => !el.srcObject)`);
	await click(alice, 'leave');
	await wait(bob, `document.querySelectorAll('${remote}').length === 1`);
	await carol.send('Page.reload');
	await wait(bob, `document.querySelectorAll('${remote}').length === 0`);
	await click(bob, 'leave');
	for (const page of [alice, bob]) {
		assert.equal(
			await page.eval(
				"checkMedia.captured.every(t => t.readyState === 'ended') && checkMedia.peers.every(pc => pc.connectionState === 'closed')"
			),
			true
		);
	}
	// Corrupt receive keys only. Even with incoming RTP, neither participant
	// may decode any content or silently fall back to transport encryption.
	for (const page of [alice, bob]) {
		await page.eval(`(() => {
			const post = Worker.prototype.postMessage;
			Worker.prototype.postMessage = function(message, ...args) {
				if (message?.encrypt === false && message.secret) {
					message = { ...message, secret: btoa('!'.repeat(32)) };
				}
				return post.call(this, message, ...args);
			};
		})()`);
		await click(page, 'toggle');
		await click(page, 'consent');
		await click(page, 'video');
		await click(page, 'join');
		await wait(page, "document.querySelector('#call-panel').dataset.phase === 'active'");
		if (page === alice) await wait(bob, "document.querySelector('#call-mode').disabled");
	}
	for (const page of [alice, bob]) {
		await wait(page, `document.querySelectorAll('${remote}[data-connected=true]').length === 1`);
		const rejected = await page.eval(`(async () => {
			const pc = checkMedia.peers.at(-1);
			for (let i = 0; i < 80; i++) {
				const inbound = [...(await pc.getStats()).values()].filter(s => s.type === 'inbound-rtp');
				if (inbound.some(s => s.framesDecoded > 0 || s.totalAudioEnergy > 0)) return false;
				if (inbound.filter(s => s.packetsReceived >= 15).length === 2) return true;
				await new Promise(resolve => setTimeout(resolve, 100));
			}
			return false;
		})()`);
		assert.equal(rejected, true, 'Expected incoming audio/video RTP with no decoded media');
	}
	for (const page of [alice, bob]) await click(page, 'leave');
	return {
		wrongKeysRejected: true,
		passed: true,
		participants: 3,
		receivedAudioEnergy: audio,
		cameraWidth: 320,
		screenWidth: 640,
	};
}
