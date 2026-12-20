import { sendTrack } from './fanout.mjs';
import { RTCPeerConnection } from 'werift';
import { edgeSDP } from '../shared/media-gateway.js';

// Browsers initiate ICE against the independent ingress. Never dial addresses from SDP.
function browserDescription(d) {
	if (
		!['offer', 'answer'].includes(d?.type) ||
		typeof d.sdp !== 'string' ||
		(d.sdp.match(/^m=/gm) || []).length > 96 ||
		/^m=(?!audio |video )/m.test(d.sdp)
	)
		throw Error();
	return {
		type: d.type,
		sdp: d.sdp
			.split(/\r?\n/)
			.filter(
				(line) => !/^a=(candidate:|remote-candidates:|end-of-candidates|ice-lite)/i.test(line)
			)
			.join('\r\n'),
	};
}

export function forwarding({ ingress, bind, first, last, acquire, removed }) {
	const sessions = new Map();
	// werift scans from the low port and closes its test socket before binding.
	// Disjoint worker ranges and rotating starts avoid racing for the same socket.
	const ports = new Set();
	let cursor = first;
	function claim() {
		for (let i = first; i < last; i++) {
			const candidate = cursor;
			cursor = cursor + 1 < last ? cursor + 1 : first;
			if (!ports.has(candidate)) return candidate;
		}
		throw Error('No available port');
	}
	const lastPicture = new WeakMap();
	function picture(pub) {
		const track = pub.receiver.track;
		if (!track.ssrc || pub.kind !== 'video' || Date.now() - (lastPicture.get(pub) || 0) < 150)
			return;
		lastPicture.set(pub, Date.now());
		pub.receiver.sendRtcpPLI(track.ssrc).catch(() => {});
	}
	// A new subscriber may arrive mid-GOP on a live publication. Request a
	// refresh as soon as both the answer and the receiving path are ready.
	// The publisher coalesces this with ordinary browser PLI feedback.
	function refreshNewVideo(s) {
		if (s.pc.connectionState !== 'connected') return;
		for (const link of s.sources.values()) {
			if (!link.refresh || link.tx.currentDirection !== 'sendonly') continue;
			link.refresh();
			link.refresh = null;
		}
	}
	function publish({ sessionId, scope, owner, trackName }, port) {
		const src = sessions.get(sessionId);
		if (!src || src.scope !== scope || src.owner !== owner || src.expires <= Date.now())
			return port.close();
		const pub = src.published.get(trackName);
		if (!pub) return port.close();
		const stop = sendTrack(
			port,
			pub.receiver.track,
			() => picture(pub),
			() => src.pipes.delete(stop)
		);
		src.pipes.set(stop, trackName);
	}
	function drop(s) {
		if (!sessions.delete(s.id)) return;
		for (const sub of sessions.values())
			for (const [mid, link] of sub.sources) {
				if (link.source === s) unlink(sub, mid);
			}
		for (const mid of s.sources.keys()) unlink(s, mid);
		for (const end of s.pipes.keys()) end();
		s.published.clear();
		s.pc
			.close()
			.catch(() => {})
			.finally(() => ports.delete(s.port));
		removed(s.id);
	}
	function unlink(session, mid) {
		const link = session.sources.get(mid);
		if (!link) return;
		link.unsubscribe?.();
		link.tx.sender.stop({ keepTrack: true });
		if (!link.tx.stopped) link.tx.setDirection('inactive');
		session.sources.delete(mid);
	}
	function sweep() {
		const now = Date.now();
		for (const s of sessions.values()) if (s.expires <= now || s.deadline <= now) drop(s);
	}
	const gc = setInterval(sweep, 5000);
	gc.unref();
	async function negotiate(s, { op, body }) {
		const { pc } = s;
		const { tracks, sessionDescription } = body;
		if (op === 'renegotiate') {
			if (sessionDescription.type !== 'answer' || s.direction !== 'subscribe') throw Error();
			await pc.setRemoteDescription(browserDescription(sessionDescription));
			refreshNewVideo(s);
			return {};
		}
		if (!Array.isArray(tracks) || !tracks.length || tracks.length > 40) throw Error();
		if (op === 'tracks/close' || sessionDescription) {
			if (sessionDescription?.type !== 'offer') throw Error();
			if (op === 'tracks/new') {
				if (s.direction === 'subscribe' || s.published.size + tracks.length > 5) throw Error();
				s.direction = 'publish';
			} else if (op === 'tracks/close') {
				for (const { mid } of tracks) {
					unlink(s, mid);
					for (const [name, t] of s.published)
						if (t.mid === mid) {
							s.published.delete(name);
							for (const [stop, key] of s.pipes) if (key === name) stop();
							for (const sub of sessions.values())
								for (const [key, link] of sub.sources)
									if (link.source === s && link.name === name) unlink(sub, key);
						}
				}
			} else throw Error();
			await pc.setRemoteDescription(browserDescription(sessionDescription));
			if (op === 'tracks/new')
				for (const { mid, trackName } of tracks) {
					const transceiver = pc.getTransceivers().find((t) => t.mid === mid);
					if (!transceiver?.receiver.track || s.published.has(trackName)) throw Error();
					s.published.set(trackName, transceiver);
				}
			await pc.setLocalDescription(await pc.createAnswer());
			return { tracks, sessionDescription: edgeSDP(pc.localDescription, ingress, first, last) };
		}
		if (op !== 'tracks/new' || s.direction === 'publish' || s.sources.size + tracks.length > 64)
			throw Error();
		s.direction = 'subscribe';
		const remote = await Promise.all(
			tracks.map(async (t) => (t.grant || !sessions.has(t.sessionId) ? acquire(s, t) : null))
		);
		if (!sessions.has(s.id)) {
			for (const link of remote) link?.release();
			throw Error();
		}
		let added;
		try {
			added = tracks.map(({ sessionId, trackName, grant }, index) => {
				if (grant || remote.at(index)) {
					const feed = remote.at(index);
					if (!feed) return { sessionId, trackName, errorCode: 'not_found_track_error' };
					const tx = pc.addTransceiver(feed.track, { direction: 'sendonly' });
					const pli =
						feed.track.kind === 'video'
							? tx.sender.onPictureLossIndication.subscribe(feed.pli)
							: null;
					return {
						tx,
						refresh: pli ? feed.pli : null,
						unsubscribe: () => {
							pli?.unSubscribe();
							feed.release();
						},
						name: trackName,
						sessionId,
						trackName,
					};
				}

				const source = sessions.get(sessionId);
				if (!source || source.expires <= Date.now())
					return { sessionId, trackName, errorCode: 'not_found_track_error' };
				if (source.scope !== s.scope || source.owner === s.owner) throw Error();
				const pub = source.published.get(trackName);
				if (!pub) return { sessionId, trackName, errorCode: 'not_found_track_error' };
				const tx = pc.addTransceiver(pub.receiver.track, { direction: 'sendonly' });
				const refresh = pub.kind === 'video' ? () => picture(pub) : null;
				const unsubscribe = refresh
					? tx.sender.onPictureLossIndication.subscribe(refresh).unSubscribe
					: null;
				return { source, tx, refresh, unsubscribe, name: trackName, sessionId, trackName };
			});
			const active = added.filter((x) => x.tx);
			if (!active.length) return { tracks: added };
			await pc.setLocalDescription(await pc.createOffer());
			for (const link of active) {
				// A removed track can race the offer. It no longer emits data. Keep
				// the offered section until the subscriber answers and closes it.
				if (link.source && !link.source.published.has(link.name)) link.unsubscribe?.();
				s.sources.set(link.tx.mid, link);
			}
			return {
				tracks: added.map(({ tx, sessionId, trackName, errorCode }) => ({
					mid: tx?.mid,
					sessionId,
					trackName,
					errorCode,
				})),
				sessionDescription: edgeSDP(pc.localDescription, ingress, first, last),
				requiresImmediateRenegotiation: true,
			};
		} catch (error) {
			for (const link of remote) link?.release();
			throw error;
		}
	}
	async function handle(msg, id) {
		sweep();
		const { scope, owner, expires, sessionId, op } = msg;
		if (
			!/^[a-f0-9]{32}$/.test(scope) ||
			!/^[a-f0-9]{32}$/.test(owner) ||
			!Number.isSafeInteger(expires) ||
			expires <= Date.now() ||
			expires > Date.now() + 3600000
		)
			throw Error();
		if (op === 'retire') {
			const peer = sessions.get(sessionId);
			if (peer) {
				if (peer.scope !== scope || peer.owner !== owner) throw Error();
				drop(peer);
			}
			return {};
		}
		if (op === 'renew') {
			const until = msg.body?.until;
			if (!Number.isSafeInteger(until) || until <= expires || until > Date.now() + 3600000)
				throw Error();
			for (const peer of sessions.values())
				if (peer.scope === scope && peer.owner === owner && peer.expires >= expires)
					peer.expires = Math.max(peer.expires, until);
			return { until };
		}
		if (op === 'release') {
			for (const peer of sessions.values())
				if (peer.scope === scope && peer.owner === owner) drop(peer);
			return {};
		}
		if (op === 'session') {
			if (!id || sessions.has(id)) throw Error();
			const port = claim();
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
			ports.add(port);
			const s = {
				id,
				port,
				pc,
				scope,
				owner,
				expires,
				deadline: Date.now() + 45000,
				pipes: new Map(),
				published: new Map(),
				sources: new Map(),
			};
			sessions.set(id, s);
			pc.connectionStateChange.subscribe((state) => {
				if (state === 'failed' || state === 'closed') drop(s);
				if (state === 'connected') {
					s.deadline = Infinity;
					refreshNewVideo(s);
				}
				if (state === 'disconnected') s.deadline = Date.now() + 15000;
			});
			return { sessionId: id, cameraLayers: 2 };
		}
		const s = sessions.get(sessionId);
		if (!s || s.scope !== scope || s.owner !== owner || s.expires < expires || s.busy)
			throw Error();
		s.busy = true;
		try {
			return await negotiate(s, msg);
		} catch (e) {
			drop(s);
			throw e;
		} finally {
			s.busy = false;
		}
	}
	return {
		handle,
		publish,
		close() {
			clearInterval(gc);
			for (const s of sessions.values()) drop(s);
		},
	};
}
