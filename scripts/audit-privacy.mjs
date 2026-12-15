// CI guard for application logs and deployment defaults. Never read live traffic.
import { readFileSync, readdirSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
const source = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
for (const name of readdirSync(new URL('../media/', import.meta.url)).filter((n) =>
	n.endsWith('.mjs')
)) {
	const text = source('media/' + name);
	assert(
		!/console\.|process\.(stdout|stderr)|createWriteStream\(/.test(text),
		'No logging or media file streams: ' + name
	);
	if (name !== 'edge.mjs')
		assert(!/writeFile|appendFile/.test(text), 'Unexpected media storage in ' + name);
}
const edge = source('media/edge.mjs');
assert.deepEqual(
	edge
		.match(/writeFileSync\([^;]+;/g)
		?.map((v) => v.includes("stateFile + '.tmp'") && v.includes('JSON.stringify(state)')),
	[true]
);
for (const name of ['worker/utils.js', 'server/server.js']) {
	const text = source(name);
	const logger = text
		.slice(
			text.indexOf('const logEvent') >= 0
				? text.indexOf('const logEvent')
				: text.indexOf('function logEvent')
		)
		.split(/\n\}/, 1)[0];
	assert(
		logger.includes('VeilRoom relay error') && !/\bmessage\b|\berror\.stack\b/.test(logger),
		'Relay errors must not include arguments: ' + name
	);
}
assert(!/console\./.test(source('worker/index.js')), 'Do not log raw Worker events');
for (const name of ['edge', 'origin', 'standalone', 'local-sfu']) {
	const text = source('deploy/' + name + '.yml');
	assert(
		text.includes('driver: none') && text.includes('core: 0'),
		'Check log and core dump policy for ' + name
	);
}
assert(
	source('deploy/turn.sh').includes('log-file=/dev/null') &&
		source('deploy/turn.sh').includes('no-stdout-log')
);
assert(source('deploy/udp.sh').includes('error_log /dev/null'));
assert(source('Dockerfile').includes('access_log off;'));
for (const name of ['edge', 'origin', 'standalone', 'local-sfu']) {
	const text = source('deploy/' + name + '.yml');
	const caps = Array.from(text.matchAll(/mem_limit: (\w+)/g), (m) => m[1]);
	assert(caps.length > 0);
	assert.deepEqual(
		caps,
		Array.from(text.matchAll(/memswap_limit: (\w+)/g), (m) => m[1])
	);
}
console.log('PASS static relay, media storage, logs and core dump policy');
if (process.argv.includes('--docker')) {
	const names = process.argv.slice(process.argv.indexOf('--docker') + 1);
	assert(names.length > 0);
	for (const name of names) {
		assert(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name));
		const result = spawnSync(
			'docker',
			['inspect', '--format', '{{.HostConfig.LogConfig.Type}} {{json .HostConfig.Ulimits}}', name],
			{ encoding: 'utf8' }
		);
		assert.equal(result.status, 0);
		const [driver, ...tail] = result.stdout.trim().split(' ');
		assert.equal(driver, 'none');
		assert(
			JSON.parse(tail.join(' ')).some((v) => v.Name === 'core' && v.Soft === 0 && v.Hard === 0)
		);
	}
	console.log('Verified logging and core limits on ' + names.length + ' containers');
}
