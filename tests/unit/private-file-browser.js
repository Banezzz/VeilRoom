// Local Vite with synthetic peers. Real file picker, compression, batching,
// room callbacks and rendering. Set PLAYWRIGHT_MODULE or install playwright-core.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'vite';

const { chromium } = createRequire(import.meta.url)(
	process.env.PLAYWRIGHT_MODULE || 'playwright-core'
);
const app = await createServer({
	server: { host: '127.0.0.1', port: 0, hmr: false },
	optimizeDeps: { entries: ['index.html'] },
	logLevel: 'error',
});
let browser;
try {
	await app.listen();
	const origin = 'http://127.0.0.1:' + app.httpServer.address().port;
	browser = await chromium.launch({ channel: 'chrome' });
	for (const failure of ['private', 'connection']) {
		const page = await browser.newPage({ locale: 'en-US' });
		page.setDefaultTimeout(12000);
		await page.route('**/*', (route) =>
			new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
		);
		await page.goto(origin);
		await page.waitForSelector('#login-form .login-btn');
		await page.evaluate(async () => {
			const { roomsData, getNewRoomData, switchRoom, togglePrivateChat } =
				await import('/js/room.js');
			document.getElementById('login-container').style.display = 'none';
			document.getElementById('chat-container').style.display = '';
			const source = getNewRoomData(),
				other = getNewRoomData();
			roomsData.push(source, other);
			const lab = (window.fileLab = {
				source,
				other,
				switchRoom,
				sent: [],
				peer: true,
				online: true,
			});
			source.chat = {
				clientId: 'alice',
				connection: { bufferedAmount: 2000000 },
				isOpen: () => lab.online,
				isPeerSecured: () => lab.peer,
				sendPrivateMessage: (id, kind) => {
					lab.sent.push([id, kind]);
					return true;
				},
			};
			switchRoom(0);
			togglePrivateChat('peer-id', 'PrivateRecipient');
		});
		const input = page.locator('.input-message-input').first();
		const initialHeight = await input.evaluate((el) => el.offsetHeight);
		await input.fill('multiline private draft\n'.repeat(10));
		const tallHeight = await input.evaluate((el) => el.offsetHeight);
		assert(tallHeight > initialHeight);
		await page.click('.chat-attach-btn');
		await page.setInputFiles('#file-upload-input', {
			name: 'local.txt',
			mimeType: 'text/plain',
			buffer: Buffer.from('test'),
		});
		await page.click('.file-upload-send-btn');
		await page.waitForFunction(() => fileLab.sent.length === 1);
		await page.evaluate((mode) => {
			fileLab.switchRoom(1);
			if (mode === 'private') fileLab.peer = false;
			else fileLab.online = false;
			fileLab.source.chat.connection.bufferedAmount = 0;
		}, failure);
		await page.waitForFunction(() =>
			Array.from(fileTransfers.values()).some((t) => t.status === 'failed')
		);
		const result = await page.evaluate(() => ({
			sent: fileLab.sent,
			source: fileLab.source.messages.filter((m) => m.type === 'system').map((m) => m.text),
			other: fileLab.other.messages.length,
			visible: document.querySelector('#chat-area').innerText,
		}));
		assert.deepEqual(result.sent, [['peer-id', 'file_start_private']]);
		assert.equal(result.other, 0);
		assert.equal(result.visible, '');
		assert.equal(result.source.length, 1);
		if (failure === 'private') assert.match(result.source[0], /PrivateRecipient/);
		assert.equal(await input.innerText(), '');
		assert.equal(await input.evaluate((el) => el.offsetHeight), initialHeight);
		assert(await input.evaluate((el) => el.classList.contains('is-empty')));
		await page.close();
		console.log('PASS', failure, 'background file error stays with the sender room');
	}
} finally {
	await browser?.close();
	await app.close();
}
