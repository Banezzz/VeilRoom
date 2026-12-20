import {
	roles,
	kindOf,
	isScreen,
	tracksByRole,
	networkMonitor,
	connectionError,
} from './call-network.js';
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
		headers: { Authorization: 'Bearer ' + accessCode, 'X-VeilRoom-Turn': 'short' },
		cache: 'no-store',
		signal,
	});
	if (response.status >= 500) throw connectionError('Relay unavailable');
	if (!response.ok) throw new Error('Relay unavailable');
	const { iceServers, ttl, shortTurn } = await response.json();
	if (!Array.isArray(iceServers) || !iceServers.length) throw new Error('Missing relay');
	return {
		iceServers,
		iceTransportPolicy: 'relay',
		...(shortTurn && Number.isFinite(ttl)
			? { refreshAt: Date.now() + Math.max(0, ttl - 12) * 1000 }
			: {}),
	};
}

// All peer connections for this seat share a short credential. Refresh only
// on a new ICE negotiation, never disturb already established allocations.
export function freshRelay(session) {
	const { token, config } = session;
	if (!config.refreshAt || Date.now() < config.refreshAt) return Promise.resolve(config);
	if (session.pendingRelay?.config === config) return session.pendingRelay.promise;
	const pending = { config };
	pending.promise = meshConfig('relay', token, session.abort.signal)
		.then((next) => {
			if (session.token !== token || session.config !== config || session.abort.signal.aborted)
				throw connectionError('Stale relay refresh');
			session.config = next;
			return next;
		})
		.finally(() => {
			if (session.pendingRelay === pending) delete session.pendingRelay;
		});
	session.pendingRelay = pending;
	return pending.promise;
}

