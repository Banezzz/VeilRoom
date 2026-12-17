// @vitest-environment node
import { it, expect, vi, afterEach } from 'vitest';
import { pressureMonitor, serviceUsage } from '../../media/pressure.mjs';
import { eligible, inspectNode, bestRoute } from '../../worker/providers.js';

afterEach(() => vi.unstubAllGlobals());

function sampler() {
	const guard = pressureMonitor();
	let now = 0,
		used = 0,
		active = 0;
	const step = (cpu, service = 0, loop = 0) => {
		now += 5000;
		used += 25000 * service;
		active += 50 * loop;
		guard.sample(cpu, now, { used, cores: 0.5, scoped: true }, { active, idle: now - active });
		return guard.current(now);
	};
	step(0);
	return { step, read: (delta = 0) => guard.current(now + delta) };
}
it.each([
	[97, 1, 1],
	[3, 95, 1],
	[5, 12, 91],
])('isolates sustained pressure from short spikes and health polling (%i, %i, %i)', (...busy) => {
	const { step, read } = sampler();
	step(...busy);
	for (let i = 0; i < 100; i++) expect(read().load).toBeLessThan(1);
	step(4);
	step(...busy);
	expect(step(...busy).load).toBeLessThan(1);
	expect(step(...busy).load).toBe(1);
	expect(step(55).load).toBe(1);
	expect(step(80).load).toBe(1);
	expect(step(60).load).toBe(1);
	expect(step(30).load).toBeLessThan(1);
	expect(read(16000).load).toBe(1);
});
it('measures a fractional quota within the local container or systemd service only', () => {
	for (const path of ['/', '/system.slice/test.service']) {
		const dir = '/sys/fs/cgroup' + (path === '/' ? '' : path);
		const files = {
			'/proc/self/cgroup': '0::' + path + '\n',
			[dir + '/cpu.max']: '50000 100000\n',
			[dir + '/cpu.stat']: 'usage_usec 104500\n',
		};
		expect(serviceUsage((k) => files[k])).toEqual({ used: 104500, cores: 0.5, scoped: true });
		files[dir + '/cpu.max'] = 'max 100000';
		expect(serviceUsage((k) => files[k]).scoped).toBe(false);
	}
});
it('admits TURN during SFU pressure, respects other guards and keeps current routes eligible', async () => {
	const node = {
		id: 'n1',
		ingress: '192.0.2.1',
		turn: true,
		sfu: true,
		control: 'https://node.example',
		key: 'a'.repeat(64),
	};
	const data = {
		state: 'active',
		ingress: node.ingress,
		turn: true,
		sfu: true,
		load: 1,
		turnLoad: 0.1,
		mbps: 1,
		capacity: 180,
		sessions: 1,
		maxSessions: 32,
		weight: 1,
		limitGB: 25,
		usedGB: 1,
		rooms: 1,
		uptime: 15,
		loss: 0,
		jitter: 0,
		current: {
			cpu: 6,
			sfuCpu: 95,
			edgeCpu: 4,
			edgeLoop: 3,
			sfuLoop: 90,
			sfuScoped: true,
			scopeName: 'private',
		},
	};
	vi.stubGlobal('fetch', async () => Response.json(data));
	const row = await inspectNode(node);
	expect(row.current).toMatchObject({ sfuCpu: 95, edgeCpu: 4, sfuScoped: true });
	expect(row.current).not.toHaveProperty('scopeName');
	expect(bestRoute([row], 'turn')).toBe('n1');
	expect(bestRoute([row], 'sfu')).toBeNull();
	expect(eligible(row, 'sfu', true)).toBe(true);
	for (const patch of [
		{ turnLoad: 1 },
		{ turnLoad: undefined },
		{ mbps: 180 },
		{ sessions: 32 },
		{ state: 'drain' },
	]) {
		const next = { ...row, ...patch };
		expect(eligible(next, 'turn')).toBe(false);
		expect(eligible(next, 'turn', true)).toBe(true);
	}
	expect(eligible({ ...row, usedGB: 25 }, 'turn', true)).toBe(false);
	expect(eligible({ ...row, state: 'off' }, 'turn', true)).toBe(false);
});
