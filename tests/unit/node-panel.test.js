import { it, expect, vi } from 'vitest';
import { nodePanel } from '../../client/usage/nodes.js';

it('keeps local changes across refresh, reorder and translation without overwriting untouched live settings', () => {
	const root = document.createElement('section');
	const drafts = new Map();
	const node = {
		id: 'n1',
		ok: true,
		state: 'active',
		weight: 1,
		maxSessions: 20,
		capacity: 120,
		limitGB: 1000,
		usedGB: 1,
		mbps: 1,
		loss: 0,
		load: 0.3,
		originState: 'active',
		originLimitGB: 300,
	};
	const draw = (nodes, english = false) =>
		nodePanel(root, { nodes }, (zh, en) => (english ? en : zh), vi.fn(), drafts);
	const edit = (field, value) => {
		field.value = value;
		field.dispatchEvent(new Event('input'));
	};
	draw([node]);
	edit(root.querySelector('form:not(.origin-policy) input'), '3');
	edit(root.querySelector('.origin-policy input'), '500');
	const control = root.querySelector('form:not(.origin-policy) input');
	const before = root.querySelector('dl').textContent;
	draw([{ ...node, mbps: 99 }]);
	expect(root.querySelector('dl').textContent).not.toBe(before);
	expect(root.querySelector('form:not(.origin-policy) input')).toBe(control);
	expect(control.value).toBe('3');
	draw(
		[
			{ ...node, id: 'n2' },
			{ ...node, weight: 2, maxSessions: 40 },
		],
		true
	);
	const [untouched, edited] = [...root.querySelectorAll('form:not(.origin-policy)')];
	expect(untouched.querySelector('input').value).toBe('1');
	const [weight, sessions] = edited.querySelectorAll('input');
	expect([weight.value, sessions.value]).toEqual(['3', '40']);
	expect(edited.querySelector('[role=status]').textContent).toContain('2 → 3');
	edited.querySelector('button[type=button]').click();
	expect(weight.value).toBe('2');
	expect(root.querySelector('article:last-child .origin-policy input').value).toBe('500');
	draw([{ ...node, originLimitGB: 500 }]);
	expect(drafts.size).toBe(0);
});
