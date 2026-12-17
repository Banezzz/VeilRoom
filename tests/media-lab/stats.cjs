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
		await page.waitForSelector('#ops .ops-table');
		if (process.argv[2] === 'results') {
			const data = await page.evaluate(
				async (auth) =>
					(
						await fetch('/stats/api/usage', {
							method: 'POST',
							headers: { Authorization: 'Bearer ' + auth },
						})
					).json(),
				secret
			);
			assert.equal(data.nodes.length, 2);
			console.log(
				'observed',
				data.nodes.map((n) => [
					n.id,
					n.current?.measured,
					Object.values(n.history?.days || {}).map((d) => [d.turn, d.sfu, d.originTx]),
				]),
				data.activity?.events.map((e) => e.reason),
				data.activity?.routes.length
			);
			for (const node of data.nodes) {
				assert(node.current.measured, 'missing meter ' + node.id);
				const days = Object.values(node.history.days);
				assert(
					days.some((d) => d.turn > 0),
					'TURN counter ' + node.id
				);
				assert(
					days.some((d) => d.sfu > 0),
					'SFU counter ' + node.id
				);
				assert(
					days.some((d) => d.originTx > 0),
					'Origin counter ' + node.id
				);
			}
			assert(data.activity.events.some((e) => e.reason === 'off'));
			assert(data.activity.events.some((e) => e.reason === 'unreachable'));
			assert.equal(data.activity.routes.length, 0);
			for (const [label, n] of [
				['7d', 7],
				['30d', 30],
				['24h', 24],
			]) {
				await page.locator('#ops .segments').getByText(label, { exact: true }).click();
				assert.equal(await page.locator('#ops .ops-bars button').count(), n);
			}
			await page.setViewportSize({ width: 390, height: 844 });
			assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
			console.log('PASS per-path counters, failover reasons, mobile trends and teardown');
			return;
		}
		for (const value of [
			...fs.readFileSync('/tmp/lab-net', 'utf8').trim().split('\n'),
			secret,
			'media-edge',
			'ORIGIN_KEY',
		])
			assert(!body.includes(value));
		assert.equal(await page.locator('#cloud-report').isVisible(), false);
		page.on('dialog', (d) => d.accept());
		const gateway = page
			.locator('form.node-policy')
			.filter({ has: page.locator('[data-node-field="node/n1/state"]') });
		const capacity = gateway.locator('[data-node-field="node/n1/capacity"]');
		const original = await capacity.inputValue();
		for (const next of ['drain', 'off', 'active']) {
			await gateway.locator('select').selectOption(next);
			const limit = next === 'active' ? original : '180';
			await capacity.fill(limit);
			const wait = page.waitForResponse((r) => r.url().endsWith('/stats/api/nodes'));
			await gateway.locator('button:not([type="button"])').click();
			const response = await wait;
			assert(response.ok());
			const node = (await response.json()).nodes.find((n) => n.id === 'n1');
			assert.equal(node.state, next);
			assert.equal(node.originState, 'active');
			assert.equal(node.capacity, Number(limit));
			assert(Number.isFinite(node.turnLoad));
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
	console.log(
		e.name,
		e.stack?.split('\n').find((l) => l.includes('stats.cjs')),
		e.message?.split('\n')[0].slice(0, 65)
	);
	process.exitCode = 1;
});
