// Keep the four media roles separate, including when two of them share a codec.
export const roles = Object.freeze(['mic', 'camera', 'screen', 'system']);
export const kindOf = (role) => (role === 'mic' || role === 'system' ? 'audio' : 'video');
export const isScreen = (role) => role === 'screen' || role === 'system';

export function tracksByRole(stream, screenStream) {
	const result = new Map();
	for (const role of roles) {
		const source = isScreen(role) ? screenStream : stream;
		const track = source
			?.getTracks()
			.find((t) => t.kind === kindOf(role) && t.readyState === 'live');
		if (track) {
			if (role === 'screen' && 'contentHint' in track && !track.contentHint)
				track.contentHint = 'detail';
			result.set(role, track);
		}
	}
	return result;
}

export function connectionError(message) {
	return Object.assign(new Error(message), { retryable: true });
}

const ratings = ['good', 'fair', 'poor'];
function severity({ rtt, jitter, loss }) {
	if (rtt >= 450 || jitter >= 85 || loss >= 8) return 2;
	if (rtt >= 230 || jitter >= 40 || loss >= 3) return 1;
	return 0;
}

// Distinguish a stream that continues receiving data without decoding from a static slide.
function decodingStall(prior, stat, delta, now) {
	const frames = stat.framesDecoded;
	if (!Number.isFinite(frames) || !delta || prior?.frames !== frames) return null;
	return prior.waitingSince ?? now;
}

const empty = () => ({
	rtt: 0,
	jitter: 0,
	loss: 0,
	bitrate: 0,
	fps: 0,
	width: 0,
	height: 0,
	screenFps: 0,
	screenWidth: 0,
	screenHeight: 0,
	uplink: 0,
	availableKbps: 0,
	uplinkLoss: 0,
	bytes: { audio: 0, camera: 0, screen: 0 },
});

