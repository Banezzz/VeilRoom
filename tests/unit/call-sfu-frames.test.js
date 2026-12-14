import { describe, expect, it } from 'vitest';
import { makeFrameCipher } from '../../client/js/call-sfu-frames.js';

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const frame = (type) => ({ type, data: crypto.getRandomValues(new Uint8Array(200)).buffer });
const copy = ({ type, data }) => ({ type, data: data.slice(0) });

describe('SFU media encryption', () => {
	it.each([
		[undefined, 1],
		['key', 10],
		['delta', 3],
	])('protects %s frames, including header integrity', async (type, length) => {
		const key = randomKey();
		const encrypt = makeFrameCipher('A', key, true);
		const decrypt = makeFrameCipher('A', key, false);
		const encoded = frame(type);
		const message = copy(encoded);
		expect(await encrypt(message)).toBe(true);
		expect(new Uint8Array(message.data, 0, length)).toEqual(
			new Uint8Array(encoded.data, 0, length)
		);
		expect(new Uint8Array(message.data.slice(length + 4, -16))).not.toEqual(
			new Uint8Array(encoded.data, length)
		);
		for (const index of [0, length, length + 4, message.data.byteLength - 1]) {
			const changed = copy(message);
			new Uint8Array(changed.data)[index] ^= 1;
			expect(await decrypt(changed)).toBe(false);
		}
		const replay = copy(message);
		expect(await decrypt(message)).toBe(true);
		expect(new Uint8Array(message.data)).toEqual(new Uint8Array(encoded.data));
		expect(await decrypt(replay)).toBe(false);
	});

	it('rejects plaintext, another publisher or epoch, and old frames after packet loss', async () => {
		const key = randomKey();
		const encrypt = makeFrameCipher('A', key, true);
		const decrypt = makeFrameCipher('A', key, false);
		const first = frame(),
			second = frame();
		expect(await decrypt(first)).toBe(false);
		await encrypt(first);
		await encrypt(second);
		expect(await makeFrameCipher('B', key, false)(second)).toBe(false);
		expect(await makeFrameCipher('A', randomKey(), false)(second)).toBe(false);
		expect(await decrypt(second)).toBe(true);
		expect(await decrypt(first)).toBe(false);
	});
});
