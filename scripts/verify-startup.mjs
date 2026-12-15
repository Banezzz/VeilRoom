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
				let attempts = 0;
				await page.route(
					(url) => url.pathname.startsWith('/assets/index-') && url.pathname.endsWith('.' + type),
					(route) => {
						if (++attempts > 2) return route.continue();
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
				assert.equal(attempts, 3);
				assert.equal(await page.evaluate(() => window.wrongRelease), undefined);
				assert.equal(new URL(page.url()).hash, url.hash);
				assert(await page.isHidden('#startup-retry'));
				console.log('PASS', name, type, 'retry and fragment retention');
				await page.close();
			}
		} finally {
			await browser.close();
		}
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
