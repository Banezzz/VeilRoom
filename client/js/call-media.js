import FrameWorker from './call-frame-worker.js?worker&inline';

export const KEY = /^[A-Za-z0-9+/]{43}=$/;

// Audio-only profiles have distinct wire modes. Legacy clients cannot mistake
// these invitations for calls that negotiated both audio and video.
const profiles = new Map();
for (const connection of ['direct', 'relay', 'sfu']) {
	for (const voiceOnly of [false, true]) {
		const mode = voiceOnly ? 'voice-' + connection : connection;
		const limit = connection === 'sfu' ? 16 : voiceOnly ? 12 : 4;
		profiles.set(mode, Object.freeze({ mode, connection, voiceOnly, limit }));
	}
}

export function callProfile(mode) {
	return profiles.get(mode);
}

// Receiving a presentation uses the ordinary video path.
export function supportsDisplayCapture() {
	return typeof globalThis.navigator?.mediaDevices?.getDisplayMedia === 'function';
}

export function supportsMedia(voiceOnly = false) {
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
			(voiceOnly || codecs('video').length)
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
	return new FrameWorker();
}
