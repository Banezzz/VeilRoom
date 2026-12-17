import { createHmac, createHash } from 'node:crypto';
import { join } from 'node:path';
import { control } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { providers } from '../../worker/providers.js';
import { directoryBindings } from '../../worker/directory.js';
import { MAX_MEDIA_NODES } from '../../shared/media-pool.js';
import { recommend } from './tuning.mjs';
import { measureLinks } from './measure.mjs';
import { read, put, requireThat, settings } from './inventory.mjs';

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const minute = 60000;
function ticket(ctx, plan) {
	return createHmac('sha256', ctx.creds.plan_key)
		.update(JSON.stringify({ plan, config: ctx.inventory, pool: ctx.pool, credentials: ctx.creds }))
		.digest('hex');
}
export function controllerSettings(ctx, links, tuning) {
	const { inventory, creds } = ctx;
	const pool = ctx.pool.map((node) => {
		if (!inventory.mesh) return node;
		const { links: previous, ...base } = node;
		const adjacent = links[node.id];
		return adjacent && Object.keys(adjacent).length ? { ...base, links: adjacent } : base;
	});
	const bindings =
		pool.length > MAX_MEDIA_NODES
			? directoryBindings(pool, creds.tickets, {
					file: inventory.controller === 'docker',
					defaultRegion: inventory.defaultRegion,
					areas: inventory.areas,
					seeds: tuning?.regions,
				})
			: { MEDIA_NODES: JSON.stringify(pool) };
	const env = {
		...bindings,
		MEDIA_PROVIDER: ctx.provider || 'self-hosted',
		MEDIA_TICKET_KEY: creds.tickets,
		CALL_USAGE_CODE: creds.operator,
		CALL_ACCESS_CODE: creds.calls,
		CALL_HOST_ACCESS: inventory.access,
	};
	requireThat(providers(env).nodes.length === pool.length, 'Controller refused the generated pool');
	requireThat(
		inventory.controller !== 'worker' ||
			Object.values(bindings).every((v) => Buffer.byteLength(v) + 1 <= 5120),
		'Pool exceeds the Worker secret size. Shorten control hostnames or turn off mesh.'
	);
	// Imported installations keep their original provider, operator codes and
	// ticket key. Export an allowlisted directory-only patch, never a new site.
	return ctx.legacy ? bindings : env;
}
export async function inspect(ctx) {
	const sample = async (node) => {
		const id = node.id;
		try {
			const h = await control(node, { op: 'health' }, 7000);
			requireThat(
				h.signatureValid === true && h.ingress === node.ingress,
				'signature or address mismatch'
			);
			requireThat(
				h.artifact === MEDIA_DIGEST && h.originArtifact === MEDIA_DIGEST,
				'media version mismatch'
			);
			requireThat(
				h.turn === true &&
					h.sfu === true &&
					h.current?.measured === true &&
					h.bridge &&
					!h.bridge.failed,
				'media or meter unavailable'
			);
			requireThat(
				!h.maintenance &&
					h.state === 'active' &&
					!h.exhausted &&
					!h.originExhausted &&
					h.load < 1 &&
					h.turnLoad < 1 &&
					h.mbps < h.capacity &&
					h.sessions < h.maxSessions,
				'not accepting sessions'
			);
			const busy =
				h.people !== 0 ||
				h.rooms !== 0 ||
				h.sessions !== 0 ||
				h.turnLeases !== 0 ||
				h.bridge.incoming !== 0 ||
				h.bridge.outgoing !== 0;
			return {
				id,
				load: h.load,
				turnLoad: h.turnLoad,
				sessions: h.sessions,
				mbps: h.mbps,
				capacity: h.capacity,
				maxSessions: h.maxSessions,
				weight: h.weight,
				limitGB: h.limitGB,
				busy,
			};
		} catch (e) {
			const reason = e.code === 'VR_CLUSTER' ? e.message : 'signed HTTPS health check failed';
			throw Error(id + ': ' + reason);
		}
	};
	const rows = [];
	for (let i = 0; i < ctx.pool.length; i += 4)
		rows.push(...(await Promise.all(ctx.pool.slice(i, i + 4).map(sample))));
	return rows;
}
export async function makePlan(
	ctx,
	commit,
	check = inspect,
	measure = measureLinks,
	destination = null
) {
	const { inventory, pool } = ctx;
	const health = await check(ctx);
	const hosts = Object.fromEntries(inventory.nodes.map((n) => [n.id, n.ssh]));
	const links = inventory.mesh && pool.length > 1 ? await measure(pool, hosts) : {};
	const tuning = recommend(pool, health, inventory.mesh ? links : undefined);
	if (inventory.mesh && pool.length > 1) {
		requireThat(
			tuning.components === 1 &&
				(pool.length > MAX_MEDIA_NODES || tuning.expectedPairs === tuning.measuredPairs),
			'Incomplete mesh. Check SSH, DNS, TLS and reachability. No changes made.'
		);
	}
	const env = controllerSettings(ctx, links, tuning);
	const changes = [];
	for (const n of pool) {
		if (!inventory.mesh) continue;
		const next = links[n.id] || {};
		for (const dest of new Set([...Object.keys(n.links || {}), ...Object.keys(next)])) {
			const before = n.links?.[dest] ?? null,
				after = next[dest] ?? null;
			if (before !== after) changes.push({ from: n.id, to: dest, before, after });
		}
	}
	const plan = {
		schema: 2,
		tuning,
		changes,
		imported: !!ctx.legacy,
		provider: ctx.provider || 'self-hosted',
		shards: Object.keys(env).filter((k) => k.startsWith('MEDIA_POOL_')).length,
		destination: ctx.legacy ? null : destination,
		commit,
		created: Date.now(),
		digest: MEDIA_DIGEST,
		controller: inventory.controller,
		name: inventory.name,
		site: inventory.site,
		access: ctx.legacy ? 'preserve' : inventory.access,
		health,
		links,
		settingsDigest: digest(env),
	};
	const token = ticket(ctx, plan);
	const id = token.slice(0, 16);
	put(join(ctx.control, 'plan-' + id + '.json'), JSON.stringify({ plan, token }, null, 2));
	return { plan, id };
}
export function review(ctx, id, commit) {
	requireThat(/^[a-f0-9]{16}$/.test(id), 'Use the exact approval ID shown by plan');
	const { plan, token } = JSON.parse(read(join(ctx.control, 'plan-' + id + '.json')));
	requireThat(
		ticket(ctx, plan) === token && token.slice(0, 16) === id && plan.schema === 2,
		'Plan or configuration changed. Measure again.'
	);
	requireThat(
		plan.commit === commit && Date.now() >= plan.created && Date.now() - plan.created < 30 * minute,
		'Plan expired or checkout changed. Run plan again.'
	);
	const env = controllerSettings(ctx, plan.links, plan.tuning);
	requireThat(
		digest(env) === plan.settingsDigest && plan.digest === MEDIA_DIGEST,
		'Controller settings changed'
	);
	return { plan, env };
}
export async function requireIdle(ctx, plan, check = inspect) {
	const health = await check(ctx);
	const settingsOnly = (rows) =>
		rows.map(({ id, capacity, maxSessions, weight, limitGB }) => ({
			id,
			capacity,
			maxSessions,
			weight,
			limitGB,
		}));
	requireThat(!health.some((h) => h.busy), 'Wait for calls, leases and bridges to drain');
	requireThat(
		digest(settingsOnly(health)) === digest(settingsOnly(plan.health)),
		'Node policy changed. Run plan again.'
	);
}
export function display(ctx, plan, id) {
	console.log('Controller', plan.controller, plan.name, plan.site, '·', plan.commit);
	console.log(
		plan.imported
			? 'Export only. Live configuration is not modified.'
			: plan.destination
				? 'Target account or engine: …' + plan.destination.slice(-8)
				: 'Export only. Set CLOUDFLARE_ACCOUNT_ID before plan to enable Worker publication.'
	);
	console.log(
		'Media provider',
		plan.provider,
		'· Host access',
		plan.access,
		'· Private shards',
		plan.shards
	);
	if (plan.imported)
		console.log(
			'Legacy import: export-only. Preserve live services, credentials, provider mode and counters. No host migration.'
		);
	console.log(
		'Nodes',
		plan.health.length,
		'· Reciprocal links',
		plan.tuning.measuredPairs,
		'/',
		plan.tuning.expectedPairs
	);
	for (const warning of plan.tuning.warnings) console.log('Warning:', warning);
	console.table(
		plan.tuning.regions
			.slice(0, 20)
			.map(({ region, primary, backup, candidates }) => ({
				region,
				primary,
				backup,
				candidates: candidates.join(' '),
			}))
	);
	if (plan.health.length > 20)
		console.log(
			'First 20 shown. Review ALL entries in control/plan-' + id + '.json before approval.'
		);
	console.table(
		plan.health.slice(0, 20).map((h, i) => ({
			node: h.id,
			region: ctx.pool[i].region,
			control: ctx.pool[i].control,
			spareSeats: plan.tuning.nodes.find((n) => n.id === h.id)?.spareSeats,
			admissionMbps: h.capacity,
			monthlyGB: h.limitGB || 'unlimited',
			sessions: h.maxSessions,
			weight: h.weight,
			busy: h.busy,
			...(plan.imported ? {} : { turnBytesPerSecond: settings(ctx.inventory.nodes[i]).TURN_BPS }),
		}))
	);
	if (plan.changes.length) {
		console.log(
			'Changed directions',
			plan.changes.length,
			'· TCP handshake latency, ms. Null = absent.'
		);
		console.table(plan.changes.slice(0, 24));
		if (plan.changes.length > 24) console.log('Full link changes: control/plan-' + id + '.json');
	} else
		console.log(plan.imported ? 'No measured link changes.' : 'Single-node placement per call.');
	if (plan.destination)
		console.log(
			'Approval publishes the controller, pool, access policy, ticket and operator secrets. Existing node limits stay unchanged.'
		);
	console.log(
		'Check the target, back up existing settings and confirm no calls are active. Approval expires 30 minutes after measurement.'
	);
	console.log('Approval ID', id);
	console.log(
		'npm run cluster -- ' + (plan.destination ? 'apply' : 'export') + ' BUNDLE_DIR --approve ' + id
	);
}