// Browser counters are scoped to an SSRC. Maintain cumulative totals across
// source changes, renegotiation and replacement of a receiving transport.
export function trafficMeter() {
	const totals = new Map();
	const previous = new WeakMap();
	const entry = (id) => {
		if (!totals.has(id)) totals.set(id, empty());
		return totals.get(id);
	};

	function sample(stats, incoming) {
		const reports = new Map();
		const entries = new Map(incoming.map((item) => [item.transceiver.mid, item]));
		let rtt = 0;
		let uplinkLoss = 0;
		const transport = [...stats.values()].find(
			(s) => s.type === 'transport' && s.selectedCandidatePairId
		);
		for (const stat of stats.values()) {
			if (
				stat.type === 'candidate-pair' &&
				(transport
					? transport.selectedCandidatePairId === stat.id
					: stat.nominated && stat.state === 'succeeded')
			) {
				rtt = Math.max(rtt, Math.round(1000 * (stat.currentRoundTripTime || 0)));
			}
			if (stat.type === 'remote-inbound-rtp') {
				rtt = Math.max(rtt, Math.round(1000 * (stat.roundTripTime || 0)));
				uplinkLoss = Math.max(uplinkLoss, (stat.fractionLost || 0) * 100);
			}
			if (stat.type !== 'inbound-rtp') continue;
			const item =
				entries.get(stat.mid) ||
				incoming.find(({ transceiver }) => transceiver.receiver.track.id === stat.trackIdentifier);
			if (!item) continue;
			const { id, role, transceiver } = item;
			if (!reports.has(id)) reports.set(id, { received: 0, lost: 0, report: empty() });
			const aggregate = reports.get(id);
			const { report } = aggregate;
			if (!previous.has(transceiver)) previous.set(transceiver, new Map());
			const samples = previous.get(transceiver);
			const prior = samples.get(stat.id);
			const bytes = stat.bytesReceived || 0;
			const received = stat.packetsReceived || 0;
			const lost = stat.packetsLost || 0;
			const at = stat.timestamp;
			const fresh = !prior || bytes < prior.bytes;
			const delta = fresh ? bytes : bytes - prior.bytes;
			const cumulative = entry(id).bytes;
			if (isScreen(role)) cumulative.screen += delta;
			else if (role === 'mic') cumulative.audio += delta;
			else cumulative.camera += delta;
			if (!fresh && at > prior.at) report.bitrate += (8 * delta) / (at - prior.at);
			aggregate.received += Math.max(0, received - (fresh ? 0 : prior.received));
			aggregate.lost += Math.max(0, lost - (fresh ? 0 : prior.lost));
			// An idle receiver can retain the last jitter estimate indefinitely.
			if (delta > 0) report.jitter = Math.max(report.jitter, Math.round(1000 * (stat.jitter || 0)));
			// A presentation may be a high-resolution, low-frame-rate document.
			// Never label it with the camera's dimensions or frame rate.
			const waitingSince = decodingStall(prior, stat, delta, at);
			const stalled = waitingSince !== null && at - waitingSince >= 5000;
			if (role === 'camera' || role === 'preview') {
				report.layer = role;
				report.cameraStalled = stalled;
				report.fps = stat.framesPerSecond || 0;
				report.width = stat.frameWidth || 0;
				report.height = stat.frameHeight || 0;
			} else if (role === 'screen') {
				report.screenStalled = stalled;
				report.screenFps = stat.framesPerSecond || 0;
				report.screenWidth = stat.frameWidth || 0;
				report.screenHeight = stat.frameHeight || 0;
			}
			samples.set(stat.id, { bytes, received, lost, at, frames: stat.framesDecoded, waitingSince });
		}
		const results = new Map();
		let level = severity({ rtt, loss: uplinkLoss, jitter: 0 });
		for (const [id, { report, received, lost }] of reports) {
			report.loss = Math.round((1000 * lost) / Math.max(1, received + lost)) / 10;
			report.rtt = rtt;
			report.bitrate = Math.round(report.bitrate);
			report.bytes = { ...entry(id).bytes };
			const rank = Math.max(severity(report), level);
			report.quality = ratings.at(rank);
			results.set(id, report);
		}
		for (const report of results.values()) level = Math.max(level, severity(report));
		// A single RTT excursion during a layer change can be the cost of
		// renegotiation itself. Loss, jitter and extreme RTT remain urgent.
		const urgent =
			rtt >= 650 ||
			uplinkLoss >= 8 ||
			[...results.values()].some((r) => r.loss >= 8 || r.jitter >= 85);
		return { level, results, uplinkLoss, urgent };
	}
	return {
		sample,
		forget: (id) => totals.delete(id),
		reconnecting: (id) => ({ ...empty(), quality: 'reconnecting', bytes: { ...entry(id).bytes } }),
	};
}

const ceilings = new Map([
	['eco', [110000, 280000]],
	['low', [250000, 450000]],
	['standard', [650000, 1200000]],
	['high', [1600000, 2600000]],
]);
export function encoding(role, quality = 'auto', level = 0, mesh = false) {
	const profile = quality === 'auto' ? 'standard' : quality;
	const eco = profile === 'eco';
	const limits =
		(eco || level === 0) && ceilings.has(profile) ? ceilings.get(profile) : ceilings.get('low');
	if (kindOf(role) === 'audio')
		return {
			maxBitrate: eco || level === 2 || profile === 'low' ? 24000 : role === 'mic' ? 40000 : 64000,
		};
	if (role === 'preview')
		return {
			maxBitrate: eco || level ? 48000 : 90000,
			maxFramerate: eco || level ? 5 : 10,
			scaleResolutionDownBy: 3,
		};
	const screen = role === 'screen';
	const max = screen ? limits[1] : limits[0];
	const bounded = mesh ? Math.min(max, screen ? 1500000 : 900000) : max;
	return {
		maxBitrate: level === 2 ? Math.round(bounded * 0.6) : bounded,
		maxFramerate:
			eco || level === 2 ? 5 : level || profile === 'low' ? 12 : profile === 'high' ? 30 : 24,
		scaleResolutionDownBy: !screen && (eco || level || profile === 'low') ? 2 : 1,
	};
}

