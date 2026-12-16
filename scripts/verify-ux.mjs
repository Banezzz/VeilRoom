// Local-only browser regression tests with synthetic rooms. Do not capture
// screenshots, request URLs or Playwright traces containing invitation data.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const url = new URL(process.argv[2] || 'http://127.0.0.1:8787');
assert(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
assert(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password);
assert(url.pathname === '/' && !url.hash && !url.search);
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch(
	process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {}
);
const room = randomBytes(10).toString('hex');
const password = randomBytes(16).toString('hex');
const input = '.input-message-input-init';
const errors = new Set();
let phase = 'startup';

async function page(phone = false) {
	const p = await browser.newPage({
		locale: 'en-US',
		viewport: phone ? { width: 375, height: 667 } : { width: 1250, height: 760 },
		hasTouch: phone,
		isMobile: phone,
	});
	p.setDefaultTimeout(12000);
	p.on('pageerror', (e) => errors.add(e.name));
	await p.route('**/*', (r) =>
		new URL(r.request().url()).origin === url.origin ? r.continue() : r.abort()
	);
	return p;
}
async function join(p, name) {
	await p.goto(url.origin);
	await p.fill('#userName', name);
	await p.fill('#roomName', room);
	await p.fill('#password', password);
	await p.click('#login-form .login-btn');
	await p.waitForSelector('#call-toggle');
}
async function invite(p) {
	await p.click('#more-btn');
	await p.click('#more-menu [data-action=share]');
	await p.click('#create-invite');
	await p.waitForSelector('#invite-url');
	await p.evaluate(() => {
		const url = document.querySelector('#invite-url').value;
		Object.defineProperty(document, 'hidden', { value: true, configurable: true });
		document.dispatchEvent(new Event('visibilitychange'));
		delete document.hidden;
		document.dispatchEvent(new Event('visibilitychange'));
		if (
			!url ||
			document.querySelector('#invite-url').value ||
			document.querySelector('.invite-result canvas').width
		)
			throw Error('Not concealed');
		document.querySelector('#invite-reveal').click();
		if (document.querySelector('#invite-url').value !== url) throw Error('Changed on reveal');
	});
	await p.click('.invite-sheet .dismiss');
}
async function stats() {
	const p = await page();
	const node = {
		id: 'n1',
		ok: true,
		state: 'active',
		load: 0.3,
		mbps: 1,
		loss: 0,
		turn: true,
		sfu: true,
		weight: 1,
		maxSessions: 20,
		capacity: 120,
		limitGB: 1000,
		usedGB: 1,
		rooms: 0,
		sessions: 0,
		jitter: 1,
		ms: 2,
	};
	await p.route('**/stats/api/usage', (r) =>
		r.fulfill({ json: { mode: 'self-hosted', nodes: [node] } })
	);
	await p.goto(url.origin + '/stats');
	await p.fill('#code', 'fixture-only');
	await p.click('#login-button');
	const fields = p.locator('#node-panel .node-policy input');
	await fields.first().fill('3');
	node.maxSessions = 25;
	await p.click('#refresh');
	await p.waitForFunction(
		() => document.querySelectorAll('#node-panel .node-policy input')[1]?.value === '25'
	);
	assert.equal(await fields.first().inputValue(), '3');
	await p.click('#language');
	assert.equal(await fields.first().inputValue(), '3');
	await p.click('#lock');
	await p.fill('#code', 'fixture-only');
	await p.click('#login-button');
	assert.equal(await fields.first().inputValue(), '1');
	await p.close();
}
try {
	const locked = await page();
	await locked.addInitScript(() =>
		Object.defineProperty(window, 'localStorage', {
			get() {
				throw new DOMException('No storage', 'SecurityError');
			},
		})
	);
	await locked.goto(url.origin + '/#i=abc');
	await locked.waitForSelector('.invite-sheet [role=alert]');
	assert.equal(await locked.locator('.invite-sheet form').count(), 0);
	assert(!new URL(locked.url()).hash);
	await locked.click('.invite-sheet button');
	await locked.waitForSelector('#userName');
	await locked.close();
	console.log('PASS storage unavailable and malformed invitation');
	phase = 'invite protection';
	const a = await page(true),
		b = await page();
	await a.addInitScript(() => {
		window.testNotices = [];
		window.Notification = class {
			static permission = 'granted';
			static async requestPermission() {
				return 'granted';
			}
			constructor(title, options) {
				window.testNotices.push([title, options.body]);
			}
			close() {}
		};
	});
	await join(a, 'Alice');
	await invite(a);
	phase = 'desktop notifications';
	await a.click('#mobile-menu-btn');
	await a.click('#settings-btn');
	await a.click('label[for=settings-notify]');
	await a.waitForSelector('#settings-notify-preview:enabled', { state: 'attached' });
	const exposed = () =>
		a.evaluate(() =>
			['text', 'file', 'private text', 'private file'].map((type) => {
				const before = window.testNotices.length;
				window.notifyMessage('test-group', type, 'test-item', 'test-sender');
				if (window.testNotices.length !== before + 1) throw Error('Unexpected notification count');
				return window.testNotices.at(-1).some((value) => value.includes('test-'));
			})
		);
	assert.deepEqual(await exposed(), [false, false, false, false]);
	await a.click('label[for=settings-notify-preview]');
	assert.deepEqual(await exposed(), [true, true, false, false]);
	await a.click('label[for=settings-notify]');
	await a.keyboard.press('Escape');
	await a.waitForSelector('#settings-sidebar', { state: 'hidden' });
	console.log('PASS notifications opt in to public previews only');
	await join(b, 'Bob');
	await b.waitForSelector('#member-list .member-verify-btn');
	await a.waitForSelector('#member-list .member-verify-btn', { state: 'attached' });
	phase = 'member drawer';
	await a.click('#more-btn');
	await a.keyboard.press('Escape');
	await a.waitForSelector('#more-menu', { state: 'hidden' });
	assert(await a.locator('#more-btn').evaluate((e) => e === document.activeElement));
	await a.fill(input, 'group draft');
	await a.click('#mobile-menu-btn');
	await a.click('.join-room');
	await a.fill('#userName-modal', 'Alice');
	await a.fill('#roomName-modal', room + '2');
	await a.fill('#password-modal', password);
	await a.click('#login-form-modal .login-btn');
	await a.waitForSelector('.login-modal', { state: 'detached' });
	await a.waitForSelector('#sidebar.mobile-open', { state: 'detached' });
	assert.equal((await a.innerText(input)).trim(), '');
	await a.fill(input, 'other room');
	await a.click('#mobile-menu-btn');
	await a.locator('#room-list .room').first().click();
	await a.waitForSelector('#sidebar.mobile-open', { state: 'detached' });
	assert.equal((await a.innerText(input)).trim(), 'group draft');
	await a.click('#mobile-info-btn');
	await a.waitForSelector('#rightbar.mobile-open');
	assert(await a.locator(input).evaluate((e) => !!e.closest('[inert]')));
	await a.keyboard.press('Escape');
	await a.waitForSelector('#rightbar.mobile-open', { state: 'detached' });
	await a.click('#mobile-info-btn');
	const peer = a.locator('#member-list .member-name').filter({ hasText: 'Bob' });
	await peer.click();
	await a.waitForSelector('#rightbar.mobile-open', { state: 'detached' });
	assert.equal((await a.innerText(input)).trim(), '');
	phase = 'private draft isolation';
	await a.fill(input, 'private draft');
	await a.click('.note-audience');
	assert.equal((await a.innerText(input)).trim(), 'group draft');
	await a.click('#mobile-info-btn');
	await peer.click();
	assert.equal((await a.innerText(input)).trim(), 'private draft');
	await b.click('#more-btn');
	await b.click('#more-menu [data-action=exit]');
	await a.waitForFunction(() =>
		document.querySelector('.note-audience')?.textContent.includes('Back to group')
	);
	assert.equal((await a.innerText(input)).trim(), 'private draft');
	await a.click('.note-audience');
	assert.equal((await a.innerText(input)).trim(), 'group draft');
	console.log('PASS invitation concealment, inert drawers, draft isolation and disconnect');
	await b.close();
	await a.close();
	phase = 'dashboard';
	await stats();
	assert(!errors.size);
	console.log('PASS dashboard refresh, language change and sign-out');
} catch (e) {
	console.error('FAIL', phase, e.name, ...errors);
	process.exitCode = 1;
} finally {
	await browser.close();
}
