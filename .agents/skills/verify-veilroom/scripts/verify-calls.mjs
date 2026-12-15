import assert from 'node:assert/strict';

// Only replace capture devices. Real Chrome WebRTC, encryption, ICE, codecs, audio
// playback, room membership, and the Worker relay run through their production paths.
function syntheticDevices(frequency = 440) {
	const originalMedia = navigator.mediaDevices.getUserMedia;
	const originalDisplay = navigator.mediaDevices.getDisplayMedia;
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
			src.frequency.value = frequency;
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
		restore() {
			window.RTCPeerConnection = Peer;
			navigator.mediaDevices.getUserMedia = originalMedia;
			navigator.mediaDevices.getDisplayMedia = originalDisplay;
			delete window.checkMedia;
		},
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

const click = (page, id) => page.eval(`document.getElementById('call-${id}').click()`);
const remote = '.call-tile[data-local=false]';

async function joinDirect(page, kind, owner, timeout, video = false) {
	const wait = (test, label) => page.waitFor(test, timeout, label);
	await wait("!document.querySelector('#call-toggle').disabled", 'meeting control ready');
	if (await page.eval("document.querySelector('#call-body').hidden")) await click(page, 'toggle');
	if (owner) {
		await wait(
			"!document.querySelector('#call-policy').hidden && !document.querySelector('#call-mode').disabled",
			'host controls'
		);
		const save = await page.eval(`(() => {
			for(const [id, value] of [['kind',${JSON.stringify(kind)}],['mode','direct']]){
				const select=document.getElementById('call-'+id);
				select.value=value;
				select.dispatchEvent(new Event('change',{bubbles:true}));
			}
			return !document.getElementById('call-configure').disabled;
		})()`);
		if (save) await click(page, 'configure');
		await wait("document.getElementById('call-policy-save').hidden", 'room policy acknowledged');
	} else {
		await wait(
			"document.getElementById('call-policy').hidden && document.getElementById('call-configure').disabled && document.getElementById('call-kind').disabled && document.getElementById('call-mode').disabled",
			'only host can edit the room policy'
		);
	}
	await wait(
		"!document.getElementById('call-ready').hidden && !document.getElementById('call-warning').hidden",
		'admitted and ready for direct consent'
	);
	assert.equal(await page.eval("document.querySelector('#call-mode').value"), 'direct');
	assert.equal(await page.eval("document.querySelector('#call-kind').value"), kind);
	assert.equal(await page.eval("document.querySelector('#call-join').disabled"), true);
	assert.equal(
		await page.eval(
			"checkMedia.captured.every(t=>t.readyState==='ended') && checkMedia.peers.every(pc=>pc.connectionState==='closed')"
		),
		true
	);
	if (await page.eval("document.querySelector('#call-start-muted').checked"))
		await click(page, 'start-muted');
	if (video) await click(page, 'video');
	await click(page, 'consent');
	await wait("!document.getElementById('call-join').disabled", 'explicit consent enables join');
	await click(page, 'join');
	await wait("document.querySelector('#call-panel').dataset.phase === 'active'", 'joined ' + kind);
}

async function receivedAudio(page, required, timeout) {
	// The playback clock advances before the first decoded sample.
	const deadline = Date.now() + timeout;
	let inbound;
	do {
		inbound = await page.eval('checkMedia.audio()');
		if (inbound.length === required && inbound.every((energy) => energy > 0)) return inbound;
		await new Promise((resolve) => setTimeout(resolve, 250));
	} while (Date.now() < deadline);
	assert.fail(
		page.name + ' expected ' + required + ' audible tracks, got ' + JSON.stringify(inbound)
	);
}

export async function verifyCalls(pages, timeout, screenshot) {
	const [alice, bob, carol] = pages;
	const wait = (page, test) => page.waitFor(test, timeout, test);
	for (const page of pages) {
		await page.eval(`(${syntheticDevices.toString()})()`);
	}
	// A call starting must not silently enable a waiting guest's microphone.
	for (const page of [bob, carol]) {
		await wait(page, "!document.getElementById('call-toggle').disabled");
		if (await page.eval("document.getElementById('call-body').hidden")) await click(page, 'toggle');
		await wait(page, "!document.getElementById('call-ready').hidden");
	}
	if (!(await bob.eval("document.getElementById('call-start-muted').checked")))
		await click(bob, 'start-muted');
	await click(carol, 'listen');
	await joinDirect(alice, 'standard', true, timeout);
	for (const page of [bob, carol])
		await wait(page, "/join/i.test(document.getElementById('call-join').textContent) && document.getElementById('call-mode').value === 'direct' && document.getElementById('call-kind').value === 'standard'");
	assert(await bob.eval("document.getElementById('call-start-muted').checked"));
	assert(await carol.eval("document.getElementById('call-listen').checked"));
	await click(carol, 'listen');
	for (const page of [bob, carol]) await joinDirect(page, 'standard', false, timeout);
	const audio = [];
	for (const page of pages) {
		await wait(page, `document.querySelectorAll('${remote}[data-connected=true]').length === 2`);
		await wait(
			page,
			`[...document.querySelectorAll('${remote} audio')].every(el => el.currentTime > 0.3)`
		);
		audio.push(await receivedAudio(page, 2, timeout));
	}
	// Interrupt two players after successful autoplay. The prompt must stay
	// until every remote player is running again.
	await bob.eval(`document.querySelectorAll('${remote} audio').forEach(el => el.pause())`);
	await wait(bob, "!document.getElementById('call-play').hidden");
	await bob.eval(`document.querySelector('${remote} audio').play()`);
	assert.equal(await bob.eval("document.getElementById('call-play').hidden"), false);
	await click(bob, 'play');
	await wait(
		bob,
		`document.getElementById('call-play').hidden &&
			[...document.querySelectorAll('${remote} audio')].every(el => !el.paused)`
	);
	// Hold the replacement grant while the existing mic is still live.
	await alice.eval(`(() => {
		const capture = navigator.mediaDevices.getUserMedia;
		navigator.mediaDevices.getUserMedia = options => new Promise(resolve => {
			navigator.mediaDevices.getUserMedia = capture;
			checkMedia.grantMic = () => resolve(capture(options));
		});
		document.getElementById('call-mic-id').dispatchEvent(new Event('change'));
	})()`);
	await wait(alice, "!!checkMedia.grantMic && document.getElementById('call-camera').disabled");
	await click(alice, 'mute');
	await wait(
		bob,
		`[...document.querySelectorAll('${remote}')].some(el => el.innerText.includes('AliceE2E') && /muted/i.test(el.innerText))`
	);
	assert.equal(await alice.eval('checkMedia.captured[0].enabled'), false);
	await alice.eval('checkMedia.grantMic()');
	await wait(alice, "!document.getElementById('call-camera').disabled");
	assert(await alice.eval(`checkMedia.captured[0].readyState === 'ended' &&
		checkMedia.captured[1].kind === 'audio' && !checkMedia.captured[1].enabled`));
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
	await click(alice,'share-source');
	const shared = `!document.querySelector('.call-presentation').hidden &&
		document.querySelector('.call-presentation video').videoWidth === 640 &&
		document.querySelector('.call-presentation video').currentTime > 0`;
	for (const page of [bob, carol]) {
		await wait(
			page,
			`(${shared}) && [...document.querySelectorAll('${remote} video')].some(v=>v.videoWidth===320 && !v.hidden)`
		);
	}
	if (screenshot) await bob.screenshot(screenshot);
	await click(alice, 'camera');
	await wait(
		bob,
		`(${shared}) && [...document.querySelectorAll('${remote} video')].every(v=>!v.srcObject)`
	);
	await click(alice, 'stop-share');
	await wait(
		carol,
		"document.querySelector('.call-presentation').hidden && !document.querySelector('.call-presentation video').srcObject"
	);
	// Return from the side pane on a wide screen with the original draft.
	await alice.send('Emulation.setDeviceMetricsOverride', {width:1880,height:910,deviceScaleFactor:1,mobile:false});
	await click(alice, 'chat');
	await wait(alice,"document.querySelector('#chat-container').dataset.callSide === 'chat'");
	await alice.eval("document.querySelector('.input-message-input').textContent = 'draft'");
	await click(alice, 'leave');
	await wait(alice,`(() => {
		const box = selector => document.querySelector(selector).getBoundingClientRect();
		const input = box('.chat-input-wrapper'), bar = box('.note-bar');
		const outer = box('.chat-input-area'), send = box('.send-message-btn');
		return input.width >= 850 && input.top >= bar.bottom &&
			Math.abs(input.left + send.right - outer.left - outer.right) <= 3 &&
			document.querySelector('.input-message-input').textContent === 'draft';
	})()`);
	await alice.eval("document.querySelector('.input-message-input').textContent = ''");
	await alice.send('Emulation.clearDeviceMetricsOverride');
	console.log('  [PASS] Full-width composer restored after closing the in-call chat');
	await wait(bob, `document.querySelectorAll('${remote}').length === 1`);
	// Confirm only this synthetic participant's intentional reload. A real user
 // still gets the chance to cancel an accidental navigation.
 let reloading = true;
 carol.cdp.onEvent(msg=>{
 if(reloading && msg.sessionId===carol.sessionId && msg.method==='Page.javascriptDialogOpening' && msg.params?.type==='beforeunload'){
 reloading=false;
 console.log('  [PASS] Active call requested confirmation before reload');
 void carol.send('Page.handleJavaScriptDialog',{accept:true});
 }
 });
 await carol.send('Page.reload');
	await wait(bob, `document.querySelectorAll('${remote}').length === 0`);
 reloading=false;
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
		await joinDirect(page, 'standard', page === alice, timeout, true);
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
		concurrentCameraAndPresentation: true,
		hostPolicy: true,
		passed: true,
		participants: 3,
		receivedAudioEnergy: audio,
		cameraWidth: 320,
		screenWidth: 640,
	};
}

