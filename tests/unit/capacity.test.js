import { expect, it } from 'vitest';
import { meetingRate, estimate } from '../../client/usage/capacity.js';

const rates = { voice: 64, camera: 1500, screen: 1200, overhead: 0 };
const usage = {
	includedGB: 1000,
	stopGB: 950,
	account: { turnBytes: 800e9, sfuBytes: 100e9 },
	site: { turnBytes: 0, sfuBytes: 10e9 },
};

it('estimates real receiver fan-out, including selectively forwarded and shared tracks', () => {
	expect(meetingRate('sfu', 10, 'audio', rates)).toBeCloseTo(2.592);
	expect(meetingRate('relay', 4, 'gallery', rates)).toBeCloseTo(8.4456);
	expect(meetingRate('sfu', 8, 'speaker', rates)).toBeCloseTo(7.0128);
	expect(meetingRate('relay', 4, 'speaker', rates)).toBeCloseTo(8.4456);
	expect(meetingRate('sfu', 4, 'presenter', rates)).toBeCloseTo(2.3706);
	expect(meetingRate('sfu', 4, 'dual', rates)).toBeCloseTo(3.5856);
	expect(meetingRate('sfu', 4, 'combined', { ...rates, overhead: 10 })).toBeCloseTo(11.07216);
});

it('uses account-wide spend for protection, without double counting site totals', () => {
	const plan = estimate(usage, 'sfu', 10, 'audio', rates, 20, 60);
	expect(plan.safe).toBe(50);
	expect(plan.safeHours).toBeCloseTo(19.29);
	expect(plan.freeHours).toBeCloseTo(38.58);
	expect(plan.complete).toBe(19);
	expect(plan.exceeds).toBe(true);
	expect(plan.additional).toBeCloseTo(51.84);
	expect(plan.accountAfter).toBeCloseTo(951.84);
	expect(plan.siteAfter).toBeCloseTo(61.84);
});

it('enforces capacity per meeting and leaves direct traffic outside the Realtime budget', () => {
	const stopped = { ...usage, stopGB: 0, blocked: true };
	expect(estimate(stopped, 'relay', 12, 'audio', rates, 10, 60).safeHours).toBe(0);
	expect(estimate(stopped, 'sfu', 16, 'gallery', rates, 10, 60).complete).toBe(0);
	const direct = estimate(stopped, 'direct', 12, 'audio', rates, 10, 60);
	expect(direct.rate).toBe(0);
	expect(direct.safeHours).toBe(Infinity);
	expect(direct.exceeds).toBe(false);
	for (const method of ['direct', 'relay']) {
		expect(meetingRate(method, 13, 'audio', rates)).toBeNull();
		expect(meetingRate(method, 5, 'screen', rates)).toBeNull();
	}
	expect(meetingRate('sfu', 17, 'audio', rates)).toBeNull();
	expect(meetingRate('sfu', 16, 'screen', rates)).toBeGreaterThan(0);
});

it('uses the lower video threshold for cameras and sharing while preserving voice and direct calls', () => {
	const data = {
		...usage,
		account: { turnBytes: 810e9, sfuBytes: 0 },
		videoStopGB: 800,
		videoBlocked: true,
		blocked: false,
	};
	for (const method of ['relay', 'sfu']) {
		for (const scenario of ['gallery', 'screen', 'dual', 'combined', 'speaker', 'presenter']) {
			const plan = estimate(data, method, 2, scenario, rates, 1, 60);
			expect(plan).toMatchObject({ safe: 0, safeHours: 0, complete: 0, exceeds: true });
			expect(plan.freeHours).toBeGreaterThan(0);
		}
		expect(estimate(data, method, 2, 'audio', rates, 1, 60)).toMatchObject({
			safe: 140,
			exceeds: false,
		});
	}
	expect(estimate(data, 'direct', 2, 'gallery', rates, 1, 60)).toMatchObject({
		safeHours: Infinity,
		exceeds: false,
	});
});

it('caps the hybrid fallback at 900 GB and honors tighter site and video limits', () => {
	const data = { ...usage, mode: 'hybrid', account: { turnBytes: 780e9, sfuBytes: 10e9 } };
	const plan = (opts, scenario = 'screen') =>
		estimate({ ...data, ...opts }, 'sfu', 2, scenario, rates, 1, 60);
	expect(plan({}).safe).toBe(110);
	expect(plan({ videoStopGB: 800 }).safe).toBe(10);
	expect(plan({ videoStopGB: 800 }, 'audio').safe).toBe(110);
	expect(plan({ stopGB: 810, videoStopGB: 830 }).safe).toBe(20);
	expect(plan({ videoStopGB: 0 }).safe).toBe(0);
	expect(plan({ videoBlocked: true }).safeHours).toBe(0);
});
