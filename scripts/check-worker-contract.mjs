#!/usr/bin/env node
/**
 * Static contract gates for NodeCrypt Cloudflare Worker & Client invariants.
 *
 * Enforces five recurring-regression invariants derived from PR #3 / PR #4 / PQ E2EE v2 / v2.1:
 *   Gate A: Workerd entrypoint export safety (worker/index.js named exports)
 *   Gate B: CSP worker-src blob: compatibility with fflate async workers
 *   Gate C: Client file volume chunk budget vs Worker WebSocket frame cap
 *   Gate D: Full-Stack Post-Quantum enforcement & deprecated crypto ban
 *   Gate E: Durable Object Hibernation & per-room sharding contract
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
	let rootDir = path.resolve(__dirname, '..');
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--root' && argv[i + 1]) {
			rootDir = path.resolve(argv[i + 1]);
			i++;
		} else if (argv[i] === '--help' || argv[i] === '-h') {
			console.log('Usage: node scripts/check-worker-contract.mjs [--root <repo-dir>]');
			process.exit(0);
		}
	}
	return { rootDir };
}

/**
 * Strip JS comments while preserving single, double, and template string literals.
 */
function stripJsComments(source) {
	let out = '';
	let i = 0;
	const len = source.length;
	while (i < len) {
		const ch = source[i];
		const next = source[i + 1];

		// String / template literal
		if (ch === "'" || ch === '"' || ch === '`') {
			const quote = ch;
			out += ch;
			i++;
			while (i < len) {
				const c = source[i];
				out += c;
				if (c === '\\' && i + 1 < len) {
					out += source[i + 1];
					i += 2;
					continue;
				}
				i++;
				if (c === quote) break;
			}
			continue;
		}

		// Single-line comment
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < len && source[i] !== '\n') i++;
			continue;
		}

		// Block comment
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
			i += 2;
			out += ' ';
			continue;
		}

		out += ch;
		i++;
	}
	return out;
}

/**
 * Safe recursive-descent evaluator for simple constant arithmetic expressions
 * (e.g. "96 * 1024", "512 * 1024", "(128 * 1024) + 512").
 */
function evaluateNumericExpression(expr) {
	const cleaned = expr.replace(/_/g, '').trim();
	if (!/^[0-9+\-*/().\s]+$/.test(cleaned)) {
		throw new Error(`Unsupported non-numeric expression: ${expr}`);
	}

	const tokens = cleaned.match(/\d+(?:\.\d+)?|[+\-*/()]/g);
	if (!tokens || tokens.length === 0) {
		throw new Error(`Empty numeric expression: ${expr}`);
	}

	let pos = 0;
	const peek = () => tokens[pos];
	const consume = () => tokens[pos++];

	function parseExpression() {
		let value = parseTerm();
		while (peek() === '+' || peek() === '-') {
			const op = consume();
			const rhs = parseTerm();
			value = op === '+' ? value + rhs : value - rhs;
		}
		return value;
	}

	function parseTerm() {
		let value = parseFactor();
		while (peek() === '*' || peek() === '/') {
			const op = consume();
			const rhs = parseFactor();
			if (op === '/' && rhs === 0) {
				throw new Error(`Division by zero in expression: ${expr}`);
			}
			value = op === '*' ? value * rhs : value / rhs;
		}
		return value;
	}

	function parseFactor() {
		const tok = peek();
		if (tok === '+' || tok === '-') {
			consume();
			const val = parseFactor();
			return tok === '-' ? -val : val;
		}
		if (tok === '(') {
			consume();
			const val = parseExpression();
			if (consume() !== ')') {
				throw new Error(`Unmatched "(" in expression: ${expr}`);
			}
			return val;
		}
		if (tok !== undefined && /^\d+(?:\.\d+)?$/.test(tok)) {
			consume();
			return Number(tok);
		}
		throw new Error(`Unexpected token "${tok ?? 'EOF'}" in expression: ${expr}`);
	}

	const result = parseExpression();
	if (pos !== tokens.length || !Number.isFinite(result)) {
		throw new Error(`Invalid arithmetic expression: ${expr}`);
	}
	return result;
}

function collectJsFiles(dir) {
	const results = [];
	if (!fs.existsSync(dir)) return results;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...collectJsFiles(fullPath));
		} else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) {
			results.push(fullPath);
		}
	}
	return results.sort();
}

