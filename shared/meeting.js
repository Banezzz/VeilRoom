// The Worker and standalone relay share one synchronous control plane. All actor
// IDs come from authenticated relay sockets, never from the command's payload.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const RECOVERY_MS = 20_000;
export const LEASE_MS = 55 * 60_000;
const DEFAULT_POLICY = Object.freeze({
	connection: 'auto',
	voiceOnly: false,
	chatOnly: false,
	muted: false,
	allowShare: true,
	approval: false,
	multiShare: false,
	expiry: 'off',
});

const nonce = () => randomBytes(16).toString('hex');
const digest = (s) => createHash('sha256').update(s).digest('hex');
const accepted = (member) => member?.status === 'admitted';
const active = (member) => Boolean(member?.lease);

function parsePolicy(p) {
	if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
	const { connection, voiceOnly, chatOnly, muted, allowShare, approval, multiShare, expiry } = {
		...DEFAULT_POLICY,
		...p,
	};
	if (
		!['auto', 'direct', 'relay', 'sfu'].includes(connection) ||
		!['off', 'read10', 'read60', 'sent300', 'sent1800', 'leave'].includes(expiry) ||
		![voiceOnly, chatOnly, muted, allowShare, approval, multiShare].every(
			(v) => typeof v === 'boolean'
		)
	)
		return null;
	return { connection, voiceOnly, chatOnly, muted, allowShare, approval, multiShare, expiry };
}

function freshRoom(policy) {
	return {
		owner: null,
		reclaim: null,
		deadline: 0,
		policy,
		meetingId: null,
		revision: 0,
		mode: null,
		locked: false,
		presenters: [],
		authorized: false,
	};
}

function byOrder(room) {
	return [...room.members.entries()].sort((a, b) => a[1].order - b[1].order);
}

function snapshot(room) {
	const { owner, policy, meetingId, revision, mode, locked, presenters, authorized } = room.meta;
	const readyPaths = pendingPlans(room.meta)
		.filter((p) => p.ready && currentPlan(room, p))
		.map((p) => p.id);
	const state = {
		owner,
		policy,
		meetingId,
		revision,
		mode,
		locked,
		presenter: presenters[0] || null,
		presenters: [...presenters],
		directOnly: !!room.meta.directOnly,
		preparing: room.meta.preparing?.id,
		alternate: room.meta.alternate?.id,
		standbyReady: !!readyPaths.length,
		readyPaths,
		inviteUntil: room.meta.invite?.e || 0,
		authorized,
		admitted: [],
		participants: [],
		waiting: [],
		blocked: [],
	};
	for (const [id, m] of byOrder(room)) {
		if (accepted(m)) state.admitted.push(id);
		if (active(m)) state.participants.push(id);
		if (m.status === 'waiting') state.waiting.push(id);
		if (m.status === 'blocked' || m.status === 'denied') state.blocked.push(id);
	}
	return state;
}

function release(room, member) {
	if (member.lease && room.meta.mediaRoute && room.meta.mediaRoute !== 'cloud')
		room.release?.(room.meta, member.lease);
	member.lease = null;
}

// Retain the original single-plan representation for hibernating rooms.
// Both slots are independently revocable and addressed only by generation.
export function pendingPlans(meta) {
	return [meta.preparing, meta.alternate].filter(Boolean);
}

function pendingSeat(room, member, plan) {
	return plan === room.meta.preparing ? member?.next : member?.alternate;
}

// A pending grant is tied to the expiry of the original active seat.
// A renewal can finish before the client's standby cancellation reaches us.
export function currentPlan(room, plan, now = Date.now()) {
	if (plan.until <= now) return false;
	for (const member of room.members.values()) {
		if (!member.lease) continue;
		const slot = pendingSeat(room, member, plan);
		if (!slot || slot.until !== member.lease.until || slot.until <= now) return false;
	}
	return true;
}

