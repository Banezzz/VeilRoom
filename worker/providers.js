import { readDirectory, candidates, globalPool } from './directory.js';
import { MAX_MEDIA_NODES, MAX_GLOBAL_NODES } from '../shared/media-pool.js';
import { mapPool } from './pool.js';
import { MEDIA_DIGEST } from '../shared/media-release.js';
import { control, edgeSDP } from '../shared/media-gateway.js';
import { budgetSnapshot } from './traffic.js';
import { freshProbe } from './probes.js';
const secret = /^[a-f0-9]{64}$/;
const localAliases = new Set(
	Array.from({ length: MAX_MEDIA_NODES }, (_, i) => 'media-edge-' + (i + 1))
);
const denied = { mode: 'direct', nodes: [] };
const validated = new WeakMap();
export function providers(env) {
	const mode = env.MEDIA_PROVIDER ?? 'cloudflare';
	if (mode === 'cloudflare') return { mode, nodes: [] };
	if (!['self-hosted', 'hybrid'].includes(mode)) return denied;
	try {
		const directory = readDirectory(env);
		const { nodes } = directory;
		if (
			!Array.isArray(nodes) ||
			!nodes.length ||
			nodes.length > MAX_GLOBAL_NODES ||
			env.MEDIA_TICKET_KEY === env.CALL_USAGE_CODE ||
			env.MEDIA_TICKET_KEY === env.CALL_ACCESS_CODE ||
			!secret.test(env.MEDIA_TICKET_KEY)
		)
			return denied;
		const previous = validated.get(nodes);
		if (
			previous &&
			previous.usage === env.CALL_USAGE_CODE &&
			previous.access === env.CALL_ACCESS_CODE &&
			previous.origin === env.PUBLIC_ORIGIN
		)
			return { mode, ...directory };
		const ids = new Set(),
			keys = new Set([env.MEDIA_TICKET_KEY, env.CALL_ACCESS_CODE, env.CALL_USAGE_CODE]);
		for (const n of nodes) {
			const url = new URL(n.control);
			if (
				ids.has(url.origin) ||
				ids.has(n.ingress) ||
				typeof n.id !== 'string' ||
				!/^n[1-9][0-9]{0,3}$/.test(n.id) ||
				ids.has(n.id) ||
				!secret.test(n.key) ||
				keys.has(n.key) ||
				url.origin !== n.control ||
				!(
					url.protocol === 'https:' ||
					(url.protocol === 'http:' &&
						env.PUBLIC_ORIGIN === 'http://localhost' &&
						localAliases.has(url.hostname))
				) ||
				!/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(n.ingress) ||
				n.ingress.split('.').some((s) => String(Number(s)) !== s || Number(s) > 255) ||
				(!n.turn && !n.sfu) ||
				typeof n.turn !== 'boolean' ||
				typeof n.sfu !== 'boolean'
			)
				return denied;
			ids.add(n.id);
			ids.add(url.origin);
			ids.add(n.ingress);
			keys.add(n.key);
		}
		if (directory.regions)
			validated.set(nodes, {
				usage: env.CALL_USAGE_CODE,
				access: env.CALL_ACCESS_CODE,
				origin: env.PUBLIC_ORIGIN,
			});
		return { mode, ...directory };
	} catch {
		return denied;
	}
}
const finite = (v) => Number.isFinite(v) && v >= 0;
function numbers(row, fields) {
	return Object.fromEntries(
		fields
			.filter((k) => finite(row?.[k]) && row[k] <= Number.MAX_SAFE_INTEGER)
			.map((k) => [k, row[k]])
	);
}
function history(input, size, count) {
	const now = Math.floor(Date.now() / size);
	const out = {};
	for (let i = now - count + 1; i <= now; i++) {
		if (input?.[i])
			out[i] = numbers(input[i], [
				'rx',
				'tx',
				'turn',
				'sfu',
				'bridge',
				'originTx',
				'originRx',
				'checks',
				'up',
				'turnUp',
				'faults',
				'turnFaults',
				'metered',
				'intervals',
			]);
	}
	return out;
}
function workerCounts(list, limit) {
	return Array.isArray(list) &&
		list.length <= 4 &&
		list.every((n) => Number.isInteger(n) && n >= 0 && n <= limit)
		? list
		: undefined;
}
const HEALTH_TIMEOUT = 2500;
export function inspectPool(
	nodes,
	{ details = false, scope, known, concurrency, timeoutMs = HEALTH_TIMEOUT } = {}
) {
	return mapPool(
		nodes,
		timeoutMs,
		(node, _index, timeout) =>
			node.id === known?.id
				? known
				: timeout
					? inspectNode(node, undefined, details, scope, timeout)
					: { id: node.id, ok: false },
		concurrency
	);
}
export async function inspectNode(node, edit, details = false, scope, timeout = HEALTH_TIMEOUT) {
	const start = Date.now();
	try {
		const r = await control(
			node,
			edit
				? { ...edit, op: edit.origin ? 'originPolicy' : 'policy' }
				: { op: 'health', details, scope },
			timeout
		);
		const keys = [
			'load',
			'mbps',
			'capacity',
			'usedGB',
			'limitGB',
			'rooms',
			'sessions',
			'maxSessions',
			'weight',
			'uptime',
			'loss',
			'jitter',
		];
		if (
			!keys.every((k) => finite(r[k])) ||
			r.capacity <= 0 ||
			r.maxSessions < 1 ||
			r.weight <= 0 ||
			!['active', 'drain', 'off'].includes(r.state) ||
			r.ingress !== node.ingress
		)
			throw Error();
		// No address, URL, raw errors, secrets or node-supplied labels in the operator UI.
		return {
			id: node.id,
			ok: true,
			combined: r.combined === true,
			maintenance: r.maintenance === true,
			verified:
				r.signatureValid === true &&
				r.artifact === MEDIA_DIGEST &&
				r.originArtifact === MEDIA_DIGEST,
			bridgeReady: !!r.bridge,
			bridgeFailure: r.bridge?.failed === true,
			bridges: numbers(r.bridge, ['incoming', 'outgoing', 'bytes']),
			originState: ['active', 'drain', 'off'].includes(r.originState) ? r.originState : 'active',
			originExhausted: r.originExhausted === true,
			...numbers(r, [
				'turnLoad',
				'originUsedGB',
				'originLimitGB',
				'people',
				'turnLeases',
				'turnSlots',
			]),
			current: {
				edgeScoped: r.current?.edgeScoped === true,
				sfuScoped: r.current?.sfuScoped === true,
				...numbers(r.current, [
					'edgeCpu',
					'sfuCpu',
					'edgeLoop',
					'sfuLoop',
					'sfuWorkers',
					'sfuHostCpu',
					'cpu',
					'memory',
					'ramMB',
					'inMbps',
					'outMbps',
					'originCpu',
					'originMemory',
					'originRamMB',
					'originInMbps',
					'originOutMbps',
					'turnMbps',
					'sfuMbps',
				]),
				workerSessions: workerCounts(r.current?.workerSessions, 64),
				workerLoops: workerCounts(r.current?.workerLoops, 100),
				measured: r.current?.measured === true,
			},
			...(details && r.history
				? {
						history: {
							hours: history(r.history.hours, 3600000, 24),
							days: history(r.history.days, 86400000, 32),
						},
					}
				: {}),
			ms: Date.now() - start,
			state: r.state,
			privateMs: finite(r.ms) ? r.ms : 0,
			exhausted: r.exhausted === true,
			turnEnabled: node.turn,
			sfuEnabled: node.sfu,
			turn: node.turn && r.turn === true,
			sfu: node.sfu && r.sfu === true,
			...Object.fromEntries(keys.map((k) => [k, r[k]])),
		};
	} catch {
		return { id: node.id, ok: false };
	}
}
function pathLoad(n, kind) {
	return kind === 'turn' ? (n.turnLoad ?? n.load) : n.load;
}
export function score(n, kind = 'sfu') {
	// Health checks already include the private probe. TURN never traverses the SFU.
	const rtt = kind === 'sfu' ? n.ms : Math.max(0, n.ms - (n.privateMs || 0));
	return (
		(30 * Math.min(1, rtt / 600) +
			20 * Math.min(1, n.loss / 10) +
			15 * Math.min(1, n.jitter / 100) +
			10 * Math.min(1, Math.max(pathLoad(n, kind), (n.current?.cpu || 0) / 100)) +
			15 * Math.min(1, n.mbps / n.capacity) +
			10 * Math.min(1, n.sessions / n.maxSessions)) /
		n.weight
	);
}
// Pick a room once. Near-equal paths share admissions without moving live media.
function blended(report, kind, group) {
	const host = score(report, kind);
	return group ? 0.35 * host + (0.65 * (group.costs[report.id] ?? 75)) / report.weight : host;
}
export function groupUpgrade(reports, room, group) {
	const { mediaRoute, mode, moves } = room.meta;
	if (!group || group.count < 2 || (moves || 0) >= 3 || !mediaRoute || mediaRoute === 'cloud')
		return null;
	const kind = mode.endsWith('sfu') ? 'sfu' : 'turn';
	const current = reports.find((n) => n.id === mediaRoute);
	if (!current || !eligible(current, kind, true)) return null;
	const seats = Array.from(room.members.values()).filter((m) => m.lease);
	// Initial selection can penalize a missing probe. Upgrades need paired
	// samples from the same participants for both sides of the comparison.
	const now = Date.now();
	const measured = (id) =>
		seats.every(
			({ lease }) => !lease.scores || !freshProbe(lease, now) || Number.isFinite(lease.scores[id])
		);
	if (!measured(mediaRoute)) return null;
	const next = bestRoute(
		reports.filter((n) => measured(n.id)),
		kind,
		0,
		mediaRoute,
		group,
		seats.length
	);
	const candidate = reports.find((n) => n.id === next);
	return candidate && blended(current, kind, group) - blended(candidate, kind, group) >= 15
		? next
		: null;
}
export function bestRoute(reports, kind, seed = 0, skip, group, seats = 1) {
	const needed = seats * (kind === 'sfu' ? 2 : 1);
	const ready = reports
		.filter((n) => n.id !== skip && eligible(n, kind) && n.sessions + needed <= n.maxSessions)
		.sort((a, b) => blended(a, kind, group) - blended(b, kind, group));
	if (!ready.length) return null;
	const weights = ready.map((n) =>
		Math.exp((blended(ready[0], kind, group) - blended(n, kind, group)) / (group ? 3 : 10))
	);
	let pick = (seed / 4294967296) * weights.reduce((sum, x) => sum + x, 0);
	return (ready.find((_, i) => (pick -= weights[i]) < 0) || ready[0]).id;
}
export function eligible(n, kind, current = false) {
	return (
		n.ok &&
		!n.exhausted &&
		n[kind] &&
		(kind !== 'sfu' ||
			(!n.originExhausted && n.originState !== 'off' && (current || n.originState !== 'drain'))) &&
		n.state !== 'off' &&
		(!n.limitGB || n.usedGB < n.limitGB) &&
		(current ||
			(n.state === 'active' &&
				n.mbps < n.capacity &&
				n.sessions < n.maxSessions &&
				pathLoad(n, kind) < 1))
	);
}
export async function chooseRoute(
	env,
	mode,
	cloudReady,
	meetingId = '',
	skip,
	seats = 1,
	group,
	region
) {
	const config = providers(env);
	const kind = mode.endsWith('sfu') ? 'sfu' : 'turn';
	const shortlist = candidates(config, {
		region,
		kind,
		meeting: meetingId,
		skip,
		scores: group?.costs,
		limit: 8,
	});
	const reports = await inspectPool(shortlist.filter((n) => n[kind]));
	const seed = Number.parseInt(meetingId.slice(0, 8), 16) || 0;
	const nearby =
		globalPool(config) && region && !group
			? reports.filter((n) => config.byId.get(n.id)?.region === region)
			: [];
	const best =
		bestRoute(nearby, kind, seed, skip, group, seats) ||
		bestRoute(reports, kind, seed, skip, group, seats);
	if (best) return best;
	if (
		config.mode === 'hybrid' &&
		skip !== 'cloud' &&
		cloudReady &&
		env.CALL_ANALYTICS_TOKEN &&
		env.CALL_ACCOUNT_ID &&
		env.CALL_USAGE_CODE
	) {
		try {
			const report = await budgetSnapshot(env);
			const gb = (report.account.turnBytes + report.account.sfuBytes) / 1e9;

			if (!report.blocked && (!report.videoBlocked || mode.startsWith('voice-')) && gb < 900)
				return 'cloud';
		} catch {
			/* No unmetered fallback on a failed read. */
		}
	}
	return null;
}

