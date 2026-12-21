import { subscriptionHealth } from './call-subscription-health.js';
import {
	roles,
	kindOf,
	isScreen,
	tracksByRole,
	networkMonitor,
	connectionError,
} from './call-network.js';
import { supportsMedia, codecs, newSecret, mediaWorker, KEY } from './call-media.js';

// Cloudflare Realtime: one outbound transport and one shared receiving transport.
// SDP goes to the deployment's same-origin API. Track keys never enter that API.
const SESSION_ID = /^(?:[a-fA-F0-9]{32}|[a-fA-F0-9]{64})$/;
const TRACK_NAME = /^[a-f0-9-]{36}$/;
const MAX_RETRIES = 2;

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
		const timer = setTimeout(() => finish(connectionError('SFU timeout')), timeout);
		target.addEventListener(event, check);
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) abort();
		else check();
	});
}

async function localSDP(pc, description, signal, privateSFU = false) {
	await pc.setLocalDescription(description);
	// ICE Lite waits for browser checks and ignores remote candidates. It only
	// needs credentials and fingerprints. Avoid blocking on slow interface discovery.
	if (privateSFU) return { type: description.type, sdp: description.sdp };
	await waitFor(
		pc,
		'icegatheringstatechange',
		() => pc.iceGatheringState === 'complete',
		signal,
		8000
	);
	return pc.localDescription;
}

function mediaTag(id, sessionId, { role, trackName }) {
	return JSON.stringify(['NodeCrypt/media/2', id, sessionId, role, trackName]);
}