export function mediaSeat(room, ticket) {
	const m = room?.meta,
		member = room?.members?.get(ticket.memberId);
	if (!member?.lease || m.mode !== ticket.mode) return;
	if (m.meetingId === ticket.meetingId) return { meta: m, lease: member.lease };
	const p = pendingPlans(m).find((x) => x.id === ticket.meetingId);
	if (!p || p.until <= Date.now()) return;
	const lease = pendingSeat(room, member, p);
	if (lease && lease.until === member.lease.until)
		return {
			meta: { ...m, preparing: p, meetingId: p.id, mediaRoute: p.to },
			lease,
			preparing: true,
		};
}
function discardPlan(room, plan) {
	const { meta } = room;
	for (const member of room.members.values()) {
		const lease = pendingSeat(room, member, plan);
		if (!lease) continue;
		room.release?.({ ...meta, meetingId: plan.id, mediaRoute: plan.to }, lease);
		if (plan === meta.preparing) {
			delete member.next;
			if (member.alternate) member.next = member.alternate;
		}
		delete member.alternate;
	}
	if (plan === meta.preparing) {
		delete meta.preparing;
		if (meta.alternate) meta.preparing = meta.alternate;
	}
	delete meta.alternate;
}
function abortPlan(room) {
	for (const p of pendingPlans(room.meta)) discardPlan(room, p);
}
function stop(room) {
	abortPlan(room);
	for (const member of room.members.values()) release(room, member);
	room.failures = 0;
	room.meta.meetingId = null;
	room.meta.mode = null;
	delete room.meta.mediaRoute;
	delete room.meta.moves;
	delete room.meta.cascadeBlocked;
	delete room.meta.checkedSamples;
	delete room.meta.lastMove;
	delete room.meta.rosterChanged;
	room.meta.presenters = [];
	room.meta.locked = false;
	for (const m of room.members.values()) {
		if (m.status === 'blocked') m.status = 'pending';
	}
}

function leave(room, id) {
	const member = room.members.get(id);
	if (!active(member)) return;
	abortPlan(room);
	release(room, member);
	room.meta.rosterChanged = Date.now();
	delete room.meta.checkedSamples;
	room.meta.presenters = room.meta.presenters.filter((who) => who !== id);
	if (![...room.members.values()].some(active)) stop(room);
}

function assign(room, owner) {
	const resume = randomBytes(32).toString('hex');
	room.meta.owner = owner;
	room.meta.reclaim = digest(resume);
	room.meta.deadline = 0;
	room.members.get(owner).status = 'admitted';
	return resume;
}

// An unknown browser must never inherit usage authorization. If no admitted
// successor exists, start a fresh, unauthorized room after the grace period.
function succeed(room) {
	const ordered = byOrder(room);
	const next = ordered.find(([, m]) => accepted(m));
	if (next) return assign(room, next[0]);
	const revision = room.meta.revision;
	room.meta = { ...freshRoom(DEFAULT_POLICY), revision };
	for (const [, m] of ordered) m.status = 'pending';
	return assign(room, ordered[0][0]);
}

function maintain(room, now) {
	const expired = [];
	for (const [id, m] of room.members) {
		if (m.lease?.until && m.lease.until <= now) {
			leave(room, id);
			expired.push(id);
		}
	}
	let resume;
	if (!room.meta.owner && room.meta.deadline <= now && room.members.size) resume = succeed(room);
	return { changed: !!resume || expired.length > 0, resume, expired };
}

function reconnects(meta, value, now) {
	if (
		!meta.reclaim ||
		(!meta.owner && meta.deadline <= now) ||
		typeof value !== 'string' ||
		!/^[a-f0-9]{64}$/.test(value)
	)
		return false;
	return timingSafeEqual(
		new TextEncoder().encode(meta.reclaim),
		new TextEncoder().encode(digest(value))
	);
}

function start(room, mode, backend) {
	const { policy, authorized } = room.meta;
	const choices = ['direct', 'relay', 'sfu'];
	const connection = choices.find((c) => mode === (policy.voiceOnly ? 'voice-' : '') + c);
	const transport = room.meta.directOnly ? 'direct' : policy.connection;
	if (!connection || (transport !== 'auto' && connection !== transport)) return 'policy';
	if (connection !== 'direct') {
		if (!backend.available(connection)) return 'unavailable';
		if (!authorized && !backend.publicHosts) return 'access_code';
	}
	room.meta.mode = mode;
	delete room.meta.mediaRoute;
	delete room.meta.moves;
	delete room.meta.cascadeBlocked;
	delete room.meta.checkedSamples;
	delete room.meta.lastMove;
	delete room.meta.rosterChanged;
	room.meta.meetingId = nonce();
}

