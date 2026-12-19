// Compare a fresh copy of the public client with the main CI record.
// Nothing from the room URL, chat state or local storage is an input.
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export async function digest(bytes) {
	return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
export function knownBuild(build) {
	return (
		typeof build?.repository === 'string' &&
		/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_][a-zA-Z0-9._-]{0,99}$/.test(build.repository) &&
		typeof build.commit === 'string' &&
		/^[0-9a-f]{40}$/.test(build.commit)
	);
}
export function checkProof(manifest, build) {
	if (
		!knownBuild(build) ||
		manifest?.schema !== 1 ||
		manifest.repository !== build.repository ||
		manifest.commit !== build.commit ||
		manifest.version !== build.version ||
		(build.embedded && (manifest.embedded !== true || !manifest.entry)) ||
		!Array.isArray(manifest.files) ||
		!manifest.files.length ||
		manifest.files.length > 256
	)
		return false;
	let previous = '',
		size = 0;
	for (const file of manifest.files) {
		if (
			typeof file?.path !== 'string' ||
			file.path <= previous ||
			file.path.length > 256 ||
			!/^[a-zA-Z0-9_./-]+$/.test(file.path) ||
			file.path.split('/').some((p) => !p || p.startsWith('.')) ||
			!/^[a-f0-9]{64}$/.test(file.sha256) ||
			!Number.isSafeInteger(file.bytes) ||
			file.bytes < 0
		)
			return false;
		size += file.bytes;
		previous = file.path;
	}
	return (
		size <= 64 * 1024 * 1024 &&
		manifest.files.some((f) => f.path === 'index.html') &&
		(manifest.entry === undefined
			? manifest.files.some((f) => f.path.endsWith('.js')) &&
				manifest.files.some((f) => f.path.endsWith('.css'))
			: [manifest.entry?.script, manifest.entry?.style].every(
					(hash) => typeof hash === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(hash)
				))
	);
}

// The page is untrusted. No file path in this template may be used until
// its completed manifest matches the independent GitHub Actions digest.
const maxPageBytes = 4 * 1024 * 1024;
export async function embeddedProof(bytes) {
	if (bytes.byteLength > maxPageBytes) throw Error('Document exceeds verification limit');
	const html = new TextDecoder().decode(bytes);
	const value = html.match(/<meta name="veilroom-proof" content="([A-Za-z0-9+/]+=*)">/)?.[1];
	if (!value || value.length > 180000) throw Error('Invalid proof template');
	const decoded = Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
	const proof = JSON.parse(new TextDecoder().decode(decoded));
	const files = proof?.files;
	if (!Array.isArray(files) || files.length > 256 || files.filter((f) => f === null).length !== 1)
		throw Error('Invalid proof file list');
	files[files.indexOf(null)] = {
		path: 'index.html',
		sha256: await digest(bytes),
		bytes: bytes.byteLength,
	};
	return new TextEncoder().encode(JSON.stringify(proof));
}

const request = {
	credentials: 'omit',
	cache: 'no-store',
	redirect: 'error',
	referrerPolicy: 'no-referrer',
};
// A header can only veto a response, never authenticate it. Each accepted
// file still has to match the digest covered by the GitHub Actions record.
export class ReleaseChanged extends Error {}
export async function fetchBuildFile(url, commit, signal, shared) {
	for (const delay of [0, 300, 900, 1800]) {
		signal?.throwIfAborted();
		if (delay) {
			await new Promise((resolve) => setTimeout(resolve, delay));
			signal?.throwIfAborted();
		}
		const response = await fetch(url, { ...request, signal });
		const marker = response.headers.get('X-VeilRoom-Build');
		if (!commit || !marker || marker === commit) return response;
		// Adjacent releases often reuse the exact same model, font or script.
		// Check at most one stale body per file. The manifest and the page
		// itself are release-specific and never enter this branch.
		if (shared && response.status === 200 && response.body) {
			const bytes = await readBytes(response, shared.bytes);
			if (bytes?.byteLength === shared.bytes && (await digest(bytes)) === shared.sha256)
				return new Response(bytes);
			shared = undefined;
		} else await response.body?.cancel();
	}
	throw new ReleaseChanged('Deployment changed during verification');
}
async function read(url, limit, signal, commit, shared) {
	const res = await fetchBuildFile(url, commit, signal, shared);
	if (!res.ok || !res.body) throw new Error('unavailable');
	const bytes = await readBytes(res, limit);
	if (!bytes) throw new Error('size');
	return bytes;
}

