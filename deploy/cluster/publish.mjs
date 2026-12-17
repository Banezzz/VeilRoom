import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { put, read, requireThat, root, load } from './inventory.mjs';
import { review, requireIdle } from './plan.mjs';

function invoke(command, args, env = process.env) {
	return execFileSync(command, args, {
		cwd: root,
		env,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 8 * 1024 * 1024,
	}).trim();
}
export function revision() {
	const git = (...args) => invoke('git', args);
	requireThat(!git('status', '--porcelain'), 'Use a clean release checkout');
	return git('rev-parse', 'HEAD');
}
export function renderController(ctx, id, env) {
	const folder = join(ctx.control, 'release-' + id);
	mkdirSync(folder, { mode: 0o700 });
	put(join(folder, 'pool'), env.MEDIA_NODES);
	put(join(folder, 'worker.json'), JSON.stringify(env, null, 2));
	return folder;
}
export function composeOptions(ctx, folder) {
	return {
		PUBLIC_ORIGIN: ctx.inventory.site,
		CALL_HOST_ACCESS: ctx.inventory.access,
		POOL_FILE: join(folder, 'pool'),
		CALLS_FILE: join(ctx.control, 'calls'),
		TICKET_KEY_FILE: join(ctx.control, 'tickets'),
		OPERATOR_FILE: join(ctx.control, 'operator'),
	};
}
function dockerEnv() {
	const clean = Object.fromEntries(
		Object.entries(process.env).filter(([k]) => !k.startsWith('COMPOSE_'))
	);
	requireThat(
		!clean.DOCKER_HOST &&
			invoke(
				'docker',
				['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
				clean
			).startsWith('unix://'),
		'Select a local Docker context'
	);
	return clean;
}

export function destination(ctx) {
	if (ctx.legacy) return null;
	if (ctx.inventory.controller === 'worker') {
		const account = process.env.CLOUDFLARE_ACCOUNT_ID;
		if (!account) return null;
		requireThat(/^[a-f0-9]{32}$/.test(account), 'Invalid CLOUDFLARE_ACCOUNT_ID');
		return account;
	}
	const engine = invoke('docker', ['info', '--format', '{{.ID}}'], dockerEnv());
	requireThat(/^[A-Za-z0-9:-]{12,96}$/.test(engine), 'Could not identify Docker engine');
	return engine;
}
function docker(ctx, folder, phase) {
	const clean = dockerEnv();
	const args = [
		'compose',
		'--env-file',
		'/dev/null',
		'-p',
		'vr-' + ctx.inventory.name,
		'-f',
		'deploy/standalone.yml',
	];
	invoke('docker', [...args, ...phase], { ...clean, ...composeOptions(ctx, folder) });
}
const wrangler = join(root, 'node_modules/.bin/wrangler');
function worker(ctx, folder, dry) {
	const args = [
		'deploy',
		'--name',
		ctx.inventory.name,
		'--keep-vars',
		'--secrets-file',
		join(folder, 'worker.json'),
	];
	if (dry) args.push('--dry-run');
	invoke(wrangler, args, {
		...process.env,
		WRANGLER_WRITE_LOGS: 'false',
		WRANGLER_SEND_METRICS: 'false',
	});
}

export async function publish(ctx, id, commit, exportOnly = false) {
	const { plan, env } = review(ctx, id, commit);
	requireThat(
		!ctx.legacy || exportOnly,
		'Imported controllers are export-only. No host or controller was changed.'
	);
	if (!exportOnly)
		requireThat(
			plan.destination && plan.destination === destination(ctx),
			'Target account or Docker engine missing or changed. Run plan again.'
		);
	requireThat(
		!existsSync(join(ctx.control, 'release-' + id)),
		'Plan already used. Generate a fresh plan.'
	);
	await requireIdle(ctx, plan);
	const folder = renderController(ctx, id, env);
	if (exportOnly) return;
	const cf = ctx.inventory.controller === 'worker';
	if (cf) {
		invoke('npm', ['run', 'build']);
		invoke(process.execPath, ['scripts/verify-deployment.mjs', '--local']);
		worker(ctx, folder, true);
	} else {
		docker(ctx, folder, ['config', '--quiet']);
		docker(ctx, folder, ['build', 'web']);
	}
	// Recheck after potentially long builds. Never switch based on a stale review.
	const current = load(ctx.dir);
	review(current, id, revision());
	requireThat(
		read(join(folder, 'pool')) === env.MEDIA_NODES &&
			read(join(folder, 'worker.json')) === JSON.stringify(env, null, 2),
		'Release files changed'
	);
	await requireIdle(current, plan);
	requireThat(plan.destination === destination(current), 'Target changed during build');
	if (cf) worker(current, folder, false);
	else docker(current, folder, ['up', '-d', '--no-build', 'web']);
	put(join(folder, 'published.json'), JSON.stringify({ commit, at: new Date(), id }));
}