function admitParticipant(room, id, msg, backend) {
	const { meta, members } = room;
	const member = members.get(id);
	if (meta.policy.chatOnly) return { error: 'policy' };
	if (!accepted(member)) return { error: 'approval' };
	if (!meta.meetingId) {
		if (meta.locked && meta.owner !== id) return { error: 'locked' };
		if (msg.meetingId) return { error: 'stale' };
		const error = start(room, msg.mode, backend);
		if (error) return { error };
	} else {
		if (msg.meetingId !== meta.meetingId || (msg.mode && msg.mode !== meta.mode))
			return { error: 'stale' };
		if (meta.locked && meta.owner !== id && !active(member)) return { error: 'locked' };
	}
	const managed = !meta.mode.endsWith('direct');
	const limit = meta.mode.endsWith('sfu') ? 16 : meta.policy.voiceOnly ? 12 : 4;
	const changed = !active(member);
	if (changed) {
		if ([...members.values()].filter(active).length >= limit) return { error: 'full' };
		meta.rosterChanged = Date.now();
		abortPlan(room);
		delete meta.checkedSamples;
		member.lease = {
			epoch: nonce(),
			until: managed ? Date.now() + LEASE_MS : 0,
			warm: msg.warm === true,
			standby: msg.standby === true,
			dual: msg.standby === true && msg.spareLimit === 2,
			keepSpare: msg.keepSpare === true,
			sessions: [],
			turns: 0,
		};
	}
	const token = managed ? backend.issue(id, meta, member.lease) : undefined;
	return { changed, token, remaining: managed ? member.lease.until - Date.now() : undefined };
}

function transition(room, id, msg, backend) {
	const { meta, members } = room;
	const member = members.get(id);
	const target = typeof msg.target === 'string' && members.get(msg.target);
	const owner = meta.owner === id;
	const changed = { changed: true };
	if (msg.op === 'sync') return {};
	if (msg.op === 'request') {
		if (meta.policy.chatOnly || member.status === 'blocked') return { error: 'forbidden' };
		if (accepted(member) || member.status === 'waiting') return {};
		if (meta.locked) return { error: 'locked' };
		member.status = 'waiting';
		return changed;
	}
	if (msg.op === 'join') return admitParticipant(room, id, msg, backend);
	if (msg.meetingId && msg.meetingId !== meta.meetingId) return { error: 'stale' };
	if (msg.op === 'leave') {
		if (!active(member)) return {};
		leave(room, id);
		return changed;
	}
	if (msg.op === 'share') {
		if (!active(member) || meta.policy.voiceOnly || (!owner && !meta.policy.allowShare))
			return { error: 'forbidden' };
		if (meta.presenters.includes(id)) return {};
		if (meta.presenters.length >= (meta.policy.multiShare ? 2 : 1)) return { error: 'presenter' };
		meta.presenters.push(id);
		return changed;
	}
	if (msg.op === 'unshare') {
		const who = owner && msg.target ? msg.target : id;
		if (!meta.presenters.includes(who)) return { error: 'forbidden' };
		meta.presenters = meta.presenters.filter((p) => p !== who);
		return changed;
	}
	if (!owner) return { error: 'owner' };

	switch (msg.op) {
		case 'invite': {
			if (![600, 3600].includes(msg.ttl) || typeof msg.once !== 'boolean')
				return { error: 'policy' };
			// The relay has only one half of the invitation secret, never the
			// URL fragment or plaintext room credentials. Bound attachment size.
			meta.invite = {
				i: nonce(),
				k: randomBytes(32).toString('hex'),
				e: Date.now() + msg.ttl * 1000,
				o: msg.once,
			};
			return { changed: true, grant: { ...meta.invite } };
		}
		case 'revoke':
			delete meta.invite;
			return changed;
		case 'configure': {
			if (meta.meetingId) return { error: 'active' };
			const policy = parsePolicy(msg.policy);
			if (!policy) return { error: 'policy' };
			if (policy.approval && !meta.policy.approval) {
				for (const [other, guest] of members) {
					if (other !== id && accepted(guest)) guest.status = 'pending';
				}
			}
			meta.policy = policy;
			return changed;
		}
		case 'authorize':
			if (!backend.authorize(msg.accessCode)) return { error: 'access_code' };
			meta.authorized = true;
			return changed;
		case 'admit':
			if (!target || target.status === 'blocked') return { error: 'forbidden' };
			if (accepted(target)) return {};
			if (meta.locked) return { error: 'locked' };
			if (meta.policy.approval && target.status !== 'waiting') return { error: 'approval' };
			target.status = 'admitted';
			return changed;
		case 'deny':
			if (!target || target.status !== 'waiting') return { error: 'forbidden' };
			target.status = 'denied';
			return { changed: true, event: 'deny', recipient: msg.target };
		case 'lock':
			if (typeof msg.locked !== 'boolean') return { error: 'policy' };
			meta.locked = msg.locked;
			return changed;
		case 'transfer':
			if (!accepted(target) || msg.target === id) return { error: 'forbidden' };
			return { changed: true, resume: assign(room, msg.target) };
		case 'kick':
			if (!meta.meetingId || !target || msg.target === id) return { error: 'forbidden' };
			target.status = 'blocked';
			leave(room, msg.target);
			return { changed: true, event: 'kick', recipient: msg.target };
		case 'mute':
			if (!active(target) || msg.target === id) return { error: 'forbidden' };
			return { event: 'mute', recipient: msg.target };
		case 'end':
			stop(room);
			return { changed: true, event: 'end' };
		default:
			return { error: 'unknown' };
	}
}

