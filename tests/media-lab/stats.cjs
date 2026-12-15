const { chromium } = require('playwright-core'),
	assert = require('node:assert/strict'),
	fs = require('fs');
(async () => {
	const b = await chromium.launch({ executablePath: '/usr/bin/chromium', args: ['--no-sandbox'] });
	try {
		const page = await b.newPage({ locale: 'zh-CN' });
		page.setDefaultTimeout(6500);
		page.on('pageerror', (e) => console.log(e.name));
		const secret = fs.readFileSync('/run/secrets/operator', 'utf8');
		await page.goto('http://localhost/stats');
		await page.fill('#code', 'not-the-right-password');
		await page.click('#login-button');
		await page.waitForSelector('#login-error:not([hidden])');
		await page.fill('#code', secret);
		await page.click('#login-button');
		await page.waitForSelector('.node-policy');
		const body = await page.innerText('body');
		for (const value of [
			...fs.readFileSync('/tmp/lab-net', 'utf8').trim().split('\n'),
			secret,
			'media-edge',
			'ORIGIN_KEY',
		])
			assert(!body.includes(value));
		assert.equal(await page.locator('#cloud-report').isVisible(), false);
		page.on('dialog', (d) => d.accept());
		for (const next of ['drain', 'off', 'active']) {
			await page.locator('.node-policy select').first().selectOption(next);
			const wait = page.waitForResponse((r) => r.url().endsWith('/stats/api/nodes'));
			await page.locator('.node-policy button').first().click();
			const response = await wait;
			assert(response.ok());
			assert.equal((await response.json()).nodes[0].state, next);
			await page.waitForFunction(
				(s) => document.querySelector('#node-panel h3').textContent.includes(s),
				next
			);
		}
		await page.click('#lock');
		await page.waitForSelector('#login');
		assert.equal(await page.innerText('#node-panel'), '');
		console.log('PASS private stats, authentication, drain/off/active and logout');
	} finally {
		await b.close();
	}
})().catch((e) => {
	console.log(e.name);
	process.exitCode = 1;
});
