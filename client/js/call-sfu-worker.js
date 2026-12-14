import { makeFrameCipher } from './call-sfu-frames.js';

// Keep the replay counter across unsubscribe / resubscribe in speaker mode.
const ciphers = new Map();
self.onmessage = ({ data: { tag, secret, encrypt } }) => {
	if (secret) ciphers.set(tag, makeFrameCipher(tag, secret, encrypt));
	else ciphers.delete(tag);
};

self.onrtctransform = ({ transformer }) => {
	const { tag } = transformer.options;
	const filter = new TransformStream({
		async transform(frame, controller) {
			const cipher = ciphers.get(tag);
			if (!cipher) return;
			try {
				if (!(await cipher(frame))) return;
			} catch {
				self.postMessage('error');
				return;
			}
			if (ciphers.get(tag) === cipher) controller.enqueue(frame);
		},
	});
	// Closing or replacing a transceiver cancels its streams.
	transformer.readable
		.pipeThrough(filter)
		.pipeTo(transformer.writable)
		.catch(() => {});
};
self.postMessage('ready');