// Check a complete direct mesh. Device input is synthetic, while SDP, encoded
// frame transforms, media playback and all ICE links are real browser objects.
export async function verifyVoice(pages, timeout, screenshot) {
	const required = pages.length - 1;
	for (const [i, page] of pages.entries()) {
		await page.waitFor(
			`document.querySelectorAll('#member-list .member:not(.me)').length === ${required}`,
			timeout,
			'all encrypted member handshakes'
		);
		await page.eval(`(${syntheticDevices.toString()})(${300 + i * 50})`);
		await joinDirect(page, 'voice', i === 0, timeout);
		assert.equal(
			await page.eval(
				"['camera','share','share-options','present'].every(id => document.getElementById('call-'+id).hidden)"
			),
			true
		);
	}
	const energy = await Promise.all(
		pages.map(async (page) => {
			await page.waitFor(
				`document.querySelectorAll('${remote}[data-connected=true]').length === ${required} &&
				[...document.querySelectorAll('${remote} audio')].filter(el => el.currentTime > 0.3).length === ${required}`,
				timeout,
				'all remote audio tracks playing'
			);
			const audioOnly = await page.eval(`checkMedia.captured.length === 1 &&
			checkMedia.captured[0].kind === 'audio' &&
			checkMedia.peers.every(pc => pc.getTransceivers().length === 1 &&
				pc.getTransceivers()[0].sender.track.kind === 'audio' &&
				pc.getTransceivers()[0].receiver.track.kind === 'audio' &&
				!pc.localDescription.sdp.includes('m=video') && !pc.remoteDescription.sdp.includes('m=video'))`);
			assert.equal(audioOnly, true, page.name + ' must not negotiate a video section');
			return receivedAudio(page, required, timeout);
		})
	);
	if (screenshot) await pages[0].screenshot(screenshot);
	await click(pages[0], 'mute');
	await Promise.all(
		pages
			.slice(1)
			.map((page) =>
				page.waitFor(
					`[...document.querySelectorAll('${remote}')].some(el => el.innerText.includes('AliceE2E') && /muted/i.test(el.innerText))`,
					timeout,
					'speaker muted'
				)
			)
	);
	await click(pages[0], 'mute');
	await Promise.all(pages.map((page) => click(page, 'leave')));
	for (const page of pages) {
		assert.equal(
			await page.eval(`checkMedia.captured.every(t => t.readyState === 'ended') &&
			checkMedia.peers.every(pc => pc.connectionState === 'closed')`),
			true
		);
		await page.eval('checkMedia.restore()');
	}
	return { passed: true, participants: pages.length, receivedAudioEnergy: energy, audioOnly: true };
}
