// node scripts/verify-online-invites.mjs http://127.0.0.1:8787
// Requires a built local Worker and isolated Chromium / WebKit installations.
// Do not print browser errors or record traces: even a selector failure may
// contain a full invitation URL. Only synthetic names and credentials are used.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const random = () => randomBytes(12).toString('hex');
const room = random(),
	password = random();
const privateValues = new Set([room, password]);
const sheet = '.invite-sheet[open]';
const submit = sheet + ' form .primary';
const names = ['HostQA', 'WebQA', 'ChromeQA', 'VisitorQA', 'RaceA', 'RaceB', 'RedeemQA'];
const faults = new Set();
let phase = 'validate local Worker URL';
let chrome, webkit, origin;

function checkPrivateData(value) {
	if ([...privateValues].some((secret) => value.includes(secret)))
		faults.add('private data in transport');
}

async function tab(browser, link = null, paste = false) {
	// A new browser context per visitor prevents storage or room state reuse.
	const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
	page.setDefaultTimeout(18000);
	let confirmed = !link;
	page.on('pageerror', () => faults.add('uncaught page error'));
	page.on('websocket', (ws) => {
		checkPrivateData(ws.url());
		ws.on('framesent', ({ payload }) => checkPrivateData(payload));
		if (!confirmed) faults.add('connection before confirmation');
	});
	await page.route('**/*', (route) => {
		const value = route.request().url();
		checkPrivateData(value);
		const body = route.request().postDataBuffer();
		if (body) checkPrivateData(body);
		return new URL(value).origin === origin ? route.continue() : route.abort();
	});
	await page.addInitScript(() => {
		Object.defineProperty(navigator, 'clipboard', { value: undefined });
		// Deny all capture; this test never enters a media call.
		const deny = async () => {
			window.captureRequested = true;
			throw new DOMException('No devices for invitation test', 'NotAllowedError');
		};
		if (navigator.mediaDevices) {
			navigator.mediaDevices.getUserMedia = deny;
			navigator.mediaDevices.getDisplayMedia = deny;
		}
	});
	await page.goto(link && !paste ? link : origin);
	if (link) {
		if (paste) {
			await page.click('[data-tab=join]');
			await page.fill('.invite-paste', link);
			await page.click('.door-invite button');
			assert(!(await page.inputValue('.invite-paste')), 'Uncleared paste field');
		}
		await page.waitForSelector(sheet);
		assert(!new URL(page.url()).hash, 'Uncleared invitation fragment');
	}
	return {
		page,
		async confirm(name) {
			await page.fill(sheet + ' [name=nickname]', name);
			confirmed = true;
			await page.click(submit);
			return outcome(page);
		},
	};
}

async function outcome(page) {
	const answer = await page.waitForFunction(() => {
		const form = document.querySelector('.invite-sheet[open]');
		if (!form) return document.querySelector('#chat-container')?.offsetWidth ? 'joined' : false;
		if (form.querySelector('form .primary')?.disabled) return false;
		if (form.querySelector('input[name=password]')) return 'password';
		const status = form.querySelector('[role=status]')?.textContent || '';
		return /expired|revoked|already used|short link unavailable|sender offline/i.test(status)
			? 'rejected'
			: false;
	});
	return answer.jsonValue();
}

async function menu(page, action) {
	await page.click('#more-btn');
	await page.click('#more-menu [data-action=' + action + ']');
}

async function share(page, { visitor = false, once = false } = {}) {
	await page.waitForSelector('#call-toggle:enabled', { state: 'attached' });
	await menu(page, 'share');
	await page.waitForSelector('#create-invite');
	if (visitor) {
		assert(await page.isHidden(sheet + ' [name=include]'), 'Visitor can include a password');
	} else {
		await page.selectOption(sheet + ' [name=kind]', 'chat');
		await page.setChecked(sheet + ' [name=once]', once);
		assert(await page.isChecked(sheet + ' [name=include]'), 'Missing encrypted credentials');
	}
	await page.click('#create-invite');
	await page.waitForSelector('#invite-url');
	assert.equal(await page.inputValue('#invite-format'), 'short');
	const read = async (short) => {
		const link = await page.inputValue('#invite-url');
		const url = new URL(link);
		assert(link === origin + '/' + url.hash, 'Invitation must stay in the fragment');
		assert(
			short ? /^#i=[A-Za-z0-9_-]{44}$/.test(url.hash) : /^#invite=[A-Za-z0-9_-]+$/.test(url.hash),
			'Unexpected invitation format'
		);
		assert(!link.includes(password) && !link.includes(room), 'Plain room details in invitation');
		privateValues.add(url.hash.slice(url.hash.indexOf('=') + 1));
		return link;
	};
	const short = await read(true);
	await page.selectOption('#invite-format', 'full');
	const full = await read(false);
	await page.selectOption('#invite-format', 'short');
	assert((await read(true)) === short, 'Switching formats replaced the invitation');
	await page.click(sheet + ' .dismiss');
	await page.waitForSelector(sheet, { state: 'detached' });
	return { short, full };
}

async function verifyPeer(host, visitor, name) {
	await visitor.waitForSelector('#member-list .member-verify-btn', { state: 'attached' });
	await host.waitForFunction(
		(nickname) =>
			[...document.querySelectorAll('#member-list [data-safety-number]')].some(
				(el) => el.querySelector('.member-name')?.textContent === nickname
			),
		name
	);
	assert(!(await visitor.evaluate(() => window.captureRequested)), 'Invitation started capture');
}

