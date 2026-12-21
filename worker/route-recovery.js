import { standbySeats } from '../shared/standby.js';
// A browser can request an early health check, never choose a destination.
// Keep these short-lived checks out of socket attachments and room snapshots.
import { pendingPlans } from '../shared/meeting.js';
import { freshProbe } from './probes.js';
import { providers, eligible, inspectNode, inspectPool } from './providers.js';
import { roomCandidates } from './directory.js';
import { routeSet, recoveryTarget, readyTarget } from './topology.js';

const checks = new WeakMap();
const retries = new WeakMap();
const placed = new WeakMap();
const COOLDOWN = 5000;

export async function checkInterruption(meetings, env, channel, memberId, meetingId, deniedNode) {
	const room = meetings.rooms.get(channel);
	if (!room || !meetingId || room.meta.meetingId !== meetingId) return;
	const { mediaRoute, mode } = room.meta;
	const lease = room.members.get(memberId)?.lease;
	if (
		!mediaRoute ||
		mediaRoute === 'cloud' ||
		!lease ||
		lease.until <= Date.now() ||
		mode.endsWith('direct') ||
		meetings.planActive(room)
	)
		return;
	const previous = checks.get(room);
	const denied =
		!!deniedNode &&
		mode.endsWith('sfu') &&
		pendingPlans(room.meta).some((p) => p.reason === 'standby' && p.ready && p.until > Date.now());
	if (deniedNode && !denied) return;
	// Coalesce alarms against live reporting leases. A departing reporter
	// must not suppress a different member's valid alarm. Keep the room-wide
	// cooldown for live reporters, and allow at most one replacement pass.
	const live = (check) => {
		for (const member of room.members.values()) {
			const seat = member.lease;
			if (seat?.until > Date.now() && check.reporters.has(seat)) return true;
		}
		return false;
	};
	const recent = previous?.meetingId === meetingId && Date.now() - previous.at < COOLDOWN;
	if (recent && (!denied || previous.denied || previous.outage)) {
		if (live(previous) || previous.replaced) {
			if (previous.deniedNode === deniedNode) previous.reporters.add(lease);
			return;
		}
	}
	const state = {
		meetingId,
		at: Date.now(),
		denied,
		deniedNode,
		reporters: new WeakSet([lease]),
		replaced: recent && (!denied || previous.denied),
	};
	checks.set(room, state);
	const active = () =>
		meetings.rooms.get(channel) === room &&
		room.meta.meetingId === meetingId &&
		room.meta.mediaRoute === mediaRoute &&
		checks.get(room) === state &&
		live(state) &&
		!meetings.planActive(room);

	const paths = routeSet(room);
	const split = paths.size > 1;
	const kind = mode.endsWith('sfu') ? 'sfu' : 'turn';
	const nodes = roomCandidates(providers(env), room).filter((n) => n[kind]);
	const current = nodes.filter((n) => paths.has(n.id));
	if (nodes.length < 2 || current.length !== paths.size) return;
	const scope = split ? meetingId : undefined;
	const down = (r) => !eligible(r, kind, true) || (split && r.bridgeFailure);
	const blocked = (r) =>
		denied &&
		r.id === deniedNode &&
		r.verified &&
		(r.load >= 1 || r.mbps >= r.capacity || r.sessions >= r.maxSessions);
	const failed = (r) => down(r) || blocked(r);
	const started = Date.now();
	const reserves = nodes.filter((n) => !paths.has(n.id));
	const readyIds = pendingPlans(room.meta)
		.filter((p) => p.ready && p.until > started)
		.map((p) => p.to);
	const warm = reserves.filter((n) => readyIds.includes(n.id));
	const candidates = warm.length ? warm : reserves;
	const skip = split ? undefined : mediaRoute;
	const move = (target) =>
		meetings.migrate(
			channel,
			meetingId,
			mediaRoute,
			target,
			split ? 'bridge' : 'unreachable',
			split ? new Map() : undefined
		);
	const overlap = kind === 'sfu' && current.length + candidates.length <= 3;
	const initial = [],
		confirmed = [],
		spare = [];
	// Both observations must show the same failure on the same ingress.
	// In particular one denial followed by one outage cannot authorize a move.
	const twice = (test) =>
		confirmed.some((r) => test(r) && initial.some((a) => a.id === r.id && test(a)));
	const probe = async (node, wave, timeout) => {
		const report = await inspectNode(node, undefined, false, scope, timeout);
		wave.push(report);
		if (wave === initial && down(report)) state.outage = true;
		// Signal an ordinary, fully acknowledged standby immediately. A slow
		// unrelated check must not stall playback. Cold selection and host
		// pressure exceptions still wait for all reports. Late replies cannot
		// promote twice because move() changes the meeting generation.
		if (readyIds.length && twice(down) && active()) {
			const ready = readyTarget(room, [...confirmed, ...spare], skip);
			if (ready) move(ready);
		}
	};
	// In a small SFU pool stagger two independent signed requests even
	// when an ingress spends a full second probing its private UDP path.
	// Three active ingresses start six requests; release one slot before
	// starting round two, keeping one of the Worker's six slots free.
	const pending = overlap ? current.map((node) => probe(node, initial, 1050)) : [];
	if (!overlap) {
		initial.push(...(await inspectPool(current, { scope, timeoutMs: 1050 })));
		state.outage = initial.some(down);
	} else if (current.length === 3) await Promise.race(pending);
	const delay = 220 - (Date.now() - started);
	if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
	if (!active() || (initial.length === current.length && !initial.some(failed))) {
		await Promise.all(pending);
		return;
	}
	const collect = async (nodes, wave, timeoutMs, concurrency) => {
		if (!overlap) {
			wave.push(...(await inspectPool(nodes, { scope, timeoutMs, concurrency })));
			return;
		}
		await Promise.all(nodes.map((node) => probe(node, wave, timeoutMs)));
	};
	await Promise.all([
		...pending,
		collect(current, confirmed, 1400, 3),
		collect(candidates, spare, warm.length ? 2000 : 1800, Math.max(2, 5 - current.length)),
	]);
	if (!active()) return;
	const outage = twice(down);
	if (!outage && !twice(blocked)) return;
	const seats = [...room.members.values()].filter((m) => m.lease).length;
	const fits = (r) =>
		r.verified &&
		!r.maintenance &&
		eligible(r, kind) &&
		r.mbps + seats * (kind === 'sfu' ? 3 : 1) <= r.capacity;
	const reports = [...confirmed, ...spare];
	// Capacity pressure alone never starts a cold migration. Only take over
	// acknowledged private seats after two signed observations of the block.
	const ready = readyTarget(room, reports, skip, outage);
	if (!outage && !ready) return;
	if (warm.length && !ready) {
		reports.push(
			...(await inspectPool(
				reserves.filter((n) => !warm.includes(n)),
				{ scope, timeoutMs: 1500 }
			))
		);
		if (!active() || seats !== [...room.members.values()].filter((m) => m.lease).length) return;
	}
	const target = ready || recoveryTarget(room, reports.filter(fits), skip);
	if (target) move(target);
}

