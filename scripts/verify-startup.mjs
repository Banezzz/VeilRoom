// Run against a locally built Worker. A failed SRI check must not leave an
// empty or unstyled room, and retry must keep the private invitation fragment.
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
try {
	for (const name of ['chromium', 'webkit', 'firefox']) {
		const browser = await pw[name].launch(browserOptions(name, dir));
		try {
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
