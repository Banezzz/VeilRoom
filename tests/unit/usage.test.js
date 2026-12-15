// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';

const admin = 'chat.example.org';
const main = 'chat.example.org';
const usage = '/stats/api/usage';
const auth = 'q'.repeat(48);
const access = 'p'.repeat(48);
const config = {
	CALL_STATS_HOST: 'old.example.org',
	CALL_STOP_GB: '900',
	CALL_USAGE_CODE: auth,
	CALL_ACCESS_CODE: access,
	CALL_ACCOUNT_ID: 'a'.repeat(32),
	CALL_ANALYTICS_TOKEN: 'analytics'.repeat(5),
	TURN_KEY_ID: 'b'.repeat(32),
	TURN_KEY_API_TOKEN: 't'.repeat(48),
	SFU_APP_ID: 'c'.repeat(32),
	SFU_APP_SECRET: 's'.repeat(48),
	ASSETS: { fetch: (request) => new Response(new URL(request.url).pathname) },
};
const api = vi.fn();
const row = (date, egressBytes) => ({ dimensions: { date }, sum: { egressBytes } });
const empty = { turn: [], sfu: [], siteTurn: [], siteSfu: [] };
function result(data) {
	return Response.json({ errors: null, data: { viewer: { accounts: [data] } } });
}
function request(env, host = admin, path = usage, code = auth, origin = host) {
	if (code === access && host === main && path !== usage) {
		const { tickets } = managedFixture(env);
		code = (path.endsWith('/turn') ? tickets.relay : tickets.sfu)[0];
	}
	return worker.fetch(
		new Request('https://' + host + path, {
			method: code ? 'POST' : 'GET',
			headers: {
				Origin: 'https://' + origin,
				...(code ? { Authorization: 'Bearer ' + code } : {}),
			},
		}),
		env
	);
}