// One later attempt for a slow health response, never a permanent polling loop.
export function retryStandby(room) {
	if (
		room.meta.reserveAfterMove &&
		room.meta.reserveAfterMove === room.meta.meetingId &&
		!room.meta.preparing
	) {
		if (Date.now() - room.meta.lastMove < 5000) return false;
		delete room.meta.reserveAfterMove;
		return true;
	}
	const retry = retries.get(room);
	if (!retry || retry.id !== room.meta.meetingId || room.meta.preparing || retry.at > Date.now())
		return false;
	retries.delete(room);
	return true;
}

// After a successful cascade, use regular health reports until a reservation fits.
// This does not bypass the placement cooldown or request extra probes.
export function cascadeStandby(room, reports) {
	const { meetingId, preparing, lastMove } = room.meta;
	if (!meetingId || preparing || !lastMove || Date.now() - lastMove < 5000) return;
	const seats = [...room.members.values()].map((m) => m.lease).filter(Boolean);
	// A join or departure revokes all reservations but does not change the
	// meeting generation. Do not consume the new roster's one placement
	// opportunity while participants are still negotiating or measuring.
	const previous = placed.get(room);
	const sameRoster =
		previous?.id === meetingId &&
		seats.length === previous.count &&
		seats.every((s) => previous.leases.has(s));
	if (
		!sameRoster &&
		room.meta.rosterChanged > lastMove &&
		Date.now() - room.meta.rosterChanged < 10000
	)
		return;
	if (!seats.every((s) => s.standby && s.warm && freshProbe(s) && s.scores)) return;
	const coverage = seats.reduce((sum, s) => sum + Object.keys(s.scores).length, 0);
	const retry = retryStandby(room);
	if (!retry && sameRoster && previous.coverage === coverage) return;
	const target = standbyTarget(room, reports, retry);
	// Temporary load and overlapping old seats can make every candidate
	// ineligible during the first health poll. Consume the placement only
	// for an actual proposal or an explicitly scheduled retry.
	if (target || retries.has(room) || retry)
		placed.set(room, { id: meetingId, count: seats.length, leases: new WeakSet(seats), coverage });
	return target;
}

