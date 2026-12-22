import { afterEach, expect, it, vi } from 'vitest';
import {
	ensureNickname,
	isRandomNickname,
	randomNickname,
	roomNicknames,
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

it('resolves identical proposals independent of peer arrival order and protects manual names', () => {
	const members = Array.from({ length: 16 }, (_, i) => ({
		id: i.toString(16),
		name: 'Lark0007',
		rank: i === 0 ? 0 : 1,
	}));
	const aliases = roomNicknames(members);
	expect(aliases.has('0')).toBe(false);
	expect(aliases).toEqual(roomNicknames(members.toReversed()));
	const manual = { id: 'manual', name: 'lARk-８８' };
	const mixed = roomNicknames([...members, manual]);
	expect(mixed.has('manual')).toBe(false);
	expect(mixed.size).toBe(16);
	expect(new Set([...mixed.values()].map((n) => n.slice(0, -4).toLowerCase())).size).toBe(16);
	for (const name of mixed.values()) {
		expect(name).toMatch(/^[A-Z][a-z]+0007$/);
		expect(name).not.toBe('Lark0007');
	}
});

it('reserves manual and legacy prefixes before alternatives and never crosses languages', () => {
	const members = [
		{ id: '1', name: '云雀0001' },
		{ id: '2', name: '云雀4821', rank: 2 },
		{ id: '3', name: '云雀0293', rank: 3 },
		{ id: '4', name: 'Lark1000', rank: 0 },
		{ id: '5', name: 'Lark' },
	];
	const aliases = roomNicknames(members);
	expect(aliases.size).toBe(3);
	expect(aliases.get('2')).toMatch(/^[\u4e00-\u9fff]+4821$/);
	expect(aliases.get('3')).toMatch(/^[\u4e00-\u9fff]+0293$/);
	expect(aliases.get('4')).toMatch(/^[A-Z][a-z]+1000$/);
	expect(roomNicknames([members[1]]).size).toBe(0);
});

it('still finds unique prefixes when the entire single-word pool is occupied', () => {
	const members = Array.from({ length: 602 }, (_, i) => ({
		id: i.toString(16),
		name: '云雀0012',
		rank: i,
	}));
	const aliases = roomNicknames(members);
	const prefixes = members.map(({ id, name }) => (aliases.get(id) || name).slice(0, -4));
	expect(new Set(prefixes).size).toBe(602);
	expect(prefixes.every((p) => /^[\u4e00-\u9fff]{2,8}$/.test(p))).toBe(true);
});
