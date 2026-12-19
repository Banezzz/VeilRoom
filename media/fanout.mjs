// Each receiving SFU instance shares one subscription per encrypted publication.
// Only already-authorized RTP crosses these process-local ports. No public socket.
import { MessageChannel } from 'node:worker_threads';
import { MediaStreamTrack } from 'werift';

const queueLimit = 96;

// Keep backpressure local to the delayed destination. Never retain more than
// queueLimit packets per feed, even when the destination's event loop stalls.
export function sendTrack(port, track, requestPicture, disposed) {
	let queued = 0,
		ended = false;
	const stop = () => port.close();
	const subscription = track.onReceiveRtp.subscribe((packet) => {
		if (ended || queued >= queueLimit) return;
		const bytes = packet.serialize();
		if (bytes.length > 4096) return;
		queued++;
		port.postMessage(Uint8Array.from(bytes));
	});
	port.on('message', (msg) => {
		if (msg === 'ack') queued = Math.max(0, queued - 16);
		if (msg === 'pli') requestPicture?.();
	});
	port.once('close', () => {
		ended = true;
		subscription.unSubscribe();
		track.removeEventListener('ended', stop);
		disposed();
	});
	track.addEventListener('ended', stop);
	port.postMessage(track.kind);
	return stop;
}

function connect(open) {
	return new Promise((resolve, reject) => {
		const { port1, port2 } = new MessageChannel();
		const timer = setTimeout(() => port1.close(), 4700);
		let track,
			accepted = 0;
		port1.once('close', () => {
			clearTimeout(timer);
			if (!track) return reject(Error('No active publication'));
			track.stop();
		});
		port1.on('message', (message) => {
			if (!track) {
				if (message !== 'audio' && message !== 'video') return port1.close();
				clearTimeout(timer);
				track = new MediaStreamTrack({ kind: message });
				resolve({ track, port: port1, refs: 0 });
				return;
			}
			if (++accepted % 16 === 0) port1.postMessage('ack');
			track.writeRtp(Buffer.from(message.buffer, message.byteOffset, message.byteLength));
		});
		open(port2);
	});
}

export function feeds(open) {
	const active = new Map();
	return async (seat, { sessionId, trackName, grant }) => {
		const id = seat.scope + '/' + sessionId + '/' + trackName;
		let pending = active.get(id);
		if (!pending) {
			if (active.size >= 192) throw Error('Too many feeds');
			pending = connect((port) =>
				open({ sessionId, trackName, scope: seat.scope, owner: seat.owner, grant }, port)
			);
			active.set(id, pending);
		}
		const remove = () => {
			if (active.get(id) === pending) active.delete(id);
		};
		const feed = await pending.catch(() => null);
		if (!feed || feed.track.stopped) {
			remove();
			return null;
		}
		if (!feed.refs++) feed.port.once('close', remove);
		let released = false;
		return {
			track: feed.track,
			pli: () => feed.port.postMessage('pli'),
			release() {
				if (released) return;
				released = true;
				if (!--feed.refs) {
					remove();
					feed.port.close();
				}
			},
		};
	};
}

// Export a worker's publication to a remote, authenticated SFU. A writable
// response is owned by the control thread and cannot be transferred to Node workers.
export function relayPublication(open, metrics) {
	if (metrics.outgoing >= 96) throw Error('Bridge limit');
	return async (res) => {
		const { port1: port, port2 } = new MessageChannel();
		let timer = setTimeout(() => port.close(), 4000),
			ready = false,
			count = 0;
		metrics.outgoing++;
		res.once('close', () => port.close());
		port.once('close', () => {
			clearTimeout(timer);
			metrics.outgoing--;
			if (!ready) res.writeHead(503);
			res.end();
		});
		port.on('message', (m) => {
			if (res.destroyed || res.writableEnded) return port.close();
			if (!ready) {
				if (m !== 'audio' && m !== 'video') return port.close();
				clearTimeout(timer);
				res.writeHead(200, {
					'content-type': 'application/vnd.veilroom.rtp',
					'x-media-kind': m,
					'cache-control': 'no-store, no-transform',
					'x-accel-buffering': 'no',
				});
				res.flushHeaders();
				ready = true;
				if (m === 'video') {
					port.postMessage('pli');
					timer = setInterval(() => port.postMessage('pli'), 3000);
				}
				return;
			}
			if (res.writableLength > 262144) return res.destroy();
			const b = Buffer.allocUnsafe(m.length + 2);
			b.writeUInt16BE(m.length);
			b.set(m, 2);
			res.write(b);
			metrics.bytes += b.length;
			if (++count % 16 === 0) port.postMessage('ack');
		});
		open(port2);
	};
}
