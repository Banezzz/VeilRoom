// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { makeFrameCipher } from '../../client/js/call-frames.js';

const key = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const frame = (type) => ({ type, data: crypto.getRandomValues(new Uint8Array(100)).buffer });

afterEach(() => {
	vi.unstubAllGlobals();
	vi.resetModules();
});

async function run(frames, sendKeyFrameRequest, encrypt = false) {
	const worker = { postMessage: vi.fn() };
	vi.stubGlobal('self', worker);
	await import('../../client/js/call-frame-worker.js');
	const output = [];
	const done = Promise.withResolvers();
	const stream = new TransformStream();
	const writer = stream.writable.getWriter();
	worker.onrtctransform({
		transformer: {
			options: { tag: 'camera' },
			readable: stream.readable,
			writable: new WritableStream({
				write(item) {
					output.push(item);
				},
				close() {
					done.resolve();
				},
				abort(err) {
					done.reject(err);
				},
			}),
			sendKeyFrameRequest,
		},
	});
	for (const item of frames) {
		if (typeof item === 'string')
			worker.onmessage({ data: { tag: 'camera', secret: item, encrypt } });
		else await writer.write(item);
	}
	await writer.close();
	await done.promise;
	expect(worker.postMessage.mock.calls).toEqual([['ready']]);
	return output;
}

it('requests a fresh video key frame only after authentication resumes and throttles repeated gaps', async () => {
	const secret = key(),
		enc = makeFrameCipher('camera', secret, true);
	const valid = async (type) => {
		const packet = frame(type);
		await enc(packet);
		return packet;
	};
	const request = vi.fn().mockRejectedValue(new Error('receiver closed'));
	const out = await run(
		[
			secret,
			await valid('key'),
			frame('delta'),
			frame('delta'),
			await valid('delta'),
			frame('delta'),
			await valid('delta'),
			await valid('key'),
		],
		request
	);
	expect(out.map((x) => x.type)).toEqual(['key', 'delta', 'delta', 'key']);
	expect(request).toHaveBeenCalledTimes(1);
});

it('does not solicit video for invalid-only data, audio, or a gap already repaired by a key frame', async () => {
	const secret = key(),
		enc = makeFrameCipher('camera', secret, true);
	const audio = frame(undefined),
		image = frame('key');
	await enc(audio);
	await enc(image);
	const request = vi.fn();
	const out = await run(
		[secret, frame(undefined), audio, frame('delta'), image, frame('delta')],
		request
	);
	expect(out).toHaveLength(2);
	expect(request).not.toHaveBeenCalled();
});

it('keeps valid media flowing when a receiver lacks the optional method', async () => {
	const secret = key(),
		enc = makeFrameCipher('camera', secret, true);
	const delta = frame('delta');
	await enc(delta);
	expect(await run([secret, frame('delta'), delta], undefined)).toHaveLength(1);
});

it('never requests refresh from the sending transform after an invalid input', async () => {
	const request = vi.fn();
	const out = await run(
		[key(), { type: 'delta', data: new ArrayBuffer(1) }, frame('delta')],
		request,
		true
	);
	expect(out).toHaveLength(1);
	expect(request).not.toHaveBeenCalled();
});

it('solicits a keyframe on a late first authenticated delta even without an authentication gap', async () => {
	const secret = key(),
		enc = makeFrameCipher('camera', secret, true);
	const first = frame('delta'),
		second = frame('delta'),
		image = frame('key');
	for (const item of [first, second, image]) await enc(item);
	const request = vi.fn();
	expect(await run([secret, first, second, image], request)).toHaveLength(3);
	expect(request).toHaveBeenCalledTimes(1);
});
