import { reserveStandby, cascadeStandby, checkInterruption, retryStandby, standbyTarget } from '../worker/route-recovery.js';
import { globalPool, roomCandidates } from '../worker/directory.js';
import {
	findSource,
	topology,
	routeSet,
	maintenanceTarget,
	recoveryTarget,
} from '../worker/topology.js';
import { groupScores, reconsider } from '../worker/probes.js';
import { activity, observeRoutes } from '../worker/activity.js';
// The standalone process owns its live seats. No network request can define an actor.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { meetingAccess, handleCallRequest } from '../worker/calls.js';
import {
	groupUpgrade,
	providers,
	inspectPool,
	eligible,
	releaseSeat,
} from '../worker/providers.js';
import { MeetingDirectory, mediaSeat } from '../shared/meeting.js';

export function managedBackend(clients, send) {
	const env = { ...process.env };
	for (const name of ['MEDIA_NODES', 'MEDIA_TICKET_KEY', 'CALL_USAGE_CODE', 'CALL_ACCESS_CODE'])
		if (env[name + '_FILE']) env[name] = readFileSync(env[name + '_FILE'], 'utf8').trim();
	const origin = new URL(env.PUBLIC_ORIGIN).origin;
	if (
		origin !== env.PUBLIC_ORIGIN ||
		(!/^https:\/\//.test(origin) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
	)
		throw Error('Set the exact HTTPS PUBLIC_ORIGIN');
	if (env.MEDIA_PROVIDER !== 'self-hosted' || !providers(env).nodes.length)
		throw Error('Invalid standalone pool');
	const objectId = randomBytes(32).toString('hex');
	const meetings = new MeetingDirectory({
		send,
		release: (meta, lease) => releaseSeat(env, meta, lease),
		...meetingAccess(env, objectId),
	});
	env.localRoutes = activity();
	observeRoutes(env, meetings, () => {});
	const seat = (t) => mediaSeat(meetings.rooms.get(clients[t.memberId]?.channel), t);
	const api = {
		noRoute: (t) => meetings.unavailable(clients[t.memberId]?.channel, t),
		clientScores: (t) => groupScores(meetings.rooms.get(clients[t.memberId]?.channel)),
		mediaMeta: (t) => seat(t)?.meta,
		repairDenied(t, node) {
			const channel = clients[t.memberId]?.channel;
			if (channel)
				void checkInterruption(meetings, env, channel, t.memberId, t.meetingId, node).catch(() => {});
		},
		persistMedia(t) {
			meetings.observe?.(meetings.rooms.get(clients[t.memberId]?.channel));
		},
		savePermit() {},
		activePermit(t) {
			const a = seat(t),
				lease = a?.lease;
			if (
				!lease ||
				t.objectId !== objectId ||
				clients[t.memberId]?.connection.readyState !== 1 ||
				t.expires <= Date.now() ||
				lease.until !== t.expires ||
				lease.epoch !== t.epoch ||
				a.meta.meetingId !== t.meetingId ||
				a.meta.mode !== t.mode ||
				(!a.meta.authorized && env.CALL_HOST_ACCESS !== 'public')
			)
				return null;
			return lease;
		},
		sourceRoute(t, sid) {
			const src = findSource(meetings.rooms.get(clients[t.memberId]?.channel), t, sid);
			return src && clients[src.member]?.connection.readyState === 1 ? src : null;
		},
		isRoomSession(t, sid) {
			return !!this.sourceRoute(t, sid);
		},
	};
	async function checkRooms() {
		for (const r of meetings.rooms.values()) meetings.observe?.(r);
		const active = [...meetings.rooms].filter(
			([, r]) => r.meta.mediaRoute || r.meta.unavailableMode
		);
		if (!active.length) return;
		const directory = providers(env);
		const common = globalPool(directory) ? null : await inspectPool(directory.nodes);
		async function checkRoom([channel, r]) {
			if (meetings.rooms.get(channel) !== r || meetings.planActive(r)) return;
			const pool = roomCandidates(directory, r);
			const split = routeSet(r),
				before = r.meta.meetingId;
			const list =
				split.size > 1
					? await inspectPool(pool, { scope: before })
					: (common ?? (await inspectPool(pool)));
			if (
				meetings.rooms.get(channel) !== r ||
				r.meta.meetingId !== before ||
				meetings.planActive(r)
			)
				return;
			const maintenance = maintenanceTarget(r, list);
			if (maintenance) {
				meetings.migrate(channel, before, r.meta.mediaRoute, maintenance, 'maintenance', new Map());
				return;
			}
			const report = list.find((n) => n.id === r.meta.mediaRoute);
			if (
				split.size > 1 &&
				list.some((n) => split.has(n.id) && (!eligible(n, 'sfu', true) || n.bridgeFailure))
			) {
				if ((r.failures = (r.failures || 0) + 1) >= 2) {
					const next = recoveryTarget(r, list, undefined, true);
					meetings.migrate(channel, before, r.meta.mediaRoute, next, 'bridge', new Map());
				}
				return;
			}
			if (!r.meta.mediaRoute) {
				if (
					!r.meta.meetingId &&
					r.meta.unavailableMode &&
					list.some((n) => eligible(n, r.meta.unavailableMode.endsWith('sfu') ? 'sfu' : 'turn'))
				)
					meetings.setDirectOnly(channel, false);
				return;
			}
			if (report && eligible(report, r.meta.mode.endsWith('sfu') ? 'sfu' : 'turn', true)) {
				r.failures = 0;
				if (split.size > 1) {
					const spare = cascadeStandby(r, list);
					if (spare) {
						reserveStandby(meetings, channel, r, list, spare);
						return;
					}
				}
				const group = groupScores(r);
				const retry = retryStandby(r);
				if (reconsider(r, group) || (retry && group)) {
					const plan = !retry && topology(pool, list, r);
					if (plan) {
						meetings.migrate(
							channel,
							before,
							r.meta.mediaRoute,
							plan.primary,
							plan.reason,
							plan.routes
						);
						return;
					}
					if (split.size > 1) return;
					const next = !retry && groupUpgrade(list, r, group);
					if (next) meetings.migrate(channel, r.meta.meetingId, r.meta.mediaRoute, next, 'quality');
					else {
						const standby = standbyTarget(r, list, retry);
						if (standby) reserveStandby(meetings, channel, r, list, standby);
					}
				}
			} else if (
				!report ||
				report.state === 'off' ||
				report.exhausted ||
				(r.failures = (r.failures || 0) + 1) >= 2
			) {
				const { mediaRoute, meetingId } = r.meta;
				const next = recoveryTarget(r, list, mediaRoute, !report?.exhausted);
				meetings.migrate(
					channel,
					meetingId,
					mediaRoute,
					next,
					report?.state === 'off' ? 'off' : report?.exhausted ? 'limit' : 'unreachable'
				);
			}
		}
		// Cap concurrent health probes and never overlap sweeps when an edge stalls.
		let cursor = 0;
		async function next() {
			while (cursor < active.length) await checkRoom(active[cursor++]);
		}
		await Promise.all(Array.from({ length: Math.min(4, active.length) }, next));
	}
	let polling = false;
	const poll = setInterval(async () => {
		if (polling) return;
		polling = true;
		try {
			await checkRooms();
		} finally {
			polling = false;
		}
	}, 8000);
	poll.unref();
	async function handle(req, res) {
		try {
			const url = new URL(req.url, origin);
			if (
				url.origin !== origin ||
				(req.headers.origin && req.headers.origin !== origin) ||
				!['GET', 'POST', 'PUT'].includes(req.method)
			) {
				res.writeHead(403);
				res.end();
				return;
			}
			const request = new Request(url, {
				method: req.method,
				headers: req.headers,
				...(req.method === 'GET' ? {} : { body: req, duplex: 'half' }),
			});
			const result = await handleCallRequest(request, env, url, api);
			res.writeHead(result.status, Object.fromEntries(result.headers.entries()));
			res.end(Buffer.from(await result.arrayBuffer()));
		} catch {
			if (!res.headersSent) res.writeHead(503);
			res.end();
		}
	}
	const interruption = (channel, id, meetingId) =>
		checkInterruption(meetings, env, channel, id, meetingId);
	return { meetings, handle, origin, interruption };
}
