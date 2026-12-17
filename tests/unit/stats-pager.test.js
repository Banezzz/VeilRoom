import { breakdown } from '../../client/usage/operations.js';
import { expect, it, vi } from 'vitest';
import { mountPager, validPage } from '../../client/usage/pager.js';
import { nodePanel } from '../../client/usage/nodes.js';

it('restores a failed selection from the last snapshot and clears both the range and controls on logout', () => {
	const parent = document.createElement('div');
	const slot = parent.appendChild(document.createElement('section'));
	const load = vi.fn(),
		t = (_zh, en) => en;
	const draw = mountPager(slot, load);
	const page = { number: 100, size: 10, total: 996 };
	const picker = parent.querySelector('select');
	const [prev, next] = parent.querySelectorAll('button');
	draw(page, t, false);
	expect(parent.querySelector('strong').textContent).toBe('Nodes 991–996 of 996');
	expect(picker.value).toBe('100');
	expect(next.disabled).toBe(true);
	prev.click();
	expect(load).toHaveBeenCalledWith(99);
	draw(page, t, true);
	expect(picker.disabled).toBe(true);
	draw(page, t, false);
	picker.value = '2';
	picker.dispatchEvent(new Event('change'));
	expect(load).toHaveBeenCalledWith(2);
	draw(page, t, false);
	expect(picker.value).toBe('100');
	expect(validPage({ nodePage: page, nodes: Array(6) })).toBe(true);
	expect(validPage({ nodePage: page, nodes: Array(10) })).toBe(false);
	draw(null, t, false);
	expect(parent.textContent).not.toContain('996');
	expect(picker.options).toHaveLength(0);
});

it('keeps separate drafts for two pages and reports a conflicting policy update on return', () => {
	const parent = document.createElement('section');
	const drafts = new Map();
	const render = (id, weight) =>
		nodePanel(
			parent,
			{
				mode: 'self-hosted',
				nodes: [
					{
						id,
						region: 'west-2',
						ok: true,
						state: 'active',
						load: 0,
						loss: 0,
						weight,
						maxSessions: 20,
						capacity: 100,
						limitGB: 20,
						usedGB: 0,
						mbps: 0,
					},
				],
			},
			(_zh, en) => en,
			vi.fn(),
			drafts
		);
	const edit = (v) => {
		const box = parent.querySelector('input');
		box.value = v;
		box.dispatchEvent(new Event('input'));
	};
	render('n1', 1);
	edit('5');
	render('n11', 2);
	expect(parent.querySelector('input').value).toBe('2');
	edit('7');
	render('n1', 3);
	expect(parent.querySelector('input').value).toBe('5');
	expect(parent.querySelector('[role=status]').textContent).toContain('3 → 5');
	render('n11', 2);
	expect(parent.querySelector('input').value).toBe('7');
	expect(parent.querySelector('h3').textContent).toContain('n11 · west-2');
});

it('does not estimate global savings or total traffic from just one page', () => {
	const day = Math.floor(Date.now() / 86400000);
	const data = {
		nodePage: { number: 2, size: 10, total: 11 },
		nodes: [
			{
				ok: true,
				current: { measured: true },
				history: { days: { [day]: { turn: 100, sfu: 500, metered: 1, intervals: 1 } } },
			},
		],
		account: { turnBytes: 1000, sfuBytes: 1000 },
		site: { turnBytes: 40, sfuBytes: 60 },
		includedGB: 1000,
		pricePerGB: 0.05,
	};
	expect(breakdown(data)).toMatchObject({ own: 600, cloud: 100, total: null, saved: null });
});
