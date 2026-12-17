// @vitest-environment node
import { expect, it } from 'vitest';
import worker from '../../worker/index.js';

const room = 'a'.repeat(43) + '=';
const stats = 'b'.repeat(43) + '=';
const style = 'c'.repeat(43) + '=';
const marker = '1'.repeat(40);

async function serve(path, entry = room, operator = stats + ' ' + style, type = 'text/html') {
	const env = {
		ASSETS: {
			fetch: async () =>
				new Response('<script type="module">"../assets/"</script>', {
					headers: {
						'Content-Type': type,
						'X-VeilRoom-Build': marker,
						'X-VeilRoom-Entry': entry,
						'X-VeilRoom-Operator': operator,
					},
				}),
		},
	};
	const request = new Request('https://room.test' + path, {
		headers: { 'X-VeilRoom-Entry': 'f'.repeat(43) + '=' },
	});
	const r = await worker.fetch(request, env, {});
	expect(r.headers.has('X-VeilRoom-Entry')).toBe(false);
	expect(r.headers.has('X-VeilRoom-Operator')).toBe(false);
	expect(r.headers.get('X-VeilRoom-Build')).toBe(marker);
	const policy = r.headers.get('Content-Security-Policy');
	const script = policy.split(';').find((part) => part.trim().startsWith('script-src '));
	expect(script).not.toMatch(/unsafe-inline|unsafe-eval|blob:|data:/);
	return { r, script, policy };
}

it('binds each HTML response only to its own build hashes without replacing script bytes', async () => {
	const root = await serve('/');
	expect(root.script).toContain("'sha256-" + room + "'");
	expect(root.policy).not.toContain(stats);
	for (const path of ['/stats', '/stats/']) {
		const admin = await serve(path);
		expect(admin.script).toContain("'sha256-" + stats + "'");
		expect(admin.policy).toContain("style-src 'self' 'sha256-" + style + "'");
		expect(admin.policy).not.toContain(room);
		expect(await admin.r.text()).toContain('"../assets/"');
	}
});

it('does not grant inline execution for malformed, request-supplied or non-HTML metadata', async () => {
	for (const r of [
		await serve('/', ''),
		await serve('/', room + "' 'unsafe-inline"),
		await serve('/stats', room, stats + ' ' + style + '; script-src *'),
		await serve('/build-proof.json', room, stats, 'application/json'),
	])
		expect(r.script).not.toContain('sha256-');
});
