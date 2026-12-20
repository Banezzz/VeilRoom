// @vitest-environment node
import { it, expect, afterEach, vi } from 'vitest';
import { freshRelay, meshConfig } from '../../client/js/call-mesh.js';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
function setup() {
	vi.useFakeTimers();
	let seq = 0;
	const gateway = vi.fn(async (path, { headers }) => {
		expect(path).toBe('/api/calls/turn');
		expect(headers['X-VeilRoom-Turn']).toBe('short');
		return Response.json({
			iceServers: [
				{ username: 'name-' + ++seq, credential: 'temp', urls: ['turn:test.example.org'] },
			],
			shortTurn: true,
			ttl: 119,
		});
	});
	vi.stubGlobal('fetch', gateway);
	return gateway;
}
it('coalesces a late join and ICE restarts without polling or opening a direct path', async () => {
	const gateway = setup();
	const s = { token: 'test', abort: new AbortController() };
	s.config = await meshConfig('relay', s.token, s.abort.signal);
	vi.advanceTimersByTime(100000);
	expect(await freshRelay(s)).toBe(s.config);
	vi.advanceTimersByTime(12000);
	expect(gateway).toHaveBeenCalledTimes(1);
	const configs = await Promise.all(Array.from({ length: 10 }, () => freshRelay(s)));
	expect(gateway).toHaveBeenCalledTimes(2);
	expect(
		configs.every(
			(x) =>
				x === s.config && x.iceTransportPolicy === 'relay' && x.iceServers[0].username === 'name-2'
		)
	).toBe(true);
});
it('discards a delayed result after changing route and never refreshes legacy credentials', async () => {
	const gateway = setup();
	const s = {
		token: 'test',
		abort: new AbortController(),
		config: { iceTransportPolicy: 'relay', refreshAt: 1 },
	};
	const result = freshRelay(s);
	s.token = 'other';
	const current = (s.config = { iceTransportPolicy: 'relay' });
	await expect(result).rejects.toThrow('Stale relay');
	expect(await freshRelay(s)).toBe(current);
	expect(gateway).toHaveBeenCalledTimes(1);
});