async function rejectLink(browser, link) {
	const client = await tab(browser, link);
	assert.equal(await client.confirm(names[6]), 'rejected');
	assert(await client.page.isHidden('#chat-container'));
	assert(!(await client.page.evaluate(() => window.captureRequested)));
	await client.page.close();
}

async function run() {
	const args = process.argv.slice(2);
	const url = new URL(args[0] === '--url' ? args[1] : args[0] || 'http://127.0.0.1:8787');
	assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
	assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
	assert(url.pathname === '/' && !url.search && !url.hash);
	origin = url.origin;
	phase = 'launch local browsers';
	const pw = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
	chrome = await pw.chromium.launch(
		process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}
	);
	webkit = await pw.webkit.launch();
	phase = 'create encrypted room';
	const { page: host } = await tab(chrome);
	await host.fill('#userName', names[0]);
	await host.fill('#roomName', room);
	await host.fill('#password', password);
	await host.click('#login-form .login-btn');
	phase = 'generate short and full invitation';
	const reusable = await share(host);
	console.log(
		'PASS switch formats without replacing link. Short URL length',
		reusable.short.length
	);

	phase = 'dismiss preview without redeeming';
	const preview = await tab(chrome, reusable.short);
	await preview.page.click(sheet + ' .dismiss');
	await preview.page.waitForSelector(sheet, { state: 'detached' });
	await preview.page.close();

	phase = 'WebKit short link after inviter closes sheet';
	const guest = await tab(webkit, reusable.short);
	assert.equal(await guest.confirm(names[1]), 'joined');
	await verifyPeer(host, guest.page, names[1]);
	phase = 'Chromium manual full-link entry';
	const full = await tab(chrome, reusable.full, true);
	assert.equal(await full.confirm(names[2]), 'joined');
	await verifyPeer(host, full.page, names[2]);
	console.log('PASS WebKit short invitation, full-link paste and encrypted member handshakes');

	phase = 'guest room-name-only link';
	const guestLink = await share(guest.page, { visitor: true });
	const visitor = await tab(chrome, guestLink.short, true);
	assert.equal(await visitor.confirm(names[3]), 'password');
	const input = sheet + ' input[name=password]';
	assert(!(await visitor.page.inputValue(input)), 'Password supplied by guest invitation');
	await visitor.page.fill(input, password);
	await visitor.page.click(submit);
	assert.equal(await outcome(visitor.page), 'joined');
	await verifyPeer(host, visitor.page, names[3]);

	phase = 'guest issuer leaves';
	await menu(guest.page, 'exit');
	await guest.page.waitForSelector('#login-form .login-btn');
	await rejectLink(chrome, guestLink.short);
	console.log('PASS guest password boundary, short paste and issuer exit');
	for (const page of [guest.page, visitor.page, full.page]) await page.close();

	phase = 'changed short token does not consume the genuine invitation';
	const single = await share(host, { once: true });
	const changed = single.short.slice(0, -1) + (single.short.endsWith('A') ? 'B' : 'A');
	privateValues.add(new URL(changed).hash.slice(3));
	await rejectLink(chrome, changed);
	console.log('PASS changed short token rejected');

	phase = 'simultaneous one-use redemption';
	const racers = await Promise.all([tab(chrome, single.short), tab(webkit, single.short, true)]);
	const outcomes = await Promise.all(racers.map((r, i) => r.confirm(names[4 + i])));
	assert.deepEqual([...outcomes].sort(), ['joined', 'rejected']);
	const winner = outcomes.indexOf('joined');
	await verifyPeer(host, racers[winner].page, names[4 + winner]);
	await rejectLink(chrome, single.full);
	await rejectLink(webkit, single.short);
	console.log('PASS one winner across concurrent short redemptions, full replay rejected');
	for (const r of racers) await r.page.close();

	phase = 'replace a previously shared invitation';
	const replaced = await share(host);
	const revoked = await share(host);
	assert(replaced.short !== revoked.short, 'New invitation reused the prior token');
	await rejectLink(chrome, replaced.short);
	await rejectLink(webkit, replaced.full);
	console.log('PASS generating a replacement retires both previous formats');

	phase = 'revoke invitation';
	await menu(host, 'share');
	await host.click('#revoke-invite');
	await host.waitForSelector('#revoke-invite', { state: 'hidden' });
	await host.click(sheet + ' .dismiss');
	await rejectLink(chrome, revoked.short);
	await rejectLink(webkit, revoked.full);
	console.log('PASS revoked short and full links');

	phase = 'issuer leaves with an unused short link';
	const unused = await share(host);
	await menu(host, 'exit');
	await host.waitForSelector('#login-form .login-btn');
	await rejectLink(chrome, unused.short);
	assert(!(await host.evaluate(() => window.captureRequested)));
	assert(!faults.size, [...faults].join(', '));
	console.log('PASS issuer cleanup, no pre-confirmation connections or private request URLs');
}

try {
	await run();
} catch (error) {
	// Playwright call logs and assertion dumps can contain invitation material.
	const category =
		error?.name === 'TimeoutError'
			? 'timeout'
			: error instanceof assert.AssertionError
				? 'assertion'
				: 'error';
	console.error('FAIL', phase, category, ...faults);
	process.exitCode = 1;
} finally {
	await Promise.allSettled([chrome?.close(), webkit?.close()]);
}
