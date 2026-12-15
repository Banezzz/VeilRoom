// Private, per-call correlation tokens never enter a response or durable storage.
import { randomBytes } from 'node:crypto';
const day = 86400000;
const route = /^(direct|cloud|n[1-9][0-9]{0,3})$/;
const reasons = [
	'unreachable',
	'limit',
	'off',
	'budget',
	'fallback',
	'quality',
	'cascade',
	'consolidate',
	'bridge',
	'maintenance',
	'ended',
];
const id = 'https://meter.internal/routes';
export function activity(storage) {
	const live = new Map();
	let totals = { days: {}, events: [] };
	let serial = Promise.resolve();
	async function update(msg) {
		const now = Date.now(),
			d = Math.floor(now / day);
		for (const [key, r] of live) if (r.at < now - 90000) live.delete(key);
		const get = () => (totals.days[d] ??= { direct: 0, seconds: 0, missed: 0 });
		if (msg) {
			const { key, kind, path, people, reason, from, to } = msg;
			if (
				!/^[0-9a-f]{32}$/.test(key) ||
				!route.test(path) ||
				!['direct', 'sfu', 'turn'].includes(kind) ||
				!Number.isInteger(people) ||
				people < 0 ||
				people > 16
			)
				throw Error('Invalid route snapshot');
			if (!totals.loaded) {
				const saved = await storage?.get('mediaDailyV1');
				if (saved) totals = saved;
				totals.loaded = true;
			}
			const row = get();
			let dirty = false;
			if (msg.started && kind === 'direct') {
				row.direct++;
				dirty = true;
			}
			if (msg.seconds > 0 && kind === 'direct') {
				row.seconds += Math.min(86400, Math.floor(msg.seconds));
				dirty = true;
			}
			if (reason && reasons.includes(reason) && route.test(from) && route.test(to)) {
				const hour = Math.floor(now / 3600000);
				let event = totals.events.find(
					(e) =>
						e.hour === hour &&
						e.reason === reason &&
						e.from === from &&
						e.to === to &&
						e.kind === kind
				);
				if (!event) {
					event = { hour, reason, from, to, kind, count: 0 };
					totals.events.unshift(event);
				}
				event.count++;
				if (reason === 'ended') row.missed++;
				dirty = true;
			}
			const distribution = Object.entries(msg.distribution || {}).filter(
				([p, c]) => route.test(p) && Number.isInteger(c) && c > 0 && c <= 16
			);
			if (people) live.set(key, { path, kind, people, at: now, distribution });
			else live.delete(key);
			if (dirty) {
				for (const k of Object.keys(totals.days)) if (Number(k) < d - 30) delete totals.days[k];
				totals.events = totals.events.filter((e) => e.hour >= (d - 30) * 24).slice(0, 100);
				await storage?.put('mediaDailyV1', { days: totals.days, events: totals.events });
			}
			return;
		}
		if (!totals.loaded) {
			const saved = await storage?.get('mediaDailyV1');
			if (saved) totals = saved;
			totals.loaded = true;
		}
		const routes = [],
			nodes = {};
		let cascaded = 0;
		for (const { path, kind, people, distribution } of live.values()) {
			if (distribution.length > 1) cascaded++;
			for (const [name, n] of distribution) {
				const row = (nodes[name] ??= { rooms: 0, people: 0 });
				row.rooms++;
				row.people += n;
			}

			let row = routes.find((r) => r.path === path && r.kind === kind);
			if (!row) {
				row = { path, kind, people: 0, rooms: 0 };
				routes.push(row);
			}
			row.rooms++;
			row.people += people;
		}
		return { routes, nodes, cascaded, days: totals.days, events: totals.events };
	}
	return (msg) => {
		const task = serial.then(() => update(msg));
		serial = task.catch(() => {});
		return task;
	};
}
function remote(env) {
	return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName('nodecrypt-live-traffic'));
}
export function observeRoutes(env, directory, wait) {
	if (!env.CALL_USAGE_CODE || (!env.localRoutes && !env.CHAT_ROOM?.idFromName)) return;
	directory.observe = (room, change) => {
		const m = room.meta;
		const active = !!m.meetingId;
		if (!active && !m.monitor) return;
		const started = active && !m.monitor;
		const now = Date.now();
		if (started)
			m.monitor = {
				key: randomBytes(16).toString('hex'),
				since: now,
				kind: m.mode.endsWith('direct') ? 'direct' : m.mode.endsWith('sfu') ? 'sfu' : 'turn',
			};
		const monitor = m.monitor;
		const path = m.mediaRoute || monitor.path || (monitor.kind === 'direct' ? 'direct' : null);
		if (!active) delete m.monitor;
		if (!path) return;
		const people = active ? [...room.members.values()].filter((p) => p.lease).length : 0;
		if (
			!change &&
			people &&
			monitor.people === people &&
			monitor.path === path &&
			now - monitor.at < 24000
		)
			return;
		const distribution = {};
		if (active)
			for (const member of room.members.values()) {
				if (!member.lease) continue;
				const n = member.lease.route || path;
				distribution[n] = (distribution[n] || 0) + 1;
			}
		const msg = {
			key: monitor.key,
			path,
			kind: monitor.kind,
			people,
			started,
			distribution,
			...change,
		};
		if (!active) msg.seconds = (now - monitor.since) / 1000;
		if (!monitor.path && path === 'cloud' && env.MEDIA_PROVIDER === 'hybrid')
			Object.assign(msg, { reason: 'fallback', from: 'cloud', to: 'cloud' });
		Object.assign(monitor, { path, people, at: now });
		const post = env.localRoutes
			? env.localRoutes(msg)
			: remote(env).fetch(id, { method: 'POST', body: JSON.stringify(msg) });
		wait(post.catch(() => {}));
	};
}
export async function routeSnapshot(env) {
	try {
		if (env.localRoutes) return await env.localRoutes();
		if (!env.CHAT_ROOM?.idFromName) return null;
		const res = await remote(env).fetch(id);
		return res.ok ? await res.json() : null;
	} catch {
		return null;
	}
}