function findAsyncFflateImports(clientJsDir, rootDir) {
	const matches = [];
	const files = collectJsFiles(clientJsDir);

	for (const filePath of files) {
		const raw = fs.readFileSync(filePath, 'utf8');
		const stripped = stripJsComments(raw);
		const relPath = path.relative(rootDir, filePath);

		// Match named imports: import { deflate, inflate as inf } from 'fflate'
		const namedImportRe = /import\s*\{([^}]+)\}\s*from\s*['"]fflate['"]/g;
		let m;
		while ((m = namedImportRe.exec(stripped)) !== null) {
			const specifiers = m[1]
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean)
				.map((s) => s.split(/\s+as\s+/)[0].trim());
			const asyncFns = specifiers.filter((name) => name === 'deflate' || name === 'inflate');
			if (asyncFns.length > 0) {
				matches.push({ file: relPath, imports: asyncFns });
			}
		}

		// Match namespace imports: import * as fflate from 'fflate' followed by fflate.deflate / fflate.inflate
		const nsImportRe = /import\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]fflate['"]/g;
		while ((m = nsImportRe.exec(stripped)) !== null) {
			const ns = m[1];
			const used = [];
			if (new RegExp(`\\b${ns}\\s*\\.\\s*deflate\\b`).test(stripped)) used.push(`${ns}.deflate`);
			if (new RegExp(`\\b${ns}\\s*\\.\\s*inflate\\b`).test(stripped)) used.push(`${ns}.inflate`);
			if (used.length > 0) {
				matches.push({ file: relPath, imports: used });
			}
		}
	}

	return matches;
}

function parseCspDirectives(cspHeader) {
	const directives = new Map();
	for (const rawPart of cspHeader.split(';')) {
		const part = rawPart.trim();
		if (!part) continue;
		const tokens = part.split(/\s+/);
		const name = tokens[0].toLowerCase();
		directives.set(name, tokens.slice(1));
	}
	return directives;
}

const BANNED_CRYPTO_PACKAGES = ['elliptic', 'js-chacha20', 'aes-js', 'js-sha256'];
const REQUIRED_PQ_PACKAGES = [
	'@noble/post-quantum',
	'@noble/curves',
	'@noble/ciphers',
	'@noble/hashes'
];
const REQUIRED_CRYPTO_PQ_IMPORTS = [
	{ symbol: 'ml_kem768', module: '@noble/post-quantum/ml-kem.js' },
	{ symbol: 'x25519', module: '@noble/curves/ed25519.js' },
	{ symbol: 'gcm', module: '@noble/ciphers/aes.js' },
	{ symbol: 'hkdf', module: '@noble/hashes/hkdf.js' }
];
const REQUIRED_RELAY_CRYPTO_IMPORTS = [
	{ symbol: 'ml_dsa65', module: '@noble/post-quantum/ml-dsa.js' },
	{ symbol: 'ml_kem768', module: '@noble/post-quantum/ml-kem.js' },
	{ symbol: 'x25519', module: '@noble/curves/ed25519.js' },
	{ symbol: 'gcm', module: '@noble/ciphers/aes.js' },
	{ symbol: 'hkdf', module: '@noble/hashes/hkdf.js' },
	{ symbol: 'sha256', module: '@noble/hashes/sha2.js' }
];
const REQUIRED_HIBERNATION_HANDLERS = ['webSocketMessage', 'webSocketClose', 'webSocketError'];
const REQUIRED_HIBERNATION_CALLS = ['acceptWebSocket', 'serializeAttachment'];

function escapeRegExp(str) {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findBannedCryptoImports(dirs, rootDir) {
	const matches = [];
	const dirList = Array.isArray(dirs) ? dirs : [dirs];
	const files = dirList.flatMap((dir) => collectJsFiles(dir));
	const pkgPattern = BANNED_CRYPTO_PACKAGES.map(escapeRegExp).join('|');
	const patterns = [
		new RegExp(`\\b(?:import|export)\\b[^;'"\`]*\\bfrom\\s*['"](${pkgPattern})(?:\\/[^'"]*)?['"]`, 'g'),
		new RegExp(`\\bimport\\s*['"](${pkgPattern})(?:\\/[^'"]*)?['"]`, 'g'),
		new RegExp(`\\b(?:import|require)\\s*\\(\\s*['"](${pkgPattern})(?:\\/[^'"]*)?['"]\\s*\\)`, 'g')
	];

	for (const filePath of files) {
		const raw = fs.readFileSync(filePath, 'utf8');
		const stripped = stripJsComments(raw);
		const found = new Set();
		for (const re of patterns) {
			re.lastIndex = 0;
			let m;
			while ((m = re.exec(stripped)) !== null) {
				found.add(m[1]);
			}
		}
		if (found.size > 0) {
			matches.push({
				file: path.relative(rootDir, filePath),
				packages: Array.from(found).sort()
			});
		}
	}

	return matches;
}

function hasModuleSymbolImport(strippedSource, moduleSpecifier, symbol) {
	const escapedMod = escapeRegExp(moduleSpecifier);
	const namedImportRe = new RegExp(
		`\\bimport\\s+(?:[A-Za-z_$][\\w$]*\\s*,\\s*)?\\{([^}]+)\\}\\s*from\\s*['"]${escapedMod}['"]`,
		'g'
	);
	let m;
	while ((m = namedImportRe.exec(strippedSource)) !== null) {
		const specifiers = m[1]
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => s.split(/\s+as\s+/)[0].trim());
		if (specifiers.includes(symbol)) {
			return true;
		}
	}

	const nsImportRe = new RegExp(
		`\\bimport\\s*\\*\\s*as\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*['"]${escapedMod}['"]`,
		'g'
	);
	while ((m = nsImportRe.exec(strippedSource)) !== null) {
		const ns = escapeRegExp(m[1]);
		if (new RegExp(`\\b${ns}\\s*\\.\\s*${escapeRegExp(symbol)}\\b`).test(strippedSource)) {
			return true;
		}
	}

	return false;
}

