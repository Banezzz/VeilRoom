const assert = require('node:assert/strict');
const fs = require('node:fs');
(async () => {
	const [id, state] = process.argv.slice(2);
	const origin = 'http://localhost';
	const response = await fetch(origin + '/stats/api/nodes', {
		method: 'POST',
		headers: {
			Origin: origin,
			'Content-Type': 'application/json',
			Authorization: 'Bearer ' + fs.readFileSync('/run/secrets/operator', 'utf8'),
		},
		body: JSON.stringify({ id, state, weight: 1, capacity: 100, limitGB: 500, maxSessions: 32 }),
	});
	assert.equal(response.status, 200);
	const { nodes } = await response.json();
	assert.equal(nodes.length, 2);
	assert(nodes.every((n) => n.ok && n.turn && n.sfu));
	assert.equal(nodes.find((n) => n.id === id).state, state);
	console.log('PASS policy', id, state);
})().catch((e) => {
	console.error(e.name);
	process.exitCode = 1;
});
