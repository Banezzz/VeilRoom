import { join } from 'node:path';
import {
	example,
	importLegacy,
	load,
	outside,
	prepare,
	put,
	requireThat,
	settings,
} from './cluster/inventory.mjs';
import { makePlan, inspect, display, review } from './cluster/plan.mjs';
import { destination, publish, revision } from './cluster/publish.mjs';

const help = `VeilRoom · private cluster setup
  npm run cluster -- init FILE [COUNT]
  npm run cluster -- import PRIVATE_JSON DIR
  npm run cluster -- prepare FILE DIR [--from PRIOR_DIR]
  npm run cluster -- status DIR
  npm run cluster -- plan DIR
  npm run cluster -- show DIR PLAN_ID
  npm run cluster -- export DIR --approve PLAN_ID
  npm run cluster -- apply DIR --approve PLAN_ID
Keep files outside all Git checkouts. Only apply publishes the controller.
See docs/cluster.en.md or docs/cluster.md.`;
async function main([op, src, arg, flag, prior, ...extra]) {
	if (!op || op === '--help') {
		console.log(help);
		return;
	}
	requireThat(!!src && !extra.length, 'Check arguments with --help');
	if (op === 'import' && arg && !flag) {
		importLegacy(src, arg);
		const ctx = load(arg);
		console.log(
			'Imported',
			ctx.pool.length,
			'existing nodes. Provider:',
			ctx.provider,
			'· management only, no new node keys or deployment.'
		);
		return;
	}
	if (op === 'init' && !flag && !prior) {
		put(outside(src), JSON.stringify(example(Number(arg ?? 3)), null, 2));
		console.log('Edit the private example. Replace all placeholder addresses before preparing.');
		return;
	}
	if (op === 'prepare' && arg && ((flag === '--from' && prior) || (!flag && !prior))) {
		prepare(src, arg, prior);
		const ctx = load(arg);
		console.table(ctx.inventory.nodes.slice(0, 20).map(settings));
		if (ctx.pool.length > 20) console.log('First 20 shown. Total node packages:', ctx.pool.length);
		console.log(
			'No deployment made. Transfer only each node’s own directory. Never transfer the controller directory to a media node.'
		);
		return;
	}
	if (!['plan', 'status', 'show', 'apply', 'export'].includes(op)) throw Error(help);
	const ctx = load(src);
	if (op === 'status' && !arg) {
		console.table(await inspect(ctx));
		return;
	}
	if (['apply', 'export'].includes(op))
		requireThat(
			arg === '--approve' && !!flag && !prior,
			'No action taken. Supply --approve with the reviewed plan ID.'
		);
	const commit = revision();
	if (op === 'plan' && !arg) {
		const { plan, id } = await makePlan(ctx, commit, undefined, undefined, destination(ctx));
		display(ctx, plan, id);
		return;
	}
	if (op === 'show' && arg && !flag) {
		display(ctx, review(ctx, arg, commit).plan, arg);
		return;
	}
	if (['apply', 'export'].includes(op) && arg === '--approve' && flag && !prior) {
		display(ctx, review(ctx, flag, commit).plan, flag);
		await publish(ctx, flag, commit, op === 'export');
		console.log(
			op === 'export'
				? 'Export only. No deployment made.'
				: 'Controller published. Verify the site, operator dashboard and a real encrypted call.'
		);
		console.log('Local controller release:', join('control', 'release-' + flag));
		return;
	}
	requireThat(false, 'No action taken. Check arguments with --help');
}
main(process.argv.slice(2)).catch((e) => {
	// The underlying tool and path diagnostics can contain credentials.
	console.error(
		e.code === 'VR_CLUSTER' || /^n\d+: /.test(e.message)
			? e.message
			: 'Cluster operation failed. Check the private paths, file modes, inventory, release checkout and controller tools. See --help.'
	);
	process.exitCode = 1;
});