function hasModuleImport(strippedSource, moduleSpecifier) {
	const escaped = escapeRegExp(moduleSpecifier);
	return (
		new RegExp(`\\bimport\\b[^;'"\`]*\\bfrom\\s*['"]${escaped}['"]`).test(strippedSource) ||
		new RegExp(`\\bimport\\s*\\(\\s*['"]${escaped}['"]\\s*\\)`).test(strippedSource)
	);
}

/**
 * Replace string and template literal text with empty quotes while preserving
 * template `${...}` expressions so brace counting and call scans ignore strings.
 */
function maskJsStringLiterals(strippedSource) {
	let out = '';
	let i = 0;
	const len = strippedSource.length;
	const templateBraceStack = [];

	while (i < len) {
		const ch = strippedSource[i];

		if (ch === "'" || ch === '"') {
			const quote = ch;
			out += quote;
			i++;
			while (i < len) {
				const c = strippedSource[i];
				if (c === '\\' && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === '\n') {
					// Prevent an unmatched quote inside a regex literal from swallowing lines
					out += '\n';
					i++;
					break;
				}
				i++;
				if (c === quote) break;
			}
			out += quote;
			continue;
		}

		if (ch === '`') {
			out += '`';
			i++;
			while (i < len) {
				const c = strippedSource[i];
				if (c === '\\' && i + 1 < len) {
					i += 2;
					continue;
				}
				if (c === '$' && strippedSource[i + 1] === '{') {
					out += '${';
					templateBraceStack.push(0);
					i += 2;
					break;
				}
				i++;
				if (c === '`') {
					out += '`';
					break;
				}
			}
			continue;
		}

		if (templateBraceStack.length > 0) {
			if (ch === '{') {
				templateBraceStack[templateBraceStack.length - 1]++;
			} else if (ch === '}') {
				if (templateBraceStack[templateBraceStack.length - 1] === 0) {
					templateBraceStack.pop();
					out += '}';
					i++;
					while (i < len) {
						const c = strippedSource[i];
						if (c === '\\' && i + 1 < len) {
							i += 2;
							continue;
						}
						if (c === '$' && strippedSource[i + 1] === '{') {
							out += '${';
							templateBraceStack.push(0);
							i += 2;
							break;
						}
						i++;
						if (c === '`') {
							out += '`';
							break;
						}
					}
					continue;
				}
				templateBraceStack[templateBraceStack.length - 1]--;
			}
		}

		out += ch;
		i++;
	}

	return out;
}

function extractClassBody(maskedSource, className) {
	const classRe = new RegExp(`\\bclass\\s+${escapeRegExp(className)}(?:\\s+extends\\s+[^{]+)?\\{`);
	const match = classRe.exec(maskedSource);
	if (!match) return null;
	const bodyStart = match.index + match[0].length;
	let depth = 1;
	let i = bodyStart;
	while (i < maskedSource.length && depth > 0) {
		if (maskedSource[i] === '{') depth++;
		else if (maskedSource[i] === '}') depth--;
		i++;
	}
	if (depth !== 0) return null;
	return maskedSource.slice(bodyStart, i - 1);
}

function hasMethodCall(maskedSource, methodName) {
	return new RegExp(`(?:\\?\\.|\\.)\\s*${escapeRegExp(methodName)}\\s*\\(`).test(maskedSource);
}

