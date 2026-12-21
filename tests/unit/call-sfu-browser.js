// Optional local interoperability check, independent of Cloudflare credentials.
// npm install --prefix .wrangler/proof --ignore-scripts werift@0.29.4 playwright-core@1.66.0
// node tests/unit/call-sfu-browser.js
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { build } from 'vite';

const requireProof = createRequire(resolve('.wrangler/proof/package.json'));
const { chromium } = requireProof('playwright-core');
const { RTCPeerConnection } = requireProof('werift');
const sessions = new Map();
let stalled,
	dualPublisher = false;
let retired = 0,
	limited = 0;
let denials = 0;
const departed = 'e'.repeat(64);
const publications = new Map();
const { output } = await build({
	configFile: false,
	base: './',
	build: {
		write: false,
		rollupOptions: { input: 'client/js/call-sfu.js', preserveEntrySignatures: 'strict' },
	},
});
const entry = output.find((file) => file.isEntry).fileName;

async function negotiate(req) {
	const [, sid, operation] = req.url.match(/^\/api\/calls\/sfu\/sessions\/([^/]+)\/?(.*)$/);
	assert.equal(req.headers.authorization, 'Bearer local-test');
	assert.equal(req.headers.origin, 'http://' + req.headers.host);
	if (sid === 'new') {
		const pc = new RTCPeerConnection({
			iceServers: [],
			iceUseDefaultStunServer: false,
			iceAdditionalHostAddresses: ['127.0.0.1'],
			bundlePolicy: 'max-bundle',
		});
		const sessionId = randomBytes(32).toString('hex');
		sessions.set(sessionId, pc);
		const cameraLayers = dualPublisher ? 2 : 1;
		dualPublisher = false;
		return {
			sessionId,
			selfHosted: true,
			relayAvailable: true,
			cameraLayers,
			ownerToken: 'owner-' + sessionId,
		};
	}
	assert.equal(req.headers['x-session-token'], 'owner-' + sid);
	const pc = sessions.get(sid);

	let data = '';
	for await (const chunk of req) data += chunk;
	assert(!data.includes('secret'));
	const { tracks, sessionDescription } = JSON.parse(data);
	if (operation === 'tracks/new' && tracks.some((t) => t.sessionId === departed)) {
		denials++;
		const invalidTracks = tracks.flatMap((t, i) => (t.sessionId === departed ? [i] : []));
		throw Object.assign(new Error('Publisher retired'), { invalidTracks });
	}
	if (operation === 'retire') {
		assert.equal(req.method, 'POST');
		assert.deepEqual(JSON.parse(data), {});
		await pc.close();
		retired++;
		return {};
	}
	if (operation === 'renegotiate') {
		await pc.setRemoteDescription(sessionDescription);
		return {};
	}
	if (sessionDescription) {
		if (operation === 'tracks/close') {
			// Mirror the private SFU. Retired senders must not be offered again.
			for (const { mid } of tracks) {
				const tx = pc.getTransceivers().find((t) => t.mid === mid);
				if (tx.direction === 'sendonly') {
					if (tx !== stalled) tx.sender.stop({ keepTrack: true });
					tx.setDirection('inactive');
				} else {
					for (const [key, t] of publications) if (t === tx) publications.delete(key);
				}
			}
		}
		await pc.setRemoteDescription(sessionDescription);
		if (operation === 'tracks/new') {
			for (const { mid, trackName } of tracks) {
				const t = pc.getTransceivers().find((candidate) => candidate.mid === mid);
				publications.set(sid + trackName, t);
			}
		}
		await pc.setLocalDescription(await pc.createAnswer());
		return { tracks, sessionDescription: pc.localDescription };
	}
	// Forward encoded RTP without access to any sender key or raw capture.
	const outgoing = tracks.map(({ sessionId, trackName }) => {
		const source = publications.get(sessionId + trackName);
		const tx = pc.addTransceiver(source.receiver.track, { direction: 'sendonly' });
		if (source.kind === 'video') {
			tx.sender.onPictureLossIndication.subscribe(() =>
				source.receiver.sendRtcpPLI(source.receiver.track.ssrc)
			);
		}
		return tx;
	});
	await pc.setLocalDescription(await pc.createOffer());
	return {
		tracks: outgoing.map((t, index) => ({ ...tracks.at(index), mid: t.mid })).reverse(),
		sessionDescription: pc.localDescription,
		requiresImmediateRenegotiation: true,
	};
}