// Pin once in the authoritative room. Never read a provider or route from a browser.
export async function selectRoute(env, room, ticket, cloudReady, region) {
	const cfg = providers(env);
	if (!cfg.nodes.length) return cfg.mode === 'cloudflare' ? 'cloud' : null;
	const meta = room.mediaMeta(ticket);
	if (!meta || meta.meetingId !== ticket.meetingId) return null;
	if (meta.mediaRoute) return room.activePermit(ticket)?.route || meta.mediaRoute;
	const route = await chooseRoute(
		env,
		ticket.mode,
		cloudReady,
		ticket.meetingId,
		undefined,
		1,
		room.clientScores?.(ticket),
		region
	);
	if (meta.meetingId !== ticket.meetingId || !room.activePermit(ticket)) return null;
	if (!meta.mediaRoute && !route) room.noRoute?.(ticket);
	if (!meta.mediaRoute && route) {
		meta.mediaRoute = route;
		meta.revision++;
		room.persistMedia(ticket);
	}
	return meta.mediaRoute || null;
}
export async function nodeRequest(node, ticket, action, sessionId, body) {
	const r = await control(node, {
		op: action,
		sessionId,
		body,
		scope: ticket.meetingId,
		owner: ticket.epoch,
		expires: ticket.expires,
	});
	if (action === 'turn') {
		if (!/^[0-9]+:[0-9a-f]{32}$/.test(r.username) || !r.credential) throw Error();
		return {
			iceServers: [
				{
					urls: ['udp', 'tcp'].map((proto) => 'turn:' + node.ingress + ':3478?transport=' + proto),
					username: r.username,
					credential: r.credential,
				},
			],
			ttl: r.ttl,
			...(r.shortTurn === true ? { shortTurn: true } : {}),
		};
	}
	if (action === 'renew') return { until: r.until };
	if (action === 'session')
		return { sessionId: r.sessionId, cameraLayers: r.cameraLayers === 2 ? 2 : 1 };
	const payload = {};
	if (r.sessionDescription)
		payload.sessionDescription = edgeSDP(r.sessionDescription, node.ingress, 51000, 51126);
	// The private SFU is ICE Lite. In an SFU offer the browser must take
	// the controlling role, including on Firefox. Preserve a single session flag.
	if (payload.sessionDescription?.type === 'offer') {
		const d = payload.sessionDescription;
		d.sdp = d.sdp.replace(/^a=ice-lite\r?\n/gm, '').replace(/^m=/m, 'a=ice-lite\r\nm=');
	}
	if (r.tracks)
		payload.tracks = r.tracks.map(({ mid, trackName, sessionId, errorCode }) => ({
			mid,
			trackName,
			sessionId,
			errorCode,
		}));
	if (r.requiresImmediateRenegotiation) payload.requiresImmediateRenegotiation = true;
	return payload;
}

// A failed route can still be unreachable when its occupants switch away.
// Keep a single bounded retry off the handover path, even for a full room.
const RELEASE_RETRY_MS = 18000;
async function releasePrevious(node, payload) {
	try {
		await control(node, payload, 3000);
	} catch {
		if (payload.expires <= Date.now() + RELEASE_RETRY_MS) return;
		await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_MS));
		if (payload.expires <= Date.now()) return;
		// Re-sign with a fresh nonce. The SFU matches both scope and owner.
		await control(node, payload, 3000).catch(() => {});
	}
}

export function releaseSeat(env, meta, lease) {
	const turnOnly = meta.mode?.endsWith('relay');
	if ((!turnOnly && !meta.mode?.endsWith('sfu')) || !(lease.until > Date.now())) return;
	const node = providers(env).nodes.find((n) => n.id === (lease.route || meta.mediaRoute));
	if (!node) return;
	// Migration immediately mutates the room and replaces the lease.
	return releasePrevious(node, {
		op: 'release',
		...(turnOnly ? { turnOnly: true } : {}),
		scope: meta.meetingId,
		owner: lease.epoch,
		expires: lease.until,
	});
}