async function runGates(rootDir) {
	const failures = [];
	const passes = [];

	const workerDir = path.join(rootDir, 'worker');
	const sharedDir = path.join(rootDir, 'shared');
	const workerIndexPath = path.join(workerDir, 'index.js');
	const workerUtilsPath = path.join(workerDir, 'utils.js');
	const clientFileUtilPath = path.join(rootDir, 'client', 'js', 'util.file.js');
	const clientJsDir = path.join(rootDir, 'client', 'js');

	// =========================================================================
	// Gate A: Workerd entrypoint export safety
	// =========================================================================
	let workerMod = null;
	try {
		if (!fs.existsSync(workerIndexPath)) {
			throw new Error(`Missing Worker entrypoint: ${path.relative(rootDir, workerIndexPath)}`);
		}
		// Cache-bust query ensures fresh import when invoked programmatically
		workerMod = await import(`${pathToFileURL(workerIndexPath).href}?gate=${Date.now()}`);

		const gateAErrors = [];
		const defaultExport = workerMod.default;
		if (!defaultExport || typeof defaultExport !== 'object' || typeof defaultExport.fetch !== 'function') {
			gateAErrors.push(
				`worker/index.js default export must be an object with a fetch() handler (got ${
					defaultExport === null ? 'null' : typeof defaultExport
				}). Fix: export default { async fetch(request, env, ctx) { ... } } in worker/index.js.`
			);
		}

		const badNamedExports = [];
		for (const [exportName, exportValue] of Object.entries(workerMod)) {
			if (exportName === 'default') continue;
			if (typeof exportValue !== 'function') {
				badNamedExports.push({ name: exportName, type: exportValue === null ? 'null' : typeof exportValue });
			}
		}

		if (badNamedExports.length > 0) {
			const list = badNamedExports.map((e) => `"${e.name}" (typeof=${e.type})`).join(', ');
			gateAErrors.push(
				`worker/index.js exports non-function/non-class binding(s): ${list}. ` +
					`Cloudflare workerd treats named exports from the Worker entrypoint as Durable Object / RPC handlers and fails deploy or runtime startup on primitive/object constants. ` +
					`Fix: move constant/data exports out of worker/index.js into worker/utils.js and import them back into worker/index.js.`
			);
		}

		if (gateAErrors.length > 0) {
			failures.push({ gate: 'Gate A (Workerd entrypoint export safety)', details: gateAErrors });
		} else {
			const namedNames = Object.keys(workerMod).filter((k) => k !== 'default');
			passes.push(
				`Gate A (Workerd entrypoint export safety): PASS — default.fetch is a function; named exports [${namedNames.join(', ')}] are all functions/classes.`
			);
		}
	} catch (err) {
		failures.push({
			gate: 'Gate A (Workerd entrypoint export safety)',
			details: [`Failed to import worker/index.js: ${err.message}`]
		});
	}

	// =========================================================================
	// Gate B: CSP worker-src vs fflate async workers
	// =========================================================================
	try {
		const fflateMatches = findAsyncFflateImports(clientJsDir, rootDir);
		const gateBErrors = [];

		let cspHeader = '';
		if (workerMod?.default && typeof workerMod.default.fetch === 'function') {
			const mockEnv = {
				ASSETS: {
					fetch: async () =>
						new Response('<!doctype html><html><body>ok</body></html>', {
							status: 200,
							headers: { 'Content-Type': 'text/html; charset=utf-8' }
						})
				},
				CHAT_ROOM: {
					idFromName: () => 'contract-check',
					get: () => ({ fetch: async () => new Response('ok') })
				}
			};
			const res = await workerMod.default.fetch(new Request('https://nodecrypt.local/'), mockEnv, {});
			cspHeader = res.headers.get('content-security-policy') || '';
		}

		if (!cspHeader) {
			gateBErrors.push(
				`worker/index.js did not emit a Content-Security-Policy response header on ASSETS requests. ` +
					`Fix: ensure CONTENT_SECURITY_POLICY is applied via withSecurityHeaders() in worker/index.js.`
			);
		} else {
			const directives = parseCspDirectives(cspHeader);
			const scriptSrc = directives.get('script-src');
			const workerSrc = directives.get('worker-src');

			if (!scriptSrc) {
				gateBErrors.push(
					`worker/index.js Content-Security-Policy is missing the script-src directive. ` +
						`Fix: define "script-src 'self' ..." in CONTENT_SECURITY_POLICY in worker/index.js.`
				);
			} else {
				if (scriptSrc.includes("'unsafe-inline'")) {
					gateBErrors.push(
						`worker/index.js CSP script-src must NOT include 'unsafe-inline' (got: script-src ${scriptSrc.join(' ')}). ` +
							`Fix: remove 'unsafe-inline' from script-src in CONTENT_SECURITY_POLICY in worker/index.js.`
					);
				}
				if (scriptSrc.includes('blob:')) {
					gateBErrors.push(
						`worker/index.js CSP script-src must NOT include blob: (got: script-src ${scriptSrc.join(' ')}). ` +
							`Fix: remove blob: from script-src and keep blob: scoped strictly to "worker-src 'self' blob:" in worker/index.js.`
					);
				}
			}

			if (fflateMatches.length > 0) {
				const importSummary = fflateMatches
					.map((m) => `${m.file} (${m.imports.join(', ')})`)
					.join('; ');
				if (!workerSrc || !workerSrc.includes('blob:')) {
					gateBErrors.push(
						`Client uses async fflate workers in [${importSummary}], which spawn blob: Web Workers, ` +
							`but worker/index.js CSP ${
								workerSrc ? `has "worker-src ${workerSrc.join(' ')}" without blob:` : 'is missing a worker-src directive (browser falls back to script-src and blocks blob: workers)'
							}. ` +
							`Fix: add "worker-src 'self' blob:" to CONTENT_SECURITY_POLICY in worker/index.js (do NOT add blob: to script-src), or switch to synchronous fflate APIs.`
					);
				}
			}
		}

		if (gateBErrors.length > 0) {
			failures.push({ gate: 'Gate B (CSP worker-src vs fflate async workers)', details: gateBErrors });
		} else {
			const fflateNote =
				fflateMatches.length > 0
					? `async fflate found in ${fflateMatches.map((m) => m.file).join(', ')}; worker-src allows blob:`
					: 'no async fflate imports detected';
			passes.push(
				`Gate B (CSP worker-src vs fflate async workers): PASS — ${fflateNote}; script-src excludes 'unsafe-inline' and blob:.`
			);
		}
	} catch (err) {
		failures.push({
			gate: 'Gate B (CSP worker-src vs fflate async workers)',
			details: [`Failed evaluating CSP contract in worker/index.js: ${err.message}`]
		});
	}

	// =========================================================================
	// Gate C: File volume chunk budget vs Worker WS frame cap
	// =========================================================================
	try {
		const gateCErrors = [];

		if (!fs.existsSync(workerUtilsPath)) {
			gateCErrors.push(`Missing ${path.relative(rootDir, workerUtilsPath)} (expected MAX_WS_MESSAGE_BYTES export).`);
		}
		if (!fs.existsSync(clientFileUtilPath)) {
			gateCErrors.push(`Missing ${path.relative(rootDir, clientFileUtilPath)} (expected DEFAULT_VOLUME_SIZE export).`);
		}

		if (gateCErrors.length === 0) {
			const utilsMod = await import(`${pathToFileURL(workerUtilsPath).href}?gate=${Date.now()}`);
			const maxWsMessageBytes = utilsMod.MAX_WS_MESSAGE_BYTES;
			if (typeof maxWsMessageBytes !== 'number' || !Number.isFinite(maxWsMessageBytes) || maxWsMessageBytes <= 0) {
				gateCErrors.push(
					`worker/utils.js must export a positive finite number MAX_WS_MESSAGE_BYTES (got ${String(maxWsMessageBytes)}). ` +
						`Fix: export const MAX_WS_MESSAGE_BYTES = 512 * 1024; in worker/utils.js.`
				);
			}

			const fileUtilRaw = fs.readFileSync(clientFileUtilPath, 'utf8');
			const fileUtilStripped = stripJsComments(fileUtilRaw);
			const volMatch = fileUtilStripped.match(
				/(?:export\s+)?const\s+DEFAULT_VOLUME_SIZE\s*=\s*([^;\n]+)/
			);
			let defaultVolumeSize = NaN;
			if (!volMatch) {
				gateCErrors.push(
					`Could not find "DEFAULT_VOLUME_SIZE = <bytes>;" in client/js/util.file.js. ` +
						`Fix: define and export DEFAULT_VOLUME_SIZE as a constant numeric expression in client/js/util.file.js.`
				);
			} else {
				try {
					defaultVolumeSize = evaluateNumericExpression(volMatch[1]);
				} catch (parseErr) {
					gateCErrors.push(
						`Failed to parse DEFAULT_VOLUME_SIZE in client/js/util.file.js (${parseErr.message}). ` +
							`Fix: define DEFAULT_VOLUME_SIZE as a numeric constant expression (e.g. 96 * 1024).`
					);
				}
			}

			if (gateCErrors.length === 0) {
				const estimatedFrameBytes = Math.ceil(defaultVolumeSize * 2.5);
				const maxSafeVolumeSize = Math.floor(maxWsMessageBytes / 2.5);

				if (estimatedFrameBytes > maxWsMessageBytes) {
					gateCErrors.push(
						`File volume chunk budget exceeds Worker WebSocket frame cap!\n` +
							`    client/js/util.file.js: DEFAULT_VOLUME_SIZE = ${defaultVolumeSize} bytes\n` +
							`    Worst-case encrypted frame estimate (3x base64 + JSON/IV overhead): Math.ceil(${defaultVolumeSize} * 2.5) = ${estimatedFrameBytes} bytes\n` +
							`    worker/utils.js:        MAX_WS_MESSAGE_BYTES = ${maxWsMessageBytes} bytes\n` +
							`    Overflow:               +${estimatedFrameBytes - maxWsMessageBytes} bytes (max safe DEFAULT_VOLUME_SIZE = ${maxSafeVolumeSize} bytes)\n` +
							`  Fix: reduce DEFAULT_VOLUME_SIZE in client/js/util.file.js to <= ${maxSafeVolumeSize} bytes (e.g. 96 * 1024), ` +
							`or raise MAX_WS_MESSAGE_BYTES in worker/utils.js (and keep MAX_SERVER_FRAME_BYTES in client/js/NodeCrypt.js aligned).`
					);
				} else {
					passes.push(
						`Gate C (File volume chunk budget vs WS cap): PASS — DEFAULT_VOLUME_SIZE=${defaultVolumeSize} B -> Math.ceil(${defaultVolumeSize} * 2.5)=${estimatedFrameBytes} B <= MAX_WS_MESSAGE_BYTES=${maxWsMessageBytes} B.`
					);
				}
			}
		}

		if (gateCErrors.length > 0) {
			failures.push({ gate: 'Gate C (File volume chunk budget vs WS cap)', details: gateCErrors });
		}
	} catch (err) {
		failures.push({
			gate: 'Gate C (File volume chunk budget vs WS cap)',
			details: [`Failed checking chunk budget contract: ${err.message}`]
		});
	}

	// =========================================================================
	// Gate D: Full-Stack Post-Quantum enforcement & deprecated crypto ban
	// =========================================================================
	try {
		const gateDErrors = [];
		const pkgJsonPath = path.join(rootDir, 'package.json');
		const cryptoPqPath = path.join(clientJsDir, 'crypto.pq.js');
		const relayCryptoPath = path.join(sharedDir, 'relay-crypto.js');
		const nodeCryptPath = path.join(clientJsDir, 'NodeCrypt.js');

		// 1. package.json dependency enforcement
		if (!fs.existsSync(pkgJsonPath)) {
			gateDErrors.push(
				`Missing package.json at ${path.relative(rootDir, pkgJsonPath)}. ` +
					`Fix: ensure package.json exists at the repository root and declares required @noble/* runtime dependencies.`
			);
		} else {
			let pkgJson;
			try {
				pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
			} catch (parseErr) {
				gateDErrors.push(
					`package.json is not valid JSON (${parseErr.message}). Fix: repair JSON syntax in package.json.`
				);
			}

			if (pkgJson) {
				const depSections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
				for (const section of depSections) {
					const depsObj = pkgJson[section];
					if (!depsObj || typeof depsObj !== 'object') continue;
					for (const banned of BANNED_CRYPTO_PACKAGES) {
						if (Object.prototype.hasOwnProperty.call(depsObj, banned)) {
							gateDErrors.push(
								`package.json lists deprecated crypto dependency "${banned}" in ${section}. ` +
									`Fix: remove "${banned}" from package.json and use audited @noble/* primitives in client/js/crypto.pq.js and shared/relay-crypto.js.`
							);
						}
					}
				}

				const runtimeDeps = pkgJson.dependencies && typeof pkgJson.dependencies === 'object'
					? pkgJson.dependencies
					: {};
				const missingNoble = REQUIRED_PQ_PACKAGES.filter(
					(pkg) => !Object.prototype.hasOwnProperty.call(runtimeDeps, pkg)
				);
				if (missingNoble.length > 0) {
					gateDErrors.push(
						`package.json is missing required Post-Quantum/AEAD runtime dependencies in dependencies: [${missingNoble.join(', ')}]. ` +
							`Fix: install them in package.json via "npm install ${missingNoble.join(' ')}".`
					);
				}
			}
		}

		// 2. Ban deprecated crypto imports across client/js/, worker/, and shared/
		const bannedImports = findBannedCryptoImports([clientJsDir, workerDir, sharedDir], rootDir);
		for (const hit of bannedImports) {
			gateDErrors.push(
				`${hit.file} imports deprecated crypto package(s): [${hit.packages.join(', ')}]. ` +
					`Fix: remove legacy imports from ${hit.file} and route peer E2EE through client/js/crypto.pq.js and relay signaling through shared/relay-crypto.js (@noble/*).`
			);
		}

		// 3. Require client/js/crypto.pq.js with ml_kem768, x25519, gcm, hkdf imports
		if (!fs.existsSync(cryptoPqPath)) {
			gateDErrors.push(
				`Missing client/js/crypto.pq.js. Post-quantum hybrid E2EE requires a dedicated audited @noble/* crypto module. ` +
					`Fix: add client/js/crypto.pq.js importing ml_kem768 ('@noble/post-quantum/ml-kem.js'), x25519 ('@noble/curves/ed25519.js'), gcm ('@noble/ciphers/aes.js'), and hkdf ('@noble/hashes/hkdf.js').`
			);
		} else {
			const cryptoPqStripped = stripJsComments(fs.readFileSync(cryptoPqPath, 'utf8'));
			for (const req of REQUIRED_CRYPTO_PQ_IMPORTS) {
				if (!hasModuleSymbolImport(cryptoPqStripped, req.module, req.symbol)) {
					gateDErrors.push(
						`client/js/crypto.pq.js must import "${req.symbol}" from "${req.module}". ` +
							`Fix: add "import { ${req.symbol} } from '${req.module}';" in client/js/crypto.pq.js.`
					);
				}
			}
		}

		// 4. Require shared/relay-crypto.js with ml_dsa65, ml_kem768, x25519, gcm, hkdf, sha256 imports
		if (!fs.existsSync(relayCryptoPath)) {
			gateDErrors.push(
				`Missing shared/relay-crypto.js. Full-stack PQ relay signaling (v3) requires a shared audited @noble/* crypto module. ` +
					`Fix: add shared/relay-crypto.js importing ml_dsa65 ('@noble/post-quantum/ml-dsa.js'), ml_kem768 ('@noble/post-quantum/ml-kem.js'), x25519 ('@noble/curves/ed25519.js'), gcm ('@noble/ciphers/aes.js'), hkdf ('@noble/hashes/hkdf.js'), and sha256 ('@noble/hashes/sha2.js').`
			);
		} else {
			const relayCryptoStripped = stripJsComments(fs.readFileSync(relayCryptoPath, 'utf8'));
			for (const req of REQUIRED_RELAY_CRYPTO_IMPORTS) {
				if (!hasModuleSymbolImport(relayCryptoStripped, req.module, req.symbol)) {
					gateDErrors.push(
						`shared/relay-crypto.js must import "${req.symbol}" from "${req.module}". ` +
							`Fix: add "import { ${req.symbol} } from '${req.module}';" in shared/relay-crypto.js.`
					);
				}
			}
		}

		// 5. Require client/js/NodeCrypt.js to import ./crypto.pq.js and ../../shared/relay-crypto.js
		if (!fs.existsSync(nodeCryptPath)) {
			gateDErrors.push(
				`Missing client/js/NodeCrypt.js. Fix: restore client/js/NodeCrypt.js and wire E2EE to './crypto.pq.js' and relay signaling to '../../shared/relay-crypto.js'.`
			);
		} else {
			const nodeCryptStripped = stripJsComments(fs.readFileSync(nodeCryptPath, 'utf8'));
			if (!hasModuleImport(nodeCryptStripped, './crypto.pq.js')) {
				gateDErrors.push(
					`client/js/NodeCrypt.js does not import './crypto.pq.js' (risk of silent fallback to legacy v1 crypto). ` +
						`Fix: import post-quantum hybrid E2EE helpers from './crypto.pq.js' in client/js/NodeCrypt.js.`
				);
			}
			if (!hasModuleImport(nodeCryptStripped, '../../shared/relay-crypto.js')) {
				gateDErrors.push(
					`client/js/NodeCrypt.js does not import '../../shared/relay-crypto.js' (risk of fallback to legacy RSA/ECDH/CBC relay signaling). ` +
						`Fix: import PQ v3 relay signaling helpers from '../../shared/relay-crypto.js' in client/js/NodeCrypt.js.`
				);
			}
		}

		// 6. Require worker/index.js to import ../shared/relay-crypto.js
		if (!fs.existsSync(workerIndexPath)) {
			gateDErrors.push(
				`Missing worker/index.js. Fix: restore worker/index.js and import '../shared/relay-crypto.js'.`
			);
		} else {
			const workerIndexStripped = stripJsComments(fs.readFileSync(workerIndexPath, 'utf8'));
			if (!hasModuleImport(workerIndexStripped, '../shared/relay-crypto.js')) {
				gateDErrors.push(
					`worker/index.js does not import '../shared/relay-crypto.js' (risk of fallback to legacy RSA/ECDH/CBC relay signaling). ` +
						`Fix: import PQ v3 relay signaling helpers from '../shared/relay-crypto.js' in worker/index.js.`
				);
			}
		}

		if (gateDErrors.length > 0) {
			failures.push({
				gate: 'Gate D (Full-Stack Post-Quantum enforcement & deprecated crypto ban)',
				details: gateDErrors
			});
		} else {
			passes.push(
				`Gate D (Full-Stack Post-Quantum enforcement & deprecated crypto ban): PASS — @noble/* present; banned [${BANNED_CRYPTO_PACKAGES.join(', ')}] absent across package.json, client/js/, worker/, shared/; client/js/crypto.pq.js & shared/relay-crypto.js wired into NodeCrypt.js and worker/index.js.`
			);
		}
	} catch (err) {
		failures.push({
			gate: 'Gate D (Full-Stack Post-Quantum enforcement & deprecated crypto ban)',
			details: [`Failed evaluating Full-Stack Post-Quantum contract: ${err.message}`]
		});
	}

	// =========================================================================
	// Gate E: Durable Object Hibernation & Per-Room Sharding contract
	// =========================================================================
	try {
		const gateEErrors = [];

		if (!fs.existsSync(workerIndexPath)) {
			gateEErrors.push(
				`Missing worker/index.js. Fix: restore worker/index.js with hibernatable ChatRoom Durable Object handlers.`
			);
		} else {
			const workerRaw = fs.readFileSync(workerIndexPath, 'utf8');
			const workerMasked = maskJsStringLiterals(stripJsComments(workerRaw));

			// 1. Verify ChatRoom defines WebSocket Hibernation handlers
			if (workerMod) {
				if (typeof workerMod.ChatRoom !== 'function') {
					gateEErrors.push(
						`worker/index.js must export Durable Object class "ChatRoom". ` +
							`Fix: export class ChatRoom in worker/index.js.`
					);
				} else {
					for (const handler of REQUIRED_HIBERNATION_HANDLERS) {
						if (typeof workerMod.ChatRoom.prototype?.[handler] !== 'function') {
							gateEErrors.push(
								`ChatRoom in worker/index.js is missing WebSocket Hibernation handler "${handler}()". ` +
									`Fix: define "async ${handler}(ws, ...)" on class ChatRoom so Cloudflare Durable Objects deliver WebSocket events after hibernation wake-up.`
							);
						}
					}
				}
			} else {
				const chatRoomBody = extractClassBody(workerMasked, 'ChatRoom');
				if (chatRoomBody === null) {
					gateEErrors.push(
						`worker/index.js does not define class "ChatRoom". ` +
							`Fix: export class ChatRoom implementing webSocketMessage, webSocketClose, and webSocketError.`
					);
				} else {
					for (const handler of REQUIRED_HIBERNATION_HANDLERS) {
						const methodRe = new RegExp(`(?:^|[;\\n{}\\s])(?:async\\s+)?${escapeRegExp(handler)}\\s*\\(`);
						if (!methodRe.test(chatRoomBody)) {
							gateEErrors.push(
								`ChatRoom in worker/index.js is missing WebSocket Hibernation handler "${handler}()". ` +
									`Fix: define "async ${handler}(ws, ...)" on class ChatRoom so Cloudflare Durable Objects deliver WebSocket events after hibernation wake-up.`
							);
						}
					}
				}
			}

			// 2. Verify acceptWebSocket() and serializeAttachment() are called
			for (const callName of REQUIRED_HIBERNATION_CALLS) {
				if (!hasMethodCall(workerMasked, callName)) {
					const fixHint =
						callName === 'acceptWebSocket'
							? `Call this.state.acceptWebSocket(server) (or this.ctx.acceptWebSocket(server)) instead of server.accept() to enable DO WebSocket Hibernation.`
							: `Call ws.serializeAttachment(...) to persist per-socket relay session metadata across DO hibernation cycles.`;
					gateEErrors.push(
						`worker/index.js does not call "${callName}()". Fix: ${fixHint}`
					);
				}
			}

			// 3. Verify per-room sharding via ?r=<32-hex> when Worker default.fetch is available
			if (workerMod?.default && typeof workerMod.default.fetch === 'function') {
				const shardA = '0123456789abcdef0123456789abcdef';
				const shardB = 'fedcba9876543210fedcba9876543210';
				const capturedIds = [];
				const mockEnv = {
					ASSETS: {
						fetch: async () => new Response('ok', { status: 200 })
					},
					CHAT_ROOM: {
						idFromName: (name) => {
							capturedIds.push(name);
							return `do:${name}`;
						},
						get: () => ({ fetch: async () => new Response('ok', { status: 200 }) })
					}
				};
				const wsHeaders = {
					Upgrade: 'websocket',
					Connection: 'Upgrade',
					Origin: 'https://nodecrypt.local'
				};
				await workerMod.default.fetch(
					new Request(`https://nodecrypt.local/?r=${shardA}`, { headers: wsHeaders }),
					mockEnv,
					{}
				);
				await workerMod.default.fetch(
					new Request(`https://nodecrypt.local/?r=${shardB}`, { headers: wsHeaders }),
					mockEnv,
					{}
				);

				if (capturedIds.length !== 2 || !capturedIds[0] || !capturedIds[1]) {
					gateEErrors.push(
						`worker/index.js did not route ?r=<32-hex> WebSocket upgrades through env.CHAT_ROOM.idFromName() (captured: ${JSON.stringify(capturedIds)}). ` +
							`Fix: validate the 32-hex ?r= query parameter and route each room shard via env.CHAT_ROOM.idFromName(...) in worker/index.js.`
					);
				} else if (capturedIds[0] === capturedIds[1]) {
					gateEErrors.push(
						`worker/index.js routed distinct room shards (?r=${shardA} and ?r=${shardB}) to the same Durable Object ID "${capturedIds[0]}". ` +
							`Fix: shard env.CHAT_ROOM.idFromName(...) by the validated 32-hex ?r= query parameter instead of a single global room.`
					);
				}
			}
		}

		if (gateEErrors.length > 0) {
			failures.push({
				gate: 'Gate E (Durable Object Hibernation & Per-Room Sharding contract)',
				details: gateEErrors
			});
		} else {
			passes.push(
				`Gate E (Durable Object Hibernation & Per-Room Sharding contract): PASS — ChatRoom defines [${REQUIRED_HIBERNATION_HANDLERS.join(', ')}]; worker calls [${REQUIRED_HIBERNATION_CALLS.join(', ')}] and shards ?r=<32-hex> to distinct Durable Object IDs.`
			);
		}
	} catch (err) {
		failures.push({
			gate: 'Gate E (Durable Object Hibernation & Per-Room Sharding contract)',
			details: [`Failed evaluating Durable Object Hibernation & Sharding contract: ${err.message}`]
		});
	}

	// Report results
	for (const msg of passes) {
		console.log(`✓ ${msg}`);
	}

	if (failures.length > 0) {
		console.error('');
		for (const failure of failures) {
			console.error(`✗ ${failure.gate}: FAIL`);
			for (const detail of failure.details) {
				console.error(`  - ${detail}`);
			}
		}
		process.exit(1);
	}

	console.log('\nAll Worker/Client static contract gates passed.');
}

const { rootDir } = parseArgs(process.argv.slice(2));
await runGates(rootDir);