describe('isolated operator dashboard and account budget', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-03-01T00:00:10Z'));
		vi.stubGlobal('fetch', api);
	});
	afterEach(() => {
		api.mockReset();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it('isolates assets, usage credentials, and the chat entry point by path', async () => {
		const env = { ...config };
		for (const path of [
			'/api/calls/usage',
			'/usage/',
			'/%75sage/index.html',
			'/assets/usage-test.js',
		]) {
			expect((await request(env, main, path, null)).status).toBe(404);
		}
		const page = await request(env, admin, '/stats', null);
		expect(await page.text()).toBe('/usage/');
		expect(page.headers.get('content-security-policy')).toContain("script-src 'self';");
		expect(page.headers.get('permissions-policy')).toContain('microphone=()');
		expect((await request(env, admin, '/stats/api/calls', null)).status).toBe(404);
		expect((await request(env, 'old.example.org')).status).toBe(410);
		expect((await request(env, admin, usage, access)).status).toBe(401);
		expect((await request(env, admin, usage, auth, 'other.example.org')).status).toBe(403);
		expect((await request(env, main, '/api/calls/turn', auth)).status).toBe(401);
		expect((await request({ ...env, CALL_USAGE_CODE: access }, admin, usage, access)).status).toBe(
			404
		);
		expect(api).not.toHaveBeenCalled();
	});

	it('uses UTC billing boundaries, separates site egress and denies both transports at the account threshold', async () => {
		const env = { ...config, CALL_CYCLE_DAY: '31' };
		api.mockResolvedValueOnce(
			result({
				turn: [row('2026-03-01', 120e9), row('2026-02-28', 750e9)],
				sfu: [row('2026-02-28', 30e9)],
				siteTurn: [row('2026-03-01', 7e9)],
				siteSfu: [],
			})
		);
		const r = await request(env);
		expect(r.headers.get('cache-control')).toContain('no-store');
		const data = await r.json();
		expect(data).toMatchObject({
			start: '2026-02-28',
			end: '2026-03-31',
			blocked: true,
			stopGB: 900,
			includedGB: 1000,
			pricePerGB: 0.05,
			account: { turnBytes: 870e9, sfuBytes: 30e9 },
			site: { turnBytes: 7e9, sfuBytes: 0 },
			daily: [
				{ date: '2026-02-28', turnBytes: 750e9, sfuBytes: 30e9 },
				{ date: '2026-03-01', turnBytes: 120e9, sfuBytes: 0 },
			],
		});
		const query = JSON.parse(api.mock.calls[0][1].body).query;
		expect(query).toContain('keyId:"' + env.TURN_KEY_ID + '"');
		expect(query).toContain('appId:"' + env.SFU_APP_ID + '"');
		expect(query).not.toMatch(/sessionId|username|ingressBytes/);
		for (const path of ['/api/calls/turn', '/api/calls/sfu/sessions/new']) {
			expect((await request(env, main, path, access)).status).toBe(429);
		}
		expect(api).toHaveBeenCalledOnce();
		vi.advanceTimersByTime(31000);
		api
			.mockResolvedValueOnce(result(empty))
			.mockResolvedValueOnce(Response.json({ sessionId: 'd'.repeat(64) }));
		expect((await request(env, main, '/api/calls/sfu/sessions/new', access)).status).toBe(200);
	});

	it('treats partial responses as unavailable and never reports them as zero', async () => {
		for (const broken of [
			{ ...empty, sfu: null },
			{ ...empty, turn: [row('2026-03-01', -10)] },
			{ ...empty, turn: [row('2026-03-01', 1), row('2026-03-01', 2)] },
			{ ...empty, sfu: [row('2026-02-28', 1)] },
		]) {
			api.mockResolvedValueOnce(result(broken));
			expect((await request({ ...config })).status).toBe(503);
		}
		api.mockResolvedValueOnce(
			Response.json({ data: { viewer: { accounts: [empty] } }, errors: [{ message: 'redacted' }] })
		);
		expect((await request({ ...config }, main, '/api/calls/turn', access)).status).toBe(503);
		expect(
			(await request({ ...config, CALL_ANALYTICS_TOKEN: '' }, main, '/api/calls/turn', access))
				.status
		).toBe(503);
		expect(
			(await request({ ...config, CALL_STOP_GB: '0' }, main, '/api/calls/turn', access)).status
		).toBe(429);
	});

	it('accepts zero-byte POST streams at the edge and rejects non-empty bodies', async () => {
		const post = (body) =>
			worker.fetch(
				new Request('https://' + admin + usage, {
					method: 'POST',
					headers: { Authorization: 'Bearer ' + auth, Origin: 'https://' + admin },
					body,
				}),
				{ ...config }
			);
		api.mockResolvedValueOnce(result(empty));
		expect((await post(new Uint8Array(0))).status).toBe(200);
		expect((await post('{}')).status).toBe(400);
		expect(api).toHaveBeenCalledOnce();
	});

	it('moves the provider cutoff when the snapshot expires within the same day', async () => {
		const env = { ...config };
		const snapshots = new Map();
		// A provider can serve the same cached snapshot for identical date-only filters.
		api.mockImplementation(async (_, options) => {
			const query = JSON.parse(options.body).query;
			if (!snapshots.has(query)) snapshots.set(query, snapshots.size ? 910e9 : 10);
			return result({ ...empty, sfu: [row('2026-03-01', snapshots.get(query))] });
		});
		expect((await (await request(env)).json()).blocked).toBe(false);
		vi.advanceTimersByTime(60000);
		const updated = await (await request(env)).json();
		expect(updated.account.sfuBytes).toBe(910e9);
		expect(updated.blocked).toBe(true);
		expect(JSON.parse(api.mock.lastCall[1].body).query).toContain(
			'datetime_lt:"2026-03-01T00:01:10Z"'
		);
	});

	it('preserves voice capacity while refusing new video sessions above the video line', async () => {
		const env = { ...config, CALL_VIDEO_STOP_GB: '800' };
		const { command } = managedFixture(env);
		expect(command('sfu', 0, 'end').ok).toBe(true);
		expect(
			command('sfu', 0, 'configure', { policy: { connection: 'sfu', voiceOnly: false } }).ok
		).toBe(true);
		const video = command('sfu', 0, 'join', { mode: 'sfu' });
		expect(video.ok).toBe(true);
		api.mockResolvedValueOnce(result({ ...empty, sfu: [row('2026-03-01', 875e9)] }));
		const endpoint = '/api/calls/sfu/sessions/new';
		expect((await request(env, main, endpoint, video.token)).status).toBe(429);
		expect(command('sfu', 0, 'end').ok).toBe(true);
		expect(
			command('sfu', 0, 'configure', { policy: { connection: 'sfu', voiceOnly: true } }).ok
		).toBe(true);
		const voice = command('sfu', 0, 'join', { mode: 'voice-sfu' });
		expect(voice.ok).toBe(true);
		api.mockResolvedValueOnce(Response.json({ sessionId: 'd'.repeat(64) }));
		expect((await request(env, main, endpoint, voice.token)).status).toBe(200);
		expect(api).toHaveBeenCalledTimes(2);
	});

	it('requires the independent operator code and caps the selected global limit', async () => {
		const env = { ...config };
		const apply = (code, stopGB) =>
			worker.fetch(
				new Request('https://' + main + '/stats/api/policy', {
					method: 'POST',
					headers: {
						Origin: 'https://' + main,
						'Content-Type': 'application/json',
						Authorization: 'Bearer ' + code,
					},
					body: JSON.stringify({ stopGB }),
				}),
				env
			);
		expect((await apply(access, 800)).status).toBe(401);
		expect((await apply(auth, 901)).status).toBe(400);
		expect((await apply(auth, -1)).status).toBe(400);
		expect(api).not.toHaveBeenCalled();
		const { createMeter } = await import('../../worker/traffic.js');
		const values = new Map();
		const collect = createMeter(env, {
			get: (k) => values.get(k),
			put: (k, v) => values.set(k, v),
		});
		env.CHAT_ROOM = {
			idFromName: () => 0,
			get: () => ({ fetch: (url, init) => collect(new Request(url, init)) }),
		};
		api.mockResolvedValueOnce(result({ ...empty, turn: [row('2026-03-01', 810e9)] }));
		expect(await (await apply(auth, 800)).json()).toMatchObject({
			stopGB: 800,
			blocked: true,
			ceilingGB: 900,
		});
		expect(await (await request(env)).json()).toMatchObject({ stopGB: 800, blocked: true });
		expect(await (await apply(auth, 900)).json()).toMatchObject({ stopGB: 900, blocked: false });
		expect([...values.values()]).toEqual([900]);
	});

	it.each([0, 1500])(
		'keeps an active guard when a parallel read started %i ms earlier finishes late',
		async (lag) => {
			const env = { ...config };
			const { tickets } = managedFixture(env);
			const slow = Promise.withResolvers();
			const started = Promise.withResolvers();
			api.mockImplementationOnce(() => {
				started.resolve();
				return slow.promise;
			});
			const session = '/api/calls/sfu/sessions/new';
			const first = request(env, main, session, tickets.sfu[0]);
			await started.promise;
			vi.advanceTimersByTime(lag);
			api.mockResolvedValueOnce(result({ ...empty, turn: [row('2026-03-01', 901e9)] }));
			expect((await (await request(env)).json()).blocked).toBe(true);
			api.mockResolvedValueOnce(Response.json({ sessionId: 'd'.repeat(64) }));
			slow.resolve(result({ ...empty, turn: [row('2026-03-01', 899e9)] }));
			const status = (await first).status;
			const latest = await (await request(env)).json();
			expect({ status, blocked: latest.blocked, issued: api.mock.calls.length > 2 }).toEqual({
				status: 429,
				blocked: true,
				issued: false,
			});
		}
	);

	it('refreshes at midnight even inside the cache window', async () => {
		const env = { ...config };
		vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
		api.mockResolvedValueOnce(result({ ...empty, turn: [row('2026-12-31', 1001e9)] }));
		expect((await (await request(env)).json()).blocked).toBe(true);
		vi.advanceTimersByTime(1000);
		api.mockResolvedValueOnce(result(empty));
		const next = await (await request(env)).json();
		expect(next.start).toBe('2027-01-01');
		expect(next.blocked).toBe(false);
		expect(next.daily).toEqual([{ date: '2027-01-01', turnBytes: 0, sfuBytes: 0 }]);
	});
});
