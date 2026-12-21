import { currentPlan, mediaSeat, pendingPlans } from '../shared/meeting.js';
// Only compute a split when every seat has fresh measurements and the operator
// supplied a link cost for each pair. No client can select a relay address.
import { signedRequest } from '../shared/media-gateway.js';
import { bestRoute, eligible, score } from './providers.js';
import { freshProbe, groupScores } from './probes.js';

export function topology(nodes, reports, room, now = Date.now()) {
	const m = room.meta;
	if (
		!m.mode?.endsWith('sfu') ||
		m.mediaRoute === 'cloud' ||
		(m.moves || 0) >= 3 ||
		m.cascadeBlocked
	)
		return;
	const seats = Array.from(room.members, ([id, member]) => ({ id, lease: member.lease })).filter(
		(x) => x.lease
	);
	if (!seats.length) return;
	const options = reports.filter(
		(r) => r.bridgeReady && eligible(r, 'sfu') && nodes.find((n) => n.id === r.id)?.links
	);
	if (!options.length) return;
	const current = seats.map((s) => s.lease.route || m.mediaRoute);
	const different = new Set(current).size > 1;
	if (seats.length < 3 || seats.some(({ lease }) => !lease.paths || !freshProbe(lease, now))) {
		if (!different || seats.length >= 3) return;
		const direct = options.find((n) => n.sessions + seats.length * 2 <= n.maxSessions);
		return direct && { primary: direct.id, routes: new Map(), reason: 'consolidate' };
	}
	const map = new Map(nodes.map((n) => [n.id, n.links]));
	function cost(i, id) {
		const a = seats.at(i).lease.paths[id];
		const report = options.find((r) => r.id === id);
		return a === undefined || !report ? Infinity : a + Math.min(80, score(report) * 1.4);
	}
	function cross(x, y) {
		if (x === y) return 0;
		const ab = map.get(x)?.[y],
			ba = map.get(y)?.[x];
		return [ab, ba].every((ms) => Number.isFinite(ms) && ms > 0 && ms <= 2000)
			? Math.max(ab, ba) + 16
			: Infinity;
	}
	function estimated(paths) {
		let total = 0,
			peak = 0,
			pairs = 0;
		for (let i = 0; i < paths.length; i++)
			for (let j = i + 1; j < paths.length; j++) {
				const x = paths.at(i),
					y = paths.at(j);
				const ms = (cost(i, x) + cost(j, y) + cross(x, y)) / 2;
				total += ms;
				peak = Math.max(ms, peak);
				pairs++;
			}
		return (total / pairs) * 0.8 + peak * 0.2;
	}
	// Unmeasured paths have infinite cost for candidate ranking. They must
	// never turn an unknown baseline into an apparently unlimited saving.
	const baseline = estimated(current);
	if (!Number.isFinite(baseline)) return;
	const plans = options.map((r) => seats.map(() => r.id));
	const split = seats.map(
		(_, i) => options.slice().sort((a, b) => cost(i, a.id) - cost(i, b.id))[0].id
	);
	if (new Set(split).size > 1) plans.push(split);
	const feasible = plans.filter((plan) =>
		options.every((r) => {
			const count = plan.filter((id) => id === r.id).length;
			return (
				!count || (r.sessions + count * 2 <= r.maxSessions && r.mbps + count * 3 <= r.capacity)
			);
		})
	);
	const best = feasible.sort((a, b) => estimated(a) - estimated(b))[0];
	if (!best || !Number.isFinite(estimated(best)) || baseline - estimated(best) < 15) return;
	const routes = new Map();
	for (const [i, seat] of seats.entries()) routes.set(seat.id, best.at(i));
	return { primary: best[0], routes, reason: new Set(best).size > 1 ? 'cascade' : 'consolidate' };
}

