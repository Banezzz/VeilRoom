import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { performance } from 'node:perf_hooks';

const percent = (ratio) => Math.max(0, Math.min(100, Math.round(100 * ratio)));

// Resolve the process's own cgroup, including systemd services outside Docker.
// Never use an unlimited parent cgroup's CPU time as service usage.
export function serviceUsage(read = (path) => readFileSync(path, 'utf8')) {
	try {
		const path = read('/proc/self/cgroup').match(/^0::(\/.*)$/m)?.[1];
		if (path && !path.split('/').includes('..')) {
			const dir = '/sys/fs/cgroup' + (path === '/' ? '' : path);
			const [quota, period] = read(dir + '/cpu.max')
				.trim()
				.split(/\s+/)
				.map(Number);
			if (Number.isFinite(quota) && quota > 0 && period > 0) {
				const used = Number(read(dir + '/cpu.stat').match(/^usage_usec (\d+)$/m)?.[1]);
				if (Number.isSafeInteger(used)) {
					return { used, cores: Math.min(quota / period, availableParallelism()), scoped: true };
				}
			}
		}
	} catch {
		// cgroup v1, restricted mounts and non-Linux test environments.
	}
	const { user, system } = process.cpuUsage();
	return { used: user + system, cores: availableParallelism(), scoped: false };
}

export function pressureMonitor() {
	let previous,
		latest,
		high = 0,
		low = 0,
		paused = false;
	function sample(
		cpu,
		now = performance.now(),
		usage = serviceUsage(),
		loop = performance.eventLoopUtilization(),
		workerBusy = 0
	) {
		const before = previous;
		previous = { now, usage, loop };
		if (!before) return;
		const elapsed = now - before.now;
		const same = usage.scoped === before.usage.scoped && usage.cores === before.usage.cores;
		const serviceCpu =
			same && usage.used >= before.usage.used
				? percent((usage.used - before.usage.used) / (elapsed * 1000 * usage.cores))
				: undefined;
		const loopBusy = Math.max(
			workerBusy,
			percent(performance.eventLoopUtilization(loop, before.loop).utilization)
		);
		const busy = Math.max(cpu, serviceCpu ?? 0, loopBusy);
		if (!Number.isFinite(busy) || elapsed <= 0) {
			high = low = 0;
			paused = true;
			latest = { load: 1 };
			return;
		}
		// One observation per timer tick. Requests never advance the counters.
		high = busy >= 90 ? high + 1 : 0;
		low = busy <= 75 && serviceCpu !== undefined ? low + 1 : 0;
		if (high >= 3) paused = true;
		if (low >= 2) paused = false;
		latest = {
			serviceCpu,
			scoped: usage.scoped,
			loopBusy,
			load: paused ? 1 : Math.min(0.99, busy / 100),
		};
	}
	function current(now = performance.now()) {
		if (!previous || now - previous.now > 15000) return { load: 1 };
		return latest ?? { load: 0 };
	}
	return { sample, current };
}
