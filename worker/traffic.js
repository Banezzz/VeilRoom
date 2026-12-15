// This namespace key cannot be reached through the public, hex-only shard router.
// The aggregate is advisory and never feeds authorization or the spending limit.
const lastReports = new WeakMap();
import { activity } from './activity.js';
import { usageReport } from './usage.js';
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
// Keep the site-wide limit separate from anonymous daily aggregates. Do not
// combine it with meeting state, user identifiers or the volatile counters.
export async function budgetSnapshot(env, limit) {
	if (!env.CHAT_ROOM?.idFromName) return usageReport(env);
	const options = limit === undefined ? {} : { method: 'PUT', body: JSON.stringify(limit) };
	const res = await meter(env).fetch(endpoint + 'budget', options);
	if (!res.ok) throw new Error('Budget unavailable');
	return res.json();
}

export function createMeter(env, storage) {
	const buckets = new Map();
	const routes = activity(storage);
	return async (request) => {
		if (request.url === endpoint + 'routes') {
			if (request.method === 'POST') {
				await routes(await request.json());
				return new Response(null, { status: 204 });
			}
			return Response.json(await routes());
		}
		if (request.url === endpoint + 'budget') {
			const report = await usageReport(env);
			const ceiling = report.stopGB;
			const editing = request.method === 'PUT';
			const setting = editing ? await request.json() : await storage.get('operatorStopGB');
			if (editing && (!Number.isInteger(setting) || setting < 0 || setting > ceiling))
				return new Response(null, { status: 400 });
			if (editing) await storage.put('operatorStopGB', setting);
			const stopGB = Number.isInteger(setting) ? Math.min(ceiling, setting) : ceiling;
			const videoStopGB = Math.min(stopGB, report.videoStopGB);
			const used = report.account.turnBytes + report.account.sfuBytes;
			return Response.json({
				...report,
				ceilingGB: ceiling,
				stopGB,
				videoStopGB,
				blocked: used >= Math.round(stopGB * 1e9),
				videoBlocked: used >= Math.round(videoStopGB * 1e9),
			});
		}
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