const server = createServer(async (req, res) => {
	if (req.url === '/dual-next' && req.method === 'POST') {
		dualPublisher = true;
		res.writeHead(204);
		return res.end();
	}
	// Lose one forwarding path without closing the transport or the publication.
	if (['/stall-audio', '/stall-screen'].includes(req.url) && req.method === 'POST') {
		const pc = Array.from(sessions.values()).at(-1);
		const kind = req.url === '/stall-audio' ? 'audio' : 'video';
		stalled = pc.getTransceivers().findLast((t) => t.kind === kind && t.direction === 'sendonly');
		assert(stalled);
		stalled.sender.stop({ keepTrack: true });
		res.writeHead(204);
		return res.end();
	}
	// Tear down the server-side transport without touching the browser's state.
	if (req.url === '/disconnect-subscriber' && req.method === 'POST') {
		await Array.from(sessions.values()).at(-1).close();
		res.writeHead(204);
		return res.end();
	}
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader(
		'Content-Security-Policy',
		"default-src 'self'; worker-src 'self' blob:; media-src 'self' blob:"
	);
	if (req.url.endsWith('/ice')) {
		limited++;
		res.writeHead(429);
		return res.end();
	}
	if (req.url === '/') return res.end('<!doctype html><title>Local SFU</title>');
	if (req.url === '/favicon.ico') {
		res.writeHead(204);
		return res.end();
	}
	const file = output.find((file) => '/' + file.fileName === req.url);
	if (file) {
		res.setHeader('Content-Type', 'text/javascript');
		return res.end(file.code || file.source);
	}
	if (!req.url.startsWith('/api/calls/sfu/')) {
		res.writeHead(404);
		return res.end();
	}
	try {
		res.setHeader('Content-Type', 'application/json');
		res.end(JSON.stringify(await negotiate(req)));
	} catch (error) {
		if (error.invalidTracks) {
			res.writeHead(403);
			return res.end(
				JSON.stringify({ error: 'call_request_failed', invalidTracks: error.invalidTracks })
			);
		}
		console.error(error);
		res.writeHead(500);
		res.end();
	}
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
	browser = await chromium.launch({
		executablePath:
			process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
		args: ['--autoplay-policy=no-user-gesture-required'],
	});
	const page = await browser.newPage();
	setTimeout(() => browser.close(), 90000).unref();
	page.on('console', (msg) => console.log(msg.text()));
	const pageErrors = [];
	page.on('pageerror', (error) => pageErrors.push(error));
	await page.goto('http://127.0.0.1:' + server.address().port);
	await page.evaluate(async (entry) => {
		const { createSFU } = await import('/' + entry);
		const canvas = document.createElement('canvas');
		canvas.width = 320;
		canvas.height = 240;
		const ctx = canvas.getContext('2d');
		setInterval(() => {
			ctx.fillStyle = 'hsl(' + (Math.floor(Date.now() / 10) % 360) + ' 90% 60%)';
			ctx.fillRect(0, 0, 320, 240);
		}, 66);
		const audio = new AudioContext();
		const dest = audio.createMediaStreamDestination();
		const tone = audio.createOscillator();
		tone.connect(dest);
		tone.start();
		await audio.resume();
		const stream = new MediaStream([
			...dest.stream.getAudioTracks(),
			...canvas.captureStream(15).getVideoTracks(),
		]);
		const connections = [];
		let highLatency = false;
		// Suppress public STUN for this local-only check.
		window.RTCPeerConnection = class extends RTCPeerConnection {
			constructor(config) {
				super({ ...config, iceServers: [] });
				connections.push(this);
			}
			async getStats(...args) {
				const stats = await super.getStats(...args);
				if (!highLatency) return stats;
				// Only alter reported RTT. ICE, media delivery and frame decryption remain real.
				return new Map(
					Array.from(stats, ([key, value]) => [
						key,
						value.type === 'candidate-pair' ? { ...value, currentRoundTripTime: 0.5 } : value,
					])
				);
			}
			async setRemoteDescription(description) {
				// Reproduce Cloudflare's repeated track notification for an unchanged
				// encrypted receiver while other participants are being subscribed.
				if (description.type === 'offer') {
					const existing = this.getTransceivers().find((t) => t.currentDirection === 'recvonly');
					if (existing) {
						const { receiver } = existing;
						this.dispatchEvent(
							new RTCTrackEvent('track', {
								transceiver: existing,
								receiver,
								track: receiver.track,
								streams: [],
							})
						);
					}
				}
				return super.setRemoteDescription(description);
			}
		};
		const incoming = new Map();
		const shares = new Map();
		const quality = new Map();
		const poorSamples = new Map();
		let presenter = null;
		const errors = [];
		const calls = [];
		const deliveries = [];
		let wrongKeys = true;
		const create = async (selfId, capture = stream) => {
			const call = await createSFU({
				stream: capture,
				signal: new AbortController().signal,
				accessCode: 'local-test',
				selfId,
				send(id, data) {
					deliveries.push({ id, selfId, data });
					if (calls[id]) {
						const packet = structuredClone(data);
						if (wrongKeys)
							for (const track of packet.tracks) track.secret = btoa(track.role.at(0).repeat(32));
						queueMicrotask(() => calls[id].receive(selfId, packet));
					}
				},
				onError(error) {
					errors.push(error);
					console.error(error);
				},
				canReceiveScreen: (id) => id === presenter,
				onQuality(id, report) {
					const key = selfId + ':' + id;
					quality.set(key, report);
					if (highLatency && report.rtt >= 500 && report.quality === 'poor')
						poorSamples.set(key, (poorSamples.get(key) || 0) + 1);
				},
				onScreen(peerId, media) {
					const key = selfId + ':' + peerId;
					const video = shares.get(key) || document.createElement('video');
					video.autoplay = true;
					video.srcObject = media;
					document.body.append(video);
					shares.set(key, video);
				},
				onStream(peerId, media) {
					const video = document.createElement('video');
					video.autoplay = true;
					video.muted = false;
					if (media.getAudioTracks().length) {
						const source = audio.createMediaStreamSource(media);
						source.connect(audio.createAnalyser());
					}
					video.srcObject = media;
					document.body.append(video);
					incoming.set(selfId + ':' + peerId, video);
				},
			});
			calls[selfId] = call;
		};
		const wait = async (check, label) => {
			const end = Date.now() + 20000;
			while (!(await check())) {
				if (errors.length) throw errors[0];
				if (Date.now() > end) throw new Error('Timeout: ' + label);
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		};
		await Promise.all([create(1), create(2)]);
		calls[1].add(2);
		calls[2].add(1);
		const inbound = async () => {
			const stats = await Promise.all(connections.map((pc) => pc.getStats()));
			return stats
				.flatMap((report) => Array.from(report.values()))
				.filter((s) => s.type === 'inbound-rtp');
		};
		await wait(
			async () => (await inbound()).filter((s) => s.packetsReceived > 15).length === 4,
			'encrypted packets'
		);
		if ((await inbound()).some((s) => s.framesDecoded > 0 || s.totalAudioEnergy > 0))
			throw new Error('Wrong-key data decoded');
		console.log('Wrong-key media rejected while RTP arrived');
		wrongKeys = false;
		for (const { id, selfId, data } of deliveries) calls[id].receive(selfId, data);
		await wait(
			() => [1, 2].every((id) => incoming.get(3 - id + ':' + id)?.videoWidth === 320),
			'decrypted video'
		);
		await wait(async () => {
			return (
				(await inbound()).filter((s) => s.kind === 'audio' && s.totalAudioEnergy > 0).length === 2
			);
		}, 'decrypted audio');
		console.log('Bidirectional SFU audio and video decoded');
		// A long route can carry video. Give both monitors a full poll after adapting,
		// then require new decoded frames and audio in both directions.
		const pair = ['1:2', '2:1'];
		highLatency = true;
		await wait(() => pair.every((key) => poorSamples.get(key) >= 2), 'high RTT on both peers');
		const frames = (key) => {
			const video = incoming.get(key);
			if (!video.srcObject.getVideoTracks().length)
				throw new Error('High RTT removed the subscribed camera ' + key);
			return video.getVideoPlaybackQuality().totalVideoFrames;
		};
		const beforeFrames = new Map(pair.map((key) => [key, frames(key)]));
		const audioEnergy = async () =>
			new Map(
				(await inbound()).filter((s) => s.kind === 'audio').map((s) => [s.ssrc, s.totalAudioEnergy])
			);
		const beforeEnergy = await audioEnergy();
		if (beforeEnergy.size !== 2) throw new Error('High RTT lost a microphone');
		await wait(async () => {
			const energy = await audioEnergy();
			return (
				pair.every((key) => frames(key) > beforeFrames.get(key) + 2) &&
				[...beforeEnergy].every(([ssrc, value]) => energy.get(ssrc) > value)
			);
		}, 'bidirectional camera and voice progress during high RTT');
		highLatency = false;
		await wait(
			() => pair.every((key) => incoming.get(key).videoWidth === 320),
			'camera resolution recovered after high RTT'
		);
		console.log('High RTT kept both encrypted cameras and microphones playing');
		// A third listener must not recover older traffic or retain access after leaving.
		await create(3);
		for (const other of [1, 2]) {
			calls[other].add(3);
			calls[3].add(other);
		}
		await wait(
			() => incoming.size === 6 && Array.from(incoming.values()).every((v) => v.videoWidth === 320),
			'three-way video'
		);
		await wait(
			async () =>
				(await inbound()).filter((s) => s.kind === 'audio' && s.totalAudioEnergy > 0).length === 6,
			'three-way audio'
		);
		console.log('Three participants received six audio and six video streams');
		calls[1].focus(3);
		await wait(() => incoming.get('1:2').srcObject.getVideoTracks().length === 0, 'unsubscribe');
		if (!incoming.get('1:3').videoWidth) throw new Error('Lost speaker video');
		calls[1].focus(null);
		await wait(() => incoming.get('1:2').videoWidth === 320, 'resubscribe');
		console.log('Speaker mode switched subscriptions');
		calls[3].close();
		calls[1].remove(3);
		calls[2].remove(3);
		const rotation = deliveries.filter((item) => item.id === 2 && item.selfId === 1);
		if (rotation.length !== 3 || deliveries.filter((item) => item.id === 3).length !== 2)
			throw new Error('Unexpected key recipients');
		for (const role of ['mic', 'camera']) {
			const keys = rotation.map(
				(item) => item.data.tracks.find((track) => track.role === role).secret
			);
			if (new Set(keys).size !== 3) throw new Error('Key reuse');
		}
		const oldTime = incoming.get('2:1').currentTime;
		await wait(() => incoming.get('2:1').currentTime > oldTime + 0.5, 'post-rotation playback');
		console.log('Encrypted media continued through membership changes');
		await calls[1].setVideo(null);
		await wait(() => incoming.get('2:1').srcObject.getVideoTracks().length === 0, 'camera off');
		await calls[1].setVideo(stream.getVideoTracks()[0]);
		await wait(() => incoming.get('2:1').videoWidth === 320, 'camera on');
		console.log('Camera publication restored');
		// The retired publisher's encrypted withdrawal can arrive after admission.
		const beforeDenial = connections.length;
		const stale = {
			sessionId: 'e'.repeat(64),
			tracks: [{ role: 'mic', trackName: crypto.randomUUID(), secret: btoa('x'.repeat(32)) }],
		};
		calls[1].add(6);
		calls[1].receive(6, stale);
		await new Promise((resolve) => setTimeout(resolve, 1400));
		calls[1].refreshSubscriptions();
		calls[1].receive(6, stale);
		const survivor = incoming.get('2:1');
		const clock = survivor.currentTime;
		await wait(
			() => survivor.currentTime > clock + 0.5,
			'healthy publisher after stale subscription'
		);
		if (connections.length !== beforeDenial) throw Error('Replaced healthy transport');
		calls[1].remove(6);
		console.log('A denied retired track did not end the call or interrupt a healthy publisher');
		calls[1].remove(2);
		calls[2].remove(1);
		await wait(
			() =>
				connections.every((pc) =>
					pc.getReceivers().every((rx) => rx.track.readyState === 'ended' || rx.track.muted)
				),
			'last listener left'
		);
		calls[1].close();
		calls[2].close();
		if (errors.length || connections.some((pc) => pc.connectionState !== 'closed'))
			throw new Error('Teardown failure');

		await fetch('/dual-next', { method: 'POST' });
		await create(4);
		const before = connections.length;
		await create(5, new MediaStream());
		if (connections.length !== before) throw Error('Listener created a publisher');
		calls[4].add(5);
		calls[5].add(4);
		calls[5].focus(4);
		await wait(() => incoming.get('5:4')?.videoWidth === 320, 'listener playback');
		if (connections.length !== before + 1 || incoming.get('4:5').srcObject.getTracks().length) {
			throw Error('Listener published media');
		}
		const display = document.createElement('canvas');
		display.width = 640;
		display.height = 360;
		const pen = display.getContext('2d');
		setInterval(() => {
			pen.fillStyle = 'green';
			pen.fillRect(0, 0, 640, 360);
			pen.fillStyle = 'black';
			pen.fillRect((Date.now() / 5) % 600, 20, 16, 280);
		}, 65);
		const presentation = display.captureStream(15);
		presentation.addTrack(stream.getAudioTracks()[0].clone());
		// Chromium may downscale either source in response to congestion.
		// Assert decoded 16:9 content independently of the 4:3 camera.
		const bothVideo = () => {
			const screen = shares.get('5:4'),
				cameraVideo = incoming.get('5:4');
			return (
				screen.videoWidth > 0 &&
				cameraVideo.videoWidth > 0 &&
				screen.videoWidth * 9 === screen.videoHeight * 16 &&
				cameraVideo.videoWidth * 3 === cameraVideo.videoHeight * 4
			);
		};
		await wait(
			async () =>
				[...(await connections.at(-1).getStats()).values()].some(
					(s) => s.type === 'inbound-rtp' && s.kind === 'audio' && s.totalAudioEnergy > 0
				),
			'initial listener audio'
		);
		const listenerPC = connections.at(-1);
		const initial = incoming.get('5:4').srcObject;
		await fetch('/stall-audio', { method: 'POST' });
		await wait(
			() =>
				incoming
					.get('5:4')
					.srcObject.getAudioTracks()
					.some((t) => t.id !== initial.getAudioTracks()[0].id),
			'single-track recovery'
		);
		const restored = incoming.get('5:4').srcObject;
		if (
			restored.getVideoTracks()[0] !== initial.getVideoTracks()[0] ||
			connections.at(-1) !== listenerPC
		)
			throw Error('Replaced a healthy video or transport');
		await wait(
			async () =>
				Array.from((await listenerPC.getStats()).values()).some(
					(s) =>
						s.type === 'inbound-rtp' &&
						s.trackIdentifier === restored.getAudioTracks()[0].id &&
						s.totalAudioEnergy > 0
				),
			'repaired decoded audio'
		);
		console.log('Recovered lost audio while video stayed live on the same transport');
		if (!deliveries.some((x) => x.selfId === 4 && x.data.preview))
			throw Error('Missing preview layer');
		const activeCamera = incoming.get('5:4');
		const sameSpeaker = () => incoming.get('5:4') === activeCamera;
		await calls[4].setScreen(presentation);
		await new Promise((r) => setTimeout(r, 500));
		if (shares.get('5:4').srcObject.getTracks().length) throw Error('Unauthorized presentation');
		// An unrelated roster update must not mount provisional tracks
		// while the final membership check is still in flight.
		const originalFetch = window.fetch;
		let waiting = false;
		const answer = Promise.withResolvers();
		window.fetch = async (url, options) => {
			const response = await originalFetch(url, options);
			if (String(url).endsWith('/renegotiate')) {
				waiting = true;
				await answer.promise;
			}
			return response;
		};
		presenter = 4;
		try {
			calls[5].refreshSubscriptions();
			await wait(() => waiting, 'held subscription answer');
			calls[5].refreshSubscriptions();
			if (shares.get('5:4').srcObject.getTracks().length)
				throw Error('Mounted an unconfirmed presentation');
		} finally {
			window.fetch = originalFetch;
			answer.resolve();
		}
		await wait(() => shares.get('5:4')?.videoWidth > 0, 'authorized presentation playback');
		if (!sameSpeaker()) throw Error('Speaker track replaced on presentation start');
		await wait(bothVideo, 'screen plus camera');
		presenter = null;
		calls[5].refreshSubscriptions();
		if (!sameSpeaker() || shares.get('5:4').srcObject.getTracks().length)
			throw Error('Revocation removed the speaker or retained the screen');
		await calls[4].setScreen(null);
		await wait(() => calls[5].verified(), 'speaker after presentation stop');
		if (!sameSpeaker()) throw Error('Speaker track replaced on presentation stop');
		console.log(
			'Dual-layer speaker stayed on the same receiver through start, revocation and stop'
		);
		presenter = 4;
		await calls[4].setScreen(presentation);
		await wait(bothVideo, 'restarted presentation');
		const subscriber = connections.at(-1);
		// Chromium can keep an inbound RTP report for the retired microphone.
		// Require energy on both current tracks, never on that stale SSRC.
		const expectedAudio = [incoming, shares].map(
			(map) => map.get('5:4').srcObject.getAudioTracks()[0].id
		);
		await wait(async () => {
			const current = [...(await subscriber.getStats()).values()].filter(
				(s) => s.type === 'inbound-rtp' && s.kind === 'audio' && s.totalAudioEnergy > 0
			);
			if (!expectedAudio.every((id) => current.some((s) => s.trackIdentifier === id))) return false;
			console.log(
				'Audio reports with energy',
				current.length,
				'active tracks',
				expectedAudio.length
			);
			return true;
		}, 'presentation audio');
		await wait(() => quality.get('5:4')?.bytes.screen > 0, 'per-peer screen usage');
		console.log(
			'Listener received distinct camera, microphone and authorized presentation with audio'
		);
		const oldShare = shares.get('5:4').srcObject;
		await fetch('/stall-screen', { method: 'POST' });
		await wait(
			() =>
				shares
					.get('5:4')
					.srcObject.getVideoTracks()
					.some((t) => t.id !== oldShare.getVideoTracks()[0].id),
			'screen-only recovery'
		);
		await wait(bothVideo, 'decoded recovered screen');
		const repairedShare = shares.get('5:4').srcObject;
		if (
			repairedShare.getAudioTracks()[0] !== oldShare.getAudioTracks()[0] ||
			connections.at(-1) !== listenerPC
		)
			throw Error('Replaced healthy tab audio or transport');
		await wait(
			async () =>
				Array.from((await listenerPC.getStats()).values()).some(
					(s) =>
						s.type === 'inbound-rtp' &&
						s.trackIdentifier === repairedShare.getVideoTracks()[0].id &&
						s.framesDecoded >= 3
				),
			'screen frames after recovery'
		);
		console.log('Single-screen subscription repaired without replacing tab audio or transport');
		calls[5].setVisible(false);
		await wait(
			() =>
				!shares.get('5:4').srcObject.getVideoTracks().length &&
				!incoming.get('5:4').srcObject.getVideoTracks().length,
			'hidden subscriptions removed'
		);
		if (incoming.get('5:4').srcObject.getAudioTracks().length !== 1)
			throw Error('Lost speech while hidden');
		calls[5].setVisible(true);
		await wait(bothVideo, 'visible subscriptions restored');
		presenter = null;
		calls[5].refreshSubscriptions();
		if (shares.get('5:4').srcObject.getTracks().length)
			throw Error('Presentation revocation ignored');
		await calls[4].setScreen(null);
		await fetch('/disconnect-subscriber', { method: 'POST' });
		await wait(
			() =>
				connections.length > before + 1 &&
				connections.at(-1).connectionState === 'connected' &&
				incoming.get('5:4').videoWidth > 0,
			'subscription recovery'
		);
		await wait(
			async () =>
				[...(await connections.at(-1).getStats()).values()].some(
					(s) => s.type === 'inbound-rtp' && s.kind === 'audio' && s.totalAudioEnergy > 0
				),
			'recovered audio'
		);
		console.log('Encrypted subscriber reconnected after server-side disconnect');
		// The second failure requests optional TCP assistance. A 429 should
		// preserve the sender and allow the original private UDP transport.
		const beforeLimit = connections.length;
		await fetch('/disconnect-subscriber', { method: 'POST' });
		await wait(
			() =>
				connections.length > beforeLimit &&
				connections.at(-1).connectionState === 'connected' &&
				incoming.get('5:4').videoWidth > 0,
			'subscription recovery'
		);
		await wait(
			async () =>
				[...(await connections.at(-1).getStats()).values()].some(
					(s) => s.type === 'inbound-rtp' && s.kind === 'audio' && s.totalAudioEnergy > 0
				),
			'recovered audio'
		);
		console.log('Encrypted subscriber reconnected after TURN assistance was rate limited');
		await calls[5].setAudio(stream.getAudioTracks()[0]);
		await wait(
			() => incoming.get('4:5').srcObject.getAudioTracks().length === 1,
			'opt into microphone'
		);
		await calls[5].setAudio(null);
		await wait(() => !incoming.get('4:5').srcObject.getTracks().length, 'back to listen only');
		console.log('Background suspension, revocation and listener microphone changes passed');
		// The listener's last track is removed on every cycle. More than six
		// cycles must still use the same two sessions without retaining media keys.
		const size = connections.length;
		const used = new Set();
		for (let i = 0; i < 8; i++) {
			await calls[5].setVideo(stream.getVideoTracks()[0]);
			await wait(
				() =>
					incoming.get('4:5')?.videoWidth === 320 &&
					incoming.get('4:5').getVideoPlaybackQuality().totalVideoFrames >= 2,
				'camera-only listener playback'
			);
			if (i === 0) {
				const visible = incoming.get('4:5');
				calls[4].setVisible(false);
				await wait(() => !incoming.get('4:5').srcObject.getTracks().length, 'no visible media');
				calls[4].setVisible(true);
				await wait(
					() =>
						incoming.get('4:5') !== visible &&
						incoming.get('4:5').getVideoPlaybackQuality().totalVideoFrames >= 2,
					'restore the only camera without a new session'
				);
			}
			const ad = deliveries.findLast(
				(item) => item.selfId === 5 && item.data.tracks.some((track) => track.role === 'camera')
			);
			const secret = ad.data.tracks.find((track) => track.role === 'camera').secret;
			if (used.has(secret)) throw Error('Reused camera key');
			used.add(secret);
			await calls[5].setVideo(null);
			await wait(
				() => !incoming.get('4:5').srcObject.getTracks().length,
				'listener withdrew camera'
			);
		}
		if (connections.length !== size) throw Error('Idle SFU sessions were recreated');
		console.log(
			'Eight camera-only publishing and receiving cycles retained sessions and rotated keys'
		);
		calls[4].close();
		calls[5].close();
		if (errors.length || connections.some((pc) => pc.connectionState !== 'closed'))
			throw new Error('Listener teardown failed');
	}, entry);
	assert.deepEqual(pageErrors, []);
	assert.equal(retired, 2);
	assert.equal(limited, 1);
	assert.equal(denials, 1);
} finally {
	await browser?.close();
	server.close();
	await Promise.all(Array.from(sessions.values(), (pc) => pc.close()));
}