async function readBytes(res, limit) {
	const reader = res.body.getReader(),
		chunks = [];
	let count = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		count += value.byteLength;
		if (count > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return new Blob(chunks).arrayBuffer();
}
function githubRecord(records, repository) {
	if (!Array.isArray(records)) return null;
	const item = records.find((r) => r?.context === 'VeilRoom / browser SHA-256');
	const prefix = 'https://github.com/' + repository + '/actions/runs/';
	if (
		item?.state !== 'success' ||
		item.creator?.login !== 'github-actions[bot]' ||
		item.creator?.type !== 'Bot' ||
		!/^sha256:[a-f0-9]{64}$/.test(item.description) ||
		!item.target_url?.startsWith(prefix) ||
		!/^\d+$/.test(item.target_url.slice(prefix.length))
	)
		return null;
	return { expected: item.description.slice(7), run: item.target_url };
}
export async function verifyRelease(
	build,
	origin,
	signal,
	onProgress = () => {},
	checkPage = () => true
) {
	if (!knownBuild(build)) return { state: 'unknown' };
	const { repository, commit } = build;
	const api = 'https://api.github.com/repos/' + repository + '/commits/';
	const decode = (bytes) => new TextDecoder().decode(bytes);
	let record;
	try {
		const statuses = await read(api + commit + '/statuses?per_page=100', 1024 * 1024, signal);
		record = githubRecord(JSON.parse(decode(statuses)), repository);
	} catch {
		return { state: 'offline' };
	}
	if (!record) return { state: 'unpublished' };
	let proof, page;
	try {
		// A deployment can change between two fetches. Read the document and
		// its manifest together, then reuse these exact bytes for the page check.
		if (build.embedded) page = await read(origin + '/', maxPageBytes, signal, commit);
		const raw = page
			? await embeddedProof(page)
			: await read(origin + '/build-proof.json', 128 * 1024, signal, commit);
		const fingerprint = await digest(raw);
		if (fingerprint !== record.expected)
			return { ...record, state: 'mismatch', file: page ? 'index.html' : 'build-proof.json' };
		proof = JSON.parse(decode(raw));
	} catch (error) {
		if (page) return { ...record, state: 'invalid', file: 'index.html' };
		return { ...record, state: error instanceof ReleaseChanged ? 'changed' : 'unavailable' };
	}
	if (!checkProof(proof, build)) return { ...record, state: 'invalid' };
	const total = proof.files.length;
	let done = 0;
	for (const file of proof.files) {
		onProgress(done, total);
		const path = file.path;
		try {
			const bytes =
				path === 'index.html' && page
					? page
					: await read(
							origin + '/' + (path === 'index.html' ? '' : path),
							file.bytes + 1024 * 1024,
							signal,
							commit,
							path === 'index.html' ? undefined : file
						);
			if (
				bytes.byteLength !== file.bytes ||
				(await digest(bytes)) !== file.sha256 ||
				(path === 'index.html' && !(await checkPage(decode(bytes), proof.entry)))
			) {
				return { ...record, state: 'mismatch', file: path };
			}
		} catch (error) {
			return {
				...record,
				state: error instanceof ReleaseChanged ? 'changed' : 'unavailable',
				file: path,
			};
		}
		done++;
	}
	onProgress(done, total);
	// A newer commit and a modified bundle have different meanings.
	let latest = null;
	try {
		const head = JSON.parse(decode(await read(api + 'main', 1024 * 1024, signal)));
		if (/^[a-f0-9]{40}$/.test(head.sha)) latest = head.sha === commit;
	} catch {
		/* Keep the verified file result separate from main availability. */
	}
	return { ...record, state: 'match', total, latest };
}
