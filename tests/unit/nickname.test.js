import { afterEach, expect, it, vi } from 'vitest';
import {
	ensureNickname,
	isRandomNickname,
	randomNickname,
	claimNickname,
} from '../../client/js/nickname.js';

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

it('never treats a manual re-entry of a generated name as a dice roll', () => {
	const input = document.createElement('input');
	const generated = ensureNickname(input);
	expect(isRandomNickname(input)).toBe(true);
	input.value = generated;
	input.dispatchEvent(new Event('input'));
	expect(isRandomNickname(input)).toBe(false);
});

it('moves only a newcomer, even if they manually enter the occupied word', () => {
	const incumbents = ['Lark0007', '云雀0059'];
	const next = claimNickname('lARk-００８８', incumbents);
	expect(next).toMatch(/^[A-Z][a-z]+-００８８$/);
	expect(next.toLowerCase()).not.toContain('lark');
	expect(claimNickname('云雀', incumbents)).toMatch(/^[\u4e00-\u9fff]{2,4}$/);
	expect(claimNickname('云雀', incumbents)).not.toBe('云雀');
	expect(claimNickname('UserDefined', incumbents)).toBe('UserDefined');
	expect(incumbents).toEqual(['Lark0007', '云雀0059']);
});

it('retains a previously assigned name until another live member claims its prefix', () => {
	const assigned = claimNickname('云雀0042', ['云雀3921'], { generated: true });
	expect(assigned).not.toBe('云雀0042');
	expect(claimNickname(assigned, [], { generated: true })).toBe(assigned);
	const next = claimNickname(assigned, [assigned.slice(0, -4)], { generated: true });
	expect(next).toMatch(/^[\u4e00-\u9fff]+0042$/);
	expect(next).not.toBe(assigned);
});

it('uses all 600 words before combining them, including when draws always collide', () => {
	vi.spyOn(crypto, 'getRandomValues').mockImplementation((value) => value.fill(0));
	const members = [];
	for (let i = 0; i < 602; i++)
		members.push(claimNickname('云雀0012', members, { generated: true }));
	expect(new Set(members.map((name) => name.slice(0, -4))).size).toBe(602);
	expect(
		members.every((name) => /^[\u4e00-\u9fff]{2,4}(-[\u4e00-\u9fff]{2,4})?0012$/.test(name))
	).toBe(true);
	expect(claimNickname(members[600], members, { generated: true })).not.toBe(members[600]);
});

it('keeps custom names recognizable and does not reuse a single word on a partial roster', () => {
	expect(claimNickname('Mina', ['Mina'])).toMatch(/^[A-Z][a-z]+-Mina$/);
	expect(claimNickname('Lark0007', [], { incomplete: true })).toMatch(
		/^[A-Z][a-z]+-[A-Z][a-z]+0007$/
	);
	expect(claimNickname('Lark0007', [], { incomplete: false })).toBe('Lark0007');
});