export class MeetingDirectory {
	constructor({
		send,
		publicHosts = false,
		metered = false,
		authorize = () => false,
		available = () => false,
		issue = () => undefined,
		release,
	}) {
		this.rooms = new Map();
		this.send = send;
		this.backend = { publicHosts, metered, authorize, available, issue };
		this.release = release;
	}

	// Store bounded public metadata and this socket's own seat only. No room
	// password, media/traffic key, deployment code or bearer credential is serialized.
	attachment(channel, id) {
		const room = this.rooms.get(channel);
		const member = room?.members.get(id);
		return member ? { meta: room.meta, member } : undefined;
	}

	restore(channel, id, attachment) {
		if (!attachment?.meta || !attachment.member) return;
		const { meta, member } = attachment;
		if (!meta.presenters) {
			meta.presenters = meta.presenter ? [meta.presenter] : [];
			delete meta.presenter;
		}
		meta.policy = { ...DEFAULT_POLICY, ...meta.policy };
		const room = this.rooms.get(channel) || { meta, members: new Map() };
		if (room.meta.revision < meta.revision) room.meta = meta;
		room.members.set(id, member);
		room.release = this.release;
		this.rooms.set(channel, room);
	}

	connect(channel, id, msg) {
		if (msg.meet !== 1 && !msg.policy && !msg.resume) return;
		const room = this.rooms.get(channel) || {
			meta: freshRoom(
				msg.policy === undefined || msg.policy === null
					? DEFAULT_POLICY
					: parsePolicy(msg.policy) || { ...DEFAULT_POLICY, chatOnly: true }
			),
			members: new Map(),
		};
		const first = !room.members.size;
		room.release = this.release;
		this.rooms.set(channel, room);
		const effect = first ? {} : maintain(room, Date.now());
		room.members.set(id, { order: room.meta.revision + 1, status: 'pending', lease: null });
		if (first || reconnects(room.meta, msg.resume, Date.now())) {
			// A reconnect can beat the previous socket's close notification. Revoke
			// that seat and rotate its one-time proof before publishing ownership.
			if (room.meta.owner) {
				leave(room, room.meta.owner);
				room.members.get(room.meta.owner).status = 'pending';
			}
			effect.resume = assign(room, id);
		}
		this.notify(room, { ...effect, changed: true });
	}