async function request(accessCode, signal, session, operation, body) {
	const headers = {
		Authorization: 'Bearer ' + (typeof accessCode === 'function' ? accessCode() : accessCode),
		'Content-Type': 'application/json',
	};
	if (operation === 'ice' || !session) headers['X-VeilRoom-Turn'] = 'short';
	if (session) headers['X-Session-Token'] = session.ownerToken;
	const path = '/api/calls/sfu/sessions/' + (session ? session.sessionId + '/' + operation : 'new');
	let response;
	try {
		response = await fetch(path, {
			method:
				operation.endsWith('new') || operation === 'ice' || operation === 'retire' ? 'POST' : 'PUT',
			headers,
			body: JSON.stringify(body),
			redirect: 'error',
			cache: 'no-store',
			referrerPolicy: 'strict-origin',
			signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
		});
	} catch (error) {
		if (signal.aborted) throw error;
		throw connectionError('SFU request failed');
	}
	if (response.status >= 500) throw connectionError('SFU upstream failed');
	if (!response.ok) {
		const error = Object.assign(new Error('SFU HTTP ' + response.status), {
			status: response.status,
		});
		// Only the deployment's explicit retired-track denial can invalidate
		// a subset. A missing, malformed or general refusal still fails closed.
		if (
			response.status === 403 &&
			operation === 'tracks/new' &&
			body?.tracks?.every((t) => t.location === 'remote')
		) {
			const denied = await response.json().catch(() => null);
			const bad = denied?.invalidTracks;
			if (
				denied?.error === 'call_request_failed' &&
				Array.isArray(bad) &&
				bad.length > 0 &&
				bad.length <= body.tracks.length &&
				new Set(bad).size === bad.length &&
				bad.every((i) => Number.isInteger(i) && i >= 0 && i < body.tracks.length)
			)
				error.retired = new Set(bad.map((i) => body.tracks.at(i).sessionId));
		}
		throw error;
	}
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

function tcpServers({ iceServers }) {
	const servers = iceServers
		.map((server) => ({ ...server, urls: server.urls.filter((u) => u.endsWith('?transport=tcp')) }))
		.filter((server) => server.urls.length);
	if (!servers.length) throw connectionError('Missing private TCP relay');
	return servers;
}

async function connect(accessCode, signal, fail, relay, prepare) {
	const session = await request(accessCode, signal, null, 'new');
	signal.throwIfAborted();
	if (
		typeof session.sessionId !== 'string' ||
		!SESSION_ID.test(session.sessionId) ||
		!session.ownerToken
	)
		throw new Error('Invalid SFU session');
	let prepared = false;
	if (!relay && session.selfHosted && session.relayAvailable && prepare) {
		try {
			relay = await prepare(session);
			signal.throwIfAborted();
			prepared = !!relay;
		} catch (error) {
			signal.throwIfAborted();
			if (error.status === 401 || error.status === 403) throw error;
		}
	}
	const pc = new RTCPeerConnection({
		bundlePolicy: 'max-bundle',
		iceServers: session.selfHosted ? relay || [] : [{ urls: 'stun:stun.cloudflare.com:3478' }],
		...(session.selfHosted && relay ? { iceTransportPolicy: 'relay' } : {}),
	});
	let retired;
	function retire() {
		if (!session.selfHosted) return;
		// Old gateways do not implement retirement. Keep their normal expiry
		// and do not block recovery on a lost cleanup response.
		retired ??= request(accessCode, AbortSignal.timeout(1800), session, 'retire', {}).catch(
			() => {}
		);
		return retired;
	}
	let offline,
		established = false;
	const close = () => {
		signal.removeEventListener('abort', close);
		clearTimeout(offline);
		pc.close();
	};
	signal.addEventListener('abort', close, { once: true });
	pc.onconnectionstatechange = () => {
		clearTimeout(offline);
		if (!established) return;
		if (pc.connectionState === 'failed') fail(connectionError('SFU connection failed'), pc);
		if (pc.connectionState === 'disconnected')
			offline = setTimeout(() => fail(connectionError('SFU disconnected'), pc), 5000);
	};
	return {
		pc,
		close,
		retire,
		sessionId: session.sessionId,
		selfHosted: session.selfHosted === true,
		dual: session.selfHosted === true && session.cameraLayers === 2,
		prepared,
		canRelay: session.selfHosted === true && session.relayAvailable === true && !relay,
		ready: async () => {
			try {
				await waitFor(
					pc,
					'connectionstatechange',
					() => ['connected', 'failed'].includes(pc.connectionState),
					signal,
					prepared ? 5500 : session.selfHosted && !relay ? 8500 : 15000
				);
				if (pc.connectionState !== 'connected') throw connectionError('SFU ICE failed');
				established = true;
			} catch (error) {
				if (signal.aborted) throw error;
				throw Object.assign(connectionError('SFU connectivity timeout'), { pathFailure: true });
			}
		},
		api: (op, body) => request(accessCode, signal, session, op, body),
	};
}

async function closeTracks(connection, entries, signal, idle) {
	const { pc, api } = connection;
	const tracks = entries.map(({ transceiver }) => ({ mid: transceiver.mid }));
	// Keep the transport, not its publications or subscriptions. Closing every
	// m-line breaks max-bundle and creating a new session consumes a seat grant.
	// Private receivers also need inactive sections during speaker changes.
	for (const { transceiver } of entries) {
		if (idle || (connection.selfHosted && !transceiver.sender.track)) {
			if (transceiver.sender.track) await transceiver.sender.replaceTrack(null);
			transceiver.direction = 'inactive';
		} else transceiver.stop();
	}
	const sessionDescription = await localSDP(
		pc,
		await pc.createOffer(),
		signal,
		connection.selfHosted
	);
	const result = await api('tracks/close', { tracks, sessionDescription, force: false });
	await pc.setRemoteDescription(result.sessionDescription);
	if (result.tracks.some((track) => track.errorCode && track.errorCode !== 'close_track_error')) {
		throw new Error('SFU close failed');
	}
}

export async function createSFU({
	accessCode,
	stream,
	screenStream,
	onScreen,
	onQuality,
	onAnnouncement,
	onRelay,
	preferTcp = false,
	onInterruption,
	expectedTrack = () => true,
	parallel = false,
	initialQuality = 'auto',
	initialDocumentMode = false,
	recoveryPeers = 0,
	rosterSize,
	standby = false,
	onPublishing,
	canReceiveScreen = () => true,
	presentationActive = () => false,
	signal: parent,
	onStream,
	onError,
	send,
	selfId,
	voiceOnly = false,
}) {
	parent.throwIfAborted();
	if (!supportsMedia(voiceOnly)) throw new Error('Encoded media transforms required');
	const controller = new AbortController();
	const { signal } = controller;
	const worker = mediaWorker();
	const peers = new Map();
	const local = new Map();
	const subscriptions = new Map();
	const delivered = new Map();
	const deniedSessions = new Set();
	let retryTimer,
		refreshQueued = false;
	let reserved;
	let publisher,
		subscriber,
		focused = null;
	let visible = true,
		pressure = 0,
		quality = initialQuality,
		documentPriority = initialDocumentMode;
	let relay,
		relayRequest,
		relayUntil = Infinity;
	function currentRelay() {
		if (Date.now() >= relayUntil) {
			relay = relayRequest = undefined;
			relayUntil = Infinity;
		}
		return relay;
	}
	// Scope this promise to one SFU grant. A cold handoff on a UDP-blocked
	// network may need both directions, but must not issue two credentials.
	let preparing,
		prepareUntil = Infinity;
	const prepareTcp = (session) => {
		if (Date.now() >= prepareUntil) preparing = undefined;
		return (preparing ??= request(
			() => accessCode,
			AbortSignal.any([signal, AbortSignal.timeout(2700)]),
			session,
			'ice',
			{}
		).then((grant) => {
			prepareUntil = grant.shortTurn ? Date.now() + Math.max(0, grant.ttl - 15) * 1000 : Infinity;
			return tcpServers(grant);
		}));
	};
	function openTransport(direction, retryPath = false) {
		const sending = direction === 'publish';
		function prepare(grant) {
			// A damaged publisher stalls its source for everyone. Use the
			// same short credential in both directions only when authorized.
			if (!standby && !voiceOnly && grant.primaryRelay) return prepareTcp(grant);
			if (!grant.receiveRelay) return;
			if (preferTcp) return prepareTcp(grant);
			if (voiceOnly || (rosterSize?.() || 0) < 12) return;
			if (!sending || (standby && grant.publishRelay)) return prepareTcp(grant);
		}
		return connect(
			() => accessCode,
			signal,
			sending ? fail : recover,
			currentRelay(),
			retryPath ? undefined : prepare
		);
	}
	async function rescue(connection, error) {
		if (!error?.pathFailure || signal.aborted) throw error;
		// A standby may replace one failed handshake per direction, on the
		// same private node, before acknowledging readiness. Retry over the original UDP path.
		if (connection?.prepared || (standby && connection?.selfHosted)) return;
		if (standby || !connection?.canRelay) throw error;
		onRelay?.(connection === publisher);
		if (!relayRequest)
			relayRequest = connection.api('ice', {}).then((grant) => {
				const servers = tcpServers(grant);
				relayUntil = grant.shortTurn ? Date.now() + Math.max(0, grant.ttl - 15) * 1000 : Infinity;
				return servers;
			});
		relay = await relayRequest;
		signal.throwIfAborted();
	}
	let reconnecting = false;
	let replacements = 0;
	const repairs = new Set();
	const health = subscriptionHealth({
		send,
		active: () => !standby && !signal.aborted && !reconnecting,
		publications: local,
		receiving: subscriptions,
		expected: (e) => expectedTrack(e.id, e.role),
		repair(entries, all) {
			if (!subscriber || subscriber.pc.connectionState !== 'connected') return;
			if (all && entries.length > 1) {
				onInterruption?.();
				recover(connectionError('SFU transport stalled'), subscriber.pc);
				return;
			}
			for (const e of entries) repairs.add(e.tag);
			scheduleRefresh();
		},
	});
	const monitor = networkMonitor({
		presentationActive,
		onInterruption,
		conferenceSize: () =>
			publisher?.selfHosted ? Math.max(peers.size + 1, rosterSize?.() || 0) : 0,
		onReceiving(pc, stats, incoming) {
			if (subscriber?.pc === pc) health.sample(stats, incoming);
		},
		onPressure(next) {
			if (pressure !== next) {
				pressure = next;
				scheduleRefresh();
			}
		},
		onPublishing,
		links() {
			if (standby) return [];
			const links = [];
			if (publisher) links.push({ pc: publisher.pc, outgoing: [...local.values()] });
			if (subscriber) links.push({ pc: subscriber.pc, incoming: [...subscriptions.values()] });
			return links;
		},
		onQuality,
	});
	function connected() {
		return (
			!signal.aborted &&
			(!publisher || publisher.pc.connectionState === 'connected') &&
			(!subscriber || subscriber.pc.connectionState === 'connected')
		);
	}
	function close() {
		if (signal.aborted) return;
		parent.removeEventListener('abort', close);
		clearTimeout(retryTimer);
		controller.abort();
		worker.terminate();
		monitor.close();
		local.clear();
		subscriptions.clear();
		delivered.clear();
		peers.clear();
	}
	function fail(error) {
		if (signal.aborted) return;
		if (!standby && error?.retryable) {
			if (publisher?.selfHosted) {
				// Withdraw the old publication over the authenticated peer channel
				// before retiring its grant. A late old offer is still checked by the server.
				for (const id of peers.keys()) send(id, { sessionId: null, tracks: [] });
			}
			publisher?.retire();
			subscriber?.retire();
			reserved?.then((connection) => connection.retire()).catch(() => {});
			onInterruption?.();
		}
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
	// Serialize each PeerConnection's own SDP changes. A slow subscriber
	// exchange must not hold a verified publisher silent during promotion.
	let publishQueue = Promise.resolve();
	let subscribeQueue = Promise.resolve();
	function enqueue(task, direction = 'publish') {
		const queue = direction === 'publish' ? publishQueue : subscribeQueue;
		const result = queue.then(() => {
			signal.throwIfAborted();
			return task();
		});
		if (direction === 'publish') publishQueue = result.catch(fail);
		else subscribeQueue = result.catch(fail);
		return result;
	}

	function recover(error, pc) {
		if (signal.aborted || reconnecting || subscriber?.pc !== pc) return;
		if (standby || ++replacements > (subscriber.selfHosted ? 2 : 1)) return fail(error);
		onInterruption?.();
		reconnecting = true;
		for (const id of peers.keys()) monitor.reconnecting(id);
		enqueue(async () => {
			if (subscriber?.pc === pc) {
				if ((replacements === 2 || peers.size >= 7) && subscriber.canRelay && !currentRelay()) {
					// A failed high-fanout UDP path can recur immediately after ICE.
					// Keep the publisher and use only this private node's TCP relay.
					try {
						await rescue(
							subscriber,
							Object.assign(connectionError('Subscriber path unavailable'), { pathFailure: true })
						);
					} catch (cause) {
						// A rate limit on optional TURN assistance does not revoke
						// the existing private SFU grant. Use the original UDP path
						// under the same replacement limit, without requesting TURN again.
						if (cause?.status !== 429) throw cause;
					}
				}
				subscriber.close();
				await subscriber.retire();
				signal.throwIfAborted();
				subscriber = null;
				subscriptions.clear();
				await reconcile();
			}
			reconnecting = false;
		}, 'subscribe');
	}

	function updateRoster(previousSize) {
		const tier = (n) => (n >= 11 ? 2 : n >= 7 ? 1 : 0);
		if (tier(previousSize) !== tier(peers.size)) monitor.apply();
	}
	// A standby is admitted for one fixed roster. Rotate once before
	// notifying that batch instead of sending N*(N+1)/2 key announcements.
	function addMany(ids) {
		if (signal.aborted) return;
		const size = peers.size;
		for (const id of ids) if (id !== selfId && !peers.has(id)) peers.set(id, new Map());
		if (size !== peers.size) {
			announce(true);
			updateRoster(size);
		}
	}
	function rekey(entry) {
		entry.secret = newSecret();
		worker.postMessage({ tag: entry.tag, secret: entry.secret, encrypt: true });
	}
	function announce(rotate) {
		if (rotate) for (const entry of local.values()) rekey(entry);
		const tracks = Array.from(local.values())
			.filter((entry) => entry.live)
			.map(({ role, trackName, secret }) => ({ role, trackName, secret }));
		for (const id of peers.keys()) {
			send(id, {
				sessionId: tracks.length ? publisher.sessionId : null,
				tracks: tracks.filter((t) => t.role !== 'preview'),
				preview: tracks.find((t) => t.role === 'preview'),
			});
		}
	}

	async function publish(media) {
		if (publisher) return publishOnce(media);
		try {
			await publishOnce([...media]);
		} catch (error) {
			await rescue(publisher, error);
			publisher.close();
			await publisher.retire();
			publisher = null;
			for (const entry of local.values()) worker.postMessage({ tag: entry.tag });
			local.clear();
			await publishOnce([...media], true);
		}
	}
	async function publishOnce(media, retryPath = false) {
		if (voiceOnly && media.some(([role]) => role !== 'mic')) throw new Error('Unexpected media');
		if (!media.length) return;
		if (!publisher) publisher = await openTransport('publish', retryPath);
		const { pc, api, sessionId } = publisher;
		if (media.some(([role]) => role === 'screen'))
			monitor.beginPresentation(standby || parallel, true);
		// Separate encoded senders have separate authenticated frame counters and
		// keys. The low track always uses the already filtered camera source.
		const camera = media.find(([role]) => role === 'camera');
		if (camera && publisher.dual) media.push(['preview', camera[1]]);
		const added = media.map(([role, track]) => {
			const kind = kindOf(role);
			if (kind !== track.kind) throw new Error('Invalid track kind');
			// Negotiate the spare without ever attaching capture devices.
			const transceiver = pc.addTransceiver(standby ? kind : track, {
				direction: 'sendonly',
				sendEncodings: [monitor.initial(role, track)],
			});
			transceiver.setCodecPreferences(codecs(kind));
			const entry = { role, transceiver, trackName: crypto.randomUUID() };
			entry.tag = mediaTag(selfId, sessionId, entry);
			local.set(role, entry);
			rekey(entry);
			// Attach before the first offer: no path may send a plaintext frame.
			transceiver.sender.transform = new RTCRtpScriptTransform(worker, { tag: entry.tag });
			return entry;
		});
		const sessionDescription = await localSDP(
			pc,
			await pc.createOffer(),
			signal,
			publisher.selfHosted
		);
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
		// A private SFU registers all tracks before returning the answer.
		// On failover, overlap publisher ICE with the encrypted subscriptions.
		// A connectivity failure still takes the normal bounded retry path.
		if (parallel && publisher.selfHosted && !relay) {
			parallel = false;
			// The control round trip and ICE can outlast the startup
			// budget. Keep recovery settings for the first live pictures.
			const display = added.find((e) => e.role === 'screen');
			publisher
				.ready()
				.then(() => {
					if (!signal.aborted && display && local.get('screen') === display) {
						monitor.beginPresentation(true);
						return monitor.apply();
					}
				})
				.catch(fail);
		} else await publisher.ready();
		for (const entry of added) entry.live = true;
		monitor.apply();
		announce(false);
	}
	// Atomically apply all changes for a source, including tab audio.
	async function update(changes) {
		const removals = [];
		const additions = [];
		const camera = changes.find(([role]) => role === 'camera');
		if (camera && local.has('preview')) changes.push(['preview', camera[1]]);
		for (const [role, track] of changes) {
			const entry = local.get(role);
			if (!entry) {
				if (track) additions.push([role, track]);
			} else if (track) {
				if (!standby) await entry.transceiver.sender.replaceTrack(track);
			} else {
				local.delete(role);
				worker.postMessage({ tag: entry.tag });
				removals.push(entry);
			}
		}
		if (removals.length) {
			announce(false);
			await closeTracks(publisher, removals, signal, !local.size);
		}
		if (additions.length) await publish(additions);
		else monitor.apply();
	}

	function refresh(id, desired = desiredTracks()) {
		if (!peers.has(id)) return;
		// Visibility, presentation grants or the selected layer may have changed
		// while the SDP exchange was in flight. Never attach a stale subscription.
		const media = Array.from(subscriptions.values()).filter(
			(e) => e.id === id && e.accepted && desired.has(e.tag)
		);
		let prior = delivered.get(id);
		if (!prior) delivered.set(id, (prior = new Map()));
		for (const [screen, handler] of [
			[false, onStream],
			[true, onScreen],
		]) {
			if (!handler || (voiceOnly && screen)) continue;
			// A screen grant or withdrawal must not rebind an unchanged
			// microphone/camera pair (and vice versa).
			const tracks = media.filter((e) => isScreen(e.role) === screen).map((e) => e.track);
			const last = prior.get(screen);
			if (last?.length === tracks.length && tracks.every((t, i) => t === last.at(i))) continue;
			prior.set(screen, tracks);
			handler(id, new MediaStream(tracks));
		}
	}

	async function subscribe(entries) {
		if (subscriber) return subscribeOnce(entries);
		try {
			await subscribeOnce(entries);
		} catch (error) {
			await rescue(subscriber, error);
			subscriber.close();
			await subscriber.retire();
			subscriber = null;
			subscriptions.clear();
			await subscribeOnce(entries, true);
		}
	}
	async function subscribeOnce(entries, retryPath = false) {
		if (!subscriber) {
			const opening = reserved;
			reserved = null;
			subscriber = await (opening || openTransport('subscribe', retryPath));
		}
		const { pc, api } = subscriber;
		const tracks = entries.map(({ sessionId, trackName }) => ({
			location: 'remote',
			sessionId,
			trackName,
		}));
		let response;
		try {
			response = await api('tracks/new', { tracks });
		} catch (error) {
			if (!error.retired || !subscriber.selfHosted || standby) throw error;
			// Admission is atomic. The complete rejected publisher session stays
			// excluded even if old encrypted announcements arrive out of order.
			for (const sid of error.retired) {
				if (deniedSessions.size >= 128) throw error;
				deniedSessions.add(sid);
			}
			for (const [id, tracks] of peers) {
				for (const [tag, e] of tracks) {
					if (!deniedSessions.has(e.sessionId)) continue;
					worker.postMessage({ tag });
					tracks.delete(tag);
				}
				if (!tracks.size) refresh(id);
			}
			scheduleRefresh();
			return;
		}
		const pending = new Map();
		const attached = [];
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
			// A renegotiated Cloudflare offer can repeat a track event for an
			// existing receiver. Keep that exact receiver's cipher and replay window.
			const current = [...subscriptions.values()].find((item) => item.transceiver === transceiver);
			if (
				current &&
				!entry &&
				current.track === track &&
				transceiver.receiver.transform === current.transform
			)
				return;
			if (current || !entry || track.kind !== kindOf(entry.role)) {
				track.stop();
				fail(new Error('Unexpected SFU track'));
				return;
			}
			try {
				const transform = new RTCRtpScriptTransform(worker, { tag: entry.tag });
				transceiver.receiver.transform = transform;
				transceiver.setCodecPreferences(codecs(kindOf(entry.role)));
				const subscription = {
					id: entry.id,
					role: entry.role,
					trackName: entry.trackName,
					tag: entry.tag,
					transceiver,
					track,
					transform,
					accepted: false,
				};
				subscriptions.set(entry.tag, subscription);
				attached.push(subscription);
				pending.delete(transceiver.mid);
			} catch (error) {
				fail(error);
			}
		};
		await pc.setRemoteDescription(response.sessionDescription);
		if (pending.size) throw new Error('Missing SFU track');
		const sessionDescription = await localSDP(
			pc,
			await pc.createAnswer(),
			signal,
			subscriber.selfHosted
		);
		await api('renegotiate', { sessionDescription });
		await subscriber.ready();
		// ontrack runs before the server has accepted the answer. Unrelated
		// roster updates can refresh the view during that exchange.
		for (const entry of attached) entry.accepted = true;
		const desired = desiredTracks();
		for (const id of new Set(entries.map((entry) => entry.id))) refresh(id, desired);
	}

	function scheduleRefresh() {
		if (refreshQueued || signal.aborted) return;
		refreshQueued = true;
		enqueue(async () => {
			try {
				await reconcile();
			} catch (error) {
				// A failed subscriber SDP exchange must not reset a working
				// microphone or presentation. Authorization errors are terminal.
				if (
					!error?.retryable ||
					!subscriber?.selfHosted ||
					standby ||
					!publisher ||
					publisher.pc.connectionState !== 'connected'
				)
					throw error;
				recover(error, subscriber.pc);
			}
		}, 'subscribe');
	}

	function desiredTracks() {
		const desired = new Map();
		const sharing =
			!focused &&
			[...peers.entries()].some(
				([id, t]) => canReceiveScreen(id) && [...t.values()].some((e) => e.role === 'screen')
			);
		// All auto senders lower the speaker budget while presenting. Keep
		// the negotiated layer rather than renegotiating on every RTT spike.
		const holdLayer = quality === 'auto' && presentationActive() && peers.size >= 7;
		for (const [id, tracks] of peers) {
			const currentLayer =
				holdLayer && focused === id
					? [...tracks.values()].find(
							(t) => ['camera', 'preview'].includes(t.role) && subscriptions.has(t.tag)
						)
					: undefined;
			const small =
				[...tracks.values()].some((t) => t.role === 'preview') &&
				(quality === 'low' ||
					quality === 'eco' ||
					(currentLayer ? currentLayer.role === 'preview' : pressure === 2) ||
					// The speaker view already limits cameras to a single track.
					// Switching its layer on share start/stop serializes an
					// unnecessary close before every screen negotiation.
					(!focused && (documentPriority || sharing || peers.size >= 3)));
			for (const [tag, e] of tracks) {
				if (isScreen(e.role) && !canReceiveScreen(id)) continue;
				if (kindOf(e.role) === 'video') {
					if (!visible) continue;
					if (!isScreen(e.role)) {
						if (focused && focused !== id) continue;
						if ((e.role === 'preview') !== small) continue;
					}
				}
				desired.set(tag, e);
			}
		}
		return desired;
	}
	async function reconcile() {
		// A cold group move can deliver the first encrypted announcements a
		// few milliseconds apart. Batch them before the first subscriber SDP
		// so subsequent speakers do not queue behind the entire ICE handshake.
		if (reserved && recoveryPeers > 1 && desiredTracks().size) {
			for (let attempt = 0; attempt < 10; attempt++) {
				if ([...peers.values()].filter((tracks) => tracks.size).length >= recoveryPeers) break;
				await new Promise((resolve) => setTimeout(resolve, 20));
				signal.throwIfAborted();
			}
			recoveryPeers = 0;
		}
		refreshQueued = false;
		const desired = desiredTracks();
		const removals = Array.from(subscriptions.values()).filter(
			(e) => !desired.has(e.tag) || (repairs.has(e.tag) && expectedTrack(e.id, e.role))
		);
		const repairing = repairs.size > 0;
		repairs.clear();
		if (removals.length) {
			for (const entry of removals) subscriptions.delete(entry.tag);
			// A repair can replace the BUNDLE-leading audio m-line even while
			// video is active. Keep it inactive so the transport survives.
			await closeTracks(subscriber, removals, signal, repairing || !subscriptions.size);
			for (const id of new Set(removals.map((e) => e.id))) refresh(id);
		}
		const additions = Array.from(desiredTracks().values()).filter(
			(entry) => !subscriptions.has(entry.tag)
		);
		for (let start = 0; start < additions.length; start += 32) {
			await subscribe(additions.slice(start, start + 32));
		}
	}

	function receive(id, data) {
		const previous = peers.get(id);
		if (!previous) return;
		if (data?.check) {
			void health.respond(id, data.check).catch(() => {});
			return;
		}
		if (data?.flow) {
			health.confirm(id, data.flow);
			return;
		}
		if (!Array.isArray(data?.tracks) || data.tracks.length > roles.length) return;
		if (!data.tracks.length && data.sessionId === null) {
			onAnnouncement?.(id);
			// A listening peer owns no SFU publishing session or media key.
			for (const tag of previous.keys()) worker.postMessage({ tag });
			peers.set(id, new Map());
			refresh(id);
			if (previous.size) scheduleRefresh();
			return;
		}
		if (
			!data.tracks.length ||
			typeof data.sessionId !== 'string' ||
			!SESSION_ID.test(data.sessionId) ||
			deniedSessions.has(data.sessionId) ||
			data.sessionId === publisher?.sessionId
		)
			return;
		// A peer may rotate keys or change tracks, but cannot claim a different
		// publisher session or a session already announced by another peer.
		for (const [other, publications] of peers) {
			const existing = publications.values().next().value;
			if (existing && (other === id) !== (existing.sessionId === data.sessionId)) return;
		}
		const tracks = new Map();
		const publications = [...data.tracks];
		if (data.preview?.role === 'preview' && data.tracks.some((t) => t?.role === 'camera'))
			publications.push(data.preview);
		for (const t of publications) {
			if (
				(!roles.includes(t?.role) && !(t?.role === 'preview' && t === data.preview)) ||
				(voiceOnly && t.role !== 'mic') ||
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
				role: t.role,
				trackName: t.trackName,
				secret: t.secret,
				attempts: previous.get(tag)?.attempts || 0,
			});
		}
		if (
			new Set(publications.map((t) => t.role)).size !== publications.length ||
			new Set(publications.map((t) => t.trackName)).size !== publications.length ||
			new Set(publications.map((t) => t.secret)).size !== publications.length
		)
			return;
		for (const [tag, entry] of tracks) {
			if (previous.get(tag)?.secret !== entry.secret)
				worker.postMessage({ tag, secret: entry.secret, encrypt: false });
		}
		for (const tag of previous.keys()) if (!tracks.has(tag)) worker.postMessage({ tag });
		peers.set(id, tracks);
		onAnnouncement?.(id);
		if (tracks.size !== previous.size || [...tracks.keys()].some((tag) => !previous.has(tag)))
			scheduleRefresh();
	}

	try {
		await waitFor(worker, 'message', () => ready, signal, 5000);
		// Apply the existing room preferences before the first encoder is negotiated.
		await monitor.setQuality(quality, documentPriority);
		if (parallel) {
			reserved = openTransport('subscribe');
			reserved.catch(fail);
		}
		await publish([...tracksByRole(stream, screenStream)]);
		parallel = false;
		return {
			activate(currentStream, currentScreen) {
				if (!standby || signal.aborted) return;
				enqueue(async () => {
					standby = false;
					if (currentScreen) monitor.beginPresentation(true);
					// Read the live sources again. A camera or share may have changed
					// while the spare was completing its handshake.
					const sources = tracksByRole(currentStream, currentScreen);
					await update(roles.map((role) => [role, sources.get(role)]));
					// A peer's previous receive path can fail in the same turn.
					// Reaffirm this generation's publications without changing the
					// roster, sender keys, counters or the subscribed transceivers.
					announce(false);
					for (const id of peers.keys()) refresh(id);
					await monitor.apply();
				});
			},
			connected,
			async verified() {
				if (signal.aborted) return false;
				const publish = publishQueue,
					subscribe = subscribeQueue;
				await Promise.all([publish, subscribe]);
				if (publish !== publishQueue || subscribe !== subscribeQueue) return false;
				if (refreshQueued || !connected()) return false;
				for (const tag of desiredTracks().keys()) if (!subscriptions.has(tag)) return false;
				return true;
			},
			add: (id) => addMany([id]),
			addMany,
			remove(id) {
				const previous = peers.get(id);
				if (!previous) return;
				peers.delete(id);
				delivered.delete(id);
				health.forget(id);
				updateRoster(peers.size + 1);
				monitor.forget(id);
				announce(true);
				for (const tag of previous.keys()) worker.postMessage({ tag });
				if (focused === id) focused = null;
				scheduleRefresh();
			},
			setAudio: (track) => enqueue(() => update([['mic', track]])),
			setVideo: (track) => !voiceOnly && enqueue(() => update([['camera', track]])),
			setScreen(media) {
				if (voiceOnly) return;
				const sources = tracksByRole(null, media);
				return enqueue(() => update(['screen', 'system'].map((role) => [role, sources.get(role)])));
			},
			renew(token) {
				accessCode = token;
				relay = relayRequest = preparing = undefined;
				announce(true);
			},
			setQuality(value, priority = false) {
				if (quality !== value || documentPriority !== priority) {
					quality = value;
					documentPriority = priority;
					scheduleRefresh();
				}
				return monitor.setQuality(value, priority);
			},
			setVisible(value) {
				if (visible === Boolean(value)) return;
				visible = Boolean(value);
				scheduleRefresh();
			},
			refreshSubscriptions() {
				// Adapt outgoing cameras in place rather than waiting for every
				// receiver to close one subscription and open another.
				void monitor.apply();
				// Immediately detach a revoked presenter's tracks even when the
				// SFU is still processing a previous SDP exchange.
				const desired = desiredTracks();
				for (const id of peers.keys()) refresh(id, desired);
				scheduleRefresh();
			},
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
