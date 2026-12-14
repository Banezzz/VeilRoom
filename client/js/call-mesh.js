import { codecs, newSecret, mediaWorker, KEY } from './call-media.js';

// One authenticated signaling channel per pair. Never downgrade an ICE policy on failure.
export async function meshConfig(mode, accessCode, signal) {
	if (mode === 'direct') {
		return { iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] };
	}
	if (mode !== 'relay') throw new Error('Invalid mode');
	const response = await fetch('/api/calls/turn', {
		method: 'POST',
		mode: 'same-origin',
		redirect: 'error',
		referrerPolicy: 'strict-origin',
		headers: { Authorization: 'Bearer ' + accessCode },
		cache: 'no-store',
		signal,
	});
	if (!response.ok) throw new Error('Relay unavailable');
	const { iceServers } = await response.json();
	if (!Array.isArray(iceServers) || !iceServers.length) throw new Error('Missing relay');
	return { iceServers, iceTransportPolicy: 'relay' };
}

// Reserve the selected media sections once. The smaller peer ID offers, only the other answers.
// Changing camera or sharing a screen never requires another SDP negotiation.
export function meshPeer({
	config,
	voiceOnly = false,
	offerer,
	localSession,
	remoteSession,
	stream,
	send,
	onStream,
	onState,
	onFailure,
}) {
	const pc = new RTCPeerConnection({ ...config, bundlePolicy: 'max-bundle' });
	const remote = new MediaStream();
	let worker;
	try {
		worker = mediaWorker();
	} catch (error) {
		pc.close();
		throw error;
	}
	const kinds = voiceOnly ? ['audio'] : ['audio', 'video'];
	const outgoing = { audio: newSecret() };
	if (!voiceOnly) outgoing.video = newSecret();
	function tag(sender, receiver, kind) {
		return JSON.stringify(['NodeCrypt/mesh/1', sender, receiver, kind]);
	}
	for (const kind of kinds) {
		worker.postMessage({
			tag: tag(localSession, remoteSession, kind),
			secret: kind === 'audio' ? outgoing.audio : outgoing.video,
			encrypt: true,
		});
	}
	worker.onerror = fail;
	worker.onmessage = ({ data }) => {
		if (data !== 'ready') fail();
	};
	const pending = [];
	let videoSender;
	let sentDescription = false;
	let chain = Promise.resolve();
	let closed = false;
	let receivedDescription = false;
	let candidates = 0;
	let timeout = setTimeout(fail, 30000);

	function close() {
		closed = true;
		clearTimeout(timeout);
		pc.close();
		worker.terminate();
		remote.getTracks().forEach((track) => track.stop());
	}
	function fail() {
		if (closed) return;
		close();
		onFailure();
	}
	function enqueue(operation) {
		chain = chain.then(() => !closed && operation()).catch(fail);
		return chain;
	}
	pc.onconnectionstatechange = () => {
		if (closed) return;
		if (pc.connectionState === 'failed') return fail();
		const connected = pc.connectionState === 'connected';
		if (connected) {
			clearTimeout(timeout);
			// Browsers choose the actual rate. Bound each outgoing copy in a mesh.
			for (const section of pc.getTransceivers()) {
				const params = section.sender.getParameters();
				if (!params.encodings?.length) continue;
				params.encodings[0].maxBitrate = section.receiver.track.kind === 'video' ? 650000 : 40000;
				section.sender.setParameters(params).catch(() => {
					// Some engines only allow bitrate control during negotiation.
				});
			}
		}
		if (pc.connectionState === 'disconnected') {
			clearTimeout(timeout);
			timeout = setTimeout(fail, 12000);
		}
		onState(connected);
	};
	// Chrome can permanently bypass encoded transforms after the first event loop
	// turn. Install both directions synchronously in the transceiver creation task.
	const protectedSections = new Map();
	function protect(section) {
		const kind = section.receiver.track.kind;
		if (protectedSections.get(kind) === section) return;
		if (!kinds.includes(kind) || protectedSections.has(kind))
			throw new Error('Unexpected media section');
		section.setCodecPreferences(codecs(kind));
		section.sender.transform = new RTCRtpScriptTransform(worker, {
			tag: tag(localSession, remoteSession, kind),
		});
		section.receiver.transform = new RTCRtpScriptTransform(worker, {
			tag: tag(remoteSession, localSession, kind),
		});
		protectedSections.set(kind, section);
	}
	pc.ontrack = ({ track, transceiver }) => {
		if (closed) return;
		try {
			if (!offerer) protect(transceiver);
			if (protectedSections.get(track.kind) !== transceiver) return fail();
		} catch {
			return fail();
		}
		remote.addTrack(track);
		onStream(remote);
	};
	pc.onicecandidate = ({ candidate }) => {
		if (!candidate || closed) return;
		if (config.iceTransportPolicy === 'relay' && candidate.type !== 'relay') return;
		const data = { candidate: candidate.toJSON() };
		if (sentDescription) send(data);
		else pending.push(data);
	};
	async function describe() {
		await pc.setLocalDescription();
		if (closed) return;
		// Keys are siblings of SDP in the encrypted peer envelope, never SDP attributes.
		send({ description: pc.localDescription.toJSON(), keys: outgoing });
		outgoing.audio = outgoing.video = null;
		sentDescription = true;
		for (const item of pending) send(item);
		pending.length = 0;
	}
	async function publish() {
		for (const kind of kinds) {
			const section = offerer
				? pc.addTransceiver(kind, { direction: 'sendrecv' })
				: pc.getTransceivers().find((t) => t.receiver.track.kind === kind);
			section.direction = 'sendrecv';
			if (offerer) protect(section);
			if (protectedSections.get(kind) !== section) throw new Error('Unprotected transceiver');
			if (kind === 'video') videoSender = section.sender;
			await section.sender.replaceTrack(stream.getTracks().find((t) => t.kind === kind) || null);
		}
		await describe();
	}
	if (offerer) enqueue(publish);

	function receive(data) {
		if (!data || closed) return;
		const { description, candidate } = data;
		if (
			description &&
			!receivedDescription &&
			description.type === (offerer ? 'answer' : 'offer') &&
			typeof description.sdp === 'string' &&
			description.sdp.length <= 65536
		) {
			if (
				typeof data.keys?.audio !== 'string' ||
				!KEY.test(data.keys.audio) ||
				(voiceOnly
					? data.keys.video !== undefined || /^m=(?!audio )/m.test(description.sdp)
					: typeof data.keys.video !== 'string' ||
						!KEY.test(data.keys.video) ||
						data.keys.audio === data.keys.video)
			)
				return fail();
			receivedDescription = true;
			for (const kind of kinds) {
				worker.postMessage({
					tag: tag(remoteSession, localSession, kind),
					secret: kind === 'audio' ? data.keys.audio : data.keys.video,
					encrypt: false,
				});
			}
			enqueue(async () => {
				await pc.setRemoteDescription(description);
				if (!offerer) await publish();
			});
		} else if (
			receivedDescription &&
			candidate &&
			typeof candidate.candidate === 'string' &&
			candidate.candidate.length <= 2048 &&
			++candidates <= 64
		) {
			enqueue(() => pc.addIceCandidate(candidate));
		}
	}
	return { close, receive, setVideo: (track) => enqueue(() => videoSender?.replaceTrack(track)) };
}
