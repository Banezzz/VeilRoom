// npm ci --prefix media && node tests/media-lab/subscription-refresh.mjs
// A publisher waiting for a keyframe request sends no media to late joiners.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { instances } from '../../media/instances.mjs';

const { RTCPeerConnection, MediaStreamTrack } = createRequire(
	new URL('../../media/package.json', import.meta.url)
)('werift');
const id = () => randomBytes(16).toString('hex');
const localhost = '127.0.0.1';
const peer = () =>
	new RTCPeerConnection({
		iceServers: [],
		iceUseDefaultStunServer: false,
		iceUseIpv6: false,
		iceInterfaceAddresses: { udp4: localhost },
		iceAdditionalHostAddresses: [localhost],
		bundlePolicy: 'max-bundle',
	});
async function waitFor(predicate, message) {
	const end = Date.now() + 4500;
	while (!predicate()) {
		assert(Date.now() < end, message);
		await delay(25);
	}
}

for (const size of [1, 2]) {
	const pool = await instances({ bind: localhost, ingress: localhost, size });
	const scope = id(),
		expires = Date.now() + 30000;
	const createSeat = async () => {
		const seat = { scope, expires, owner: id() };
		const { sessionId } = await pool.handle({ ...seat, op: 'session' });
		return { sessionId, send: (op, body) => pool.handle({ ...seat, sessionId, op, body }) };
	};
	const speaker = peer(),
		listener = peer();
	try {
		const publish = await createSeat(),
			subscribe = await createSeat();
		const requests = [0, 0];
		const videos = requests.map((_, i) => {
			const tx = speaker.addTransceiver(new MediaStreamTrack({ kind: 'video' }), {
				direction: 'sendonly',
			});
			tx.sender.onPictureLossIndication.subscribe(() => requests[i]++);
			return tx;
		});
		await speaker.setLocalDescription(await speaker.createOffer());
		const tracks = videos.map(({ mid }) => ({ mid, trackName: id() }));
		const answer = await publish.send('tracks/new', {
			tracks,
			sessionDescription: speaker.localDescription,
		});
		await speaker.setRemoteDescription(answer.sessionDescription);
		await waitFor(() => speaker.connectionState === 'connected', 'Publisher did not connect');
		const { sessionId } = publish;
		for (const [i, t] of tracks.entries()) {
			const offer = await subscribe.send('tracks/new', {
				tracks: [{ sessionId, trackName: t.trackName }],
			});
			assert.equal(requests[i], 0);
			await listener.setRemoteDescription(offer.sessionDescription);
			await listener.setLocalDescription(await listener.createAnswer());
			await subscribe.send('renegotiate', { sessionDescription: listener.localDescription });
			await waitFor(() => requests[i] > 0, 'Publisher never received a keyframe request');
			await delay(180);
		}
		assert.deepEqual(requests, [1, 1]);
		console.log('PASS interrupted publisher refreshed once per new video, instances:', size);
	} finally {
		await Promise.all([speaker.close(), listener.close()]);
		await pool.close();
	}
}
