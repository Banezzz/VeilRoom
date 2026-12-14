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
		return { sessionId, ownerToken: 'owner-' + sessionId };
	}
	assert.equal(req.headers['x-session-token'], 'owner-' + sid);
	const pc = sessions.get(sid);

	let data = '';
	for await (const chunk of req) data += chunk;
	assert(!data.includes('secret'));
	const { tracks, sessionDescription } = JSON.parse(data);
	if (operation === 'renegotiate') {
		await pc.setRemoteDescription(sessionDescription);
		return {};
	}
	if (sessionDescription) {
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
	res.setHeader('Referrer-Policy', 'no-referrer');
	res.setHeader(
		'Content-Security-Policy',
		"default-src 'self'; worker-src 'self' blob:; media-src 'self' blob:"
	);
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
	setTimeout(() => browser.close(), 60000).unref();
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
		// Suppress public STUN for this local-only check.
		window.RTCPeerConnection = class extends RTCPeerConnection {
			constructor(config) {
				super({ ...config, iceServers: [] });
				connections.push(this);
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
		const errors = [];
		const calls = [];
		const deliveries = [];
		let wrongKeys = true;
		const create = async (selfId) => {
			const call = await createSFU({
				stream,
				signal: new AbortController().signal,
				accessCode: 'local-test',
				selfId,
				send(id, data) {
					deliveries.push({ id, selfId, data });
					if (calls[id]) {
						const packet = structuredClone(data);
						if (wrongKeys) for (const track of packet.tracks) track.secret = btoa('x'.repeat(32));
						queueMicrotask(() => calls[id].receive(selfId, packet));
					}
				},
				onError(error) {
					errors.push(error);
					console.error(error);
				},
				onStream(peerId, media) {
					const video = document.createElement('video');
					video.autoplay = true;
					video.muted = false;
					const source = audio.createMediaStreamSource(media);
					source.connect(audio.createAnalyser());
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
		for (const kind of ['audio', 'video']) {
			const keys = rotation.map(
				(item) => item.data.tracks.find((track) => track.kind === kind).secret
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
		calls[1].remove(2);
		calls[2].remove(1);
		await wait(
			() => connections.filter((pc) => pc.connectionState === 'closed').length === 4,
			'last listener left'
		);
		calls[1].close();
		calls[2].close();
		if (errors.length || connections.some((pc) => pc.connectionState !== 'closed'))
			throw new Error('Teardown failure');
	}, entry);
	assert.deepEqual(pageErrors, []);
} finally {
	await browser?.close();
	server.close();
	await Promise.all(Array.from(sessions.values(), (pc) => pc.close()));
}
