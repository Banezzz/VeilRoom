import {
	MAX_GLOBAL_NODES,
	MAX_MEDIA_NODES,
	GLOBAL_PROBES,
	REGION,
} from '../../shared/media-pool.js';

const regionOf = (node) => node.region ?? 'global';
const maxPeers = 6;
const byId = (a, b) => Number(a.slice(1)) - Number(b.slice(1));

function groupNodes(pool) {
	if (!Array.isArray(pool) || !pool.length || pool.length > MAX_GLOBAL_NODES)
		throw Error('Invalid measurement pool size');
	const groups = new Map(),
		seen = new Set();
	for (const node of pool) {
		if (
			!node ||
			typeof node.id !== 'string' ||
			!/^n[1-9]\d{0,3}$/.test(node.id) ||
			seen.has(node.id)
		)
			throw Error('Invalid or duplicate measurement ID');
		seen.add(node.id);
		const region = regionOf(node);
		if (typeof region !== 'string' || !REGION.test(region))
			throw Error('Invalid measurement region');
		if (!groups.has(region)) groups.set(region, []);
		groups.get(region).push(node.id);
	}
	for (const list of groups.values()) list.sort(byId);
	return new Map([...groups.keys()].sort().map((region) => [region, groups.get(region)]));
}

// Build the same symmetric graph for any ordering of a given inventory.
// A ring within each region plus a region-interleaved ring connects all nodes,
// even for singleton regions and uneven populations. No global pair scan.
export function neighbors(pool) {
	const groups = groupNodes(pool);
	const ids = [...groups.values()].flat();
	if (ids.length <= MAX_MEDIA_NODES)
		return Object.fromEntries(
			ids.map((id) => [id, ids.filter((other) => other !== id).sort(byId)])
		);
	const adj = new Map(ids.map((id) => [id, new Set()]));
	function ring(list, step) {
		for (const [i, id] of list.entries()) {
			const other = list[(i + step) % list.length];
			if (id === other || adj.get(id).size >= maxPeers || adj.get(other).size >= maxPeers) continue;
			adj.get(id).add(other);
			adj.get(other).add(id);
		}
	}
	const layers = [];
	for (const list of groups.values()) {
		ring(list, 1);
		ring(list, 2);
		for (const [index, id] of list.entries()) (layers[index] ??= []).push(id);
	}
	const interleaved = layers.flat();
	ring(interleaved, 1);
	// Spend unused slots on longer spans for very small regions or one large region.
	ring(interleaved, Math.ceil(Math.sqrt(ids.length)));
	ring(interleaved, Math.floor(ids.length / 3));
	return Object.fromEntries(ids.map((id) => [id, [...adj.get(id)].sort(byId)]));
}

const validRTT = (value) => Number.isInteger(value) && value >= 1 && value <= 2000;
const nonnegative = (value) => Number.isFinite(value) && value >= 0;
function summarize(id, region, sample, peers) {
	const h = sample || {};
	const healthy =
		!!sample &&
		(h.load === undefined || nonnegative(h.load)) &&
		h.ok !== false &&
		h.sfu !== false &&
		!h.maintenance &&
		!h.exhausted &&
		!h.originExhausted &&
		!h.bridgeFailure &&
		(!h.state || h.state === 'active') &&
		(!h.originState || h.originState === 'active');
	// Mirror the controller's SFU admission estimate. Never infer throughput from RTT.
	const known = [h.maxSessions, h.sessions, h.capacity, h.mbps].every(nonnegative);
	const spareSeats = known
		? Math.max(0, Math.floor(Math.min((h.maxSessions - h.sessions) / 2, (h.capacity - h.mbps) / 3)))
		: null;
	const loadPct = nonnegative(h.load) ? Math.round(h.load * 100) : null;
	const state = !healthy
		? 'unavailable'
		: h.load >= 1 || spareSeats === 0
			? 'full'
			: h.busy
				? 'busy'
				: 'ready';
	return {
		id,
		region,
		state,
		spareSeats: state === 'unavailable' || state === 'full' ? 0 : spareSeats,
		loadPct,
		peers: peers.size,
		worstMs: peers.size ? Math.max(...peers.values()) : null,
	};
}

