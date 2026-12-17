// Workers allow six simultaneous connections waiting for headers. Reserve
// one for room activity, and share the original deadline across all nodes.
// Refill a slot as soon as it finishes, keeping answers in inventory order.
export async function mapPool(nodes, budget, request, concurrency = 5) {
	const deadline = Date.now() + budget;
	const results = new Array(nodes.length);
	let cursor = 0;
	async function next() {
		while (cursor < nodes.length) {
			const i = cursor++;
			const remaining = deadline - Date.now();
			const waves = Math.ceil((nodes.length - i) / concurrency);
			const timeout = Math.max(0, Math.floor(remaining / waves));
			results[i] = await request(nodes[i], i, timeout);
		}
	}
	await Promise.all(Array.from({ length: Math.min(nodes.length, concurrency) }, next));
	return results;
}
