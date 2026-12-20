// @vitest-environment node
import { it, expect, afterEach, vi } from 'vitest';
import worker from '../../worker/index.js';
import { managedFixture } from '../helpers/meeting.js';
import { readMeetingTicket } from '../../worker/calls.js';
import { manageLease } from '../../client/js/call-renewal.js';

const config = () => ({
	MEDIA_PROVIDER: 'self-hosted',
	CALL_HOST_ACCESS: 'public',
	SFU_APP_SECRET: 'A'.repeat(40),
	MEDIA_TICKET_KEY: 'c'.repeat(64),
	MEDIA_NODES: JSON.stringify([
		{
			id: 'n1',
			control: 'https://edge.example.com',
			ingress: '192.0.2.2',
			key: 'b'.repeat(64),
			sfu: true,
			turn: true,
		},
	]),
});
const renew = (env, token) =>
	worker.fetch(
		new Request('https://room.example.com/api/calls/renew', {
			method: 'POST',
			headers: { Origin: 'https://room.example.com', Authorization: 'Bearer ' + token },
		}),
		env
	);
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
it('renews an active seat over three hours and rejects stale or kicked tickets', async () => {
	vi.useFakeTimers();
	const env = config(),
		{ tickets, command, room } = managedFixture(env);
	const r = room.meetings.rooms.get('room-sfu');
	r.meta.mediaRoute = 'n1';
	r.release = vi.fn();
	vi.stubGlobal(
		'fetch',
		vi.fn(async (_url, opts) => {
			const { payload } = JSON.parse(opts.body);
			expect(payload.op).toBe('renew');
			return Response.json({ until: payload.body.until });
		})
	);
	let token = tickets.sfu[0],
		guest = tickets.sfu[1];
	expect((await renew(env, token)).status).toBe(409);
	for (let i = 0; i < 4; i++) {
		vi.advanceTimersByTime(46 * 60000);
		const old = token,
			result = await renew(env, token);
		expect(result.status).toBe(200);
		token = (await result.json()).token;
		guest = (await (await renew(env, guest)).json()).token;
		expect(token).not.toBe(old);
		expect((await renew(env, old)).status).toBe(403);
		expect(readMeetingTicket(env, 'Bearer ' + token).meetingId).toBe(r.meta.meetingId);
	}
	const target = Array.from(r.members.keys())[1];
	command('sfu', 0, 'kick', { target, meetingId: r.meta.meetingId });
	expect((await renew(env, guest)).status).toBe(403);
	vi.advanceTimersByTime(56 * 60000);
	expect((await renew(env, token)).status).toBe(401);
});
it('does not extend an unreachable node or a removed seat during renewal', async () => {
	vi.useFakeTimers();
	const env = config(),
		{ tickets, room, command } = managedFixture(env);
	const r = room.meetings.rooms.get('room-sfu');
	r.meta.mediaRoute = 'n1';
	r.release = vi.fn();
	vi.advanceTimersByTime(46 * 60000);
	const token = tickets.sfu[0];
	vi.stubGlobal('fetch', async () => Response.json({}, { status: 503 }));
	expect((await renew(env, token)).status).toBe(502);
	vi.stubGlobal('fetch', async (_url, opts) => {
		command('sfu', 0, 'leave', { meetingId: r.meta.meetingId });
		return Response.json({ until: JSON.parse(opts.body).payload.body.until });
	});
	expect((await renew(env, token)).status).toBe(403);
});
it('cancels renewal when leaving and retries a lost reply with the authenticated room socket', async () => {
	vi.useFakeTimers();
	const ac = new AbortController();
	let token = 'first';
	const expire = vi.fn();
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => new Response(null, { status: 403 }))
	);
	const schedule = manageLease({
		signal: ac.signal,
		current: (t) => token === t,
		install: async (t) => {
			token = t;
		},
		recover: async () => ({ token: 'second', remaining: 3300000 }),
		notify: vi.fn(),
		expire,
	});
	schedule('first', 3300000);
	await vi.advanceTimersByTimeAsync(47 * 60000);
	expect(token).toBe('second');
	expect(fetch).toHaveBeenCalledOnce();
	ac.abort();
	await vi.advanceTimersByTimeAsync(3600000);
	expect(expire).not.toHaveBeenCalled();
	expect(fetch).toHaveBeenCalledOnce();
});

it('renews TURN independently of a stopped SFU, without bypassing edge guards or revocation', async () => {
	vi.useFakeTimers();
	const env = { ...config(), TURN_KEY_API_TOKEN: 'T'.repeat(40) };
	const { room, tickets, command, background } = managedFixture(env);
	const r = room.meetings.rooms.get('room-relay');
	r.meta.mediaRoute = 'n1';
	const health = {
		ingress: '192.0.2.2',
		turn: true,
		sfu: false,
		originState: 'off',
		originExhausted: true,
		state: 'active',
		weight: 1,
		load: 0,
		mbps: 1,
		capacity: 100,
		usedGB: 1,
		limitGB: 500,
		rooms: 0,
		sessions: 1,
		maxSessions: 32,
		uptime: 42,
		loss: 0,
		jitter: 0,
	};
	let status = health;
	const requests = [];
	const fetchEdge = vi.fn(async (_url, opts) => {
		const { payload } = JSON.parse(opts.body);
		requests.push(payload.op);
		if (payload.op === 'release' && payload.turnOnly) return Response.json({});
		return payload.op === 'health' ? Response.json(status) : Response.json({}, { status: 503 });
	});
	vi.stubGlobal('fetch', fetchEdge);
	vi.advanceTimersByTime(46 * 60000);
	const token = tickets.relay[0];
	for (const guard of [
		{ maintenance: true },
		{ state: 'off' },
		{ exhausted: true },
		{ turn: false },
		{ usedGB: 500 },
	]) {
		status = { ...health, ...guard };
		expect((await renew(env, token)).ok).toBe(false);
	}
	status = health;
	const response = await renew(env, token);
	expect(response.status).toBe(200);
	expect(requests.every((op) => op === 'health')).toBe(true);
	expect((await renew(env, token)).status).toBe(403);
	fetchEdge.mockImplementationOnce(async () => {
		command('relay', 1, 'leave', { meetingId: r.meta.meetingId });
		return Response.json(health);
	});
	expect((await renew(env, tickets.relay[1])).status).toBe(403);
	await Promise.all(background);
	expect(requests.at(-1)).toBe('release');
});
