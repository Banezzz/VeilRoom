// Fingerprint only code and package manifests. Deployment configuration is excluded.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
export function fingerprint(root = new URL('.', import.meta.url)) {
	const names = readdirSync(root)
		.filter((n) => n.endsWith('.mjs'))
		.concat(['package.json', 'package-lock.json', '../shared/media-gateway.js'])
		.sort();
	const h = createHash('sha256');
	for (const name of names) {
		const bytes = readFileSync(new URL(name, root));
		h.update(name + '\0' + bytes.length + '\0');
		h.update(bytes);
	}
	return h.digest('hex');
}
export const runningDigest = fingerprint();
