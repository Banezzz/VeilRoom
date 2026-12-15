// Run from an independently obtained, clean checkout after npm ci && npm run build.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkProof, fetchBuildFile } from '../client/js/release-proof.js';

const local = process.argv[2] === '--local';
const site = new URL(
	local ? 'http://localhost/' : process.argv[2] || 'https://privacy.curvlabs.xyz/'
);
if (
	site.href !== site.origin + '/' ||
	(site.protocol !== 'https:' &&
		!['http://localhost', 'http://127.0.0.1'].includes(site.protocol + '//' + site.hostname))
)
	throw new Error('Use only an HTTPS origin, without credentials, a room URL or invitation.');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const bytes = readFileSync('dist/build-proof.json');
const proof = JSON.parse(bytes);
const commit = git('rev-parse', 'HEAD');
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (
	git('status', '--porcelain') ||
	!checkProof(proof, { repository: proof.repository, commit, version })
)
	throw new Error('Check out a clean trusted commit and rebuild with npm run build.');
const sha = (data) => createHash('sha256').update(data).digest('hex');
async function compare(path, expectedSize, expectedHash) {
	if (local) {
		const file = readFileSync('dist/' + path);
		if (file.length !== expectedSize || sha(file) !== expectedHash)
			throw new Error('Mismatch: ' + path);
		return;
	}
	const url = new URL(path === 'index.html' ? '/' : path, site);
	const response = await fetchBuildFile(url, commit, AbortSignal.timeout(30000));
	if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
	const hash = createHash('sha256');
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > expectedSize) throw new Error('Larger than expected: ' + path);
		hash.update(chunk);
	}
	if (size !== expectedSize || hash.digest('hex') !== expectedHash)
		throw new Error('Mismatch: ' + path);
}
console.log(proof.repository, version, commit, local ? 'local build' : site.origin);
console.log('Local manifest SHA-256', sha(bytes));
await compare('build-proof.json', bytes.length, sha(bytes));
for (const file of proof.files) await compare(file.path, file.bytes, file.sha256);
console.log(
	proof.files.length + ' client files match the local build. Server behavior is outside this check.'
);
