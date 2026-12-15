import { groupScores, reconsider } from '../worker/probes.js';
import { activity, observeRoutes } from '../worker/activity.js';
// The standalone process owns its live seats. No network request can define an actor.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { meetingAccess, handleCallRequest } from '../worker/calls.js';
import {
	groupUpgrade,
	providers,
	inspectNode,
	eligible,
	bestRoute,
	releaseSeat,
} from '../worker/providers.js';
import { MeetingDirectory } from '../shared/meeting.js';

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
	const seat = (t) => meetings.attachment(clients[t.memberId]?.channel, t.memberId);
	const api = {
		noRoute: (t) => meetings.unavailable(clients[t.memberId]?.channel, t),
		clientScores: (t) => groupScores(meetings.rooms.get(clients[t.memberId]?.channel)),
		mediaMeta: (t) => seat(t)?.meta,
		persistMedia(t) {
			meetings.observe?.(meetings.rooms.get(clients[t.memberId]?.channel));
		},
		savePermit() {},
		activePermit(t) {
			const a = seat(t),
				lease = a?.member.lease;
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
		isRoomSession(t, sid) {
			const room = meetings.rooms.get(clients[t.memberId]?.channel);
			if (!room) return false;
			return [...room.members].some(
				([id, m]) =>
					id !== t.memberId && m.lease?.until > Date.now() && m.lease.sessions.includes(sid)
			);
		},
	};
	const poll = setInterval(async () => {
		for (const r of meetings.rooms.values()) meetings.observe?.(r);
		const active = [...meetings.rooms].filter(
			([, r]) => r.meta.mediaRoute || r.meta.unavailableMode
		);
		if (!active.length) return;
		const list = await Promise.all(providers(env).nodes.map((n) => inspectNode(n)));
		for (const [channel, r] of active) {
			const report = list.find((n) => n.id === r.meta.mediaRoute);
			if (!r.meta.mediaRoute) {
				if (
					!r.meta.meetingId &&
					r.meta.unavailableMode &&
					list.some((n) => eligible(n, r.meta.unavailableMode.endsWith('sfu') ? 'sfu' : 'turn'))
				)
					meetings.setDirectOnly(channel, false);
				continue;
			}
			if (report && eligible(report, r.meta.mode.endsWith('sfu') ? 'sfu' : 'turn', true)) {
				r.failures = 0;
				const group = groupScores(r);
				if (reconsider(r, group)) {
					const next = groupUpgrade(list, r, group);
					if (next) meetings.migrate(channel, r.meta.meetingId, r.meta.mediaRoute, next, 'quality');
				}
			} else if (
				!report ||
				report.state === 'off' ||
				report.exhausted ||
				(r.failures = (r.failures || 0) + 1) >= 2
			) {
				const { mediaRoute, mode, meetingId } = r.meta;
				const next = bestRoute(
					list,
					mode.endsWith('sfu') ? 'sfu' : 'turn',
					0,
					mediaRoute,
					groupScores(r)
				);
				meetings.migrate(
					channel,
					meetingId,
					mediaRoute,
					next,
					report?.state === 'off' ? 'off' : report?.exhausted ? 'limit' : 'unreachable'
				);
			}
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
	return { meetings, handle, origin };
}
