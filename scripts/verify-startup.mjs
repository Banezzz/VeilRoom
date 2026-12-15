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
				await page.route(
					'**/assets/index-*.' + type,
					(route) =>
						route.fulfill({
							contentType: type === 'js' ? 'text/javascript' : 'text/css',
							body: '/* incomplete asset */',
						}),
					{ times: 1 }
				);
				await page.goto(url.href);
				const login = page.locator('#login-form .login-btn');
				assert(await login.isHidden());
				await page.click('#startup-retry button');
				await login.waitFor();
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