// replaceTrack(null) leaves the transceiver and its last RTCP report in Chrome.
// Ignore only retired senders. Keep the selected ICE route and receive counters.
function currentStats(stats, outgoing) {
	const active = new Set();
	for (const { transceiver } of outgoing) {
		const track = transceiver.sender.track;
		if (track && track.readyState !== 'ended' && !transceiver.stopped) active.add(transceiver.mid);
	}
	const current = new Map(stats);
	for (const stat of stats.values()) {
		if (stat.type !== 'outbound-rtp' || typeof stat.mid !== 'string' || active.has(stat.mid))
			continue;
		current.delete(stat.id);
		if (stat.remoteId) current.delete(stat.remoteId);
	}
	for (const stat of current.values()) {
		if (stat.type === 'remote-inbound-rtp' && stat.localId && !current.has(stat.localId))
			current.delete(stat.id);
	}
	return current;
}

// Aggregate only RTP counters. Never forward addresses, candidate details,
// device names, track IDs, or complete RTCStatsReport objects to the view.
function measureSend(stats, previous) {
	const current = new Map();
	let kbps = 0,
		available = 0,
		limited = false;
	const active = [...stats.values()].find(
		(v) => v.type === 'transport' && v.selectedCandidatePairId
	);
	for (const v of stats.values()) {
		if (
			v.type === 'candidate-pair' &&
			(active ? active.selectedCandidatePairId === v.id : v.nominated && v.state === 'succeeded')
		) {
			available = Math.round((v.availableOutgoingBitrate || 0) / 1000);
		}
		if (v.type !== 'outbound-rtp') continue;
		const { id, timestamp, bytesSent } = v;
		const prior = previous?.get(id);
		if (prior && timestamp > prior.timestamp && bytesSent >= prior.bytesSent)
			kbps += ((bytesSent - prior.bytesSent) * 8) / (timestamp - prior.timestamp);
		if (v.kind === 'video' && v.qualityLimitationReason === 'bandwidth') limited = true;
		current.set(id, { timestamp, bytesSent });
	}
	return { current, uplink: Math.round(kbps), available, limited };
}

// When the browser explicitly reports bandwidth pressure, reserve voice first.
// Leave room for packet headers and prioritize the shared screen over camera.
function capVideo(settings, role, available, outgoing) {
	if (!available || kindOf(role) !== 'video') return;
	const live = outgoing.filter((v) => v.transceiver.sender.track && !v.transceiver.stopped);
	const otherVideo = live.some((v) => kindOf(v.role) === 'video' && v.role !== role);
	const weight = (role) => (role === 'screen' ? 72 : role === 'preview' ? 6 : 22);
	const hasPreview = live.some((v) => v.role === 'preview');
	const fraction = !otherVideo
		? 1
		: hasPreview
			? weight(role) /
				live.reduce((sum, v) => sum + (kindOf(v.role) === 'video' ? weight(v.role) : 0), 0)
			: role === 'screen'
				? 0.72
				: 0.28;
	const audio = live.reduce(
		(sum, v) => sum + (v.role === 'mic' ? 40000 : v.role === 'system' ? 64000 : 0),
		0
	);
	const remaining = Math.max(50000, Math.floor(available * 800) - audio);
	settings.maxBitrate = Math.max(
		18000,
		Math.min(settings.maxBitrate, Math.floor(remaining * fraction))
	);
}

