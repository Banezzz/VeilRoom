// Local-only browser regression tests with synthetic rooms. Do not capture
// screenshots, request URLs or Playwright traces containing invitation data.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
async function verifyRoomSwitch() {
	const host = await page();
	const other = await page();
	await join(other, 'Other');
	await host.goto(url.origin);
	const source = readFileSync('.agents/skills/verify-veilroom/scripts/verify-calls.mjs', 'utf8');
	const start = source.indexOf('function syntheticDevices');
	const end = source.indexOf('const click = (page, id)', start);
	assert(start >= 0 && end > start);
	await host.evaluate('(' + source.slice(start, end) + ')()');
	await host.click('.room-policy-open');
	await host.selectOption('#room-expiry', 'leave');
	await host.selectOption('#room-mode', 'direct');
	await host.click('.room-policy [value=apply]');
	await host.fill('#userName', 'Switch');
	await host.fill('#roomName', room + '4');
	await host.fill('#password', password);
	await host.click('#login-form .login-btn');
	await host.click('#call-toggle');
	await host.waitForSelector('#call-ready');
	await host.check('#call-consent');
	await host.click('#call-join');
	await host.waitForSelector('#call-panel[data-phase=active]');
	await host.click('#call-toggle');
	await host.fill(input, 'keep before switch');
	await host.keyboard.press('Enter');
	await host.click('.join-room');
	await host.fill('#userName-modal', 'Switch');
	await host.fill('#roomName-modal', room);
	await host.fill('#password-modal', password + 'x');
	await host.click('#login-form-modal .login-btn');
	await host.waitForFunction(() =>
		document.querySelector('#login-form-modal .login-btn')?.textContent.includes('Check password')
	);
	assert.equal(await host.getAttribute('#call-panel', 'data-phase'), 'active');
	assert.equal(await host.locator('#room-list .room').count(), 1);
	assert((await host.innerText('#chat-area')).includes('keep before switch'));
	await host.fill('#password-modal', password);
	await host.click('#login-form-modal .login-btn');
	await host.waitForSelector('.login-modal', { state: 'detached' });
	await host.waitForSelector('.member-verify-btn');
	await host.fill(input, 'after switch');
	await host.keyboard.press('Enter');
	await other.waitForFunction(() =>
		document.querySelector('#chat-area').innerText.includes('after switch')
	);
	await host.locator('#room-list .room').first().click();
	assert.equal(await host.getAttribute('#call-panel', 'data-phase'), 'idle');
	assert(!(await host.innerText('#chat-area')).includes('keep before switch'));
	await host.close();
	await other.close();
}

async function interruptedJoin(p) {
	await p.routeWebSocket('**/*', () => {});
	for (const method of ['escape', 'button']) {
		await p.click('#mobile-menu-btn');
		await p.click('.join-room');
		await p.fill('#userName-modal', 'Alice');
		await p.fill('#roomName-modal', room + '3');
		await p.fill('#password-modal', password);
		await p.click('#login-form-modal .login-btn');
		await p.waitForSelector('#login-form-modal .login-btn:disabled');
		assert.equal(await p.locator('#room-list .room').count(), 2);
		if (method === 'escape') await p.keyboard.press('Escape');
		else await p.click('.login-modal-close');
		await p.waitForSelector('.login-modal', { state: 'detached' });
		assert.equal(await p.locator('#room-list .room').count(), 2);
		assert.equal((await p.innerText(input)).trim(), 'other room');
	}
}

