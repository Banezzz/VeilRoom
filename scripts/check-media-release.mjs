import { readFileSync, writeFileSync } from 'node:fs';
import { runningDigest } from '../media/release.mjs';
const output = new URL('../shared/media-release.js', import.meta.url);
const expected =
	"// Generated from runtime sources and dependency manifests.\nexport const MEDIA_DIGEST = '" +
	runningDigest +
	"';\n";
if (process.argv.includes('--write')) writeFileSync(output, expected);
if (readFileSync(output, 'utf8') !== expected)
	throw Error(
		'Media source changed. Run node scripts/check-media-release.mjs --write, verify it, and commit the digest.'
	);
console.log('Media SHA-256', runningDigest);
