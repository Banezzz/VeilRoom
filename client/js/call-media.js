export const KEY = /^[A-Za-z0-9+/]{43}=$/;

export function supportsMedia() {
	try {
		return Boolean(
			globalThis.RTCPeerConnection &&
			globalThis.crypto?.randomUUID &&
			globalThis.navigator?.mediaDevices?.getUserMedia &&
			globalThis.isSecureContext &&
			globalThis.AbortSignal?.any &&
			globalThis.AbortSignal?.timeout &&
			globalThis.RTCRtpScriptTransform &&
			globalThis.RTCRtpSender &&
			'transform' in RTCRtpSender.prototype &&
			globalThis.RTCRtpReceiver &&
			'transform' in RTCRtpReceiver.prototype &&
			globalThis.RTCRtpTransceiver?.prototype.setCodecPreferences &&
			globalThis.Worker &&
			globalThis.crypto?.subtle &&
			codecs('audio').length &&
			codecs('video').length
		);
	} catch {
		return false;
	}
}

export function codecs(kind) {
	const codec = kind === 'audio' ? 'audio/opus' : 'video/vp8';
	const list = RTCRtpSender.getCapabilities(kind).codecs.filter(
		(c) => c.mimeType.toLowerCase() === codec
	);
	if (!list.length) throw new Error('Unsupported call codec');
	return list;
}

// Independent 256-bit keys travel only inside authenticated PQ peer envelopes.
export function newSecret() {
	const raw = crypto.getRandomValues(new Uint8Array(32));
	const secret = btoa(String.fromCharCode(...raw));
	raw.fill(0);
	return secret;
}

export function mediaWorker() {
	return new Worker(new URL('./call-frame-worker.js', import.meta.url), { type: 'module' });
}
