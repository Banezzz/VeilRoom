// Run from an independently obtained, clean checkout after npm ci && npm run build.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { checkProof, embeddedProof, fetchBuildFile } from '../client/js/release-proof.js';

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
function checkEntry(html, policy) {
	if (!proof.entry) return;
	const program = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
	if (!program || createHash('sha256').update(program).digest('base64') !== proof.entry.script)
		throw Error('The embedded program does not match the manifest');
	if (
		policy &&
		!policy
			.split(';')
			.some(
				(rule) =>
					rule.trim().startsWith('script-src ') &&
					rule.includes("'sha256-" + proof.entry.script + "'")
			)
	)
		throw Error('The Worker CSP does not authorize the expected program');
}
// Validate the exact metadata uploaded by Wrangler for both entry points.
// Never derive an executable CSP from a downloaded document.
if (proof.entry) {
	const headers = readFileSync('dist/_headers', 'utf8').split('\n');
	const admin = readFileSync('dist/usage/index.html', 'utf8');
	const hash = (value) => createHash('sha256').update(value).digest('base64');
	const script = admin.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1];
	const style = admin.match(/<style>([\s\S]*?)<\/style>/)?.[1];
	if (
		!script ||
		!style ||
		!headers.includes('  X-VeilRoom-Entry: ' + proof.entry.script) ||
		!headers.includes('  X-VeilRoom-Operator: ' + hash(script) + ' ' + hash(style)) ||
		!headers.includes('  X-VeilRoom-Build: ' + commit)
	)
		throw Error('Missing or inconsistent asset headers');
}

async function compare(path, expectedSize, expectedHash) {
	if (local) {
		const file = readFileSync('dist/' + path);
		if (path === 'index.html') checkEntry(file.toString('utf8'));
		if (file.length !== expectedSize || sha(file) !== expectedHash)
			throw new Error('Mismatch: ' + path);
		return;
	}
	const url = new URL(path === 'index.html' ? '/' : path, site);
	const shared =
		path === 'index.html' || path === 'build-proof.json'
			? undefined
			: { bytes: expectedSize, sha256: expectedHash };
	const response = await fetchBuildFile(url, commit, AbortSignal.timeout(30000), shared);
	if (!response.ok) throw new Error(path + ' HTTP ' + response.status);
	if (path === 'index.html' && proof.entry) {
		const policy = response.headers.get('content-security-policy');
		if (!policy) throw Error('Missing Worker CSP');
		checkEntry(readFileSync('dist/index.html', 'utf8'), policy);
	}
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
// The remote page must match this local file byte-for-byte, including its
// proof template. A separate mutable manifest URL could hit another build.
if (proof.embedded) {
	const page = readFileSync('dist/index.html');
	if (sha(await embeddedProof(page)) !== sha(bytes))
		throw Error('Embedded proof does not match the build manifest');
} else await compare('build-proof.json', bytes.length, sha(bytes));
for (const file of proof.files) await compare(file.path, file.bytes, file.sha256);
console.log(
	proof.files.length + ' client files match the local build. Server behavior is outside this check.'
);
