// Exercise the actual signed fetch with the deployed compatibility settings.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { unstable_dev, unstable_readConfig } from 'wrangler';
import { mac } from '../shared/media-gateway.js';

const { compatibility_date, compatibility_flags } = unstable_readConfig({
	config: 'wrangler.toml',
});
const key = randomBytes(32).toString('hex');
let redirect = false;
let followed = false;
const gateway = createServer(async (req, res) => {
	if (req.url === '/unexpected') followed = true;
	if (redirect && !followed) {
		res.writeHead(307, { Location: '/unexpected' });
		res.end();
		return;
	}
	let body = '';
	for await (const chunk of req) body += chunk;
	const ok =
		req.method === 'POST' &&
		req.url === '/v1/control' &&
		req.headers['x-veil-mac'] === mac(key, body) &&
		req.headers['cache-control'] === 'no-store' &&
		JSON.parse(body).payload.op === 'health';
	res.end(JSON.stringify({ ok }));
});
const dir = mkdtempSync(join(tmpdir(), 'veilroom-runtime-'));
let worker;
try {
	gateway.listen(0, '127.0.0.1');
	await once(gateway, 'listening');
	const config = join(dir, 'wrangler.json');
	writeFileSync(
		config,
		JSON.stringify({ name: 'gateway-check', compatibility_date, compatibility_flags })
	);
	worker = await unstable_dev(resolve('tests/media-lab/probe.mjs'), {
		config,
		ip: '127.0.0.1',
		port: 0,
		local: true,
		persist: false,
		logLevel: 'error',
		vars: { TEST_KEY: key, TEST_URL: 'http://127.0.0.1:' + gateway.address().port },
		experimental: { disableExperimentalWarning: true, disableDevRegistry: true },
	});
	const result = await (await worker.fetch('/')).text();
	if (result !== 'verified') throw Error('Check media control fetch options in workerd: ' + result);
	redirect = true;
	const denied = await worker.fetch('/');
	if (followed || denied.status !== 500 || (await denied.text()) !== 'Media service unavailable')
		throw Error('Media control must reject redirects without forwarding credentials.');
	console.log('Signed media gateway request verified in workerd (' + compatibility_date + ').');
} finally {
	await worker?.stop();
	gateway.close();
	rmSync(dir, { recursive: true, force: true });
}
