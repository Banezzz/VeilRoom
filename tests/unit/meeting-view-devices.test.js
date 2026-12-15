import { afterEach, expect, it, vi } from 'vitest';
import { createDevices } from '../../client/js/meeting-view-devices.js';
import { panelTemplate } from '../../client/js/meeting-view-template.js';

afterEach(() => vi.unstubAllGlobals());

it('keeps the last usable camera after a failed mobile lens switch until the user retries', async () => {
	// happy-dom omits the browser's Option constructor.
	vi.stubGlobal('Option', function Option(label, value) {
		return Object.assign(document.createElement('option'), { textContent: label, value });
	});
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
