// A browser can request an early health check, never choose a destination.
// Keep these short-lived checks out of socket attachments and room snapshots.
import { freshProbe } from './probes.js';
import { providers, eligible, inspectPool } from './providers.js';
import { roomCandidates } from './directory.js';
import { routeSet, recoveryTarget } from './topology.js';

const checks = new WeakMap();
const retries = new WeakMap();
const COOLDOWN = 5000;

export async function checkInterruption(meetings, env, channel, memberId, meetingId) {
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
	if (previous?.meetingId === meetingId && Date.now() - previous.at < COOLDOWN) return;
	const state = { meetingId, at: Date.now() };
	checks.set(room, state);
	const active = () =>
		meetings.rooms.get(channel) === room &&
		room.meta.meetingId === meetingId &&
		room.meta.mediaRoute === mediaRoute &&
		checks.get(room) === state &&
		room.members.get(memberId)?.lease === lease &&
		lease.until > Date.now() &&
		!meetings.planActive(room);

	const paths = routeSet(room);
	const split = paths.size > 1;
	const kind = mode.endsWith('sfu') ? 'sfu' : 'turn';
	const nodes = roomCandidates(providers(env), room).filter((n) => n[kind]);
	const current = nodes.filter((n) => paths.has(n.id));
	if (nodes.length < 2 || current.length !== paths.size) return;
	const scope = split ? meetingId : undefined;
	const failed = (r) => !eligible(r, kind, true) || (split && r.bridgeFailure);
	const initial = await inspectPool(current, { scope, timeoutMs: 1050 });
	const bad = new Set(initial.filter(failed).map((r) => r.id));
	if (!bad.size || !active()) return;
	// Confirm the same failure independently while checking reserve capacity.
	// On inconclusive evidence leave the existing route and normal polling intact.
	const reserves = nodes.filter((n) => !paths.has(n.id));
	// A slow, unrelated candidate must not hold up a verified ready spare.
	const readyId = room.meta.preparing?.ready ? room.meta.preparing.to : null;
	const warm = reserves.find((n) => n.id === readyId);
	const spareChecks = inspectPool(warm ? [warm] : reserves, {
		scope,
		// This runs in parallel with confirmation. An intercontinental reply
		// can take longer than the initial outage probe, even on a live spare.
		timeoutMs: warm ? 2000 : 1800,
		concurrency: Math.max(2, 5 - current.length),
	});
	const [confirmed, spare] = await Promise.all([
		(async () => {
			await new Promise((resolve) => setTimeout(resolve, 220));
			if (!active()) return [];
			return inspectPool(current, { scope, timeoutMs: 1400, concurrency: 3 });
		})(),
		spareChecks,
	]);
	if (!active() || !confirmed.some((r) => bad.has(r.id) && failed(r))) return;
	const seats = [...room.members.values()].filter((m) => m.lease).length;
	const fits = (r) =>
		r.verified &&
		!r.maintenance &&
		eligible(r, kind) &&
		r.mbps + seats * (kind === 'sfu' ? 3 : 1) <= r.capacity;
	const reports = [...confirmed, ...spare];
	const ready =
		warm && room.meta.preparing?.ready && room.meta.preparing.to === warm.id && spare.some(fits);
	if (warm && !ready) {
		reports.push(
			...(await inspectPool(
				reserves.filter((n) => n !== warm),
				{ scope, timeoutMs: 1500 }
			))
		);
		if (!active() || seats !== [...room.members.values()].filter((m) => m.lease).length) return;
	}
	const target = ready
		? warm.id
		: recoveryTarget(room, reports.filter(fits), split ? undefined : mediaRoute);
	if (!target) return;
	meetings.migrate(
		channel,
		meetingId,
		mediaRoute,
		target,
		split ? 'bridge' : 'unreachable',
		split ? new Map() : undefined
	);
}

// One later attempt for a slow health response, never a permanent polling loop.
export function retryStandby(room) {
	const retry = retries.get(room);
	if (!retry || retry.id !== room.meta.meetingId || room.meta.preparing || retry.at > Date.now())
		return false;
	retries.delete(room);
	return true;
}

// Only reserve a measured, verified private path with headroom for other rooms.
export function standbyTarget(room, reports, retry = false) {
	const { meta } = room;
	if (
		!meta.mode?.endsWith('sfu') ||
		!meta.mediaRoute ||
		meta.mediaRoute === 'cloud' ||
		meta.preparing ||
		(meta.moves || 0) >= 4 ||
		routeSet(room).size !== 1
	)
		return;
	const seats = [...room.members.values()].map((m) => m.lease).filter(Boolean);
	if (seats.length < 2 || !seats.every((s) => s.warm && s.standby && s.until > Date.now() + 120000))
		return;
	const spare = reports.filter(
		(n) =>
			n.verified &&
			!n.maintenance &&
			n.current?.measured &&
			n.sessions + 2 * seats.length <= n.maxSessions * 0.75 &&
			n.mbps + seats.length * 3 <= n.capacity * 0.75 &&
			n.load < 0.7 &&
			seats.every((s) => freshProbe(s) && Number.isFinite(s.scores?.[n.id]))
	);
	const target = recoveryTarget(room, spare, meta.mediaRoute);
	if (!target && !retry && reports.some((n) => !n.ok))
		retries.set(room, { id: meta.meetingId, at: Date.now() + 20000 });
	else retries.delete(room);
	return target;
}
