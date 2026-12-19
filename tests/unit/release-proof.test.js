// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { verifyRelease, digest } from '../../client/js/release-proof.js';
const build = { repository: 'Banezzz/VeilRoom', commit: 'e'.repeat(40) };
const origin = 'https://room.test';
afterEach(() => vi.unstubAllGlobals());
async function serve({ file, record, head = build.commit, proofChange, extra, entry } = {}) {
	const assets = new Map([
		['assets/app.css', 'body{}'],
		['assets/app.js', 'export {}'],
		['index.html', '<html></html>'],
	]);
	if (entry) {
		assets.delete('assets/app.css');
		assets.delete('assets/app.js');
	}
	const encode = (text) => new TextEncoder().encode(text);
	const files = await Promise.all(
		[...assets].map(async ([path, text]) => ({
			path,
			sha256: await digest(encode(text)),
			bytes: text.length,
		}))
	);
	if (extra) files.unshift(extra);
	const manifest = JSON.stringify({ schema: 1, ...build, entry, files });
	const status = {
		context: 'VeilRoom / browser SHA-256',
		state: 'success',
		creator: { type: 'Bot', login: 'github-actions[bot]' },
		target_url: 'https://github.com/' + build.repository + '/actions/runs/123',
		description: 'sha256:' + (await digest(encode(manifest))),
		...record,
	};
	const fetcher = vi.fn(async (url) => {
		if (url.endsWith('/statuses?per_page=100')) return Response.json([status]);
		if (url.endsWith('/commits/main')) return Response.json({ sha: head });
		if (url.endsWith('/build-proof.json')) return new Response(manifest + (proofChange ? ' ' : ''));
		const path = url.slice(origin.length + 1) || 'index.html';
		return new Response(file === path ? 'export []' : assets.get(path));
	});
	vi.stubGlobal('fetch', fetcher);
	return fetcher;
}
it('distinguishes a verified older deployment from main and omits credentials and referrers', async () => {
	const fetcher = await serve({ head: 'd'.repeat(40) });
	expect(await verifyRelease(build, origin)).toMatchObject({
		state: 'match',
		latest: false,
		total: 3,
	});
	for (const [url, opts] of fetcher.mock.calls) {
		expect(opts).toMatchObject({
			credentials: 'omit',
			referrerPolicy: 'no-referrer',
			redirect: 'error',
			cache: 'no-store',
		});
		expect([origin, 'https://api.github.com']).toContain(new URL(url).origin);
	}
});
it('rejects changed files even at the right size and a tampered manifest', async () => {
	await serve({ file: 'assets/app.js' });
	expect(await verifyRelease(build, origin)).toMatchObject({
		state: 'mismatch',
		file: 'assets/app.js',
	});
	await serve({ proofChange: true });
	expect(await verifyRelease(build, origin)).toMatchObject({
		state: 'mismatch',
		file: 'build-proof.json',
	});
});
it('rejects a substituted page and refuses to fetch unsafe paths', async () => {
	await serve();
	expect(await verifyRelease(build, origin, undefined, undefined, () => false)).toMatchObject({
		state: 'mismatch',
		file: 'index.html',
	});
	const fetcher = await serve({ extra: { path: '../room', bytes: 1, sha256: 'a'.repeat(64) } });
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'invalid' });
	expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([
	{ creator: { login: 'someone', type: 'User' } },
	{ state: 'pending' },
	{ target_url: 'https://example.com/actions/runs/123' },
])('refuses an untrusted or missing CI record', async (record) => {
	const fetcher = await serve({ record });
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'unpublished' });
	expect(fetcher).toHaveBeenCalledTimes(1);
});
it('never contacts GitHub for unknown builds or reports success when offline', async () => {
	const fetcher = vi.fn(async () => new Response(null, { status: 403 }));
	vi.stubGlobal('fetch', fetcher);
	expect(await verifyRelease({}, origin)).toMatchObject({ state: 'unknown' });
	expect(fetcher).not.toHaveBeenCalled();
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'offline' });
});

it('retries a stale edge response but still checks the bytes from the matching release', async () => {
	const fetcher = await serve({ file: 'assets/app.js' });
	const normal = fetcher.getMockImplementation();
	let count = 0;
	fetcher.mockImplementation((url) => {
		if (url.endsWith('/assets/app.js') && !count++)
			return new Response('previous deployment', {
				headers: { 'X-VeilRoom-Build': 'd'.repeat(40) },
			});
		return normal(url);
	});
	expect(await verifyRelease(build, origin)).toMatchObject({
		state: 'mismatch',
		file: 'assets/app.js',
	});
	expect(count).toBe(2);
});

it('reports version skew separately when all responses are for another build', async () => {
	const fetcher = await serve();
	const normal = fetcher.getMockImplementation();
	fetcher.mockImplementation((url) =>
		url.endsWith('/build-proof.json')
			? new Response('other', { headers: { 'X-VeilRoom-Build': 'd'.repeat(40) } })
			: normal(url)
	);
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'changed' });
	expect(fetcher).toHaveBeenCalledTimes(5);
});