function compare(a, b) {
	return (
		(a.peers === 0) - (b.peers === 0) ||
		(a.loadPct ?? 100) - (b.loadPct ?? 100) ||
		(b.spareSeats ?? -1) - (a.spareSeats ?? -1) ||
		b.peers - a.peers ||
		(a.worstMs ?? Infinity) - (b.worstMs ?? Infinity) ||
		byId(a.id, b.id)
	);
}

// Advisory only. Neither a snapshot nor a missing edge can remove an ingress
// from the controller's inventory, raise a limit, or authorize a forwarding hop.
export function recommend(pool, health, links) {
	const groups = groupNodes(pool),
		mesh = links !== undefined;
	const graph = mesh ? neighbors(pool) : {};
	const adj = new Map(pool.map((n) => [n.id, new Map()]));
	let expected = 0,
		measured = 0;
	for (const [id, targets] of Object.entries(graph)) {
		expected += targets.length;
		for (const other of targets) {
			const a = links?.[id]?.[other],
				b = links?.[other]?.[id];
			if (!validRTT(a) || !validRTT(b)) continue;
			adj.get(id).set(other, Math.max(a, b));
			measured++;
		}
	}
	const remaining = new Set(adj.keys());
	let components = 0;
	while (remaining.size) {
		components++;
		const queue = [remaining.values().next().value];
		remaining.delete(queue[0]);
		for (const id of queue)
			for (const next of adj.get(id).keys()) if (remaining.delete(next)) queue.push(next);
	}
	const samples = new Map(health.map((h) => [h.id, h]));
	const ranks = new Map();
	const regions = [],
		warnings = [];
	for (const [region, ids] of groups)
		for (const id of ids) ranks.set(id, summarize(id, region, samples.get(id), adj.get(id)));
	const available = (n) => n.state === 'ready' || n.state === 'busy';
	const hasBackup = (node) =>
		[...adj.get(node.id).keys()].some((peer) => available(ranks.get(peer)));
	for (const [region, ids] of groups) {
		const local = ids
			.map((id) => ranks.get(id))
			.filter(available)
			.sort((a, b) => Number(hasBackup(b)) - Number(hasBackup(a)) || compare(a, b));
		const primary = local[0]?.id ?? null;
		const candidates = primary ? [primary] : [];
		if (primary) {
			const others = mesh
				? [...adj.get(primary).keys()]
						.map((id) => ranks.get(id))
						.filter(available)
						.sort(
							(a, b) =>
								(a.region !== region) - (b.region !== region) ||
								adj.get(primary).get(a.id) - adj.get(primary).get(b.id) ||
								compare(a, b)
						)
				: local.slice(1);
			for (const n of others) {
				if (candidates.length === GLOBAL_PROBES) break;
				// Each split needs a direct edge for every selected pair.
				if (!mesh || candidates.every((id) => adj.get(id).has(n.id))) candidates.push(n.id);
			}
		}
		if (!primary) warnings.push('No eligible SFU in ' + region);
		else if (mesh && pool.length > 1 && candidates.length === 1)
			warnings.push('No measured SFU alternative in ' + region);
		regions.push({ region, primary, backup: candidates[1] ?? null, candidates });
	}
	if (expected > measured) warnings.push('Missing reciprocal links: ' + (expected - measured) / 2);
	if (mesh && components > 1)
		warnings.push('Disconnected measurement graph: ' + components + ' components');
	return {
		regions,
		nodes: [...ranks.values()],
		expectedPairs: expected / 2,
		measuredPairs: measured / 2,
		components,
		warnings,
	};
}
