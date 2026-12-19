// Diagnose a single receiver even when other tracks in the bundle are live.
// Never infer a fault from silent audio energy or a stationary slide alone.
// A repair requires recent confirmation that this exact publication is still
// being encoded. Only the authenticated peer signal carries these short probes.
const validId = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const video = (role) => !['mic', 'system'].includes(role);

function progress(stat, role) {
	if (!stat) return 0;
	if (video(role) && Number.isFinite(stat.framesDecoded)) return stat.framesDecoded;
	return stat.packetsReceived || 0;
}

function produced(stats, entry) {
	for (const s of stats.values()) {
		if (s.type !== 'outbound-rtp' || s.mid !== entry.transceiver.mid) continue;
		return video(entry.role) ? s.framesEncoded : s.packetsSent;
	}
}

export function subscriptionHealth({ send, active, publications, receiving, expected, repair }) {
	const samples = new WeakMap();
	const answered = new Map();
	const cooldown = new Map();
	let nextAction = 0;

	// Coalesce repeated requests from one peer. No local stats, addresses or
	// media keys are sent in the reply. A stopped/replaced sender cannot reply.
	async function respond(id, request) {
		if (!active() || !validId(request?.nonce) || !validId(request?.trackName)) return;
		const now = performance.now();
		if ((answered.get(id) || 0) > now) return;
		const entry = [...publications.values()].find(
			(e) => e.live && e.trackName === request.trackName
		);
		const sender = entry?.transceiver.sender;
		const track = sender?.track;
		if (!track?.enabled || track.readyState !== 'live') return;
		answered.set(id, now + 2500);
		const before = produced(await sender.getStats(), entry);
		if (!Number.isFinite(before)) return;
		await new Promise((resolve) => setTimeout(resolve, 850));
		const valid = () =>
			active() &&
			publications.get(entry.role) === entry &&
			sender.track === track &&
			track.enabled &&
			track.readyState === 'live';
		if (!valid()) return;
		const after = produced(await sender.getStats(), entry);
		if (valid() && after - before >= 2) send(id, { flow: request.nonce });
	}

	function confirm(id, nonce) {
		if (!active() || !validId(nonce)) return;
		for (const e of receiving.values()) {
			if (e.id !== id) continue;
			const s = samples.get(e);
			if (s?.nonce === nonce && s.until >= performance.now()) s.confirmed = true;
		}
	}

	function sample(stats, incoming) {
		if (!active()) return;
		const now = performance.now();
		const byMid = new Map(),
			byTrack = new Map();
		for (const stat of stats.values()) {
			if (stat.type !== 'inbound-rtp') continue;
			if (typeof stat.mid === 'string') byMid.set(stat.mid, stat);
			if (stat.trackIdentifier) byTrack.set(stat.trackIdentifier, stat);
		}
		const stalled = [],
			confirmed = [];
		let flowing = 0;
		for (const e of incoming) {
			if (receiving.get(e.tag) !== e || !expected(e)) {
				samples.delete(e);
				continue;
			}
			const stat = byMid.get(e.transceiver.mid) || byTrack.get(e.track.id);
			const value = progress(stat, e.role);
			const s = samples.get(e);
			if (!s || value !== s.value || now - s.sampled > 6000) {
				if (s && value > s.value) flowing++;
				samples.set(e, { value, at: now, sampled: now });
				continue;
			}
			s.sampled = now;
			if (s.confirmed && s.until >= now) confirmed.push(e);
			else if (now - s.at >= 3200 && (!s.next || s.next <= now)) stalled.push(e);
		}
		if (now < nextAction) return;
		if (confirmed.length) {
			// A transport with no other flowing track needs just one bounded
			// recovery, not a separate ICE exchange per participant.
			nextAction = now + 8000;
			for (const e of confirmed) {
				cooldown.set(e.tag, now + 30000);
				samples.delete(e);
			}
			repair(confirmed, flowing === 0);
			return;
		}
		for (const [tag, until] of cooldown)
			if (until <= now || !receiving.has(tag)) cooldown.delete(tag);
		const asked = new Set();
		for (const e of stalled) {
			if (asked.has(e.id) || cooldown.has(e.tag)) continue;
			asked.add(e.id);
			const s = samples.get(e);
			s.nonce = crypto.randomUUID();
			s.until = now + 5500;
			s.next = now + 12500;
			s.confirmed = false;
			send(e.id, { check: { nonce: s.nonce, trackName: e.trackName } });
			if (asked.size >= 3) break;
		}
	}
	return { sample, confirm, respond, forget: (id) => answered.delete(id) };
}
