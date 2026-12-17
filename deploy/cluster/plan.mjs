import { createHmac, createHash } from 'node:crypto';
import { join } from 'node:path';
import { control } from '../../shared/media-gateway.js';
import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { providers } from '../../worker/providers.js';
import { measureLinks } from './measure.mjs';
import { read, put, requireThat, settings } from './inventory.mjs';

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const minute = 60000;
function ticket(ctx, plan) {
	return createHmac('sha256', ctx.creds.plan_key)
		.update(JSON.stringify({ plan, config: ctx.inventory, pool: ctx.pool, credentials: ctx.creds }))
		.digest('hex');
}
export function controllerSettings(ctx, links) {
	const pool = ctx.pool.map((node) => {
		const adjacent = links[node.id];
		return adjacent && Object.keys(adjacent).length ? { ...node, links: adjacent } : node;
	});
	const env = {
		MEDIA_NODES: JSON.stringify(pool),
		MEDIA_PROVIDER: 'self-hosted',
		MEDIA_TICKET_KEY: ctx.creds.tickets,
		CALL_USAGE_CODE: ctx.creds.operator,
		CALL_ACCESS_CODE: ctx.creds.calls,
		CALL_HOST_ACCESS: ctx.inventory.access,
	};
	requireThat(providers(env).nodes.length === pool.length, 'Controller refused the generated pool');
	requireThat(
		ctx.inventory.controller !== 'worker' || Buffer.byteLength(env.MEDIA_NODES) + 1 <= 5120,
		'Pool exceeds the Worker secret size. Shorten control hostnames or turn off mesh.'
	);
	return env;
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
	// A broken SSH path must not silently erase a working cluster topology.
	if (inventory.mesh && pool.length > 1) {
		for (const n of pool)
			requireThat(
				Object.keys(links[n.id] || {}).length === pool.length - 1,
				'Incomplete mesh at ' + n.id + '. Check SSH, DNS, TLS and reachability. No changes made.'
			);
	}
	const env = controllerSettings(ctx, links);
	const plan = {
		schema: 1,
		destination,
		commit,
		created: Date.now(),
		digest: MEDIA_DIGEST,
		controller: inventory.controller,
		name: inventory.name,
		site: inventory.site,
		access: inventory.access,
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
		ticket(ctx, plan) === token && token.slice(0, 16) === id && plan.schema === 1,
		'Plan or configuration changed. Measure again.'
	);
	requireThat(
		plan.commit === commit && Date.now() >= plan.created && Date.now() - plan.created < 30 * minute,
		'Plan expired or checkout changed. Run plan again.'
	);
	const env = controllerSettings(ctx, plan.links);
	requireThat(
		digest(env) === plan.settingsDigest && plan.digest === MEDIA_DIGEST,
		'Controller settings changed'
	);
	return { plan, env };
}
export async function requireIdle(ctx, plan, check = inspect) {
	const health = await check(ctx);
	const settingsOnly = (rows) => rows.map(({ busy, ...cfg }) => cfg);
	requireThat(!health.some((h) => h.busy), 'Wait for calls, leases and bridges to drain');
	requireThat(
		digest(settingsOnly(health)) === digest(settingsOnly(plan.health)),
		'Node policy changed. Run plan again.'
	);
}
export function display(ctx, plan, id) {
	console.log('Controller', plan.controller, plan.name, plan.site, '·', plan.commit);
	console.log(
		plan.destination
			? 'Target account or engine: …' + plan.destination.slice(-8)
			: 'Export only. Set CLOUDFLARE_ACCOUNT_ID before plan to enable Worker publication.'
	);
	console.log('Self-hosted media only. Host access:', plan.access);
	console.table(
		plan.health.map((h, i) => ({
			node: h.id,
			control: ctx.inventory.nodes[i].host,
			admissionMbps: h.capacity,
			monthlyGB: h.limitGB || 'unlimited',
			sessions: h.maxSessions,
			weight: h.weight,
			busy: h.busy,
			turnBytesPerSecond: settings(ctx.inventory.nodes[i]).TURN_BPS,
		}))
	);
	if (Object.keys(plan.links).length) {
		console.log('Measured TCP handshake latency (ms) for the proposed SFU links');
		console.table(plan.links);
	} else console.log('Single-node placement per call. No inter-node links.');
	console.log(
		'Approval publishes the controller and its media pool, access policy, ticket and operator secrets. Existing media services and their limits stay unchanged.'
	);
	console.log(
		'No deployment yet. Check the target, back up existing settings and confirm no calls are active. Approval expires in 30 minutes.'
	);
	console.log('Approval ID', id);
	console.log(
		'npm run cluster -- ' + (plan.destination ? 'apply' : 'export') + ' BUNDLE_DIR --approve ' + id
	);
}
