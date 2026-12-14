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

const empty = () => ({
	rtt: 0,
	jitter: 0,
	loss: 0,
	bitrate: 0,
	fps: 0,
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
			report.jitter = Math.max(report.jitter, Math.round(1000 * (stat.jitter || 0)));
			report.fps = Math.max(report.fps, stat.framesPerSecond || 0);
			samples.set(stat.id, { bytes, received, lost, at });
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
		return { level, results };
	}
	return {
		sample,
		forget: (id) => totals.delete(id),
		reconnecting: (id) => ({ ...empty(), quality: 'reconnecting', bytes: { ...entry(id).bytes } }),
	};
}

const ceilings = new Map([
	['low', [250000, 450000]],
	['standard', [650000, 1200000]],
	['high', [1600000, 2600000]],
]);
export function encoding(role, quality = 'auto', level = 0, mesh = false) {
	const profile = quality === 'auto' ? 'standard' : quality;
	const limits = level === 0 && ceilings.has(profile) ? ceilings.get(profile) : ceilings.get('low');
	if (kindOf(role) === 'audio')
		return {
			maxBitrate: level === 2 || profile === 'low' ? 24000 : role === 'mic' ? 40000 : 64000,
		};
	const screen = role === 'screen';
	const max = screen ? limits[1] : limits[0];
	const bounded = mesh ? Math.min(max, screen ? 1500000 : 900000) : max;
	return {
		maxBitrate: level === 2 ? Math.round(bounded * 0.6) : bounded,
		maxFramerate: level === 2 ? 5 : level || profile === 'low' ? 12 : profile === 'high' ? 30 : 24,
		scaleResolutionDownBy: !screen && (level || profile === 'low') ? 2 : 1,
	};
}

// One sample per peer connection, not per participant or track. Adapt quickly
// under congestion, but require three good samples before raising video quality.
export function networkMonitor({ links, onQuality, onLevel, mesh = false }) {
	const meter = trafficMeter();
	let quality = 'auto';
	let level = 0;
	let improving = 0;
	let closed = false;
	let reading = false;

	// getParameters carries a one-use transaction ID. A new write must wait for
	// the previous one on this sender, including after a visibility change.
	const changes = new WeakMap();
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
						Object.assign(params.encodings[0], encoding(role, quality, level, mesh));
						if (role === 'screen') {
							params.degradationPreference =
								sender.track.contentHint === 'motion'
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
			let active = false;
			for (const { pc, incoming = [] } of links()) {
				if (pc.connectionState !== 'connected') continue;
				const stats = await pc.getStats();
				if (closed || pc.connectionState !== 'connected') return;
				active = true;
				const { level: score, results } = meter.sample(stats, incoming);
				worst = Math.max(worst, score);
				for (const [id, report] of results) onQuality?.(id, report);
			}
			if (!active) return;
			if (worst < level) {
				if (++improving < 3) return;
			}
			improving = 0;
			if (worst !== level) {
				level = worst;
				apply();
				onLevel?.(level);
			}
		} catch {
			// Missing diagnostics must not terminate an encrypted call.
		} finally {
			reading = false;
		}
	}
	const interval = setInterval(poll, 2500);
	return {
		apply,
		setQuality(value) {
			if (value !== 'auto' && !ceilings.has(value)) return;
			quality = value;
			return apply();
		},
		initial: (role) => encoding(role, quality, level, mesh),
		reconnecting: (id) => onQuality?.(id, meter.reconnecting(id)),
		forget: meter.forget,
		close() {
			closed = true;
			clearInterval(interval);
		},
	};
}
