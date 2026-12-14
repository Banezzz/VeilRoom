// Cloudflare Realtime: one outbound transport and one shared receiving transport.
// SDP goes to the deployment's same-origin API. Track keys never enter that API.
const SESSION_ID = /^[a-fA-F0-9]{32}$/;
const TRACK_NAME = /^[a-f0-9-]{36}$/;
const KEY = /^[A-Za-z0-9+/]{43}=$/;
const MAX_RETRIES = 2;

export function supportsSFU() {
	return Boolean(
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
		globalThis.crypto?.subtle
	);
}

function waitFor(target, event, ready, signal, timeout) {
	return new Promise((resolve, reject) => {
		const finish = (error) => {
			clearTimeout(timer);
			target.removeEventListener(event, check);
			signal.removeEventListener('abort', abort);
			if (error) reject(error);
			else resolve();
		};
		const check = () => {
			if (ready()) finish();
		};
		const abort = () => finish(signal.reason);
		const timer = setTimeout(() => finish(new Error('SFU timeout')), timeout);
		target.addEventListener(event, check);
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) abort();
		else check();
	});
}

async function localSDP(pc, description, signal) {
	await pc.setLocalDescription(description);
	await waitFor(
		pc,
		'icegatheringstatechange',
		() => pc.iceGatheringState === 'complete',
		signal,
		8000
	);
	return pc.localDescription;
}

function codecs(kind) {
	const codec = kind === 'audio' ? 'audio/opus' : 'video/vp8';
	const list = RTCRtpSender.getCapabilities(kind).codecs.filter(
		(c) => c.mimeType.toLowerCase() === codec
	);
	if (!list.length) throw new Error('Unsupported SFU codec');
	return list;
}

function mediaTag(id, sessionId, { kind, trackName }) {
	return JSON.stringify(['NodeCrypt/media/1', id, sessionId, kind, trackName]);
}

async function request(accessCode, signal, session, operation, body) {
	const headers = { Authorization: 'Bearer ' + accessCode, 'Content-Type': 'application/json' };
	if (session) headers['X-Session-Token'] = session.ownerToken;
	const path = '/api/calls/sfu/sessions/' + (session ? session.sessionId + '/' + operation : 'new');
	const response = await fetch(path, {
		method: operation.endsWith('new') ? 'POST' : 'PUT',
		headers,
		body: JSON.stringify(body),
		redirect: 'error',
		cache: 'no-store',
		referrerPolicy: 'strict-origin',
		signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
	});
	if (!response.ok) throw new Error('SFU HTTP ' + response.status);
	const result = await response.json();
	if (
		result.errorCode ||
		result.error ||
		(body?.tracks && result.tracks?.length !== body.tracks.length)
	) {
		throw new Error('SFU negotiation failed');
	}
	return result;
}

async function connect(accessCode, signal, fail) {
	const session = await request(accessCode, signal, null, 'new');
	signal.throwIfAborted();
	if (
		typeof session.sessionId !== 'string' ||
		!SESSION_ID.test(session.sessionId) ||
		!session.ownerToken
	)
		throw new Error('Invalid SFU session');
	const pc = new RTCPeerConnection({
		bundlePolicy: 'max-bundle',
		iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }],
	});
	let offline;
	const close = () => {
		signal.removeEventListener('abort', close);
		clearTimeout(offline);
		pc.close();
	};
	signal.addEventListener('abort', close, { once: true });
	pc.onconnectionstatechange = () => {
		clearTimeout(offline);
		if (pc.connectionState === 'failed') fail(new Error('SFU connection failed'));
		if (pc.connectionState === 'disconnected')
			offline = setTimeout(() => fail(new Error('SFU disconnected')), 15000);
	};
	return {
		pc,
		close,
		sessionId: session.sessionId,
		ready: () =>
			waitFor(pc, 'connectionstatechange', () => pc.connectionState === 'connected', signal, 15000),
		api: (op, body) => request(accessCode, signal, session, op, body),
	};
}

async function closeTracks(connection, entries, signal) {
	const { pc, api } = connection;
	const tracks = entries.map(({ transceiver }) => ({ mid: transceiver.mid }));
	for (const { transceiver } of entries) transceiver.stop();
	const sessionDescription = await localSDP(pc, await pc.createOffer(), signal);
	const result = await api('tracks/close', { tracks, sessionDescription, force: false });
	await pc.setRemoteDescription(result.sessionDescription);
	if (result.tracks.some((track) => track.errorCode && track.errorCode !== 'close_track_error')) {
		throw new Error('SFU close failed');
	}
}

