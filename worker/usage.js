// Cloudflare Realtime's shared allowance is account-wide. Only request aggregate
// egress by UTC day. No participant, IP address, session or media is collected.
const GB = 1_000_000_000;
const DAY = 86_400_000;
const includedGB = 1000;
const pricePerGB = 0.05;
const cache = new WeakMap();
const timestamp = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';
const date = (ms) => new Date(ms).toISOString().slice(0, 10);
const id = (value) => typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value);

export function monitoringEnabled(env) {
	return [
		env.CALL_VIDEO_STOP_GB,
		env.CALL_STOP_GB,
		env.CALL_CYCLE_DAY,
		env.CALL_USAGE_CODE,
		env.CALL_ANALYTICS_TOKEN,
		env.CALL_ACCOUNT_ID,
	].some((value) => value !== undefined);
}

function cycle(now, anchor) {
	if (!/^(?:[1-9]|[12]\d|3[01])$/.test(anchor)) throw new Error('Invalid billing day');
	const today = new Date(now);
	const year = today.getUTCFullYear();
	const month = today.getUTCMonth();
	const boundary = (n) =>
		Math.min(Date.UTC(year, month + n, Number(anchor)), Date.UTC(year, month + n + 1, 0));
	const offset = now < boundary(0) ? -1 : 0;
	return { start: boundary(offset), end: boundary(offset + 1) };
}

function reportQuery(env, from, to) {
	const { CALL_ACCOUNT_ID: account, TURN_KEY_ID: turn, SFU_APP_ID: sfu } = env;
	if (!id(account) || (turn !== undefined && !id(turn)) || (sfu !== undefined && !id(sfu))) {
		throw new Error('Invalid Analytics identifier');
	}
	// These are validated hex identifiers and ISO dates, never browser input.
	// Date-only filters are invariant for 24 hours and can return stale provider
	// snapshots. Move the cutoff with each refresh, retaining daily aggregation.
	const range = 'datetime_geq:"' + timestamp(from) + '",datetime_lt:"' + timestamp(to) + '"';
	const group = (name, dataset, extra = '') =>
		name +
		':' +
		dataset +
		'(limit:32,filter:{' +
		range +
		extra +
		'}){dimensions{date} sum{egressBytes}}';
	const rows = [
		group('turn', 'callsTurnUsageAdaptiveGroups'),
		group('sfu', 'callsUsageAdaptiveGroups'),
	];
	if (turn) rows.push(group('siteTurn', 'callsTurnUsageAdaptiveGroups', ',keyId:"' + turn + '"'));
	if (sfu) rows.push(group('siteSfu', 'callsUsageAdaptiveGroups', ',appId:"' + sfu + '"'));
	return (
		'query NodeCryptUsage{viewer{accounts(filter:{accountTag:"' +
		account +
		'"}){' +
		rows.join('\n') +
		'}}}'
	);
}

function count(rows, days, field) {
	if (!Array.isArray(rows) || rows.length > days.size) throw new Error('Missing usage data');
	const seen = new Set();
	let sum = 0;
	for (const row of rows) {
		const day = row?.dimensions?.date;
		const bytes = row?.sum?.egressBytes;
		if (!days.has(day) || seen.has(day) || !Number.isSafeInteger(bytes) || bytes < 0) {
			throw new Error('Invalid usage data');
		}
		seen.add(day);
		if (field) days.get(day)[field] = bytes;
		sum += bytes;
		if (!Number.isSafeInteger(sum)) throw new Error('Invalid usage total');
	}
	return sum;
}

async function read(env, now, start, end) {
	const token = env.CALL_ANALYTICS_TOKEN;
	if (typeof token !== 'string' || !/^[!-~]{16,512}$/.test(token))
		throw new Error('Missing analytics token');
	const rawLimit = String(env.CALL_STOP_GB ?? 950);
	if (!/^\d{1,4}(?:\.\d{1,3})?$/.test(rawLimit) || Number(rawLimit) > includedGB) {
		throw new Error('Invalid usage threshold');
	}
	const stopGB = Number(rawLimit);
	const videoLimit = String(env.CALL_VIDEO_STOP_GB ?? stopGB);
	if (!/^\d{1,4}(?:\.\d{1,3})?$/.test(videoLimit) || Number(videoLimit) > includedGB)
		throw new Error('Invalid video threshold');
	const videoStopGB = Math.min(stopGB, Number(videoLimit));
	const query = reportQuery(env, start, now);
	const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
		method: 'POST',
		redirect: 'manual',
		signal: AbortSignal.timeout(6000),
		headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
		body: JSON.stringify({ query }),
	});
	if (!response.ok) throw new Error('Usage service unavailable');
	const { data, errors } = await response.json();
	const accounts = data?.viewer?.accounts;
	if (
		(errors !== null && errors !== undefined && (!Array.isArray(errors) || errors.length)) ||
		!Array.isArray(accounts) ||
		accounts.length !== 1
	) {
		throw new Error('Incomplete analytics response');
	}
	const [a] = accounts;
	const days = new Map();
	for (let t = start; t <= now; t += DAY) {
		days.set(date(t), { date: date(t), turnBytes: 0, sfuBytes: 0 });
	}
	const account = {
		turnBytes: count(a.turn, days, 'turnBytes'),
		sfuBytes: count(a.sfu, days, 'sfuBytes'),
	};
	const siteDays = new Map(
		[...days.keys()].map((date) => [date, { date, turnBytes: 0, sfuBytes: 0 }])
	);
	const site = {
		turnBytes: env.TURN_KEY_ID ? count(a.siteTurn, siteDays, 'turnBytes') : 0,
		sfuBytes: env.SFU_APP_ID ? count(a.siteSfu, siteDays, 'sfuBytes') : 0,
	};
	return {
		start: date(start),
		end: date(end),
		asOf: timestamp(now),
		includedGB,
		pricePerGB,
		stopGB,
		videoStopGB,
		videoBlocked: account.turnBytes + account.sfuBytes >= Math.round(videoStopGB * GB),
		blocked: account.turnBytes + account.sfuBytes >= Math.round(stopGB * GB),
		account,
		site,
		daily: [...days.values()],
		siteDaily: [...siteDays.values()],
	};
}

export async function usageReport(env) {
	const now = Date.now();
	const { start, end } = cycle(now, env.CALL_CYCLE_DAY ?? 1);
	const snapshot = cache.get(env);
	if (snapshot && now < snapshot.until && now >= snapshot.at) return snapshot.value;
	// Never share a pending network promise between Worker request contexts.
	const value = await read(env, now, start, end);
	// Concurrent requests can finish out of order. Never let a stale result
	// reopen issuance or replace a more recent report in the dashboard cache.
	const latest = cache.get(env)?.value;
	if (
		latest &&
		(latest.asOf > value.asOf ||
			(latest.asOf === value.asOf &&
				latest.account.turnBytes + latest.account.sfuBytes >
					value.account.turnBytes + value.account.sfuBytes))
	)
		return latest;
	cache.set(env, {
		at: now,
		until: Math.min(now + 30000, (Math.floor(now / DAY) + 1) * DAY),
		value,
	});
	return value;
}