	disconnect(channel, id, depart = false) {
		const room = this.rooms.get(channel);
		if (!room?.members.has(id)) return;
		leave(room, id);
		room.members.delete(id);
		if (!room.members.size) {
			this.observe?.(room);
			this.rooms.delete(channel);
			return;
		}
		if (room.meta.owner === id) {
			room.meta.owner = null;
			room.meta.deadline = depart ? 0 : Date.now() + RECOVERY_MS;
		}
		this.notify(room, { ...maintain(room, Date.now()), changed: true });
	}

	// Only the server's metering path may change the room transport guard.
	// A direct meeting is never restarted or switched behind a user's back.
	planActive(room) {
		const expired = pendingPlans(room.meta).filter((p) => !currentPlan(room, p));
		if (expired.length) {
			for (const p of expired) discardPlan(room, p);
			room.meta.lastMove = Date.now();
			this.notify(room, { changed: true, event: 'abandon' });
		}
		return pendingPlans(room.meta).some((p) => p.reason !== 'standby');
	}
	settle(channel, id, msg) {
		const room = this.rooms.get(channel);
		const p = pendingPlans(room.meta).find((x) => x.id === msg.next);
		const lease = p && pendingSeat(room, room.members.get(id), p);
		if (!lease || msg.meetingId !== room.meta.meetingId) return { error: 'stale' };
		if (!msg.ready || p.until <= Date.now()) {
			discardPlan(room, p);
			room.meta.lastMove = Date.now();
			return { changed: true, event: 'abandon' };
		}
		lease.ready = true;
		const seats = Array.from(room.members.values()).filter(active);
		if (!seats.every((m) => pendingSeat(room, m, p)?.ready)) return { changed: true };
		if (
			!seats.every(
				(m) => m.lease.until > Date.now() && pendingSeat(room, m, p).until === m.lease.until
			)
		) {
			abortPlan(room);
			return { changed: true, event: 'abandon' };
		}
		if (p.reason === 'standby') {
			p.ready = true;
			p.until = Math.min(...seats.map((m) => m.lease.until)) - 60000;
			return { changed: true };
		}
		return this.promote(room, p);
	}
	promote(room, p, reserve) {
		for (const m of room.members.values()) {
			if (!active(m)) continue;
			const { scores, paths, sampledAt, probeAt, probed } = m.lease;
			const target = room.meta.preparing.id === p.id ? m.next : m.alternate;
			const retained = reserve && pendingSeat(room, m, reserve);
			release(room, m);
			Object.assign(target, { scores, paths, sampledAt, probeAt, probed });
			m.lease = target;
			delete m.next;
			delete m.alternate;
			if (retained) m.next = retained;
			delete m.lease.ready;
		}
		const meta = room.meta;
		delete meta.preparing;
		delete meta.alternate;
		if (reserve) meta.preparing = { ...reserve, from: p.to };
		meta.meetingId = p.id;
		// A quality or consolidation move consumes the roster measurement that also drives
		// standby placement. Provide a single placement pass on the new route.
		if (p.reason === 'quality' || p.reason === 'consolidate') meta.reserveAfterMove = p.id;
		meta.mediaRoute = p.to;
		if (p.reason === 'bridge') meta.cascadeBlocked = true;
		meta.moves = (meta.moves || 0) + 1;
		meta.lastMove = Date.now();
		room.failures = 0;
		this.observe?.(room, { from: p.from, to: p.to, reason: p.reason });
		return { changed: true, event: 'promote' };
	}
	migrate(channel, expected, from, to, reason, plan, alternate, assisted) {
		const r = this.rooms.get(channel),
			m = r?.meta;
		if (
			!m ||
			!expected ||
			m.meetingId !== expected ||
			m.mediaRoute !== from ||
			m.mode.endsWith('direct') ||
			(to === from && !plan)
		)
			return false;
		if (!to || (m.moves || 0) >= 5) {
			this.observe?.(r, { from, to: from, reason: 'ended' });
			this.retireRoute(channel, expected);
			return false;
		}
		const seats = Array.from(r.members.values()).filter(active);
		if (m.preparing) {
			if (m.preparing.reason !== 'standby' || reason === 'standby') return false;
			const p = pendingPlans(m).find((x) => x.to === to);
			if (
				p?.ready &&
				p.until > Date.now() &&
				!plan?.size &&
				seats.every((x) => {
					const next = pendingSeat(r, x, p);
					return next?.ready && x.lease.until === next.until;
				})
			) {
				// The unused transport already has an independent scope and independent
				// keys. Only retain it when the same roster acknowledged both grants.
				const other = pendingPlans(m).find((x) => x !== p);
				const keep =
					other?.ready &&
					other.until > Date.now() &&
					seats.every((x) => {
						const next = pendingSeat(r, x, other);
						return x.lease.keepSpare && next?.ready && next.until === x.lease.until;
					});
				if (other && !keep) discardPlan(r, other);
				this.notify(r, this.promote(r, { ...p, reason }, keep ? other : undefined));
				return true;
			}
			abortPlan(r);
		}
		const canPrepare =
			m.mode.endsWith('sfu') &&
			to !== 'cloud' &&
			from !== 'cloud' &&
			seats.length > 1 &&
			seats.every((x) => x.lease.warm && x.lease.until > Date.now() + 120000);
		// A denied reservation must never fall through to a cold migration.
		if (reason === 'standby' && (!canPrepare || !seats.every((x) => x.lease.standby))) return false;
		if (
			canPrepare &&
			['cascade', 'quality', 'consolidate', 'maintenance', 'standby'].includes(reason)
		) {
			const pending = { id: nonce(), from, to, reason, until: Date.now() + 28000 };
			m.preparing = pending;
			if (
				reason === 'standby' &&
				alternate &&
				alternate !== from &&
				alternate !== to &&
				alternate !== 'cloud' &&
				seats.every((x) => x.lease.dual)
			)
				m.alternate = { ...pending, id: nonce(), to: alternate };
			for (const [id, member] of r.members) {
				if (!active(member)) continue;
				const reserve = (route) => ({
					until: member.lease.until,
					warm: member.lease.warm,
					standby: member.lease.standby,
					dual: member.lease.dual,
					keepSpare: member.lease.keepSpare,
					epoch: nonce(),
					route,
					...(reason === 'standby' && assisted?.has(route)
						? { receiveRelay: true, publishRelay: assisted.get(route) === 'both' }
						: {}),
					sessions: [],
					turns: 0,
					recoveryUntil: pending.until,
				});
				member.next = reserve(plan?.get(id) || to);
				if (m.alternate) member.alternate = reserve(m.alternate.to);
			}
			this.notify(r, { changed: true, event: 'prepare' });
			return true;
		}
		for (const [id, member] of r.members) {
			if (!active(member)) continue;
			const { until, scores, sampledAt, probed, paths, warm, standby, dual, keepSpare, probeAt } =
				member.lease;
			release(r, member);
			member.lease = {
				epoch: nonce(),
				until,
				sessions: [],
				turns: 0,
				scores,
				sampledAt,
				probed,
				recoveryUntil: Date.now() + 30000,
				probeAt,
				paths,
				warm,
				standby,
				dual,
				keepSpare,
				route: plan?.get(id) || to,
			};
		}
		m.meetingId = nonce();
		m.mediaRoute = to;
		if (reason === 'bridge') m.cascadeBlocked = true;
		m.moves = (m.moves || 0) + 1;
		m.lastMove = Date.now();
		r.failures = 0;
		this.observe?.(r, { from, to, reason });
		this.notify(r, { changed: true, event: 'reroute' });
		return true;
	}
	retireRoute(channel, meetingId) {
		const room = this.rooms.get(channel);
		if (
			!room ||
			!meetingId ||
			room.meta.meetingId !== meetingId ||
			room.meta.mode.endsWith('direct')
		)
			return;
		stop(room);
		this.notify(room, { changed: true, event: 'route-ended' });
	}

