import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDevices } from '../../client/js/meeting-view-devices.js';
import { panelTemplate } from '../../client/js/meeting-view-template.js';

afterEach(() => vi.unstubAllGlobals());

beforeEach(() => {
	// happy-dom omits the browser's Option constructor.
	vi.stubGlobal('Option', function Option(label, value) {
		return Object.assign(document.createElement('option'), { textContent: label, value });
	});
});

it('keeps the last usable camera after a failed mobile lens switch until the user retries', async () => {
	const stops = [];
	const capture = vi.fn(async ({ video }) => {
		if (video.facingMode?.exact === 'environment')
			throw new DOMException('No rear camera', 'OverconstrainedError');
		const track = { stop: vi.fn(), getSettings: () => ({ facingMode: 'user' }) };
		stops.push(track.stop);
		return Object.assign(new MediaStream(), {
			getTracks: () => [track],
			getVideoTracks: () => [track],
		});
	});
	vi.stubGlobal('navigator', {
		maxTouchPoints: 2,
		mediaDevices: {
			getSupportedConstraints: () => ({ facingMode: true }),
			getUserMedia: capture,
			enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'front' }],
		},
	});
	const panel = document.createElement('section');
	panel.innerHTML = panelTemplate();
	document.body.append(panel);
	const get = (id) => panel.querySelector('#call-' + id);
	const devices = createDevices(get, {}, vi.fn(), vi.fn());
	try {
		devices.render({ phase: 'idle' });
		get('video').click();
		await vi.waitFor(() => expect(get('preview-video').hidden).toBe(false));
		get('switch-camera').click();
		await vi.waitFor(() => expect(get('video').checked).toBe(false));
		expect(stops[0]).toHaveBeenCalledOnce();
		expect(capture).toHaveBeenCalledTimes(2);
		expect(get('preview-video').hidden).toBe(true);
		get('video').click();
		await vi.waitFor(() => expect(get('preview-video').hidden).toBe(false), { timeout: 300 });
		expect(capture).toHaveBeenCalledTimes(3);
	} finally {
		devices.clear();
		panel.remove();
	}
	expect(stops[1]).toHaveBeenCalledOnce();
});

it('returns both input selectors to their committed values when a switch is rejected', () => {
	vi.stubGlobal('navigator', { maxTouchPoints: 1, mediaDevices: {} });
	const panel = document.createElement('section');
	panel.innerHTML = panelTemplate();
	const get = (id) => panel.querySelector('#call-' + id);
	const devices = createDevices(get, {}, vi.fn(), vi.fn());
	const state = { phase: 'active', participants: [], micId: 'original', cameraId: 'original' };
	const inputs = [get('mic-id'), get('camera-id')];
	for (const input of inputs) {
		for (const id of ['original', 'requested']) input.add(new Option(id, id));
		input.value = 'requested';
	}
	devices.render({ ...state, busy: true });
	expect(inputs.every((input) => input.disabled)).toBe(true);
	devices.render({ ...state, busy: false });
	expect(inputs.map((input) => input.value)).toEqual(['original', 'original']);
	expect(inputs.every((input) => !input.disabled)).toBe(true);
	devices.clear();
});

it('keeps the live blur switch with its strength and hides it during preflight', () => {
	vi.stubGlobal('navigator', { maxTouchPoints: 0, mediaDevices: {} });
	const panel = document.createElement('section');
	panel.innerHTML = panelTemplate();
	const get = (id) => panel.querySelector('#call-' + id);
	const devices = createDevices(get, {}, vi.fn(), vi.fn());
	const active = { phase: 'active', blurSupported: true, blurLevel: 'light' };
	devices.render({ phase: 'idle', blurSupported: true });
	expect(get('blur').hidden).toBe(true);
	expect(get('blur-level').disabled).toBe(false);
	devices.render(active);
	expect(get('blur').hidden).toBe(false);
	expect(get('blur').parentElement.contains(get('blur-level'))).toBe(true);
	expect(get('blur').parentElement.contains(get('quality'))).toBe(false);
	expect(get('blur-level').value).toBe('light');
	devices.render({ ...active, background: new File(['test'], 'test.png') });
	expect(get('blur-level').disabled).toBe(true);
	devices.render({ ...active, voiceOnly: true });
	expect(get('blur').hidden).toBe(true);
	devices.clear();
});
