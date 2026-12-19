// Versioned server-side directory. Never expose shard contents to a participant.
import { createHmac } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { MAX_GLOBAL_NODES, MAX_MEDIA_NODES, REGION } from '../shared/media-pool.js';

const PART_SIZE = 4900;
const MAX_PARTS = 40;
const format = 'veilroom-regions-v1';
const cached = new WeakMap();
const partName = (i) => 'MEDIA_POOL_' + String(i + 1).padStart(2, '0');
const sign = (ticket, payload) =>
	createHmac('sha256', ticket)
		.update(format + '\n' + payload)
		.digest('hex');
const number = (id) => Number(id.slice(1));

export function validRegions(regions, fallback, areas) {
	return (
		regions.has(fallback) &&
		areas &&
		typeof areas === 'object' &&
		!Array.isArray(areas) &&
		Object.entries(areas).every(
			([key, value]) =>
				/^(?:colo:[A-Z]{3}|country:[A-Z]{2}|continent:[A-Z]{2})$/.test(key) && regions.has(value)
		)
	);
}

export function directoryBindings(nodes, key, options = {}) {
	const regions = [...new Set(nodes.map((n) => n.region || 'global'))];
	const fallback = options.defaultRegion || regions[0];
	const areas = options.areas || {};
	if (
		!validRegions(new Set(regions), fallback, areas) ||
		nodes.length > MAX_GLOBAL_NODES ||
		!nodes.length
	)
		throw Error('Invalid directory');
	// Strip repeated JSON keys. IDs and link costs stay numeric on the wire.
	const indices = new Map(regions.map((r, i) => [r, i]));
	const rows = nodes.map((n) => [
		number(n.id),
		n.control.slice(8),
		n.ingress,
		Buffer.from(n.key, 'hex').toString('base64url'),
		indices.get(n.region || 'global'),
		Number(n.turn) + 2 * Number(n.sfu) + 4 * Number(!!n.probe),
		...Object.entries(n.links || {}).flatMap(([id, cost]) => [number(id), cost]),
	]);
	const seeds = (options.seeds || []).map((r) => [
		indices.get(r.region),
		...r.candidates.map(number),
	]);
	const raw = JSON.stringify([regions, fallback, areas, rows, seeds]);
	if (!/^[\x20-\x7e]+$/.test(raw)) throw Error('Invalid directory encoding');
	const chunks = raw.match(new RegExp('.{1,' + PART_SIZE + '}', 'g'));
	if (!options.file && chunks.length > MAX_PARTS)
		throw Error('Directory exceeds private Worker shard budget');
	const header = { format, parts: chunks.length, signature: sign(key, raw) };
	if (options.file) return { MEDIA_NODES: JSON.stringify({ ...header, inline: chunks }) };
	return {
		MEDIA_NODES: JSON.stringify(header),
		...Object.fromEntries(chunks.map((s, i) => [partName(i), 'v1:' + s])),
	};
}

export function readDirectory(env) {
	const old = cached.get(env);
	if (old && old.inline === env.MEDIA_NODES && old.inline && old.ticket === env.MEDIA_TICKET_KEY)
		return old.directory;
	const head = JSON.parse(env.MEDIA_NODES);
	if (Array.isArray(head)) {
		if (head.length > MAX_MEDIA_NODES) throw Error('Expected a signed directory');
		return { nodes: head };
	}
	if (
		head.format !== format ||
		!Number.isInteger(head.parts) ||
		head.parts < 1 ||
		head.parts > (head.inline ? 120 : MAX_PARTS)
	)
		throw Error('Invalid directory descriptor');
	const chunks =
		head.inline ||
		Array.from({ length: head.parts }, (_, i) => {
			const part = env[partName(i)];
			if (typeof part !== 'string' || !part.startsWith('v1:')) throw Error('Missing shard');
			return part.slice(3);
		});
	if (
		!Array.isArray(chunks) ||
		chunks.length !== head.parts ||
		!chunks.every((s) => typeof s === 'string' && s.length > 0 && s.length <= PART_SIZE)
	)
		throw Error('Invalid shard');
	if (
		old &&
		old.signature === head.signature &&
		old.ticket === env.MEDIA_TICKET_KEY &&
		old.parts.length === chunks.length &&
		chunks.every((v, i) => v === old.parts[i])
	)
		return old.directory;
	const raw = chunks.join('');
	if (sign(env.MEDIA_TICKET_KEY, raw) !== head.signature)
		throw Error('Mismatched shard generation');
	const [regions, defaultRegion, areas, rows, seeds = []] = JSON.parse(raw);
	if (
		!Array.isArray(regions) ||
		!regions.every((r) => typeof r === 'string' && REGION.test(r)) ||
		!validRegions(new Set(regions), defaultRegion, areas) ||
		!Array.isArray(rows) ||
		rows.length > MAX_GLOBAL_NODES
	)
		throw Error('Invalid region map');
	const groups = new Map(),
		byId = new Map();
	const nodes = rows.map(([id, host, ingress, secret, region, flags, ...edges]) => {
		if (
			!Number.isSafeInteger(id) ||
			!Number.isInteger(region) ||
			!regions[region] ||
			!Number.isInteger(flags) ||
			flags < 1 ||
			flags > 7 ||
			typeof host !== 'string' ||
			edges.length % 2 ||
			edges.length > (rows.length > MAX_MEDIA_NODES ? 12 : 18)
		)
			throw Error('Invalid directory row');
		const n = {
			id: 'n' + id,
			control: 'https://' + host,
			ingress,
			key: Buffer.from(secret, 'base64url').toString('hex'),
			region: regions[region],
			turn: !!(flags & 1),
			sfu: !!(flags & 2),
			probe: !!(flags & 4),
		};
		if (edges.length) {
			n.links = {};
			for (let j = 0; j < edges.length; j += 2) {
				const dest = 'n' + edges[j],
					ms = edges[j + 1];
				if (dest === n.id || n.links[dest] || !Number.isInteger(ms) || ms < 1 || ms > 2000)
					throw Error('Invalid link');
				n.links[dest] = ms;
			}
		}
		byId.set(n.id, n);
		if (!groups.has(n.region)) groups.set(n.region, []);
		groups.get(n.region).push(n);
		return n;
	});
	for (const n of nodes)
		for (const dest of Object.keys(n.links || {}))
			if (!byId.get(dest)?.links?.[n.id]) throw Error('Missing reciprocal link');
	const preferred = new Map();
	for (const [index, ...ids] of seeds) {
		const list = ids.map((id) => byId.get('n' + id));
		if (
			!regions[index] ||
			list.length > 4 ||
			list.some((n) => !n) ||
			(list.length && list[0].region !== regions[index])
		)
			throw Error('Invalid regional suggestion');
		preferred.set(regions[index], list);
	}
	const directory = {
		nodes,
		preferred,
		regions: groups,
		areas,
		defaultRegion,
		byId,
		probing: nodes.every((n) => n.probe),
	};
	cached.set(env, {
		inline: head.inline ? env.MEDIA_NODES : undefined,
		signature: head.signature,
		ticket: env.MEDIA_TICKET_KEY,
		parts: chunks,
		directory,
	});
	return directory;
}