it('completes only after the expected deployment and every verified asset arrive', async () => {
	const fetcher = await serve();
	const normal = fetcher.getMockImplementation();
	let skew = true;
	fetcher.mockImplementation((url) => {
		if (url.endsWith('/build-proof.json') && skew) {
			skew = false;
			return new Response('retired', {
				headers: { 'X-VeilRoom-Build': 'd'.repeat(40) },
			});
		}
		return normal(url);
	});
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'match', total: 3 });
	expect(skew).toBe(false);
});

it('checks the live embedded program and stylesheet without requesting retired entry files', async () => {
	const entry = { script: 'a'.repeat(43) + '=', style: 'b'.repeat(43) + '=' };
	const fetcher = await serve({ entry });
	const page = vi.fn(async () => false);
	expect(await verifyRelease(build, origin, undefined, undefined, page)).toMatchObject({
		state: 'mismatch',
		file: 'index.html',
	});
	expect(page).toHaveBeenCalledWith('<html></html>', entry);
	page.mockResolvedValueOnce(true);
	expect(await verifyRelease(build, origin, undefined, undefined, page)).toMatchObject({
		state: 'match',
		latest: true,
	});
	expect(fetcher.mock.calls.some(([url]) => url.includes('/assets/'))).toBe(false);
	await serve({ entry: { script: 'invalid' } });
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'invalid' });
});

it('accepts identical shared assets with an older deployment marker only after a digest match', async () => {
	const fetcher = await serve();
	const normal = fetcher.getMockImplementation();
	fetcher.mockImplementation(async (url) => {
		const response = await normal(url);
		if (url.includes('/assets/')) response.headers.set('X-VeilRoom-Build', 'd'.repeat(40));
		return response;
	});
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'match', latest: true });
	expect(fetcher.mock.calls.filter(([u]) => u.includes('/assets/'))).toHaveLength(2);
});

it('retries changed bytes even at the expected length when a stale location answers', async () => {
	const fetcher = await serve();
	const normal = fetcher.getMockImplementation();
	let attempts = 0;
	fetcher.mockImplementation(async (url) => {
		if (url.endsWith('/assets/app.js') && attempts++ === 0)
			return new Response('export []', { headers: { 'X-VeilRoom-Build': 'a'.repeat(40) } });
		return normal(url);
	});
	expect(await verifyRelease(build, origin)).toMatchObject({ state: 'match' });
	expect(attempts).toBe(2);
});

async function serveEmbedded() {
	const identity = { ...build, embedded: true };
	const encode = (text) => new TextEncoder().encode(text);
	const css = 'p{display:block}';
	const style = { path: 'assets/app.css', bytes: css.length, sha256: await digest(encode(css)) };
	const template = {
		schema: 1,
		...identity,
		entry: { script: 'a'.repeat(43) + '=', style: 'b'.repeat(43) + '=' },
		files: [style, null],
	};
	const html = '<meta name="veilroom-proof" content="' + btoa(JSON.stringify(template)) + '">你好';
	const index = {
		path: 'index.html',
		sha256: await digest(encode(html)),
		bytes: encode(html).length,
	};
	const expected = await digest(encode(JSON.stringify({ ...template, files: [style, index] })));
	const fetcher = await serve({ record: { description: 'sha256:' + expected } });
	const normal = fetcher.getMockImplementation();
	let response = html;
	fetcher.mockImplementation((url) => {
		if (url === origin + '/') return new Response(response);
		if (url.endsWith('/assets/app.css')) return new Response(css);
		return normal(url);
	});
	return { identity, html, fetcher, replace: (value) => (response = value) };
}

it('uses the verified document for both its manifest and its live page check during edge skew', async () => {
	const { identity, html, fetcher } = await serveEmbedded();
	const page = vi.fn(async (doc) => doc === html);
	expect(await verifyRelease(identity, origin, undefined, undefined, page)).toMatchObject({
		state: 'match',
		total: 2,
	});
	expect(page).toHaveBeenCalledTimes(1);
	expect(fetcher.mock.calls.map(([url]) => url).filter((url) => url.startsWith(origin))).toEqual([
		origin + '/',
		origin + '/assets/app.css',
	]);
});

it('fails closed before fetching assets when the embedded document differs or the proof is missing', async () => {
	const { identity, html, fetcher, replace } = await serveEmbedded();
	replace(html + ' ');
	expect(await verifyRelease(identity, origin)).toMatchObject({
		state: 'mismatch',
		file: 'index.html',
	});
	replace('<html></html>');
	expect(await verifyRelease(identity, origin)).toMatchObject({ state: 'invalid' });
	expect(fetcher.mock.calls.map(([url]) => url).filter((url) => url.startsWith(origin))).toEqual([
		origin + '/',
		origin + '/',
	]);
});