async function pasteWhileDecoding(sender, recipient) {
	// Stall precisely the second read instead of guessing a machine's decode time.
	await sender.evaluate(() => {
		const read = FileReader.prototype.readAsDataURL;
		let count = 0;
		FileReader.prototype.readAsDataURL = function (file) {
			if (++count !== 2) return read.call(this, file);
			FileReader.prototype.readAsDataURL = read;
			window.finishImage = () => read.call(this, file);
		};
	});
	for (const color of ['red', 'blue']) {
		await sender.evaluate(async (color) => {
			const canvas = document.createElement('canvas');
			const ctx = canvas.getContext('2d');
			ctx.fillStyle = color;
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			const file = await new Promise((resolve) => canvas.toBlob(resolve));
			const dt = new DataTransfer();
			dt.items.add(new File([file], 'test.png', { type: 'image/png' }));
			document
				.querySelector('.input-message-input-init')
				.dispatchEvent(
					new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
				);
		}, color);
		if (color === 'red') await sender.waitForSelector('.input-image-preview');
	}
	await sender.locator(input).press('Enter');
	await sender.evaluate(() => window.finishImage());
	await sender.waitForFunction(
		() => document.querySelectorAll('.input-image-preview').length === 2
	);
	assert.equal(await sender.locator('#chat-area .bubble-img').count(), 0);
	await sender.click('.send-message-btn');
	await recipient.waitForFunction(
		() => document.querySelectorAll('#chat-area .bubble-img').length === 2
	);
	assert.equal(await sender.locator('.input-image-preview').count(), 0);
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
	await p.clock.install();
	await p.goto(url.origin + '/stats');
	await p.evaluate(() => {
		window.alertCount = 0;
		window.Notification = class {
			static permission = 'granted';
			static async requestPermission() {
				return 'granted';
			}
			constructor() {
				window.alertCount++;
			}
		};
	});
	await p.fill('#code', 'fixture-only');
	await p.click('#login-button');
	const fields = p.locator('#node-panel .node-policy input');
	await p.check('#auto');
	await fields.first().fill('3');
	node.rooms = 42;
	await p.clock.fastForward(61000);
	await p.waitForFunction(() =>
		document.querySelector('#node-panel dl').textContent.includes('42 /')
	);
	assert(await fields.first().evaluate((e) => e === document.activeElement));
	assert.equal(await fields.first().inputValue(), '3');
	node.maxSessions = 25;
	await p.click('#refresh');
	await p.waitForFunction(
		() => document.querySelectorAll('#node-panel .node-policy input')[1]?.value === '25'
	);
	assert.equal(await fields.first().inputValue(), '3');
	await p.click('#notify');
	await p.waitForFunction(() => window.alertCount === 1);
	await p.click('#language');
	assert.equal(
		await p.evaluate(() => window.alertCount),
		1,
		'Changing language must not repeat the same alert'
	);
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
	await locked.goto(url.origin);
	await locked.waitForSelector('#userName');
	await locked.goto(url.origin + '/#i=abc');
	await locked.waitForSelector('.invite-sheet [role=alert]');
	assert.equal(await locked.locator('.invite-sheet form').count(), 0);
	assert(!new URL(locked.url()).hash);
	await locked.click('.invite-sheet button');
	await locked.waitForSelector('#userName');
	await locked.click('[data-tab=join]');
	await locked.fill('.invite-paste', url.origin + '/#i=abc');
	await locked.click('#door-lang');
	assert.equal(await locked.inputValue('.invite-paste'), url.origin + '/#i=abc');
	assert(await locked.isHidden('#roomName'));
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
	await a.setViewportSize({ width: 920, height: 560 });
	await a.waitForSelector('#settings-sidebar.open:not([inert])');
	await a.setViewportSize({ width: 375, height: 667 });
	await a.waitForSelector('#settings-sidebar.mobile-open:not([inert])');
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
	phase = 'pending image batch';
	await pasteWhileDecoding(b, a);
	console.log('PASS delayed image stays attached and both images arrive once');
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
	await interruptedJoin(a);
	console.log('PASS interrupted third-room entry restores the second draft');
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
	phase = 'attachment isolation';
	await a.click('.chat-attach-btn');
	await a.waitForSelector('.file-upload-modal.show');
	assert(
		await a.locator('.file-upload-modal').evaluate((el) => el.matches(':modal')),
		'Use showModal() for the file picker to prevent background sends.'
	);
	assert((await a.innerText('.file-upload-modal')).includes('Bob'));
	await a.setInputFiles('#file-upload-input', {
		name: 'first.txt',
		mimeType: 'text/plain',
		buffer: Buffer.from('one'),
	});
	await a.evaluate(() => {
		const dt = new DataTransfer();
		dt.items.add(new File(['two'], 'second.txt'));
		for (const event of ['dragenter', 'drop'])
			document
				.querySelector('#file-drop-zone')
				.dispatchEvent(new DragEvent(event, { dataTransfer: dt, bubbles: true, cancelable: true }));
	});
	const selection = await a.innerText('.file-upload-modal');
	assert(
		selection.includes('first.txt') && selection.includes('second.txt'),
		'Dragging another file must preserve existing selections.'
	);
	await a.keyboard.press('Escape');
	await a.waitForSelector('.file-upload-modal', { state: 'hidden' });
	assert(await a.locator('.chat-attach-btn').evaluate((e) => document.activeElement === e));
	console.log('PASS private upload focus, multiple drops and cancel');
	phase = 'private draft isolation';
	await a.fill(input, 'private draft');
	await a.click('.note-audience');
	assert.equal((await a.innerText(input)).trim(), 'group draft');
	await a.click('#mobile-info-btn');
	await peer.click();
	assert.equal((await a.innerText(input)).trim(), 'private draft');
	await a.click('#more-btn');
	await a.waitForSelector('#more-menu.open');
	await b.click('#more-btn');
	await b.click('#more-menu [data-action=exit]');
	await a.waitForFunction(() =>
		document.querySelector('.note-audience')?.textContent.includes('Back to group')
	);
	assert.equal((await a.innerText(input)).trim(), 'private draft');
	assert(await a.isVisible('#more-menu.open'), 'Roster updates must not close the active menu');
	assert(await a.locator('#more-menu').evaluate(menu => menu.contains(document.activeElement)));
	assert.equal(await a.innerText('.main-header-members'), '1 Member');
	await a.click('#more-menu [data-action=share]');
	await a.waitForSelector('#create-invite');
	await a.click('.invite-sheet .dismiss');
	console.log('PASS member departure keeps menu actions and keyboard focus available');
	await a.click('.note-audience');
	assert.equal((await a.innerText(input)).trim(), 'group draft');
	console.log('PASS invitation concealment, inert drawers, draft isolation and disconnect');
	await b.close();
	await a.close();
	phase = 'authenticated room switch';
	await verifyRoomSwitch();
	console.log(
		'PASS incorrect password preserves the call, retry switches and applies leave expiry'
	);
	phase = 'dashboard';
	await stats();
	assert(!errors.size);
	console.log('PASS dashboard refresh, language change and sign-out');
} catch (e) {
	console.error(
		'FAIL',
		phase,
		e.name,
		...errors,
		phase === 'attachment isolation'
			? 'Keep the picker modal, preserve selection and restore focus.'
			: ''
	);
	process.exitCode = 1;
} finally {
	await browser.close();
}