// Location is an optional, transient hint from the Worker runtime. Never use
// HTTP headers, client-supplied node names or an IP address as authority.
export function regionFor(pool, cf) {
	if (!pool.regions) return;
	for (const name of ['colo', 'country', 'continent']) {
		const hint = cf?.[name];
		if (typeof hint !== 'string') continue;
		const mapped = pool.areas[name + ':' + hint.toUpperCase()];
		if (mapped) return mapped;
	}
	return pool.defaultRegion;
}

export function globalPool(pool) {
	return !!pool.regions && pool.nodes.length > MAX_MEDIA_NODES;
}

// Rotate the local starting point by meeting so the same host does not
// receive all first admissions. Keep cross-region backups in the shortlist.
export function candidates(
	pool,
	{ region, meeting = '', pinned = [], scores = {}, limit = 4, kind, skip } = {}
) {
	if (!globalPool(pool)) return pool.nodes;
	const seed = Number.parseInt(meeting.slice(0, 8), 16) || 0;
	const selected = new Map();
	function add(n) {
		if (n && n.id !== skip && (!kind || n[kind]) && selected.size < limit) selected.set(n.id, n);
	}
	const active = pinned.map((id) => pool.byId.get(id)).filter(Boolean);
	active.forEach(add);
	const local = region || active[0]?.region || pool.defaultRegion;
	const nearby = pool.regions.get(local) || [];
	const measured = Object.keys(scores)
		.filter((id) => Number.isFinite(scores[id]))
		.sort((a, b) => scores[a] - scores[b]);
	for (const id of measured.slice(0, Math.max(1, limit - selected.size - 3)))
		add(pool.byId.get(id));
	function rotate(list, until) {
		for (let i = 0; i < list.length && selected.size < until; i++)
			add(list[(seed + i) % list.length]);
	}
	const approved = pool.preferred.get(local) || [];
	// Give each approved local candidate one extra position in the rotation.
	// Always including the primary would send every browser probe to one node.
	const localSeeds = approved.filter((n) => n.region === local);
	const bonus = (seed % (nearby.length + localSeeds.length)) - nearby.length;
	if (selected.size < 2 && bonus >= 0) add(localSeeds[bonus]);
	rotate(nearby, Math.min(3, limit - 1));
	const anchor = active[0] || selected.values().next().value;
	const links = Object.entries(anchor?.links || {})
		.sort((a, b) => a[1] - b[1])
		.map(([id]) => pool.byId.get(id));
	// Independent failure domains take priority over more replicas of a
	// single region. Keep at least one inter-region path for browser probes.
	const domains = new Set([...selected.values()].map((n) => n.region));
	const target = Math.min(pool.regions.size, limit === 4 ? 2 : 4);
	for (const n of links) {
		if (domains.size >= target) break;
		if (!domains.has(n.region)) {
			add(n);
			if (selected.has(n.id)) domains.add(n.region);
		}
	}
	if (domains.size < target) {
		const others = [...pool.regions.keys()].filter((k) => !domains.has(k));
		for (let i = 0; i < others.length && domains.size < target; i++) {
			const k = others[(seed + i) % others.length],
				prior = selected.size;
			rotate(pool.regions.get(k), prior + 1);
			if (selected.size > prior) domains.add(k);
		}
	}
	rotate(links, limit);
	rotate(nearby, limit - 1);
	rotate(pool.nodes, limit);
	return [...selected.values()];
}

export function roomCandidates(pool, room) {
	if (!globalPool(pool)) return pool.nodes;
	const pinned = new Set([room.meta.mediaRoute]);
	if (room.meta.preparing?.reason === 'standby') pinned.add(room.meta.preparing.to);
	if (room.meta.alternate) pinned.add(room.meta.alternate.to);
	const scores = {};
	for (const member of room.members.values()) {
		const l = member.lease;
		if (l?.route) pinned.add(l.route);
		if (!l?.scores || l.sampledAt > Date.now() || !(l.sampledAt >= Date.now() - 180000)) continue;
		for (const [id, c] of Object.entries(l.scores))
			if (Number.isFinite(c)) scores[id] = Math.min(c, scores[id] ?? Infinity);
	}
	return candidates(pool, {
		meeting: room.meta.meetingId || '',
		pinned: [...pinned],
		scores,
		limit: Math.max(10, pinned.size + 2),
	});
}
