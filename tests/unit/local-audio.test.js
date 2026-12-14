import { expect, it, vi } from 'vitest';
import { microphoneHealth } from '../../client/js/local-audio.js';

it('requires opt-in and sustained activity for muted sound reminders', () => {
	const notice = vi.fn();
	const check = microphoneHealth(notice);
	for (let i = 0; i < 5; i++) check(0.1, true, false, i * 200);
	check(0.02, true, true, 1000);
	check(0, true, true, 1200);
	expect(notice).not.toHaveBeenCalled();
	for (let i = 0; i < 5; i++) check(0.1, true, true, 1400 + i * 200);
	expect(notice).toHaveBeenCalledOnce();
	for (let i = 0; i < 5; i++) check(0.1, true, true, 14000 + i * 200);
	expect(notice).toHaveBeenCalledTimes(2);
});
it('warns once for unmuted silence and clears the warning after input recovers', () => {
	const notice = vi.fn();
	const check = microphoneHealth(notice);
	check(0, true, false, 20);
	check(0, true, false, 15000);
	expect(notice).not.toHaveBeenCalled();
	check(0, false, false, 15020);
	check(0, false, false, 30000);
	check(0, false, false, 45000);
	expect(notice).toHaveBeenCalledOnce();
	check(0.1, false, false, 45010);
	check(0, false, false, 45020);
	check(0, false, false, 58000);
	expect(notice).toHaveBeenCalledTimes(2);
});
