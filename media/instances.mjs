// The control loop owns the node-wide limit, leases and routing directory.
// One seat stays on one SFU instance, with different seats in the same call
// distributed across cores. Each instance owns a disjoint range of UDP ports.
import { Worker } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { links } from './bridge.mjs';
import { relayPublication, sendTrack } from './fanout.mjs';
import { serviceUsage } from './pressure.mjs';

export function workerCount(requested = process.env.SFU_WORKERS) {
	const size =
		requested === undefined || requested === 'auto'
			? Math.min(4, Math.max(1, Math.floor(serviceUsage().cores)))
			: Number(requested);
	if (!Number.isInteger(size) || size < 1 || size > 4) throw Error('Invalid SFU_WORKERS');
	return size;
}

export async function instances({ bind, ingress, size = workerCount() }) {
	if (!Number.isInteger(size) || size < 1 || size > 4) throw Error('Invalid worker count');
	const routes = new Map(),
		slots = [],
		bridges = links();
	let seq = 0,
		closed = false;
	// One signed incoming bridge reader per publication, even if several
	// local forwarding instances have listeners.
	async function connect(slot, source, port) {
		const { sessionId, trackName, scope, owner, grant } = source;
		if (
			![...routes.values()].some((t) => t.scope === scope && t.owner === owner && t.slot === slot)
		)
			return port.close();
		const route = routes.get(sessionId);
		if (grant) {
			if (route) return port.close();
			const link = await bridges.acquire({ scope }, sessionId, trackName, grant);
			if (!link) return port.close();
			sendTrack(port, link.track, null, link.release);
			return;
		}
		if (!route || route.scope !== scope || route.owner === owner) return port.close();
		route.slot.worker.postMessage(
			{ msg: { sessionId, trackName, scope, owner: route.owner }, port },
			[port]
		);
	}

	function start(index) {
		const first = 51000 + Math.floor((102 * index) / size);
		const last = 51000 + Math.floor((102 * (index + 1)) / size) - 1;
		const worker = new Worker(new URL('./instance.mjs', import.meta.url), {
			workerData: { bind, ingress, first, last },
			env: {},
			execArgv: [],
		});
		const jobs = new Map();
		const slot = { worker, index, jobs, ready: false, count: 0, usage: null };
		slots[index] = slot;
		return new Promise((resolve, reject) => {
			worker.on('message', ({ ready, removed, job, value, error, source, port }) => {
				if (slots[index] !== slot || closed) return port?.close();
				if (ready) {
					slot.ready = true;
					resolve();
				} else if (removed) forget(removed, slot);
				else if (port) connect(slot, source, port).catch(() => port.close());
				else jobs.get(job)?.(error, value);
			});
			worker.on('error', () => {
				slot.ready = false;
			});
			worker.once('exit', () => {
				slot.ready = false;
				for (const finish of jobs.values()) finish(true);
				for (const id of routes.keys()) forget(id, slot);
				reject(Error('SFU instance terminated'));
				if (!closed)
					setTimeout(() => {
						if (!closed) start(index).catch(() => {});
					}, 2000).unref();
			});
		});
	}
	function forget(id, slot) {
		if (routes.get(id)?.slot === slot) {
			routes.delete(id);
			slot.count--;
		}
	}
	function request(slot, msg, id) {
		if (!slot.ready || closed || slot.jobs.size >= 256) throw Error('Busy');
		const job = ++seq;
		return new Promise((resolve, reject) => {
			const finish = (error, result) => {
				slot.jobs.delete(job);
				clearTimeout(timeout);
				if (error) reject(Error('Media operation unavailable'));
				else resolve(result);
			};
			const timeout = setTimeout(() => finish(true), 6500);
			slot.jobs.set(job, finish);
			try {
				slot.worker.postMessage({ job, msg, id });
			} catch {
				finish(true);
			}
		});
	}

	async function handle(msg) {
		const { op, scope, owner, sessionId, expires } = msg;
		if (
			!/^[0-9a-f]{32}$/.test(scope) ||
			!/^[0-9a-f]{32}$/.test(owner) ||
			!Number.isSafeInteger(expires) ||
			expires <= Date.now() ||
			expires > Date.now() + 3600000
		)
			throw Error();
		const home = [...routes.values()].find((t) => t.scope === scope && t.owner === owner)?.slot;
		if (op === 'session') {
			if (routes.size >= 64) throw Error('Full');
			const slot = home ?? slots.filter((s) => s.ready).sort((a, b) => a.count - b.count)[0];
			if (!slot || !slot.ready || slot.jobs.size >= 256) throw Error('No instance');
			const id = randomBytes(32).toString('hex');
			routes.set(id, { scope, owner, slot });
			slot.count++;
			try {
				return await request(slot, msg, id);
			} catch {
				// A timeout does not imply that creation failed in the worker.
				// Retire this exact session before giving back its capacity.
				try {
					await request(slot, { op: 'retire', scope, owner, sessionId: id, expires });
					forget(id, slot);
				} catch {}
				throw Error('Session failed');
			}
		}
		if (op === 'release' || op === 'renew') {
			if (!home) {
				if (op === 'release') return {};
				throw Error('Seat not found');
			}
			return request(home, msg);
		}
		const route = routes.get(sessionId);
		if (!route && op === 'retire') return {};
		if (!route || route.scope !== scope || route.owner !== owner) throw Error('Missing route');
		if (op === 'pipe')
			return relayPublication(
				(port) => route.slot.worker.postMessage({ msg, port }, [port]),
				bridges.metrics
			);
		return request(route.slot, msg);
	}
	function sample() {
		for (const s of slots) {
			const next = s.worker.performance.eventLoopUtilization();
			const delta = s.usage ? s.worker.performance.eventLoopUtilization(next, s.usage) : next;
			s.usage = next;
			s.busy = Math.round(100 * delta.utilization);
		}
	}
	function health(scope) {
		if (!slots.every((s) => s.ready)) throw Error('Not ready');
		const seats = [...routes.values()];
		return {
			sessions: routes.size,
			people: new Set(seats.map((s) => s.owner)).size,
			rooms: new Set(seats.map((s) => s.scope)).size,
			workers: slots.length,
			workerSessions: slots.map((s) => s.count),
			workerLoops: slots.map((s) => s.busy || 0),
			bridge: { ...bridges.metrics, incoming: bridges.count(), failed: bridges.failure(scope) },
		};
	}
	async function close() {
		closed = true;
		await Promise.all(slots.map((s) => s.worker.terminate()));
	}
	try {
		await Promise.all(Array.from({ length: size }, (_, i) => start(i)));
	} catch (e) {
		await close();
		throw e;
	}
	sample();
	return { handle, health, sample, close };
}
