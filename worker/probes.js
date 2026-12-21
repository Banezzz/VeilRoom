import { mapPool } from './pool.js';
import { control, edgeSDP, probeOffer } from '../shared/media-gateway.js';

// Measurements are advisory. Only the server maps an answer slot to a configured node.
export function probeNodes(nodes) {
	const enabled = nodes.filter((n) => n.probe === true);
	return enabled.length === nodes.length && enabled.length > 1 ? enabled : [];
}
export function retryableProbe(lease, now = Date.now()) {
	return !!(
		lease.probeRetryUntil > now &&
		!lease.probeSlots &&
		(lease.retryEmpty || lease.sampledAt >= lease.probeAt) &&
		now - lease.probeAt >= 3000
	);
}

export async function startProbes(nodes, ticket, lease, offers, save) {
	const now = Date.now();
	const retry = retryableProbe(lease, now);
	if (
		!nodes.length ||
		(!retry && lease.probed && (!lease.probeAt || Date.now() - lease.probeAt < 85000)) ||
		!Array.isArray(offers) ||
		offers.length !== nodes.length
	)
		return null;
	try {
		offers.forEach(probeOffer);
	} catch {
		return null;
	}
	lease.probed = true;
	delete lease.probeRetryUntil;
	const gaps = retry && !lease.retryEmpty;
	const single = retry && lease.probeSingle;
	delete lease.probeSingle;
	delete lease.probePending;
	if (gaps && !single && lease.dual && freshProbe(lease)) {
		lease.probePending = nodes
			.filter((n) => !Number.isFinite(lease.scores?.[n.id]))
			.map((n) => n.id);
	}
	delete lease.retryEmpty;
	lease.fillingGaps = retry;
	if (!retry) lease.probeAt = now;
	delete lease.probeSlots;
	save();
	const answers = await mapPool(nodes, 2300, async (n, i, timeout) => {
		// An incomplete first measurement can only retry the missing nodes.
		if (!timeout || (single && n.id !== single) || (gaps && Number.isFinite(lease.scores?.[n.id])))
			return null;
		try {
			const d = await control(
				n,
				{ op: 'probe', hello: offers[i], expires: ticket.expires },
				timeout
			);
			return edgeSDP(d, n.ingress, 51000, 51126);
		} catch {
			return null;
		}
	});
	lease.probeSlots = nodes.map((n, i) => (answers[i] ? n.id : null));
	save();
	return answers;
}
export function saveMeasurements(lease, values) {
	const ids = lease.probeSlots;
	if (!ids || !Array.isArray(values) || values.length !== ids.length) return false;
	const scores = {},
		paths = {};
	for (const [i, v] of values.entries()) {
		if (v === null) continue;
		if (
			!ids[i] ||
			!Array.isArray(v) ||
			v.length !== 3 ||
			v.some((x) => !Number.isInteger(x) || x < 0)
		)
			return false;
		const [ms, jitter, missed] = v;
		if (ms > 2000 || jitter > 2000 || missed > 8) return false;
		paths[ids[i]] = Math.round((ms + Math.min(240, jitter * 2) + missed * 30) / 5) * 5;
		scores[ids[i]] = Math.round(
			60 * Math.min(1, ms / 500) + 15 * Math.min(1, jitter / 120) + (25 * missed) / 8
		);
	}
	delete lease.probeSlots;
	const filling = lease.fillingGaps;
	delete lease.fillingGaps;
	const pending = lease.probePending;
	delete lease.probePending;
	if (!filling && lease.standby && lease.probeAt && !Object.keys(scores).length) {
		// No valid measurement. Preserve the old timestamp; a single retry
		// may record real replies but cannot infer a score from a timeout.
		lease.probeRetryUntil = Date.now() + 15000;
		lease.retryEmpty = true;
		return true;
	}
	if (filling && lease.sampledAt >= lease.probeAt) {
		// A partial retry cannot refresh the age of earlier measurements.
		if (freshProbe(lease)) {
			Object.assign(lease.scores, scores);
			Object.assign(lease.paths, paths);
			// One terminal check of a single remaining gap. This consumes the
			// existing retry quota, cannot renew old scores and cannot recurse.
			if (pending && lease.standby && lease.dual) {
				const missing = pending.filter((id) => !Number.isFinite(lease.scores[id]));
				if (missing.length === 1 && Date.now() < lease.probeAt + 16000) {
					lease.probeSingle = missing[0];
					lease.probeRetryUntil = Date.now() + 7500;
				}
			}
		}
		return true;
	}
	if (Object.keys(scores).length) {
		if (!filling && lease.standby && lease.probeAt && values.includes(null))
			lease.probeRetryUntil = Date.now() + 15000;
		lease.scores = scores;
		lease.paths = paths;
		lease.sampledAt = Date.now();
	}
	return true;
}
// Use the same freshness window for first placement, migration and bridging.
export function freshProbe(lease, now = Date.now()) {
	return (
		Number.isFinite(lease.sampledAt) && lease.sampledAt <= now && now - lease.sampledAt <= 180000
	);
}

export function groupScores(room) {
	const now = Date.now();
	const samples = [];
	let last = 0;
	for (const member of room?.members.values() || [])
		if (member.lease?.scores && freshProbe(member.lease, now)) {
			samples.push(member.lease.scores);
			last = Math.max(last, member.lease.sampledAt || 0);
		}
	if (!samples.length) return null;
	const ids = new Set(samples.flatMap((s) => Object.keys(s)));
	const costs = {};
	for (const id of ids) {
		const list = samples.map((s) => s[id] ?? 75);
		costs[id] = (list.reduce((a, b) => a + b, 0) / list.length) * 0.8 + Math.max(...list) * 0.2;
	}
	// Gap reports can add real measurements without advancing sampledAt.
	// Count slots separately so a late result can unblock placement without
	// renewing older path measurements.
	const coverage = samples.reduce((total, s) => total + Object.keys(s).length, 0);
	return { count: samples.length, costs, last, coverage };
}

// Let joining browsers finish media negotiation. Re-evaluate on a changed roster,
// leaving a cooldown after any prior move and reserving moves for outages.
export function reconsider(room, group) {
	if (
		!group ||
		group.count < 2 ||
		(room.meta.moves || 0) >= 3 ||
		(room.meta.lastMove && Date.now() - room.meta.lastMove < 90000) ||
		(group.count === room.meta.checkedSamples &&
			group.last === room.meta.checkedAtSample &&
			group.coverage === room.meta.checkedCoverage) ||
		Date.now() - Math.max(room.meta.rosterChanged || 0, group.last) < 10000
	)
		return false;
	for (const { lease } of room.members.values()) {
		if (lease && !lease.sessions.length && !lease.turns) return false;
	}
	room.meta.checkedSamples = group.count;
	room.meta.checkedAtSample = group.last;
	room.meta.checkedCoverage = group.coverage;
	return true;
}
