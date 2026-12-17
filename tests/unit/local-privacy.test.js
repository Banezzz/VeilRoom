import { afterEach, describe, expect, it, vi } from 'vitest';
import { canCaption, startCaptions } from '../../client/js/local-effects.js';
import { mediaTotals } from '../../client/js/media-totals.js';
import { createMeter, recordTraffic } from '../../worker/traffic.js';
import { resolveProfile } from '../../client/js/meeting-control.js';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('offline-only collaboration', () => {
	it('never invokes an online recognizer when a language pack is missing', async () => {
		const start = vi.fn();
		class Online {
			start = start;
		}
		vi.stubGlobal('SpeechRecognition', Online);
		expect(canCaption()).toBe(false);
		const mic = { enabled: true, readyState: 'live' };
		const signal = new AbortController().signal;
		await expect(startCaptions(mic, 'en-US', signal, vi.fn(), vi.fn())).rejects.toThrow('captions');
		class Offline extends Online {
			get processLocally() {
				return true;
			}
			static available = vi.fn(async () => 'unavailable');
		}
		vi.stubGlobal('SpeechRecognition', Offline);
		await expect(startCaptions(mic, 'en-US', signal, vi.fn(), vi.fn())).rejects.toThrow('pack');
		expect(Offline.available).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true });
		expect(start).not.toHaveBeenCalled();
	});
	it('uses the selected microphone locally and suppresses late and muted recognition results', async () => {
		let instance;
		class Local {
			static available = async () => 'available';
			get processLocally() {
				return this.local;
			}
			set processLocally(value) {
				this.local = value;
			}
			abort = vi.fn();
			start(track) {
				expect(this.local).toBe(true);
				expect(track).toBe(mic);
				instance = this;
			}
		}
		const mic = { enabled: true, readyState: 'live' };
		const ctrl = new AbortController();
		const send = vi.fn();
		vi.stubGlobal('SpeechRecognition', Local);
		await startCaptions(mic, 'zh-CN', ctrl.signal, send, vi.fn());
		const emit = () =>
			instance.onresult?.({
				resultIndex: 0,
				results: {
					length: 1,
					item: () => ({ isFinal: true, item: () => ({ transcript: 'Test' }) }),
				},
			});
		emit();
		mic.enabled = false;
		emit();
		ctrl.abort();
		mic.enabled = true;
		emit();
		expect(instance.abort).toHaveBeenCalledOnce();
		expect(send).toHaveBeenCalledExactlyOnceWith('Test');
	});
	it('keeps the selected transport for late joiners regardless of roster size', () => {
		const available = { relay: true, sfu: true };
		const state = { policy: { connection: 'auto', voiceOnly: true } };
		expect(resolveProfile(state, available, 4).mode).toBe('voice-sfu');
		expect(resolveProfile({ policy: { connection: 'auto' } }, available, 1).mode).toBe('sfu');
		expect(resolveProfile(state, { relay: true }, 4).mode).toBe('voice-relay');
		expect(resolveProfile({ ...state, mode: 'voice-relay' }, available, 10).mode).toBe(
			'voice-relay'
		);
		expect(resolveProfile(state, available, 10).mode).toBe('voice-sfu');
		expect(resolveProfile({ ...state, mode: 'voice-sfu' }, available, 2).mode).toBe('voice-sfu');
		expect(resolveProfile(state, {}, 4).mode).toBe('voice-direct');
	});
});
describe('anonymous live media mix', () => {
	it('reports only deltas, drops identifiers, and expires without any persistent storage', async () => {
		vi.useFakeTimers();
		const report = vi.fn();
		const totals = mediaTotals(report);
		totals.observe('Alice', { audio: 100, camera: 42, screen: 0 });
		totals.observe('Alice', { audio: 125, camera: 42, screen: 50 });
		totals.observe('Bob', { audio: 100, camera: 0, screen: 0 });
		vi.advanceTimersByTime(60000);
		expect(report).toHaveBeenCalledExactlyOnceWith({ audio: 225, camera: 42, screen: 50 });
		totals.observe('Alice', { audio: 140, camera: 42, screen: 100 });
		totals.close();
		expect(report.mock.lastCall[0]).toEqual({ audio: 15, camera: 0, screen: 50 });
		const meter = createMeter();
		const fetch = vi.fn((url, opts) => meter(new Request(url, opts)));
		const env = {
			CALL_ANALYTICS_TOKEN: 'enabled',
			CHAT_ROOM: { idFromName: () => 1, get: () => ({ fetch }) },
		};
		const member = { lease: { until: Date.now() + 100000 } };
		await recordTraffic(env, member, { ...report.mock.lastCall[0], name: 'Bob' });
		await recordTraffic(env, member, { audio: 1, camera: 1, screen: 1 });
		await recordTraffic(env, { lease: { until: 0 } }, report.mock.lastCall[0]);
		expect(fetch).toHaveBeenCalledOnce();
		const read = async () => (await meter(new Request('https://meter.internal/'))).json();
		expect(await read()).toEqual({ audio: 15, camera: 0, screen: 50 });
		vi.advanceTimersByTime(300000);
		expect(await read()).toEqual({ audio: 0, camera: 0, screen: 0 });
	});
});

it('does not offer background effects when offscreen WebGL contexts are blocked', async () => {
	vi.stubGlobal('createImageBitmap', vi.fn());
	vi.stubGlobal('Worker', vi.fn());
	vi.stubGlobal(
		'HTMLCanvasElement',
		class {
			captureStream() {}
		}
	);
	vi.stubGlobal(
		'OffscreenCanvas',
		class {
			getContext() {
				return null;
			}
		}
	);
	try {
		const { canBlur } = await import('../../client/js/local-effects.js');
		expect(canBlur()).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});
