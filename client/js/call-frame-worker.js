import { makeFrameCipher } from './call-frames.js';

// Keep the replay counter across unsubscribe / resubscribe in speaker mode.
const ciphers = new Map();
self.onmessage = ({ data: { tag, secret, encrypt } }) => {
	if (secret) ciphers.set(tag, { encrypt, processFrame: makeFrameCipher(tag, secret, encrypt) });
	else ciphers.delete(tag);
};

async function requestKeyFrame(receiver) {
	try {
		await receiver.sendKeyFrameRequest?.();
	} catch {
		// The receiver may have closed during a track or route change.
	}
}

self.onrtctransform = ({ transformer }) => {
	const { tag } = transformer.options;
	let gap = false;
	let nextRequest = 0;
	const filter = new TransformStream({
		async transform(frame, controller) {
			const cipher = ciphers.get(tag);
			let accepted;
			try {
				accepted = await cipher?.processFrame(frame);
			} catch {
				self.postMessage('error');
				return;
			}
			if (!accepted || ciphers.get(tag) !== cipher) {
				gap = true;
				return;
			}
			// A missing reference frame can stall the decoder across a key
			// rotation. Wait for authenticated video before asking for a refresh.
			if (gap && !cipher.encrypt && frame.type === 'delta' && performance.now() >= nextRequest) {
				nextRequest = performance.now() + 1000;
				void requestKeyFrame(transformer);
			}
			gap = false;
			controller.enqueue(frame);
		},
	});
	// Closing or replacing a transceiver cancels its streams.
	transformer.readable
		.pipeThrough(filter)
		.pipeTo(transformer.writable)
		.catch(() => {});
};
self.postMessage('ready');