export async function createSFU({
	accessCode,
	stream,
	signal: parent,
	onStream,
	onError,
	send,
	selfId,
}) {
	parent.throwIfAborted();
	if (!supportsSFU()) throw new Error('Encoded media transforms required');
	const controller = new AbortController();
	const { signal } = controller;
	const worker = new Worker(new URL('./call-sfu-worker.js', import.meta.url), { type: 'module' });
	const peers = new Map();
	const local = new Map();
	const subscriptions = new Map();
	let retryTimer,
		refreshQueued = false;
	let publisher,
		subscriber,
		focused = null;
	function close() {
		if (signal.aborted) return;
		parent.removeEventListener('abort', close);
		clearTimeout(retryTimer);
		controller.abort();
		worker.terminate();
		local.clear();
		subscriptions.clear();
		peers.clear();
	}
	function fail(error) {
		if (signal.aborted) return;
		close();
		onError(error);
	}
	parent.addEventListener('abort', close, { once: true });
	worker.onerror = () => fail(new Error('SFU encryption worker failed'));
	let ready = false;
	worker.onmessage = ({ data }) => {
		if (data === 'ready') ready = true;
		else fail(new Error('SFU encryption failed'));
	};
	// Mutations and their SDP exchanges must be atomic relative to other mutations.
	let queue = Promise.resolve();
	function enqueue(task) {
		const result = queue.then(() => {
			signal.throwIfAborted();
			return task();
		});
		queue = result.catch(fail);
		return result;
	}

	function rekey(entry) {
		entry.secret = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
		worker.postMessage({ tag: entry.tag, secret: entry.secret, encrypt: true });
	}
	function announce(rotate) {
		if (rotate) for (const entry of local.values()) rekey(entry);
		const tracks = Array.from(local.values())
			.filter((entry) => entry.live)
			.map(({ kind, trackName, secret }) => ({ kind, trackName, secret }));
		for (const id of peers.keys()) {
			send(id, { sessionId: publisher.sessionId, tracks });
		}
	}

	async function publish(media) {
		const { pc, api, sessionId } = publisher;
		const added = media.map((track) => {
			const kind = track.kind;
			const transceiver = pc.addTransceiver(track, {
				direction: 'sendonly',
				sendEncodings: [{ maxBitrate: kind === 'video' ? 900000 : 40000 }],
			});
			transceiver.setCodecPreferences(codecs(kind));
			const entry = { kind, transceiver, trackName: crypto.randomUUID() };
			entry.tag = mediaTag(selfId, sessionId, entry);
			local.set(kind, entry);
			rekey(entry);
			// Attach before the first offer: no path may send a plaintext frame.
			transceiver.sender.transform = new RTCRtpScriptTransform(worker, { tag: entry.tag });
			return entry;
		});
		const sessionDescription = await localSDP(pc, await pc.createOffer(), signal);
		const tracks = added.map(({ transceiver, trackName }) => ({
			location: 'local',
			mid: transceiver.mid,
			trackName,
		}));
		const response = await api('tracks/new', { tracks, sessionDescription });
		if (
			response.tracks.some(
				(t) =>
					t.errorCode ||
					!tracks.some(({ mid, trackName }) => t.mid === mid && t.trackName === trackName)
			)
		)
			throw new Error('SFU publish failed');
		await pc.setRemoteDescription(response.sessionDescription);
		await publisher.ready();
		for (const entry of added) entry.live = true;
		announce(false);
	}
	async function video(track) {
		const entry = local.get('video');
		if (!entry) {
			if (track) await publish([track]);
		} else if (track) {
			await entry.transceiver.sender.replaceTrack(track);
		} else {
			local.delete('video');
			worker.postMessage({ tag: entry.tag });
			announce(false);
			await closeTracks(publisher, [entry], signal);
		}
	}

	function refresh(id) {
		if (!peers.has(id)) return;
		const tracks = Array.from(subscriptions.values())
			.filter((e) => e.id === id && peers.get(id).has(e.tag))
			.map((e) => e.transceiver.receiver.track);
		if (tracks.length) onStream(id, new MediaStream(tracks));
	}

	async function subscribe(entries) {
		if (!subscriber) subscriber = await connect(accessCode, signal, fail);
		const { pc, api } = subscriber;
		const tracks = entries.map(({ sessionId, trackName }) => ({
			location: 'remote',
			sessionId,
			trackName,
		}));
		const response = await api('tracks/new', { tracks });
		const pending = new Map();
		let retry = false;
		response.tracks.forEach((track, index) => {
			// A publisher can withdraw a track while its subscription is in flight.
			const entry =
				track.sessionId && track.trackName
					? entries.find((e) => e.sessionId === track.sessionId && e.trackName === track.trackName)
					: entries.at(index);
			if (!entry) throw new Error('Unexpected SFU publication');
			if (track.errorCode) {
				if (!peers.get(entry.id)?.has(entry.tag)) return;
				if (
					['not_found_track_error', 'empty_track_error'].includes(track.errorCode) &&
					entry.attempts++ < MAX_RETRIES
				) {
					retry = true;
					return;
				}
				throw new Error('SFU subscription failed');
			}
			if (typeof track.mid !== 'string' || pending.has(track.mid))
				throw new Error('Invalid SFU mid');
			pending.set(track.mid, entry);
		});
		if (retry) {
			clearTimeout(retryTimer);
			retryTimer = setTimeout(scheduleRefresh, 1000);
		}
		if (!pending.size && !response.sessionDescription) return;
		pc.ontrack = ({ track, transceiver }) => {
			const entry = pending.get(transceiver.mid);
			if (!entry || track.kind !== entry.kind) {
				track.stop();
				fail(new Error('Unexpected SFU track'));
				return;
			}
			try {
				transceiver.receiver.transform = new RTCRtpScriptTransform(worker, { tag: entry.tag });
				transceiver.setCodecPreferences(codecs(entry.kind));
				subscriptions.set(entry.tag, { id: entry.id, tag: entry.tag, transceiver });
				pending.delete(transceiver.mid);
			} catch (error) {
				fail(error);
			}
		};
		await pc.setRemoteDescription(response.sessionDescription);
		if (pending.size) throw new Error('Missing SFU track');
		const sessionDescription = await localSDP(pc, await pc.createAnswer(), signal);
		await api('renegotiate', { sessionDescription });
		await subscriber.ready();
		for (const id of new Set(entries.map((entry) => entry.id))) refresh(id);
	}

	function scheduleRefresh() {
		if (refreshQueued || signal.aborted) return;
		refreshQueued = true;
		enqueue(reconcile);
	}

	async function reconcile() {
		refreshQueued = false;
		const desired = new Map();
		for (const [id, tracks] of peers) {
			for (const [tag, entry] of tracks) {
				if (entry.kind === 'audio' || !focused || focused === id) desired.set(tag, entry);
			}
		}
		const removals = Array.from(subscriptions.values()).filter((e) => !desired.has(e.tag));
		if (removals.length) {
			for (const entry of removals) subscriptions.delete(entry.tag);
			if (!subscriptions.size) {
				// A session with no remaining media can be discarded without renegotiating.
				subscriber.close();
				subscriber = null;
			} else await closeTracks(subscriber, removals, signal);
			for (const id of new Set(removals.map((e) => e.id))) refresh(id);
		}
		const additions = Array.from(desired.values()).filter((entry) => !subscriptions.has(entry.tag));
		if (additions.length) await subscribe(additions);
	}

	function receive(id, data) {
		const previous = peers.get(id);
		if (
			!previous ||
			typeof data?.sessionId !== 'string' ||
			!SESSION_ID.test(data.sessionId) ||
			data.sessionId === publisher.sessionId ||
			!Array.isArray(data.tracks) ||
			!data.tracks.length ||
			data.tracks.length > 2
		)
			return;
		// A peer may rotate keys or change tracks, but cannot claim a different
		// publisher session or a session already announced by another peer.
		for (const [other, publications] of peers) {
			const existing = publications.values().next().value;
			if (existing && (other === id) !== (existing.sessionId === data.sessionId)) return;
		}
		const tracks = new Map();
		for (const t of data.tracks) {
			if (
				!['audio', 'video'].includes(t?.kind) ||
				typeof t.trackName !== 'string' ||
				!TRACK_NAME.test(t.trackName) ||
				typeof t.secret !== 'string' ||
				!KEY.test(t.secret)
			)
				return;
			const tag = mediaTag(id, data.sessionId, t);
			tracks.set(tag, {
				tag,
				id,
				sessionId: data.sessionId,
				kind: t.kind,
				trackName: t.trackName,
				secret: t.secret,
				attempts: previous.get(tag)?.attempts || 0,
			});
		}
		if (
			new Set(data.tracks.map((t) => t.kind)).size !== data.tracks.length ||
			new Set(data.tracks.map((t) => t.trackName)).size !== data.tracks.length ||
			!data.tracks.some((t) => t.kind === 'audio')
		)
			return;
		for (const [tag, entry] of tracks) {
			if (previous.get(tag)?.secret !== entry.secret)
				worker.postMessage({ tag, secret: entry.secret, encrypt: false });
		}
		for (const tag of previous.keys()) if (!tracks.has(tag)) worker.postMessage({ tag });
		peers.set(id, tracks);
		if (tracks.size !== previous.size || [...tracks.keys()].some((tag) => !previous.has(tag)))
			scheduleRefresh();
	}

	try {
		await waitFor(worker, 'message', () => ready, signal, 5000);
		publisher = await connect(accessCode, signal, fail);
		await publish(stream.getTracks());
		return {
			add(id) {
				if (!signal.aborted && id !== selfId && !peers.has(id)) {
					peers.set(id, new Map());
					announce(true);
				}
			},
			remove(id) {
				const previous = peers.get(id);
				if (!previous) return;
				peers.delete(id);
				announce(true);
				for (const tag of previous.keys()) worker.postMessage({ tag });
				if (focused === id) focused = null;
				scheduleRefresh();
			},
			setVideo: (track) => enqueue(() => video(track)),
			focus(id) {
				focused = id;
				scheduleRefresh();
			},
			receive,
			close,
		};
	} catch (error) {
		close();
		throw error;
	}
}
