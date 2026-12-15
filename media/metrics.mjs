import { readFileSync, statSync } from 'node:fs';
import { cpus, totalmem, freemem } from 'node:os';

const read = (name) =>
	Number(
		readFileSync(
			'/sys/class/net/' + (process.env.MEDIA_INTERFACE || 'eth0') + '/statistics/' + name,
			'utf8'
		)
	);
let previous;
export function machine() {
	const times = cpus().reduce(
		([t, i], c) => [t + Object.values(c.times).reduce((x, y) => x + y, 0), i + c.times.idle],
		[0, 0]
	);
	const cpu =
		previous && times[0] > previous[0]
			? Math.max(0, Math.round(100 * (1 - (times[1] - previous[1]) / (times[0] - previous[0]))))
			: 0;
	if (!previous || times[0] > previous[0]) previous = times;
	const mem = totalmem();
	const free =
		Number(readFileSync('/proc/meminfo', 'utf8').match(/MemAvailable:\s+(\d+)/)?.[1]) * 1024 ||
		freemem();
	return {
		cpu,
		memory: Math.round(100 * (1 - free / mem)),
		ramMB: Math.round(mem / 1048576),
		tx: read('tx_bytes'),
		rx: read('rx_bytes'),
	};
}
export function counters() {
	const path = process.env.MEDIA_COUNTERS || '/run/veilroom/bytes';
	try {
		if (Date.now() - statSync(path).mtimeMs > 15000) return null;
		const data = readFileSync(path, 'utf8').trim().split(/\s+/).map(Number);
		if (data.length === 3 && data.every((n) => Number.isSafeInteger(n) && n >= 0)) return data;
	} catch {
		/* Legacy gateways have no port counters. */
	}
	return null;
}
const delta = (next, prev) => (prev == null ? 0 : next >= prev ? next - prev : next);
export function samples(state) {
	state.history ??= {};
	let prior, seen, at, source, sourceAt;
	let current = {};
	function add(time, values) {
		for (const size of [3600000, 86400000]) {
			const index = Math.floor(time / size),
				name = size === 3600000 ? 'hours' : 'days';
			const map = (state.history[name] ??= {});
			const row = (map[index] ??= {});
			for (const [k, v] of Object.entries(values)) row[k] = (row[k] || 0) + v;
			for (const key of Object.keys(map))
				if (Number(key) < index - (name === 'hours' ? 23 : 31)) delete map[key];
		}
	}
	function sample(now, host, ports, onlyMedia) {
		const turn = ports ? delta(ports[0], seen?.[0]) : 0,
			sfu = ports ? delta(ports[1], seen?.[1]) : 0;
		const tx = onlyMedia ? turn + sfu : delta(host.tx, prior?.tx);
		const rx = onlyMedia ? (ports ? delta(ports[2], seen?.[2]) : 0) : delta(host.rx, prior?.rx);
		const rate = 0.008 / Math.max(1, now - (at ?? now));
		current = {
			...current,
			cpu: host.cpu,
			memory: host.memory,
			ramMB: host.ramMB,
			inMbps: rx * rate,
			outMbps: tx * rate,
			turnMbps: turn * rate,
			sfuMbps: sfu * rate,
			measured: !!ports,
		};
		if (prior) add(now, { tx, rx, turn, sfu, metered: ports ? 1 : 0, intervals: 1 });
		prior = host;
		if (ports) seen = ports;
		at = now;
		return tx;
	}
	function probe(now, origin, ok, turn, bridgeBytes) {
		const values = {
			bridge: Number.isSafeInteger(bridgeBytes) ? delta(bridgeBytes, current.bridgeCounter) : 0,
			checks: 1,
			up: Number(ok),
			turnUp: Number(turn),
			faults: Number(current.online === true && !ok),
			turnFaults: Number(current.turnOnline === true && !turn),
		};
		if (Number.isSafeInteger(bridgeBytes)) current.bridgeCounter = bridgeBytes;
		current.online = ok;
		current.turnOnline = turn;
		if (origin) {
			const { rx, tx, cpu, memory, ramMB } = origin;
			const rate = 0.008 / Math.max(1, now - (sourceAt ?? now));
			values.originTx = delta(tx, source?.tx);
			values.originRx = delta(rx, source?.rx);
			current = {
				...current,
				originCpu: cpu,
				originMemory: memory,
				originRamMB: ramMB,
				originInMbps: values.originRx * rate,
				originOutMbps: values.originTx * rate,
			};
			source = origin;
			sourceAt = now;
		}
		add(now, values);
		return values.originTx || 0;
	}
	return { sample, probe, current: () => current };
}