	unavailable(channel, ticket) {
		const room = this.rooms.get(channel);
		if (!room || room.meta.meetingId !== ticket.meetingId || room.meta.mediaRoute) return;
		room.meta.unavailableMode = ticket.mode;
		this.setDirectOnly(channel, true);
	}

	setDirectOnly(channel, limited) {
		const room = this.rooms.get(channel);
		if (!room || Boolean(room.meta.directOnly) === limited) return;
		room.meta.directOnly = limited;
		if (!limited) delete room.meta.unavailableMode;
		const ended = limited && room.meta.mode && !room.meta.mode.endsWith('direct');
		if (ended) stop(room);
		this.notify(room, {
			changed: true,
			event: ended ? (room.meta.unavailableMode ? 'route-ended' : 'budget') : undefined,
		});
	}

	redeem(id, msg) {
		const room = typeof msg.channel === 'string' && this.rooms.get(msg.channel);
		const grant = room?.meta.invite;
		const valid = grant && grant.e > Date.now() && grant.i === msg.code;
		if (valid && grant.o) {
			delete room.meta.invite;
			this.notify(room, { changed: true });
		}
		this.send(id, { a: 'redeem', share: valid ? grant.k : null });
	}

	command(channel, id, msg) {
		const room = this.rooms.get(channel);
		const requestId = msg.requestId;
		if (typeof requestId !== 'string' || !requestId || requestId.length > 128) return;
		if (!room?.members.has(id)) {
			this.send(id, { a: 'meeting', requestId, ok: false, error: 'forbidden' });
			return;
		}
		if (msg.op === 'depart') {
			this.disconnect(channel, id, true);
			this.send(id, { a: 'meeting', requestId, ok: true });
			return;
		}
		const effect = maintain(room, Date.now());
		const result =
			msg.op === 'prepared'
				? this.settle(channel, id, msg)
				: transition(room, id, msg, this.backend);
		this.notify(room, {
			...effect,
			...result,
			changed: effect.changed || result.changed,
			requester: id,
			requestId,
		});
	}

