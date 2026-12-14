// This namespace key cannot be reached through the public, hex-only shard router.
// The aggregate is advisory and never feeds authorization or the spending limit.
const lastReports = new WeakMap();
const bucketName = 'nodecrypt-live-traffic';
const endpoint = 'https://meter.internal/';
const minute = 60000;
const empty = () => ({ audio: 0, camera: 0, screen: 0 });
const valid = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 2_000_000_000;
export function isMeter(state, env) {
	return (
		!!state?.id &&
		!!env.CHAT_ROOM?.idFromName &&
		state.id.toString() === env.CHAT_ROOM.idFromName(bucketName).toString()
	);
}
function meter(env) {
	return env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName(bucketName));
}
export function recordTraffic(env, member, bytes) {
	const lease = member?.lease;
	if (!lease || lease.until <= Date.now() || !env.CALL_ANALYTICS_TOKEN || !bytes) return;
	const { audio, camera, screen } = bytes;
	if (![audio, camera, screen].every(valid) || !(audio + camera + screen)) return;
	if (lastReports.get(member) > Date.now() - 10000) return;
	lastReports.set(member, Date.now());
	return meter(env).fetch(endpoint, {
		method: 'POST',
		body: JSON.stringify({ audio, camera, screen }),
	});
}
export async function liveTraffic(env) {
	try {
		const res = await meter(env).fetch(endpoint);
		return res.ok ? await res.json() : null;
	} catch {
		return null;
	}
}
export function createMeter() {
	const buckets = new Map();
	return async (request) => {
		if (request.url !== endpoint) return new Response(null, { status: 404 });
		const now = Math.floor(Date.now() / minute);
		for (const time of buckets.keys()) if (time <= now - 5) buckets.delete(time);
		if (request.method === 'POST') {
			const sample = await request.json();
			const current = buckets.get(now) || empty();
			for (const key of Object.keys(current)) current[key] += sample[key];
			buckets.set(now, current);
			return new Response(null, { status: 204 });
		}
		const total = empty();
		for (const current of buckets.values())
			for (const key of Object.keys(total)) total[key] += current[key];
		return Response.json(total);
	};
}