// One sample per peer connection, not per participant or track. Adapt quickly
// under congestion, but require three good samples before raising video quality.
export function networkMonitor({
	links,
	onQuality,
	onPublishing,
	onReceiving,
	conferenceSize,
	presentationActive = () => false,
	onPressure,
	onInterruption,
	mesh = false,
}) {
	const meter = trafficMeter();
	let quality = 'auto';
	let documentMode = false;
	let level = 0;
	let improving = 0;
	let selectedPressure = 0;
	let stableReceive = 0;
	let lastPoor;
	let closed = false;
	let reading = false;
	let budget = 0;
	const sent = new WeakMap();

	// getParameters carries a one-use transaction ID. A new write must wait for
	// the previous one on this sender, including after a visibility change.
	const changes = new WeakMap();
	// Reserve headroom for Opus and keyframes in a large private meeting.
	// Explicit quality settings and mesh budgets remain user-controlled.
	let warmingScreen = 0;
	let resumingScreen = false;
	// A handoff starts camera, preview and display keyframes on the same
	// empty congestion window. Bound the initial burst independently of
	// the longer adaptive screen recovery, including before the first SDP.
	let restartTimer;
	let detailTimer;
	// Bandwidth can collapse after ICE becomes connected. Keep a distinct
	// low tier until two successive samples can sustain the larger picture.
	let tightDisplay = false;
	let recoveredDisplay = 0;
	// Use the same threshold for the handoff keyframe and the automatic screen budget.
	const displaySeats = 8;
	const adaptiveDisplay = () => !mesh && quality === 'auto' && conferenceSize?.() >= displaySeats;
	const fastStart = () => resumingScreen && warmingScreen > 0 && adaptiveDisplay();
	function settingsFor(role, track) {
		const cap = encoding(role, quality, level, mesh);
		const size = conferenceSize?.() || 0;
		if (quality !== 'auto' || size < displaySeats) return cap;
		// Each preview and microphone can be forwarded to 15 subscribers.
		// Keep the aggregate gallery budget bounded even on a fast uplink.
		if (role === 'mic' && size >= 12) cap.maxBitrate = 24000;
		if (role === 'screen') {
			cap.maxBitrate = Math.min(cap.maxBitrate, size >= 12 ? 640000 : 850000);
			cap.maxFramerate = Math.min(cap.maxFramerate, documentMode || warmingScreen ? 8 : 12);
			// Negotiate the cap before the first large keyframe, including on
			// a parked sender. Restore text detail only after stable polls.
			const dimensions = track?.getSettings?.();
			const longest = Math.max(dimensions?.width || 0, dimensions?.height || 0);
			// A parked sender may initially be allocated less than 100 kbps.
			// A smaller first picture leaves room for subsequent motion frames.
			// The default text preset also needs a bounded transition, but
			// retains more detail and its resolution-first encoder preference.
			const target = fastStart()
				? documentMode
					? 768
					: 640
				: warmingScreen || level === 2
					? 960
					: 1280;
			const width = tightDisplay
				? documentMode
					? 320
					: 288
				: restartTimer && fastStart()
					? detailTimer
						? 384
						: 512
					: target;
			cap.scaleResolutionDownBy = Math.max(1, longest / width);
			if (warmingScreen) cap.maxBitrate = Math.min(cap.maxBitrate, 520000);
		}
		if (role === 'camera') {
			cap.maxBitrate = Math.min(cap.maxBitrate, size >= 12 ? 320000 : 450000);
			cap.maxFramerate = Math.min(cap.maxFramerate, 15);
			if (presentationActive() && !mesh) {
				// Reserve headroom for display keyframes on every uplink. Keep
				// the negotiated speaker track and restore detail on withdrawal.
				cap.maxBitrate = Math.min(cap.maxBitrate, size >= 12 ? 64000 : 80000);
				cap.maxFramerate = Math.min(cap.maxFramerate, 8);
				const source = track?.getSettings?.();
				const longest = Math.max(source?.width || 0, source?.height || 0);
				const reduced = Math.min(size >= 12 ? 4 : 2, longest / 160);
				cap.scaleResolutionDownBy = Math.max(cap.scaleResolutionDownBy, reduced);
			}
			if (restartTimer && fastStart()) {
				cap.maxBitrate = Math.min(cap.maxBitrate, 80000);
				cap.maxFramerate = Math.min(cap.maxFramerate, 8);
				cap.scaleResolutionDownBy = Math.max(2, cap.scaleResolutionDownBy);
			}
		}
		if (role === 'preview') {
			cap.maxBitrate = Math.min(cap.maxBitrate, size >= 12 ? 28000 : 48000);
			cap.maxFramerate = Math.min(cap.maxFramerate, size >= 12 ? 6 : 8);
			if (size >= 12) cap.scaleResolutionDownBy = 4;
		}
		return cap;
	}
	function apply() {
		const jobs = [];
		for (const { outgoing = [] } of links()) {
			for (const { transceiver, role } of outgoing) {
				const { sender } = transceiver;
				const job = (changes.get(sender) || Promise.resolve())
					.then(async () => {
						if (closed || !sender.track || transceiver.stopped) return;
						const params = sender.getParameters();
						if (!params.encodings?.length) return;
						const settings = settingsFor(role, sender.track);
						if (documentMode && role === 'screen')
							settings.maxFramerate = Math.min(8, settings.maxFramerate);
						if (documentMode && role === 'camera') {
							settings.maxFramerate = Math.min(8, settings.maxFramerate);
							settings.maxBitrate = Math.min(150000, settings.maxBitrate);
						}
						capVideo(settings, role, budget, outgoing);
						Object.assign(params.encodings[0], settings);
						if (role === 'screen') {
							if (typeof params.encodings[0].priority === 'string' && !mesh)
								params.encodings[0].priority = fastStart() ? 'high' : 'low';
							// A high-resolution key frame can take seconds to deliver
							// on a lossy SFU uplink. Preserve detail on smaller captures
							// and restore the native size after sustained recovery.
							if (!mesh && level === 2 && quality === 'auto') {
								const size = sender.track.getSettings?.();
								if (size?.width >= 1280 && size.height >= 720)
									params.encodings[0].scaleResolutionDownBy = Math.max(
										settings.scaleResolutionDownBy,
										1.5
									);
							}
							params.degradationPreference =
								(tightDisplay && adaptiveDisplay()) ||
								(!documentMode && (fastStart() || sender.track.contentHint === 'motion'))
									? 'maintain-framerate'
									: 'maintain-resolution';
						}
						await sender.setParameters(params);
					})
					.catch(() => {
						// Some platforms reject live changes. Keep the negotiated cap.
					});
				changes.set(sender, job);
				jobs.push(job);
			}
		}
		return Promise.all(jobs);
	}

	async function poll() {
		if (closed || reading) return;
		reading = true;
		try {
			let worst = 0;
			let sendLevel = 0;
			let active = false;
			let displayLimited = false;
			let displayBudget;
			let receiveLevel, poorLink;
			let urgentReceive = false;
			let uplink = 0,
				availableKbps = 0,
				uplinkLoss = 0,
				nextBudget = 0;
			const reports = new Map();
			for (const { pc, incoming = [], outgoing = [] } of links()) {
				if (pc.connectionState !== 'connected') continue;
				const raw = await pc.getStats();
				if (closed || pc.connectionState !== 'connected') return;
				active = true;
				const stats = currentStats(raw, outgoing);
				if (incoming.length) onReceiving?.(pc, stats, incoming);
				const { level: score, results, uplinkLoss: loss, urgent } = meter.sample(stats, incoming);
				if (incoming.length && score === 2) {
					poorLink = pc;
					urgentReceive ||= urgent;
				}
				if (incoming.length) receiveLevel = Math.max(receiveLevel ?? 0, score);
				worst = Math.max(worst, score);
				if (outgoing.length) {
					if (!incoming.length) sendLevel = Math.max(sendLevel, score);
					const screen = outgoing.find((e) => e.role === 'screen')?.transceiver;
					if (screen?.sender.track && typeof screen.mid === 'string') {
						const report = [...stats.values()].find(
							(v) => v.type === 'outbound-rtp' && v.mid === screen.mid
						);
						// Loss and RTT can be healthy while the sender is still ramping
						// up. Avoid forcing a new large keyframe on that evidence alone.
						if (
							adaptiveDisplay() &&
							report?.targetBitrate > 0 &&
							report.targetBitrate < (fastStart() ? 320000 : 240000)
						)
							displayLimited = true;
						if (adaptiveDisplay() && report?.targetBitrate > 0)
							displayBudget = report.targetBitrate;
						if (report?.frameWidth && report.frameHeight)
							onPublishing?.({
								width: report.frameWidth,
								height: report.frameHeight,
								fps: report.framesPerSecond ?? null,
							});
					}
					const measured = measureSend(stats, sent.get(pc));
					sent.set(pc, measured.current);
					uplink += measured.uplink;
					availableKbps += measured.available;
					uplinkLoss = Math.max(uplinkLoss, loss);
					if (measured.limited && measured.available) {
						nextBudget = measured.available;
						if (nextBudget < 250) sendLevel = 2;
						else if (nextBudget < 800) sendLevel = Math.max(1, sendLevel);
						worst = Math.max(worst, sendLevel);
					}
				}
				for (const [id, report] of results) reports.set(id, report);
			}
			if (!active) return;
			for (const [id, report] of reports) {
				report.uplink = uplink;
				report.availableKbps = availableKbps;
				report.uplinkLoss = Math.round(uplinkLoss * 10) / 10;
				report.quality = ratings.at(Math.max(ratings.indexOf(report.quality), sendLevel));
				onQuality?.(id, report);
			}
			if (displayBudget !== undefined) {
				const tight = tightDisplay;
				if (displayBudget < 125000) tightDisplay = true;
				recoveredDisplay = tightDisplay && displayBudget >= 225000 ? recoveredDisplay + 1 : 0;
				if (recoveredDisplay >= 2) tightDisplay = false;
				if (tight !== tightDisplay) apply();
			}
			if (displayLimited && !fastStart()) {
				resumingScreen = true;
				warmingScreen = 3;
				apply();
			}
			if (warmingScreen) {
				if (worst === 2 || displayLimited) warmingScreen = 3;
				else if (--warmingScreen === 0) apply();
			}
			// A large private SFU has independent upload and receive transports.
			// Don't renegotiate the speaker layer for an unrelated uplink spike.
			// Changing layers involves two SDP exchanges, so require six stable
			// receive samples before upgrading. Sender adaptation remains faster.
			const large = (conferenceSize?.() || 0) >= 12;
			if (onPressure && large && presentationActive() && adaptiveDisplay()) {
				// The display and the microphone share this receive transport.
				// Its pressure is not a camera-only sample. Keep adapting the
				// sender immediately, but re-evaluate the receiver layer with
				// fresh measurements after withdrawal.
				stableReceive = 0;
				lastPoor = undefined;
			} else if (onPressure && large && receiveLevel !== undefined) {
				if (receiveLevel === 2) stableReceive = 0;
				else if (stableReceive < 6) stableReceive++;
				const confirmed = poorLink && (urgentReceive || lastPoor === poorLink);
				lastPoor = poorLink;
				if ((confirmed || stableReceive >= 6) && selectedPressure !== receiveLevel) {
					selectedPressure = receiveLevel;
					onPressure(selectedPressure);
				}
			} else if (!large) {
				lastPoor = undefined;
				stableReceive = 0;
				if (selectedPressure !== level) {
					selectedPressure = level;
					onPressure?.(level);
				}
			}
			if (worst < level) {
				if (++improving < 3) return;
			}
			improving = 0;
			if (worst !== level || Math.abs(nextBudget - budget) > 0.15 * budget) {
				budget = nextBudget;
				level = worst;
				if (!large) {
					selectedPressure = level;
					onPressure?.(level);
				}
				apply();
			}
		} catch {
			// Missing diagnostics must not terminate an encrypted call.
		} finally {
			reading = false;
		}
	}
	const interval = setInterval(poll, 2500);
	const stopWatch =
		onInterruption && watchReception(links, onInterruption, () => !mesh && conferenceSize?.() >= 8);
	return {
		apply,
		setQuality(value, documentPriority = false) {
			if (value !== 'auto' && !ceilings.has(value)) return;
			quality = value;
			documentMode = documentPriority;
			return apply();
		},
		beginPresentation(resuming = false, publishing = false) {
			// Late regional subscribers need a decodable picture after the
			// initial burst. Stage the first resolution increase during join.
			tightDisplay = false;
			recoveredDisplay = 0;
			const starting = publishing && !resuming && adaptiveDisplay();
			resumingScreen = resuming || starting || level === 2;
			clearTimeout(restartTimer);
			clearTimeout(detailTimer);
			detailTimer = undefined;
			restartTimer = undefined;
			// Restore the normal adaptive profile even if getStats is unavailable.
			if (starting) {
				// Let nearby and distant receivers acquire successive sizes
				// instead of sending one large burst to a cold decoder.
				detailTimer = setTimeout(() => {
					detailTimer = undefined;
					apply();
				}, 1350);
			}
			if ((resuming || starting) && adaptiveDisplay()) {
				restartTimer = setTimeout(() => {
					restartTimer = undefined;
					apply();
				}, 2500);
			}
			warmingScreen = 3;
		},
		initial: settingsFor,
		reconnecting: (id) => onQuality?.(id, meter.reconnecting(id)),
		forget: meter.forget,
		close() {
			closed = true;
			clearTimeout(restartTimer);
			clearTimeout(detailTimer);
			detailTimer = undefined;
			clearInterval(interval);
			stopWatch?.();
		},
	};
}