// The lower peer ID always offers, including ICE restarts. Reserve the selected
// media sections once so replacing a track never resets an encryption counter.
export function meshPeer({
	config,
	freshConfig,
	voiceOnly = false,
	offerer,
	localSession,
	remoteSession,
	stream,
	screenStream,
	send,
	onStream,
	onScreen,
	remoteId,
	canReceiveScreen = () => true,
	onState,
	onFailure,
	onRelayUnavailable,
	onQuality,
	onInterruption,
	onPublishing,
}) {
	const pc = new RTCPeerConnection({ ...config, bundlePolicy: 'max-bundle' });
	let worker;
	try {
		worker = mediaWorker();
	} catch (error) {
		pc.close();
		throw error;
	}
	const slots = voiceOnly ? ['mic'] : roles;
	const local = tracksByRole(stream, screenStream);
	const sendKeys = new Map();
	const sections = new Map();
	const mids = new Map();
	let remoteRoles = [];
	let visible = true;
	let remoteDemand = 'all';
	let remoteScreen = false;
	const pending = [];
	let sentDescription = false;
	let receivedDescription = false;
	let chain = Promise.resolve();
	let closed = false;
	let rotation = 0,
		receivedRotation = 0;
	let candidates = 0;
	let generation = 0;
	let restarting = false;
	let retryAt = 0;
	let timeout = setTimeout(expired, 30000);
	const monitor = networkMonitor({
		onInterruption,
		onPublishing,
		mesh: true,
		links() {
			const entries = Array.from(sections.values());
			return [{ pc, incoming: entries, outgoing: entries }];
		},
		onQuality: (_, report) => onQuality?.(report),
	});

	function tag(sender, receiver, role) {
		return JSON.stringify(['NodeCrypt/mesh/2', sender, receiver, role]);
	}
	for (const role of slots) {
		const secret = newSecret();
		sendKeys.set(role, secret);
		worker.postMessage({ tag: tag(localSession, remoteSession, role), secret, encrypt: true });
	}
	worker.onerror = () => fail(new Error('Media worker failed'));
	worker.onmessage = ({ data }) => {
		if (data !== 'ready') fail(new Error('Media encryption failed'));
	};

	function close() {
		if (closed) return;
		closed = true;
		clearTimeout(timeout);
		monitor.close();
		pc.close();
		worker.terminate();
		for (const { transceiver } of sections.values()) transceiver.receiver.track.stop();
		sections.clear();
		local.clear();
		sendKeys.clear();
	}
	function fail(error) {
		if (closed) return;
		close();
		onFailure(error);
	}
	function expired() {
		fail(connectionError('ICE timeout'));
	}
	function enqueue(operation) {
		chain = chain.then(() => !closed && operation()).catch(fail);
		return chain;
	}
	function demand() {
		// A slow route still needs a camera. Only visibility changes media demand.
		return visible ? 'all' : 'audio';
	}
	function ask() {
		if (!closed && sentDescription && !voiceOnly)
			send({ demand: demand(), receiveScreen: !voiceOnly && canReceiveScreen(remoteId) });
	}

	function reconnect() {
		if (closed || restarting || !sentDescription || !receivedDescription) return;
		const remaining = retryAt - Date.now();
		if (remaining > 0) {
			// Throttle a second restart without tearing down a working call.
			// A peer can request recovery even when our own ICE still looks healthy.
			clearTimeout(timeout);
			timeout = setTimeout(reconnect, remaining);
			return;
		}
		retryAt = Date.now() + 15000;
		restarting = true;
		clearTimeout(timeout);
		timeout = setTimeout(expired, 20000);
		monitor.reconnecting('peer');
		if (!offerer) {
			send({ restart: true, generation });
			return;
		}
		enqueue(async () => {
			generation++;
			candidates = 0;
			sentDescription = false;
			pc.restartIce();
			await describe();
		});
	}
	function recovered() {
		restarting = false;
		clearTimeout(timeout);
		monitor.apply();
		onState(true);
	}
	pc.onconnectionstatechange = () => {
		if (closed) return;
		if (pc.connectionState === 'connected') return recovered();
		if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
			monitor.reconnecting('peer');
			if (!restarting) {
				clearTimeout(timeout);
				timeout = setTimeout(reconnect, pc.connectionState === 'failed' ? 0 : 2500);
			}
		}
		onState(false);
	};

	// Install transforms in the same task as the transceiver. Installing later
	// may cause Chrome to bypass encoded frame transforms permanently.
	function protect(transceiver, role) {
		const existing = sections.get(role);
		if (existing?.transceiver === transceiver) return;
		const kind = transceiver.receiver.track.kind;
		if (existing || !slots.includes(role) || kindOf(role) !== kind) {
			throw new Error('Unexpected media section');
		}
		transceiver.setCodecPreferences(codecs(kind));
		const sender = new RTCRtpScriptTransform(worker, {
			tag: tag(localSession, remoteSession, role),
		});
		const receiver = new RTCRtpScriptTransform(worker, {
			tag: tag(remoteSession, localSession, role),
		});
		transceiver.sender.transform = sender;
		transceiver.receiver.transform = receiver;
		sections.set(role, { id: 'peer', role, transceiver, sender, receiver });
	}
	function refresh() {
		const incoming = remoteRoles.map((role) => sections.get(role)).filter(Boolean);
		for (const [screen, handler] of [
			[false, onStream],
			[true, onScreen],
		]) {
			if (!handler || (screen && voiceOnly)) continue;
			handler(
				new MediaStream(
					incoming
						.filter(
							(item) => isScreen(item.role) === screen && (!screen || canReceiveScreen(remoteId))
						)
						.map((item) => item.transceiver.receiver.track)
				)
			);
		}
	}
	pc.ontrack = ({ track, transceiver }) => {
		if (closed) return;
		try {
			const role = mids.get(transceiver.mid);
			if (!offerer) protect(transceiver, role);
			const entry = sections.get(role);
			if (
				entry?.transceiver !== transceiver ||
				transceiver.receiver.track !== track ||
				transceiver.receiver.transform !== entry.receiver
			)
				throw new Error('Unprotected receiver');
			refresh();
		} catch (error) {
			fail(error);
		}
	};
	// A multi-interface browser can exhaust a relay credential while an
	// earlier pair is being retired. A partial gather can still work.
	let allocated = false,
		limited = false;
	const checkAllocation = () => {
		if (!closed && limited && !allocated && pc.iceGatheringState === 'complete') {
			limited = false;
			onRelayUnavailable?.();
		}
	};
	if (config.iceTransportPolicy === 'relay') {
		pc.onicecandidateerror = (event) => {
			if (event.errorCode !== 486) return;
			limited = true;
			checkAllocation();
		};
		pc.onicegatheringstatechange = checkAllocation;
	}
	pc.onicecandidate = ({ candidate }) => {
		if (!candidate || closed) return;
		if (config.iceTransportPolicy === 'relay' && candidate.type !== 'relay') return;
		if (candidate.type === 'relay') allocated = true;
		const data = { candidate: candidate.toJSON(), generation };
		if (sentDescription) send(data);
		else pending.push(data);
	};
	function sources() {
		return slots.filter((role) => sections.get(role)?.transceiver.sender.track);
	}
	async function updateRelay() {
		if (
			!freshConfig ||
			config.iceTransportPolicy !== 'relay' ||
			!config.refreshAt ||
			Date.now() < config.refreshAt
		)
			return;
		const previous = config;
		const next = await freshConfig();
		if (closed || previous !== config) return;
		if (next?.iceTransportPolicy !== 'relay') throw Error('Relay required');
		pc.setConfiguration({
			...pc.getConfiguration(),
			iceServers: next.iceServers,
			iceTransportPolicy: 'relay',
		});
		config = next;
	}
	async function describe() {
		if (offerer) await updateRelay();
		if (closed) return;
		await pc.setLocalDescription();
		if (closed) return;
		const message = {
			description: pc.localDescription.toJSON(),
			generation,
			sources: sources(),
			demand: demand(),
			receiveScreen: !voiceOnly && canReceiveScreen(remoteId),
		};
		// Secrets are protected by authenticated PQ envelopes, not placed in SDP.
		if (!generation) message.keys = Object.fromEntries(sendKeys);
		send(message);
		sendKeys.clear();
		sentDescription = true;
		for (const item of pending) send(item);
		pending.length = 0;
	}
	async function syncLocal() {
		for (const { role, transceiver, sender } of sections.values()) {
			if (closed) return;
			const target = transceiver.sender;
			if (target.transform !== sender) throw new Error('Unprotected sender');
			const allowed =
				kindOf(role) === 'audio' ||
				remoteDemand === 'all' ||
				(remoteDemand === 'screen' && role === 'screen');
			const track = (allowed && (!isScreen(role) || remoteScreen) && local.get(role)) || null;
			if (target.track !== track) await target.replaceTrack(track);
		}
		if (sentDescription && !closed) {
			send({ sources: sources() });
			monitor.apply();
		}
	}
	async function publish() {
		for (const role of slots) {
			if (offerer) {
				const transceiver = pc.addTransceiver(kindOf(role), {
					direction: 'sendrecv',
					sendEncodings: [monitor.initial(role)],
				});
				protect(transceiver, role);
			}
			const item = sections.get(role);
			if (!item) throw new Error('Missing media section');
			item.transceiver.direction = 'sendrecv';
		}
		await syncLocal();
		if (!closed) await describe();
	}
	if (offerer) enqueue(publish);

	function bindMids(sdp) {
		const lines = sdp.split(/^m=/m).slice(1);
		if (lines.length !== slots.length) throw new Error('Unexpected section count');
		for (const [i, line] of lines.entries()) {
			const mid = line.match(/^a=mid:([\w-]+)\s*$/m)?.[1];
			const role = slots.at(i);
			if (!mid || !line.startsWith(kindOf(role) + ' ') || (mids.has(mid) && mids.get(mid) !== role))
				throw new Error('Unexpected section mapping');
			mids.set(mid, role);
		}
		if (mids.size !== slots.length) throw new Error('Changed media sections');
	}
	function receive(data) {
		if (!data || closed) return;
		const { description, candidate, sources, demand, keys } = data;
		if (data.rotate) {
			if (
				!receivedDescription ||
				!Number.isSafeInteger(data.rotate) ||
				data.rotate <= receivedRotation
			)
				return;
			const next = new Map(Object.entries(data.rotateKeys || {}));
			if (
				next.size !== slots.length ||
				new Set(next.values()).size !== slots.length ||
				slots.some((role) => typeof next.get(role) !== 'string' || !KEY.test(next.get(role)))
			)
				return;
			receivedRotation = data.rotate;
			for (const role of slots)
				worker.postMessage({
					tag: tag(remoteSession, localSession, role),
					secret: next.get(role),
					encrypt: false,
				});
			return;
		}
		if (data.restart && offerer && data.generation === generation) return reconnect();
		if (description) {
			if (
				description.type !== (offerer ? 'answer' : 'offer') ||
				typeof description.sdp !== 'string' ||
				description.sdp.length > 65536
			)
				return;
			const initial = !receivedDescription;
			if (
				initial
					? data.generation !== 0
					: offerer
						? !restarting || data.generation !== generation
						: data.generation !== generation + 1
			)
				return;
			if (initial) {
				const secrets = new Map(Object.entries(keys || {}));
				if (
					secrets.size !== slots.length ||
					new Set(secrets.values()).size !== slots.length ||
					slots.some(
						(role) => typeof secrets.get(role) !== 'string' || !KEY.test(secrets.get(role))
					)
				) {
					return fail(new Error('Invalid media keys'));
				}
				for (const role of slots) {
					worker.postMessage({
						tag: tag(remoteSession, localSession, role),
						secret: secrets.get(role),
						encrypt: false,
					});
				}
			} else if (keys) return fail(new Error('Unexpected media keys'));
			receivedDescription = true;
			generation = data.generation;
			candidates = 0;
			enqueue(async () => {
				if (!offerer) {
					sentDescription = false;
					await updateRelay();
					if (closed) return;
				}
				bindMids(description.sdp);
				await pc.setRemoteDescription(description);
				if (closed) return;
				if (!offerer) {
					if (initial) await publish();
					else await describe();
				}
				if (!initial && pc.connectionState === 'connected') recovered();
			});
		} else if (
			receivedDescription &&
			data.generation === generation &&
			candidate &&
			typeof candidate.candidate === 'string' &&
			candidate.candidate.length <= 2048 &&
			++candidates <= 64
		) {
			enqueue(() => pc.addIceCandidate(candidate));
		}
		if (
			Array.isArray(sources) &&
			sources.length <= slots.length &&
			sources.every((s) => slots.includes(s))
		) {
			remoteRoles = [...new Set(sources)];
			refresh();
		}
		if (
			!voiceOnly &&
			['audio', 'screen', 'all'].includes(demand) &&
			typeof data.receiveScreen === 'boolean' &&
			(demand !== remoteDemand || data.receiveScreen !== remoteScreen)
		) {
			remoteScreen = data.receiveScreen;
			remoteDemand = demand;
			enqueue(syncLocal);
		}
	}
	function replace(role, track) {
		if (!slots.includes(role) || closed) return;
		if (track) local.set(role, track);
		else local.delete(role);
		return enqueue(syncLocal);
	}
	return {
		close,
		receive,
		restart() {
			// A network-change notification is advisory and can arrive in bursts.
			if (pc.connectionState === 'connected' && Date.now() < retryAt) return;
			reconnect();
		},
		renew(next) {
			if (closed) return;
			if (next?.iceTransportPolicy !== 'relay' || config.iceTransportPolicy !== 'relay')
				throw Error('Relay required');
			pc.setConfiguration({
				...pc.getConfiguration(),
				iceServers: next.iceServers,
				iceTransportPolicy: 'relay',
			});
			config = next;
			if (!sentDescription || !receivedDescription) return;
			const rotateKeys = Object.fromEntries(slots.map((role) => [role, newSecret()]));
			send({ rotate: ++rotation, rotateKeys });
			for (const role of slots)
				worker.postMessage({
					tag: tag(localSession, remoteSession, role),
					secret: Reflect.get(rotateKeys, role),
					encrypt: true,
				});
			if (offerer) reconnect();
		},
		setQuality: monitor.setQuality,
		setAudio: (track) => replace('mic', track),
		setVideo: (track) => replace('camera', track),
		setScreen(media) {
			if (voiceOnly || closed) return;
			const next = tracksByRole(null, media);
			for (const role of ['screen', 'system']) {
				if (next.has(role)) local.set(role, next.get(role));
				else local.delete(role);
			}
			return enqueue(syncLocal);
		},
		refreshSubscriptions() {
			if (closed) return;
			refresh();
			ask();
		},
		setVisible(value) {
			if (visible === Boolean(value)) return;
			visible = Boolean(value);
			ask();
		},
	};
}
