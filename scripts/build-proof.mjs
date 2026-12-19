import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

const unknown = { repository: '', commit: '' };
const shaPattern = /^[a-f0-9]{40}$/;
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/;

function git(...args) {
	try {
		return execFileSync('git', args, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim();
	} catch {
		// A clone URL or git error may contain credentials. Never log either.
		return null;
	}
}

function githubOrigin() {
	const remote = git('remote', 'get-url', 'origin');
	return remote?.match(
		/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+\/[^/]+?)(?:\.git)?$/i
	)?.[1];
}

function buildIdentity(mode) {
	if (mode !== 'production') return unknown;
	const env = process.env;
	const head = git('rev-parse', '--verify', 'HEAD');
	const workers = env.WORKERS_CI === '1';
	const actions = env.GITHUB_ACTIONS === 'true';
	const repository = workers
		? env.VEILROOM_REPOSITORY || githubOrigin()
		: actions
			? env.GITHUB_REPOSITORY
			: githubOrigin();
	const commit = workers ? env.WORKERS_CI_COMMIT_SHA : actions ? env.GITHUB_SHA : head;
	if (
		!repoPattern.test(repository) ||
		/\/(?:\.|\.\.)$/.test(repository) ||
		!shaPattern.test(commit) ||
		/^0+$/.test(commit) ||
		(head && head !== commit)
	)
		return unknown;
	// Managed builders may omit .git. Never attribute a modified worktree to its HEAD.
	if (head) {
		const flags = ['status', '--porcelain', '--untracked-files=normal'];
		// Managed builders can add files such as deployment metadata outside the source tree.
		if (workers || actions)
			flags.push('--', 'client', 'shared', 'scripts', 'vite.config.js', 'LICENSE', 'package*.json');
		if (git(...flags) !== '') return unknown;
	}
	return { repository, commit };
}

function sha256(bytes, encoding = 'hex') {
	return createHash('sha256').update(bytes).digest(encoding);
}

// These tags are emitted by Vite into the static room entry, never supplied by users.
function addIntegrity(dir) {
	const index = join(dir, 'index.html');
	const html = readFileSync(index, 'utf8');
	const secured = html.replace(/<(?:script|link)\b[^>]*>/g, (tag) => {
		const file = tag.match(/\b(?:src|href)="\.\/(assets\/[\w.-]+\.(?:js|css))"/)?.[1];
		if (!file) return tag;
		const digest = sha256(readFileSync(join(dir, file)), 'base64');
		return tag.slice(0, -1) + ' integrity="sha256-' + digest + '">';
	});
	const helper = 'startup-v1.js';
	const hash = sha256(readFileSync(join(dir, helper)), 'base64');
	const recovery = `<script crossorigin src="./${helper}" integrity="sha256-${hash}"></script>`;
	if (!secured.includes('<script type="module"')) throw Error('Missing room entry');
	writeFileSync(
		index,
		secured.replace('<script type="module"', recovery + '\n  <script type="module"')
	);
}

