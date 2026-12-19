import { RTCPeerConnection } from 'werift';
import { edgeSDP, probeOffer } from '../shared/media-gateway.js';

// One short-lived unordered, unreliable channel. Never publish or subscribe to RTP.
const live = new Set();
const occupied = new Set();
let cursor = 51102;
export async function echoProbe(bind, ingress, hello) {
	if (live.size >= 18 || occupied.size >= 24) throw Error('Busy');
	const offer = probeOffer(hello);
	while (occupied.has(cursor)) cursor = cursor === 51125 ? 51102 : cursor + 1;
	const port = cursor;
	cursor = cursor === 51125 ? 51102 : cursor + 1;
	const pc = new RTCPeerConnection({
		iceServers: [],
		iceUseDefaultStunServer: false,
		iceLite: true,
		iceUseIpv4: true,
		iceUseIpv6: false,
		iceUseTcp: false,
		icePortRange: [port, port + 1],
		iceInterfaceAddresses: { udp4: bind },
		iceAdditionalHostAddresses: [bind],
		bundlePolicy: 'max-bundle',
	});
	live.add(pc);
	occupied.add(port);
	const finish = () => {
		if (!live.delete(pc)) return;
		clearTimeout(timer);
		pc.close()
			.catch(() => {})
			.finally(() => occupied.delete(port));
	};
	const timer = setTimeout(finish, 6500);
	timer.unref();
	try {
		const ch = pc.createDataChannel('route', {
			negotiated: true,
			id: 2,
			ordered: false,
			maxRetransmits: 0,
		});
		let count = 0;
		pc.onDataChannel.subscribe(finish);
		ch.onMessage.subscribe((value) => {
			if (typeof value !== 'string' || !/^p[0-7]$/.test(value) || ++count > 8) return finish();
			try {
				ch.send(value);
			} catch {
				finish();
			}
		});
		await pc.setRemoteDescription(offer);
		await pc.setLocalDescription(await pc.createAnswer());
		return edgeSDP(pc.localDescription, ingress, 51000, 51126);
	} catch (e) {
		finish();
		throw e;
	}
}
