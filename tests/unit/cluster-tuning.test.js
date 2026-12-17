// @vitest-environment node
import { expect, it } from 'vitest';
import { neighbors, recommend } from '../../deploy/cluster/tuning.mjs';

const pool = (count, region = (i) => 'r' + (i % 20)) =>
	Array.from({ length: count }, (_, i) => ({
		id: 'n' + (i + 1),
		region: region(i),
		control: 'https://private.example.org',
		key: 'private',
	}));
const health = (nodes) =>
	nodes.map(({ id }) => ({
		id,
		capacity: 150,
		mbps: 30,
		sessions: 4,
		maxSessions: 32,
		load: 0.15,
		busy: true,
	}));
const matrix = (pool) =>
	Object.fromEntries(
		Object.entries(neighbors(pool)).map(([id, other]) => [
			id,
			Object.fromEntries(other.map((k) => [k, 50])),
		])
	);

it('keeps small pools fully connected across regions', () => {
	for (const n of [1, 3, 10]) {
		const nodes = pool(n);
		const result = recommend(nodes, health(nodes), matrix(nodes));
		expect(result.components).toBe(1);
		expect(result.measuredPairs).toBe((n * (n - 1)) / 2);
		expect(result.regions.every((r) => r.candidates.length === Math.min(4, n))).toBe(true);
	}
});
it('keeps balanced and uneven networks connected with symmetric sparse edges regardless of input order', () => {
	for (const nodes of [
		pool(11),
		pool(100),
		pool(1000),
		pool(1000, (i) => 'r' + i),
		pool(1000, () => 'all'),
		pool(1000, (i) => (i < 910 ? 'main' : 'r' + i)),
	]) {
		const graph = neighbors(nodes);
		expect(graph).toEqual(neighbors([...nodes].reverse()));
		expect(
			nodes.every(
				({ id }) =>
					graph[id].length <= 6 &&
					!graph[id].includes(id) &&
					graph[id].every((peer) => graph[peer].includes(id))
			)
		).toBe(true);
		const result = recommend(nodes, health(nodes), matrix(nodes));
		expect(result.components).toBe(1);
		expect(result.measuredPairs).toBeLessThanOrEqual(3 * nodes.length);
		expect(result.warnings).toEqual([]);
		expect(
			result.regions.every(
				({ primary, backup, candidates }) =>
					primary &&
					backup &&
					candidates.length <= 4 &&
					candidates.every((x) => candidates.every((y) => x === y || graph[x].includes(y)))
			)
		).toBe(true);
	}
	const nodes = pool(1000);
	const regions = new Map(nodes.map((n) => [n.id, n.region]));
	const graph = neighbors(nodes);
	expect(
		nodes.every(
			({ id, region }) =>
				graph[id].length === 6 &&
				graph[id].filter((peer) => regions.get(peer) === region).length === 4
		)
	).toBe(true);
});
it('uses only reciprocal measured links, reports partitions and never embeds secrets or private hostnames', () => {
	const nodes = pool(4, () => 'east'),
		stats = health(nodes),
		links = matrix(nodes);
	// Signed checks were good, but one source could not reach its peers.
	links.n1 = {};
	links.n2.n3 = NaN;
	links.n4.n3 = 2100;
	const result = recommend(nodes, stats, links);
	expect(result.components).toBe(3);
	expect(result.expectedPairs).toBe(6);
	expect(result.measuredPairs).toBe(1);
	expect(result.regions[0].candidates).toEqual(['n2', 'n4']);
	expect(result.warnings.join(' ')).toMatch(/Missing reciprocal links: 5.*Disconnected/);
	expect(JSON.stringify(result)).not.toContain('private');
});
it('reserves SFU seats from the observed admission budget and never tunes limits from latency', () => {
	const nodes = pool(5, () => 'central'),
		stats = health(nodes),
		links = matrix(nodes);
	Object.assign(stats[0], { capacity: 38, load: 0.4 });
	Object.assign(stats[1], { load: 0.1 });
	Object.assign(stats[2], { load: 1 });
	Object.assign(stats[3], { sessions: 31 });
	Object.assign(stats[4], { exhausted: true });
	links.n2.n1 = 140;
	const original = JSON.stringify(stats);
	const result = recommend(nodes, stats, links);
	expect(result.regions[0]).toMatchObject({
		primary: 'n2',
		backup: 'n1',
		candidates: ['n2', 'n1'],
	});
	expect(result.nodes[0]).toMatchObject({
		state: 'busy',
		spareSeats: 2,
		loadPct: 40,
		worstMs: 140,
	});
	expect(result.nodes[1]).toMatchObject({ spareSeats: 14, worstMs: 140 });
	expect(result.nodes.map((n) => n.state)).toEqual(['busy', 'busy', 'full', 'full', 'unavailable']);
	expect(result.nodes.slice(2).map((n) => n.spareSeats)).toEqual([0, 0, 0]);
	expect(JSON.stringify(stats)).toBe(original);
});
it('avoids fabricating observations when mesh or capacity reporting is disabled', () => {
	const row = recommend([{ id: 'n1' }], [{ id: 'n1', busy: false }]);
	expect(row.nodes[0]).toMatchObject({
		region: 'global',
		loadPct: null,
		spareSeats: null,
		worstMs: null,
	});
	expect(row.regions[0]).toMatchObject({ primary: 'n1', backup: null });
	expect(row.expectedPairs).toBe(0);
	expect(row.warnings).toEqual([]);
	expect(recommend(pool(2), []).regions.every((r) => r.primary === null)).toBe(true);
	expect(() => neighbors([{ id: 'toString' }])).toThrow();
	expect(() => neighbors([{ id: 'n1', region: 'not a region' }])).toThrow();
	expect(() => neighbors(pool(1001))).toThrow();
});
