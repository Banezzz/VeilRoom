// Signed, single-use subscriptions to encrypted RTP. No media keys or SDP
// cross this link. Each destination shares one reader per remote publication.
import { MediaStreamTrack } from 'werift';
import { once } from 'node:events';
import { signedRequest } from '../shared/media-gateway.js';
const mime = 'application/vnd.veilroom.rtp';
function headers(res, kind) {
	res.writeHead(200, {
		'content-type': mime,
		'x-media-kind': kind,
		'cache-control': 'no-store, no-transform',
		'x-accel-buffering': 'no',
	});
	res.flushHeaders();
}
async function open(grant, abort) {
	const timer = setTimeout(() => abort.abort(), 4000);
	try {
		const response = await fetch(grant.url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-veil-mac': grant.signature },
			body: grant.body,
			redirect: 'error',
			signal: abort.signal,
		});
		const kind = response.headers.get('x-media-kind');
		if (
			!response.ok ||
			response.headers.get('content-type') !== mime ||
			!['audio', 'video'].includes(kind)
		) {
			abort.abort();
			throw Error('Publication unavailable');
		}
		return { kind, body: response.body };
	} finally {
		clearTimeout(timer);
	}
}
export function forwardPipe(origin, msg) {
	return async (res) => {
		const controller = new AbortController();
		res.once('close', () => controller.abort());
		try {
			const { body, kind } = await open(signedRequest(origin, msg), controller);
			headers(res, kind);
			for await (const bytes of body) {
				if (res.destroyed) break;
				if (!res.write(bytes)) await once(res, 'drain', { signal: controller.signal });
			}
			res.end();
		} finally {
			controller.abort();
		}
	};
}
export function publishPipe(session, pub, trackName, metrics) {
	if (!pub || !session || session.direction !== 'publish' || metrics.outgoing >= 96)
		throw Error('Unavailable track');
	return (res) => {
		const track = pub.receiver.track;
		headers(res, pub.kind);
		metrics.outgoing++;
		const pli = () => {
			if (session.published.get(trackName) !== pub || session.expires <= Date.now())
				return res.end();
			if (pub.kind === 'video' && track.ssrc) pub.receiver.sendRtcpPLI(track.ssrc).catch(() => {});
		};
		const timer = setInterval(pli, 3000);
		const stop = () => res.end();
		session.pipes.add(stop);
		const { unSubscribe } = track.onReceiveRtp.subscribe((packet) => {
			if (
				res.destroyed ||
				res.writableEnded ||
				session.published.get(trackName) !== pub ||
				session.expires <= Date.now()
			)
				return;
			if (res.writableLength > 262144) return res.destroy();
			const raw = packet.serialize();
			if (raw.length > 4096) return;
			const framed = Buffer.allocUnsafe(2 + raw.length);
			framed.writeUInt16BE(raw.length);
			raw.copy(framed, 2);
			res.write(framed);
			metrics.bytes += framed.length;
		});
		res.once('close', () => {
			clearInterval(timer);
			session.pipes.delete(stop);
			unSubscribe();
			metrics.outgoing--;
		});
		pli();
	};
}
export function links() {
	const feeds = new Map(),
		broken = new Map();
	const metrics = { outgoing: 0, bytes: 0 };
	function failure(scope) {
		for (const [id, until] of broken) if (until < Date.now()) broken.delete(id);
		return broken.has(scope);
	}
	async function follow(key, s, grant) {
		const controller = new AbortController();
		const { kind, body } = await open(grant, controller);
		const track = new MediaStreamTrack({ kind });
		const feed = { refs: 0, kind, track, close: () => controller.abort() };
		async function pump() {
			let buf = Buffer.alloc(0);
			try {
				for await (const chunk of body) {
					buf = Buffer.concat([buf, chunk]);
					while (buf.length > 1) {
						const len = buf.readUInt16BE(0);
						if (len < 12 || len > 4096) throw Error('Invalid RTP frame');
						if (buf.length < len + 2) break;
						track.writeRtp(buf.subarray(2, len + 2));
						buf = buf.subarray(len + 2);
					}
				}
			} catch {
				if (!controller.signal.aborted) broken.set(s.scope, Date.now() + 45000);
			} finally {
				feed.closed = true;
				controller.abort();
				track.stop();
			}
		}
		void pump();
		return feed;
	}
	async function acquire(s, sessionId, name, grant) {
		const key = s.scope + '/' + sessionId + '/' + name;
		if (!feeds.has(key)) {
			if (feeds.size >= 96) throw Error('Bridge capacity');
			const url = new URL(grant.url);
			if (
				url.protocol !== 'https:' &&
				!(process.env.MEDIA_LAB === '1' && /^http:\/\/media-edge-[123]:8090$/.test(url.origin))
			)
				throw Error('TLS required');
			if (url.username || url.password || url.pathname !== '/v1/control' || url.search || url.hash)
				throw Error('Control path required');
			feeds.set(key, follow(key, s, grant));
		}
		const pending = feeds.get(key);
		try {
			const feed = await pending;
			if (feed.closed) throw Error();
			feed.refs++;
			let released = false;
			return {
				kind: feed.kind,
				track: feed.track,
				release() {
					if (released) return;
					released = true;
					if (--feed.refs === 0) {
						if (feeds.get(key) === pending) feeds.delete(key);
						feed.close();
					}
				},
			};
		} catch {
			if (feeds.get(key) === pending) feeds.delete(key);
			broken.set(s.scope, Date.now() + 45000);
			return null;
		}
	}
	return { acquire, metrics, failure, count: () => feeds.size };
}