// A deployment may change between any two requests. Put the entire startup
// program in the same response as its document. Only the exact build-time hash
// may execute. Do not generate a CSP allowlist by inspecting HTML at runtime.
function embedEntry(dir, operator) {
	const path = join(dir, operator ? 'usage/index.html' : 'index.html');
	let html = readFileSync(path, 'utf8');
	const find = (pattern) => {
		const matches = [...html.matchAll(pattern)];
		if (matches.length !== 1) throw Error('Expected one bundled entry in ' + path);
		const [tag, name] = matches[0];
		if (!name.startsWith(operator ? 'usage-' : 'index-')) throw Error('Unexpected entry ' + name);
		const file = join(dir, 'assets', name);
		return { tag, file, source: readFileSync(file, 'utf8') };
	};
	const js = find(
		/<script type="module" crossorigin src="\.\.?\/assets\/([\w-]+\.js)"><\/script>/g
	);
	const css = find(/<link rel="stylesheet" crossorigin href="\.\.?\/assets\/([\w-]+\.css)">/g);
	const styles = css.source.replace(
		/url\((["']?)\.\//g,
		operator ? 'url($1/stats/assets/' : 'url($1/assets/'
	);
	if (operator) html = html.replaceAll('../assets/favicon-', '/stats/assets/favicon-');
	// The room already uses dynamic styles. Authenticate the stylesheet as
	// part of the program. The operator page has its own strict style policy.
	const program = operator
		? js.source
		: 'document.head.appendChild(Object.assign(document.createElement("style"),{id:"veilroom-styles"})).textContent=' +
			JSON.stringify(styles).replaceAll('<', '\\u003c') +
			';\n' +
			js.source;
	if (/<\/script|<!--|[\r\0]/i.test(program) || /<\/style|[\r\0]/i.test(styles))
		throw Error('Unsafe raw text in ' + path);
	html = html
		.replace(css.tag, () => (operator ? '<style>' + styles + '</style>' : ''))
		.replace(js.tag, () => '<script type="module">' + program + '</script>');
	writeFileSync(path, html);
	unlinkSync(js.file);
	unlinkSync(css.file);
	return { script: sha256(program, 'base64'), style: sha256(styles, 'base64') };
}

export function buildProof(mode, group) {
	const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
	const identity = { ...buildIdentity(mode), version, embedded: mode === 'production' };
	return {
		name: 'veilroom-build-proof',
		apply: 'build',
		config: () => ({
			define: {
				__VEILROOM_BUILD__: JSON.stringify(identity),
				__VEILROOM_EFFECTS__: JSON.stringify('/bundles/' + group + '/effects/'),
			},
		}),
		writeBundle: {
			order: 'post',
			handler({ dir }, bundle) {
				// Imports fetched after the entry can hit another release. Keep the
				// complete room and frame cipher inside the authenticated bundle.
				for (const item of Object.values(bundle)) {
					if (item.type !== 'chunk') continue;
					if (item.imports.length || item.dynamicImports.length)
						throw Error('Bundle imports must be static and self-contained: ' + item.fileName);
				}
				const folder = join(dir, 'bundles', group);
				mkdirSync(folder, { recursive: true });
				renameSync(join(dir, 'effects'), join(folder, 'effects'));
				if (mode !== 'production') return addIntegrity(dir);
				const room = embedEntry(dir, false);
				const operator = embedEntry(dir, true);
				// Include public/ assets copied outside the JS bundler. Use portable slash
				// paths and code-unit sorting so locale and host paths never enter the digest.
				const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
					.filter((entry) => entry.isFile())
					.map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/'))
					.filter((path) => !/^(?:usage\/|assets\/usage-|build-proof\.json$)/.test(path))
					.sort();
				const describe = (path) => {
					const bytes = readFileSync(join(dir, path));
					return { path, sha256: sha256(bytes), bytes: bytes.length };
				};
				// Avoid a self-reference: the template leaves one hole for the raw
				// HTML bytes. Both verifiers fill it before comparing the CI digest.
				const index = paths.indexOf('index.html');
				const proof = {
					schema: 1,
					...identity,
					entry: room,
					files: paths.map((path, i) => (i === index ? null : describe(path))),
				};
				const template = Buffer.from(JSON.stringify(proof)).toString('base64');
				const file = join(dir, 'index.html');
				const html = readFileSync(file, 'utf8');
				const charset = '<meta charset="UTF-8">';
				if (index < 0 || !html.includes(charset)) throw Error('Missing document or charset');
				const tag = '<meta name="veilroom-proof" content="' + template + '">';
				writeFileSync(file, html.replace(charset, charset + '\n\t' + tag));
				proof.files[index] = describe('index.html');
				// Continue publishing the original standalone format for CI and old tabs.
				writeFileSync(join(dir, 'build-proof.json'), JSON.stringify(proof));
				// Cloudflare consumes _headers at upload. Only X-VeilRoom-Build is a
				// consistency hint only. GitHub's digest remains the trust anchor.
				const headers = [
					'/*',
					'  X-VeilRoom-Entry: ' + room.script,
					'  X-VeilRoom-Operator: ' + operator.script + ' ' + operator.style,
				];
				if (identity.commit) headers.push('  X-VeilRoom-Build: ' + identity.commit);
				writeFileSync(join(dir, '_headers'), headers.join('\n') + '\n');
			},
		},
	};
}