// Only reserve a measured, verified private path with headroom for other rooms.
export function standbyTarget(room, reports, retry = false) {
	const { meta } = room;
	if (
		!meta.mode?.endsWith('sfu') ||
		!meta.mediaRoute ||
		meta.mediaRoute === 'cloud' ||
		meta.preparing ||
		(meta.moves || 0) >= 4
	)
		return;
	const seats = [...room.members.values()].map((m) => m.lease).filter(Boolean);
	if (seats.length < 2 || !seats.every((s) => s.warm && s.standby && s.until > Date.now() + 120000))
		return;
	const target = chooseStandby(room, reports, seats);
	// A single-spare plan freezes the roster. Give a pending, authorized
	// gap measurement one bounded opportunity to qualify another route.
	// Never treat a missing score as connectivity or defer the active call.
	if (target && !retry && seats.every((s) => s.dual)) {
		const now = Date.now();
		const candidates = reports.filter(
			(n) =>
				n.id !== target &&
				!routeSet(room).has(n.id) &&
				standbySeats(n, seats.length >= 12) >= seats.length
		);
		const pending = candidates.some((n) => {
			const missing = seats.filter((s) => !Number.isFinite(s.scores?.[n.id]));
			return (
				missing.length > 0 &&
				missing.every((s) => now < s.probeAt + 21000 && (s.probeRetryUntil > now || s.fillingGaps))
			);
		});
		if (pending && !chooseStandby(room, candidates, seats)) {
			retries.set(room, {
				id: meta.meetingId,
				at: Math.max(...seats.map((s) => (s.probeAt || 0) + 21000)),
			});
			return;
		}
	}
	if (!target && !retry && reports.some((n) => !n.ok))
		retries.set(room, { id: meta.meetingId, at: Date.now() + 20000 });
	else retries.delete(room);
	return target;
}

// Never expand the scope of an older client's single-spare consent.
export function reserveStandby(meetings, channel, room, reports, first) {
	const { meetingId, mediaRoute } = room.meta;
	const seats = [...room.members.values()].map((m) => m.lease).filter(Boolean);
	let alternate;
	if (seats.every((s) => s.dual)) {
		const large = seats.length >= 12;
		const other = reports.filter((n) => n.id !== first);
		alternate = chooseStandby(
			room,
			other.filter((n) => !large || standbySeats(n, true) >= seats.length),
			seats
		);
		// A recently vacated route can still hold short TURN grants. If it
		// fits only the first reservation, keep the more spacious gateway
		// for the stricter second slot. Never reuse an active ingress.
		if (
			!alternate &&
			large &&
			standbySeats(
				reports.find((n) => n.id === first),
				true
			) >= seats.length
		) {
			const used = routeSet(room);
			const replacement = chooseStandby(
				room,
				other.filter((n) => !used.has(n.id)),
				seats
			);
			if (replacement) {
				alternate = first;
				first = replacement;
			}
		}
	}
	// An idle TCP receive allocation costs an additional slot. Never
	// displace another room or require a relay on a small gateway.
	const assisted = new Map(
		reports
			.filter(
				(n) =>
					seats.length >= 12 &&
					!room.meta.mode.startsWith('voice-') &&
					n.turn &&
					n.verified &&
					n.sessions + 3 * seats.length <= n.maxSessions * 0.75 &&
					(n.turnLoad ?? n.load) < 0.7
			)
			.map((n) => [
				n.id,
				Number.isSafeInteger(n.turnSlots) &&
				n.turnSlots <= 96 &&
				Number.isSafeInteger(n.turnLeases) &&
				n.turnLeases >= 0 &&
				(n.turnLeases + seats.length) * 2 <= n.turnSlots * 0.75
					? 'both'
					: 'receive',
			])
	);
	return meetings.migrate(
		channel,
		meetingId,
		mediaRoute,
		first,
		'standby',
		undefined,
		alternate,
		assisted
	);
}

function chooseStandby(room, reports, seats) {
	const { meta } = room;
	const spare = reports.filter(
		(n) =>
			standbySeats(n) >= seats.length &&
			seats.every((s) => freshProbe(s) && Number.isFinite(s.scores?.[n.id]))
	);
	// Prefer an independent node. With no unused node, an ingress can
	// still collapse the meeting locally if another ingress fails.
	const used = routeSet(room);
	const target =
		recoveryTarget(
			room,
			spare.filter((n) => !used.has(n.id))
		) ||
		(used.size > 1 && recoveryTarget(room, spare, meta.mediaRoute));
	return target;
}
