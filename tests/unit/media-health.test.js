import { expect, it, vi } from 'vitest';
import { receiptFor, renderMediaHealth } from '../../client/js/media-health.js';

it('ties display receipts to the active sharing revision and requested state', () => {
	const session = { shareRevision: 'next', screenPaused: false };
	expect(receiptFor(session, { revision: 'old', state: 'frame' })).toBe(false);
	expect(receiptFor(session, { revision: 'next', state: 'frame' })).toBe(true);
	session.screenPaused = true;
	expect(receiptFor(session, { revision: 'next', state: 'frame' })).toBe(false);
	expect(receiptFor(session, { revision: 'next', state: 'suppressed' })).toBe(true);
	session.shareRevision = null;
	expect(receiptFor(session, { revision: null, state: 'suppressed' })).toBe(false);
});

it('sends no display receipt for a stale source and confirms pause only after both players detach', () => {
	const panel = document.createElement('section');
	panel.innerHTML =
		'<div class="call-tile" data-peer="bob"><video></video></div><div id="call-presentation"><video></video><audio></audio></div>';
	document.body.append(panel);
	const video = panel.querySelector('#call-presentation video'),
		audio = panel.querySelector('audio');
	const track = { readyState: 'live' };
	const sound = { readyState: 'live' };
	const stream = { getTracks: () => [track, sound], getVideoTracks: () => [track] };
	const peer = {
		id: 'bob',
		connected: true,
		screen: true,
		shareRevision: 'rev1',
		screenStream: stream,
	};
	const session = {
		visible: true,
		profile: {},
		local: { id: 'a' },
		peers: new Map([['bob', peer]]),
		abort: new AbortController(),
	};
	const receipt = vi.fn(() => true);
	const render = () => renderMediaHealth(panel, session, { presenters: ['bob'] }, { receipt });
	const callbacks = [];
	Object.defineProperties(video, {
		srcObject: { value: stream, writable: true },
		readyState: { value: 2 },
		paused: { value: false },
		videoWidth: { value: 640 },
		videoHeight: { value: 360 },
	});
	Object.defineProperty(audio, 'srcObject', {
		value: { getTracks: () => [sound] },
		writable: true,
	});
	video.requestVideoFrameCallback = (fn) => callbacks.push(fn);
	try {
		render();
		expect(receipt).not.toHaveBeenCalled();
		peer.shareRevision = 'rev2';
		render();
		callbacks[0](1, {});
		expect(receipt).not.toHaveBeenCalled();
		callbacks[1](1, {});
		expect(receipt).toHaveBeenCalledExactlyOnceWith(peer, { revision: 'rev2', state: 'frame' });
		peer.shareRevision = 'rev3';
		peer.sharePaused = true;
		video.srcObject = null;
		render();
		expect(receipt).toHaveBeenCalledTimes(1);
		audio.srcObject = null;
		render();
		render();
		expect(receipt).toHaveBeenCalledTimes(2);
		expect(receipt).toHaveBeenLastCalledWith(peer, { revision: 'rev3', state: 'suppressed' });
	} finally {
		session.abort.abort();
		panel.remove();
	}
});

it('surfaces a connected but silent direct audio link even without video or RTP reports', () => {
	const panel = document.createElement('section');
	panel.innerHTML =
		'<div class="call-tile" data-peer="bob"><video></video></div><div id="call-presentation"><video></video><audio></audio></div>';
	const mic = { muted: true };
	const peer = { id: 'bob', connected: true, stream: { getAudioTracks: () => [mic] } };
	const session = {
		visible: true,
		profile: { voiceOnly: true, connection: 'direct' },
		peers: new Map([['bob', peer]]),
	};
	const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
	const status = () => {
		renderMediaHealth(panel, session, {}, {});
		return panel.querySelector('.call-tile .media-health')?.textContent || '';
	};
	try {
		expect(status()).toBe('');
		clock.mockReturnValue(6500);
		expect(status()).toMatch(/TURN/);
		mic.muted = false;
		expect(status()).toBe('');
		mic.muted = true;
		peer.muted = true;
		clock.mockReturnValue(15000);
		expect(status()).toBe('');
	} finally {
		clock.mockRestore();
	}
});

it('clears old screen receipts while the meeting roster is unavailable on reconnect', () => {
	const panel = document.createElement('section');
	panel.innerHTML =
		'<div id="call-share-bar"><div id="call-delivery">Frame confirmed 1/1</div></div>';
	const session = {
		local: { screen: true },
		suspended: true,
		peers: new Map(),
		abort: new AbortController(),
	};
	renderMediaHealth(panel, session, null, {});
	const feedback = panel.querySelector('#call-delivery');
	expect(feedback.hidden).toBe(true);
	expect(feedback.textContent).toBe('');
});
