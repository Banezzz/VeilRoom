import { afterEach, expect, it, vi } from 'vitest';
import { ensureNickname, randomNickname } from '../../client/js/nickname.js';

afterEach(() => vi.restoreAllMocks());

it.each([
	['zh', /^[\u4e00-\u9fff]{2,4}$/],
	['en', /^[A-Z][a-z]{1,9}$/],
])('offers 600 distinct, short %s prefixes and keeps leading zeros', (language, format) => {
	const names = new Set();
	const draw = vi.spyOn(crypto, 'getRandomValues');
	for (let i = 0; i < 600; i++) {
		draw.mockImplementationOnce((value) => value.fill(i));
		draw.mockImplementationOnce((value) => value.fill(7));
		const name = randomNickname(language);
		expect(name.slice(-4)).toBe('0007');
		const word = name.slice(0, -4);
		expect(word).toMatch(format);
		names.add(word.toLowerCase());
	}
	expect(names.size).toBe(600);
});

it('redraws out-of-range samples and allows both ends of the suffix range', () => {
	const samples = [0xffffffff, 0, 0xffffffff, 9999, 0, 0];
	vi.spyOn(crypto, 'getRandomValues').mockImplementation((value) => value.fill(samples.shift()));
	const first = randomNickname('zh');
	const second = randomNickname('zh');
	expect(first).toMatch(/9999$/);
	expect(second).toBe(first.slice(0, -4) + '0000');
});

it('keeps the chosen nickname on retry and respects a manual replacement', () => {
	const input = document.createElement('input');
	input.value = '  ';
	const generated = ensureNickname(input);
	expect(generated).toMatch(/\D\d{4}$/);
	expect(input.value).toBe(generated);
	expect(ensureNickname(input)).toBe(generated);
	input.value = 'Mina';
	expect(ensureNickname(input)).toBe('Mina');
});