// Detect transport silence without changing adaptation cadence. A missing
// frame on a static slide is never by itself a reason to switch the room.
export function watchReception(links, notify, conference = () => false) {
	const seen = new WeakMap();
	let closed = false;
	function sample(state, counter, dense = false) {
		const now = performance.now();
		if (counter !== state.counter) {
			// Fast alarms need an established sequence of frequent RTP updates.
			// Static slides, sparse senders and getStats keep the normal grace.
			state.frequent =
				dense && now - state.last <= 200 ? Math.min(3, (state.frequent || 0) + 1) : 0;
			state.counter = counter;
			state.last = now;
			state.signalled = false;
		} else if (
			!state.signalled &&
			now - state.last >= (dense && state.frequent === 3 ? 300 : 720)
		) {
			state.signalled = true;
			notify();
		}
	}
	// Use the receiver's last delivered packet where available. Avoid frequent
	// full getStats() snapshots across every connection in a large audio mesh.
	function tick({ pc, incoming }, fast) {
		if (!incoming?.length) return;
		const state = seen.get(pc) || {};
		seen.set(pc, state);
		if (state.reading) return;
		if (pc.connectionState !== 'connected') {
			if (
				state.counter &&
				!state.disconnected &&
				['disconnected', 'failed'].includes(pc.connectionState)
			) {
				state.disconnected = true;
				notify();
			}
			return;
		}
		state.disconnected = false;
		let latest = 0;
		for (const entry of incoming) {
			const receiver = entry.transceiver?.receiver;
			if (!receiver?.getSynchronizationSources) continue;
			for (const source of receiver.getSynchronizationSources())
				latest = Math.max(latest, source.timestamp);
		}
		if (latest > 0) return sample(state, latest, fast && incoming.length >= 7);
		state.reading = true;
		pc.getStats()
			.then((stats) => {
				if (closed || pc.connectionState !== 'connected') return;
				let packets = 0;
				for (const item of stats.values())
					if (item.type === 'inbound-rtp') packets += item.packetsReceived || 0;
				if (packets) sample(state, packets);
			})
			.catch(() => {})
			.finally(() => {
				state.reading = false;
			});
	}
	let timer;
	function poll() {
		if (closed) return;
		const fast = conference();
		timer = setTimeout(poll, fast ? 100 : 250);
		for (const link of links()) {
			try {
				tick(link, fast);
			} catch {
				/* Diagnostics cannot end a call. */
			}
		}
	}
	timer = setTimeout(poll, 250);
	return () => {
		closed = true;
		clearTimeout(timer);
	};
}
