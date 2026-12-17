// Run against a locally built Worker. For the standalone Docker/SRI
// deployment, pass --external after the local URL.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserOptions } from './browser-test-options.mjs';

const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const dir = mkdtempSync(join(tmpdir(), 'vr-startup-'));
const url = new URL(process.argv[2] || 'http://127.0.0.1:8787');
assert(['127.0.0.1', 'localhost'].includes(url.hostname));
url.hash = 'fragment-check';
// Production entries must work even if every subrequest for executable
// startup code would reach a location with an incompatible asset manifest.
async function checkDocument(browser, name, admin) {
	const page = await browser.newPage();
	page.setDefaultTimeout(10000);
	const target = new URL(admin ? '/stats' : '/', url);
	target.hash = url.hash;
	const missing = [];
	const failures = [];
	page.on('pageerror', (error) => failures.push(error.name));
	await page.route(
		(u) => u.origin === url.origin && /\.(?:js|css)$/.test(u.pathname),
		(route) => {
			missing.push(route.request().resourceType());
			return route.fulfill({ status: 404, body: '' });
		}
	);
	const ready = () =>
		admin
			? page.waitForFunction(() => typeof document.querySelector('#login')?.onsubmit === 'function')
			: page.waitForSelector('#login-form .login-btn');
	const response = await page.goto(target.href);
	await ready();
	assert.equal(new URL(page.url()).hash, url.hash);
	const policy = response.headers()['content-security-policy'];
	const scriptPolicy = policy.match(/(?:^|;\s*)script-src ([^;]+)/)?.[1];
	assert.match(scriptPolicy, /'sha256-[\w+/]{43}='/);
	assert(!/unsafe-inline|unsafe-eval|blob:|data:/.test(scriptPolicy));
	if (admin) assert.match(policy, /style-src 'self' 'sha256-[\w+/]{43}='/);
	else
		assert(
			await page.evaluate(() => {
				const style = document.querySelector('#veilroom-styles');
				return (
					style?.sheet && getComputedStyle(document.documentElement).getPropertyValue('--vr-ink')
				);
			})
		);
	const original = await response.text();
	assert(
		!/<script[^>]+\bsrc=|<link[^>]+rel="(?:stylesheet|modulepreload)"/i.test(
			original.split('<script type="module">')[0]
		)
	);
	// Keep the original CSP and change a single program. Neither the marker
	// nor the rest of that program may run.
	let tamper = true;
	await page.route(
		(u) => u.pathname === target.pathname && u.origin === url.origin,
		(route) =>
			tamper
				? route.fulfill({
						contentType: 'text/html; charset=utf-8',
						headers: { 'content-security-policy': policy },
						body: original.replace(
							'<script type="module">',
							'<script type="module">window.wrongRelease=true;'
						),
					})
				: route.continue()
	);
	await page.reload();
	assert.equal(await page.evaluate(() => window.wrongRelease), undefined);
	if (admin) {
		assert.equal(await page.evaluate(() => document.querySelector('#login').onsubmit), null);
	} else {
		assert(await page.isHidden('#login-form .login-btn'));
		tamper = false;
		await page.click('#startup-retry button');
		await ready();
		assert.equal(new URL(page.url()).hash, url.hash);
	}
	assert.deepEqual(missing, []);
	assert.deepEqual(failures, []);
	console.log('PASS', name, target.pathname, 'self-contained entry and tamper rejection');
	await page.close();
}

try {
	for (const name of ['chromium', 'webkit', 'firefox']) {
		const browser = await pw[name].launch(browserOptions(name, dir));
		try {
			if (!process.argv.includes('--external')) {
				await checkDocument(browser, name, false);
				await checkDocument(browser, name, true);
				continue;
			}
			for (const type of ['js', 'css']) {
				const page = await browser.newPage();
				page.setDefaultTimeout(12000);
				const attempts = new Set();
				await page.route(
					(url) => url.pathname.startsWith('/assets/index-') && url.pathname.endsWith('.' + type),
					(route) => {
						const query = new URL(route.request().url()).search;
						attempts.add(query);
						if (query === '?retry=2') return route.continue();
						return route.fulfill({
							contentType: type === 'js' ? 'text/javascript' : 'text/css',
							body: type === 'js' ? 'window.wrongRelease=true' : ':root{--vr-ink:red}',
						});
					}
				);
				await page.goto(url.href);
				const login = page.locator('#login-form .login-btn');
				assert(await login.isHidden());
				await login.waitFor();
				assert.deepEqual([...attempts], ['', '?retry=1', '?retry=2']);
				assert.equal(await page.evaluate(() => window.wrongRelease), undefined);
				assert.equal(new URL(page.url()).hash, url.hash);
				assert(await page.isHidden('#startup-retry'));
				console.log('PASS', name, type, 'retry and fragment retention');
				await page.close();
			}
			const page = await browser.newPage();
			let blocked = true;
			// WebKit may speculatively fetch the initial script twice. Count
			// explicit application retries by their distinct attempt URLs.
			const requests = [];
			await page.route('**/assets/index-*.js*', (route) => {
				if (!blocked) return route.continue();
				const query = new URL(route.request().url()).search;
				if (query) requests.push(query);
				return route.fulfill({
					contentType: 'text/html',
					body: '<!doctype html><title>Retired</title>',
				});
			});
			await page.goto(url.href);
			await page.waitForTimeout(6500);
			assert.deepEqual(requests, ['?retry=1', '?retry=2', '?retry=3']);
			assert(await page.isHidden('#login-form .login-btn'));
			blocked = false;
			await page.click('#startup-retry button');
			await page.waitForSelector('#login-form .login-btn', { timeout: 12000 });
			assert.equal(new URL(page.url()).hash, url.hash);
			console.log('PASS', name, 'bounded retries and manual recovery');
		} finally {
			await browser.close();
		}
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