	notify(
		room,
		{
			changed,
			resume,
			expired = [],
			requester,
			requestId,
			error,
			token,
			remaining,
			event,
			recipient,
			grant,
		}
	) {
		if (changed) {
			room.meta.revision++;
			this.observe?.(room);
		}
		const state = snapshot(room);
		// Public host access is deployment policy. Never persist this grant in a room.
		if (this.backend.publicHosts) state.authorized = true;
		if (this.backend.metered) state.metered = true;
		for (const id of room.members.keys()) {
			const direct = id === requester;
			const notice = expired.includes(id)
				? 'expired'
				: event && (!recipient || recipient === id)
					? event
					: null;
			if (!changed && !direct && !notice) continue;
			const frame = { a: 'meeting', state };
			if (id === state.owner && resume) frame.resume = resume;
			if (direct) Object.assign(frame, { requestId, ok: !error, error, token, remaining, grant });
			if (notice) frame.event = { type: notice };
			if (notice === 'reroute' && room.members.get(id).lease) {
				const lease = room.members.get(id).lease;
				frame.event.token = this.backend.issue(id, room.meta, lease);
				frame.event.remaining = lease.until - Date.now();
				if (room.meta.mediaRoute !== 'cloud' && room.meta.mode.endsWith('sfu'))
					frame.event.parallel = true;
			}
			if (notice === 'prepare' && room.members.get(id).next) {
				const m = room.meta;
				const next = room.members.get(id).next;
				frame.event.token = this.backend.issue(id, { ...m, meetingId: m.preparing.id }, next);
				frame.event.remaining = next.until - Date.now();
				if (m.preparing.reason === 'standby') frame.event.standby = true;
				const alternate = room.members.get(id).alternate;
				if (m.alternate && alternate)
					frame.event.alternateToken = this.backend.issue(
						id,
						{ ...m, meetingId: m.alternate.id },
						alternate
					);
			}
			this.send(id, frame);
		}
	}
}