export function bridgeTracks(nodes, room, ticket, destination, tracks) {
	return tracks.map((t) => {
		const source = room.sourceRoute?.(ticket, t.sessionId);
		if (!source || source.id === destination.id) return t;
		const n = nodes.find((x) => x.id === source.id);
		if (!n?.links?.[destination.id] || !destination.links?.[source.id])
			throw Error('Unknown bridge');
		return {
			...t,
			grant: signedRequest(n, {
				op: 'pipe',
				scope: ticket.meetingId,
				owner: source.owner,
				expires: source.until,
				sessionId: t.sessionId,
				trackName: t.trackName,
			}),
		};
	});
}
export function findSource(room, ticket, sid) {
	if (!room || !ticket.meetingId) return;
	for (const [id] of room.members) {
		const l = mediaSeat(room, {
			meetingId: ticket.meetingId,
			mode: room.meta.mode,
			memberId: id,
		})?.lease;
		if (id !== ticket.memberId && l?.until > Date.now() && l.sessions.includes(sid))
			return {
				id: l.route || room.meta.mediaRoute || 'cloud',
				owner: l.epoch,
				until: l.until,
				member: id,
			};
	}
}
export function routeSet(room) {
	return new Set([
		room.meta.mediaRoute,
		...Array.from(room.members.values(), (m) => m.lease?.route).filter(Boolean),
	]);
}

// A room includes chat-only members. Only leases need new media sessions.
// A broken bridge does not disqualify a working SFU from hosting everyone.
// An already negotiated reserve needs egress headroom but no additional
// publisher/subscriber slots. Never count those seats a second time.
// A host-wide CPU alarm closes admission. Existing, acknowledged media
// transports can still be useful during an outage, but only with direct
// service measurements and evidence the entire reservation is still held.
function existingCapacity(room, plan, n) {
	const c = n.current;
	if (
		n.load !== 1 ||
		!c?.measured ||
		!c.edgeScoped ||
		!c.sfuScoped ||
		![c.edgeCpu, c.sfuCpu, c.edgeLoop, c.sfuLoop].every(
			(v) => Number.isFinite(v) && v >= 0 && v < 55
		) ||
		![c.cpu, c.sfuHostCpu].some((v) => Number.isFinite(v) && v >= 90 && v <= 100) ||
		!Number.isSafeInteger(n.turnLeases) ||
		n.turnLeases < 0 ||
		n.sessions > n.maxSessions
	)
		return false;
	let reserved = 0;
	for (const member of room.members.values()) {
		if (!member.lease) continue;
		const slot = room.meta.preparing === plan ? member.next : member.alternate;
		if (
			!slot?.ready ||
			slot.route !== n.id ||
			slot.until !== member.lease.until ||
			slot.until <= Date.now() ||
			!slot.sessions?.length
		)
			return false;
		reserved += slot.sessions.length;
	}
	return reserved > 0 && n.sessions - n.turnLeases >= reserved;
}

export function readyTarget(room, reports, skip, outage = false) {
	let fallback;
	const seats = [...room.members.values()].filter((m) => m.lease).length;
	for (const plan of pendingPlans(room.meta)) {
		if (!plan.ready || plan.to === skip || !currentPlan(room, plan)) continue;
		const n = reports.find((x) => x.id === plan.to);
		if (
			n?.verified &&
			!n.maintenance &&
			eligible(n, 'sfu', true) &&
			n.state === 'active' &&
			n.originState !== 'drain' &&
			n.mbps + seats * 3 <= n.capacity
		) {
			if (n.load < 1) return n.id;
			if (outage && !fallback && existingCapacity(room, plan, n)) fallback = n.id;
		}
	}
	return fallback;
}

export function recoveryTarget(room, reports, skip, outage = false) {
	const kind = room.meta.mode.endsWith('sfu') ? 'sfu' : 'turn';
	const seats = [...room.members.values()].filter((member) => member.lease).length;
	return (
		readyTarget(room, reports, skip, outage) ||
		bestRoute(reports, kind, 0, skip, groupScores(room), seats)
	);
}

export function maintenanceTarget(room, reports) {
	const paths = routeSet(room);
	const seats = [...room.members.values()].filter((m) => m.lease);
	if (
		!room.meta.mode?.endsWith('sfu') ||
		!seats.length ||
		!seats.every((m) => m.lease.warm && m.lease.until > Date.now() + 120000)
	)
		return;
	if ((room.meta.moves || 0) >= 4 || room.meta.lastMove > Date.now() - 30000) return;
	if (!reports.some((n) => paths.has(n.id) && n.maintenance)) return;
	const ready = readyTarget(room, reports);
	if (ready) return ready;
	const choices = reports.filter(
		(n) =>
			!n.maintenance &&
			eligible(n, 'sfu') &&
			n.sessions + 2 * seats.length <= n.maxSessions &&
			n.capacity - n.mbps >= seats.length * 3
	);
	return choices.sort((a, b) => score(a) - score(b))[0]?.id;
}
