#!/usr/bin/env node
/**
 * Real end-to-end verification harness for VeilRoom.
 *
 * Workflow: Launch (optional local wrangler dev) -> Doctor -> Drive (2 Chrome tabs:
 * Alice & Bob via CDP) -> Evidence (JSON report + PNG screenshots) -> PID Cleanup.
 *
 * Usage:
 *   node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs [options]
 *
 * Options:
 *   --voice                 Verify ten local audio-only participants
 *   --url <url>             Target existing local or live VeilRoom URL (skips wrangler dev launch)
 *   --port <port>           Local wrangler dev port (default: random free port on 127.0.0.1)
 *   --pid <pid>             Optional expected server PID for --doctor-only ownership check
 *   --doctor-only           Run read-only Doctor health/CSP/PID check and exit
 *   --ignore-cf-jsd         Ignore only Cloudflare Edge root-document inline script CSP violations
 *   --evidence-dir <dir>    Directory to save report.json, alice.png, and bob.png
 *   --chrome <path>         Path to Google Chrome executable
 *   --timeout <ms>          Per-step timeout in ms (default: 30000)
 *   --help                  Show usage
 */

import crypto from 'node:crypto';
import { verifyCalls, verifyVoice } from './verify-calls.mjs';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const DEFAULT_CHROME_PATH =
	process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function parseArgs(argv) {
	const opts = {
		url: null,
		port: null,
		pid: null,
		doctorOnly: false,
		ignoreCfJsd: false,
		evidenceDir: null,
		chromePath: DEFAULT_CHROME_PATH,
		timeoutMs: 30000
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === '--url' && argv[i + 1]) {
			opts.url = argv[++i].replace(/\/+$/, '');
		} else if (arg === '--port' && argv[i + 1]) {
			opts.port = Number(argv[++i]);
		} else if (arg === '--pid' && argv[i + 1]) {
			opts.pid = Number(argv[++i]);
		} else if (arg === '--voice') {
			opts.voice = true;
		} else if (arg === '--calls') {
			opts.calls = true;
		} else if (arg === '--doctor-only') {
			opts.doctorOnly = true;
		} else if (arg === '--ignore-cf-jsd') {
			opts.ignoreCfJsd = true;
		} else if (arg === '--evidence-dir' && argv[i + 1]) {
			opts.evidenceDir = path.resolve(argv[++i]);
		} else if (arg === '--chrome' && argv[i + 1]) {
			opts.chromePath = argv[++i];
		} else if (arg === '--timeout' && argv[i + 1]) {
			opts.timeoutMs = Number(argv[++i]);
		} else if (arg === '--help' || arg === '-h') {
			printUsage();
			process.exit(0);
		} else {
			throw new Error(`Unknown argument: ${arg}`);
		}
	}

	if (opts.doctorOnly && !opts.url) {
		throw new Error('--doctor-only requires --url <url>');
	}

	if ((opts.calls || opts.voice) && opts.url && !['localhost', '127.0.0.1'].includes(new URL(opts.url).hostname)) {
		throw new Error('--calls and --voice require a local target');
	}
	return opts;
}

function printUsage() {
	console.log(`VeilRoom real-surface E2E verification harness

Usage:
  node .agents/skills/verify-veilroom/scripts/verify-e2e.mjs [options]

Options:
  --voice                 Check 10 local participants in an audio-only call
  --calls                 Check local 3-way WebRTC with synthetic capture devices
  --url <url>             Verify an existing local or deployed VeilRoom URL
  --port <port>           Local wrangler dev port (default: ephemeral free port)
  --pid <pid>             Verify that <port> is owned by <pid> (or its descendants)
  --doctor-only           Run read-only Doctor check (HTTP 200, /api/health, CSP, PID) and exit
  --ignore-cf-jsd         Ignore only Cloudflare Edge Bot Fight Mode / JS Detections inline
                          script CSP violations on the target origin root HTML document
                          (recorded in report.json under checks.ignoredEdgeCspViolations)
  --evidence-dir <dir>    Persist report.json, alice.png, and bob.png into <dir>
  --chrome <path>         Chrome binary (default: ${DEFAULT_CHROME_PATH})
  --timeout <ms>          Step timeout in milliseconds (default: 30000)
  --help                  Print this help message`);
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFreePort(host = '127.0.0.1') {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on('error', reject);
		srv.listen(0, host, () => {
			const addr = srv.address();
			const port = typeof addr === 'object' && addr ? addr.port : 0;
			srv.close((err) => (err ? reject(err) : resolve(port)));
		});
	});
}

function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err.code === 'EPERM';
	}
}

function getProcessTreePids(rootPid) {
	const result = new Set();
	if (!Number.isInteger(rootPid) || rootPid <= 0) return result;
	result.add(rootPid);
	try {
		const out = execFileSync('ps', ['-ax', '-o', 'pid=,ppid='], { encoding: 'utf8' });
		const childrenByParent = new Map();
		for (const line of out.split('\n')) {
			const parts = line.trim().split(/\s+/);
			if (parts.length !== 2) continue;
			const pid = Number(parts[0]);
			const ppid = Number(parts[1]);
			if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
			if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
			childrenByParent.get(ppid).push(pid);
		}
		const queue = [rootPid];
		while (queue.length > 0) {
			const curr = queue.shift();
			for (const child of childrenByParent.get(curr) || []) {
				if (!result.has(child)) {
					result.add(child);
					queue.push(child);
				}
			}
		}
	} catch {
		// Best-effort process table scan
	}
	return result;
}

function getListeningPidsForPort(port) {
	try {
		const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore']
		});
		return out
			.split(/\s+/)
			.map((s) => Number(s.trim()))
			.filter((n) => Number.isInteger(n) && n > 0);
	} catch {
		return [];
	}
}

async function terminateProcessTree(rootPid, label) {
	if (!Number.isInteger(rootPid) || rootPid <= 0) {
		return { label, rootPid, killedPids: [], remainingPids: [] };
	}

	const treePids = Array.from(getProcessTreePids(rootPid));

	// Send SIGTERM to process group (detached child) and every recorded descendant PID
	try {
		process.kill(-rootPid, 'SIGTERM');
	} catch {
		// Group may already be gone or not a leader
	}
	for (const pid of treePids) {
		try {
			process.kill(pid, 'SIGTERM');
		} catch {
			// Ignore ESRCH
		}
	}

	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const currentPids = Array.from(new Set([...treePids, ...getProcessTreePids(rootPid)]));
		if (currentPids.every((pid) => !isPidAlive(pid))) {
			return { label, rootPid, killedPids: currentPids, remainingPids: [] };
		}
		await sleep(100);
	}

	// Escalate remaining recorded PIDs to SIGKILL
	const survivors = Array.from(new Set([...treePids, ...getProcessTreePids(rootPid)])).filter(isPidAlive);
	try {
		process.kill(-rootPid, 'SIGKILL');
	} catch {
		// Ignore
	}
	for (const pid of survivors) {
		try {
			process.kill(pid, 'SIGKILL');
		} catch {
			// Ignore
		}
	}

	await sleep(300);
	const remainingPids = survivors.filter(isPidAlive);
	return { label, rootPid, killedPids: treePids, remainingPids };
}

function parseCspDirectives(cspHeader) {
	const map = new Map();
	for (const segment of (cspHeader || '').split(';')) {
		const trimmed = segment.trim();
		if (!trimmed) continue;
		const parts = trimmed.split(/\s+/);
		map.set(parts[0].toLowerCase(), parts.slice(1));
	}
	return map;
}

const ALLOWED_CF_JSD_DIRECTIVES = new Set(['script-src', 'script-src-elem']);
const CF_JSD_INLINE_SCRIPT_TEXT_PATTERNS = [
	/^Executing inline script violates the following Content Security Policy directive 'script-src(?:-elem)?(?:\s|')/i,
	/^Refused to execute inline script because it violates the following Content Security Policy directive:\s*"script-src(?:-elem)?(?:\s|")/i
];
const DISALLOWED_CF_JSD_TEXT_PATTERN =
	/(?:Refused to (?:load|create|evaluate)|Creating a worker|Loading the script|Evaluating a string|inline event handler|\bblob:|worker-src|child-src|script-src-attr)/i;

function normalizeDirectiveName(value) {
	if (typeof value !== 'string') return '';
	return value.trim().split(/\s+/)[0].toLowerCase();
}

function isTargetRootDocumentUrl(rawUrl, targetOrigin) {
	if (typeof rawUrl !== 'string' || !rawUrl || !targetOrigin) return false;
	return rawUrl === targetOrigin || rawUrl === `${targetOrigin}/`;
}

/**
 * Strictly match ONLY Cloudflare Edge Bot Fight Mode / JS Detections auto-injected
 * inline script CSP violations originating from the target origin's root HTML document.
 * Never matches blob: workers, external script URLs, eval, inline event handlers, or sub-paths.
 */
export function isCfJsdInlineScriptViolation(violation, targetOrigin) {
	if (!violation || typeof violation !== 'object' || !targetOrigin) return false;

	if (violation.source === 'securitypolicyviolation') {
		if (!isTargetRootDocumentUrl(violation.sourceFile, targetOrigin)) {
			return false;
		}
		if (violation.blockedURI !== 'inline') {
			return false;
		}
		const effective = normalizeDirectiveName(violation.effectiveDirective);
		const violated = normalizeDirectiveName(violation.violatedDirective);
		const directive = effective || violated;
		return ALLOWED_CF_JSD_DIRECTIVES.has(directive);
	}

	if (violation.source === 'cdp-log' || violation.source === 'console') {
		if (!isTargetRootDocumentUrl(violation.url, targetOrigin)) {
			return false;
		}
		const text = typeof violation.text === 'string' ? violation.text.trim() : '';
		if (DISALLOWED_CF_JSD_TEXT_PATTERN.test(text)) {
			return false;
		}
		return CF_JSD_INLINE_SCRIPT_TEXT_PATTERNS.some((re) => re.test(text));
	}

	return false;
}

export function partitionCspViolations(allViolations, { ignoreCfJsd = false, targetOrigin = '' } = {}) {
	if (!ignoreCfJsd) {
		return {
			violations: [...allViolations],
			ignoredEdgeCspViolations: []
		};
	}

	const violations = [];
	const ignoredEdgeCspViolations = [];
	for (const violation of allViolations) {
		if (isCfJsdInlineScriptViolation(violation, targetOrigin)) {
			ignoredEdgeCspViolations.push(violation);
		} else {
			violations.push(violation);
		}
	}
	return { violations, ignoredEdgeCspViolations };
}

async function runDoctor(baseUrl, expectedPid = null) {
	const parsed = new URL(baseUrl);
	const result = {
		ok: false,
		url: baseUrl,
		httpStatus: null,
		apiHealthStatus: null,
		apiHealthOk: false,
		titleMatched: false,
		cspHeader: null,
		cspChecks: {
			hasWorkerSrcBlob: false,
			scriptSrcExcludesUnsafeInline: false,
			scriptSrcExcludesBlob: false
		},
		securityHeaders: {},
		pidOwnership: {
			checked: false,
			expectedPid,
			listeningPids: [],
			owned: null
		},
		errors: []
	};

	// 1. Fetch index HTML and security headers
	const rootRes = await fetch(`${baseUrl}/`, { redirect: 'follow' });
	result.httpStatus = rootRes.status;
	const html = await rootRes.text();
	if (rootRes.status !== 200) {
		result.errors.push(`GET ${baseUrl}/ returned HTTP ${rootRes.status} (expected 200)`);
	}

	result.titleMatched = /<title>\s*VeilRoom\s*<\/title>/i.test(html) && html.includes('login-container');
	if (!result.titleMatched) {
		result.errors.push(`GET ${baseUrl}/ HTML does not appear to be VeilRoom (missing title or login-container)`);
	}

	const csp = rootRes.headers.get('content-security-policy') || '';
	result.cspHeader = csp;
	result.securityHeaders = {
		'x-frame-options': rootRes.headers.get('x-frame-options'),
		'x-content-type-options': rootRes.headers.get('x-content-type-options'),
		'referrer-policy': rootRes.headers.get('referrer-policy')
	};

	const directives = parseCspDirectives(csp);
	const workerSrc = directives.get('worker-src') || [];
	const scriptSrc = directives.get('script-src') || [];

	result.cspChecks.hasWorkerSrcBlob = workerSrc.includes('blob:');
	result.cspChecks.scriptSrcExcludesUnsafeInline = scriptSrc.length > 0 && !scriptSrc.includes("'unsafe-inline'");
	result.cspChecks.scriptSrcExcludesBlob = scriptSrc.length > 0 && !scriptSrc.includes('blob:');

	if (!result.cspChecks.hasWorkerSrcBlob) {
		result.errors.push(`CSP missing "worker-src ... blob:" (got: ${csp || '<missing>'})`);
	}
	if (!result.cspChecks.scriptSrcExcludesUnsafeInline) {
		result.errors.push(`CSP script-src missing or contains 'unsafe-inline' (got: ${scriptSrc.join(' ')})`);
	}
	if (!result.cspChecks.scriptSrcExcludesBlob) {
		result.errors.push(`CSP script-src missing or contains blob: (got: ${scriptSrc.join(' ')})`);
	}

	// 2. Fetch Worker /api/health endpoint to confirm Worker routing (not plain static server)
	try {
		const apiRes = await fetch(`${baseUrl}/api/health`);
		result.apiHealthStatus = apiRes.status;
		const body = await apiRes.json().catch(() => null);
		result.apiHealthOk = apiRes.status === 200 && body && body.ok === true;
		if (!result.apiHealthOk) {
			result.errors.push(`GET ${baseUrl}/api/health did not return HTTP 200 {"ok":true} (status=${apiRes.status})`);
		}
	} catch (err) {
		result.errors.push(`GET ${baseUrl}/api/health failed: ${err.message}`);
	}

	// 3. PID ownership check when expectedPid is provided on loopback
	const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
	if (expectedPid && isLoopback) {
		const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
		const tree = getProcessTreePids(expectedPid);
		const listeningPids = getListeningPidsForPort(port);
		const owned =
			isPidAlive(expectedPid) &&
			listeningPids.length > 0 &&
			listeningPids.every((pid) => tree.has(pid));

		result.pidOwnership = {
			checked: true,
			expectedPid,
			listeningPids,
			owned
		};
		if (!owned) {
			result.errors.push(
				`Port ${port} listener PID(s) [${listeningPids.join(', ')}] do not belong to expected server PID tree ${expectedPid}`
			);
		}
	}

	result.ok = result.errors.length === 0;
	return result;
}

async function launchLocalWrangler(port, stateDir, timeoutMs) {
	const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
	if (!fs.existsSync(distIndex)) {
		throw new Error(
			`Missing built client bundle at ${distIndex}. Run "npm run build" before running verify-e2e.mjs.`
		);
	}

	const appPort = port || (await getFreePort('127.0.0.1'));
	const inspectorPort = await getFreePort('127.0.0.1');
	const localWranglerBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'wrangler');
	const cmd = fs.existsSync(localWranglerBin) ? localWranglerBin : 'npx';
	const args = fs.existsSync(localWranglerBin)
		? ['dev', '--ip', '127.0.0.1', '--port', String(appPort), '--inspector-port', String(inspectorPort), '--persist-to', stateDir]
		: ['wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(appPort), '--inspector-port', String(inspectorPort), '--persist-to', stateDir];

	const logs = [];
	const child = spawn(cmd, args, {
		cwd: REPO_ROOT,
		detached: true,
		stdio: ['ignore', 'pipe', 'pipe'],
		env: {
			...process.env,
			WRANGLER_SEND_METRICS: 'false',
			CI: 'true'
		}
	});

	child.stdout.on('data', (chunk) => logs.push(chunk.toString('utf8')));
	child.stderr.on('data', (chunk) => logs.push(chunk.toString('utf8')));

	let earlyExit = null;
	child.once('exit', (code, signal) => {
		earlyExit = { code, signal };
	});

	const baseUrl = `http://127.0.0.1:${appPort}`;
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		if (earlyExit) {
			throw new Error(
				`wrangler dev exited prematurely (code=${earlyExit.code}, signal=${earlyExit.signal}).\nLogs:\n${logs.join('')}`
			);
		}
		try {
			const res = await fetch(`${baseUrl}/api/health`);
			if (res.status === 200) {
				return { proc: child, pid: child.pid, baseUrl, port: appPort, logs };
			}
		} catch {
			// Still starting up
		}
		await sleep(250);
	}

	await terminateProcessTree(child.pid, 'wrangler');
	throw new Error(`Timed out waiting for wrangler dev at ${baseUrl}.\nLogs:\n${logs.join('')}`);
}

class CdpClient {
	constructor(wsUrl) {
		this.wsUrl = wsUrl;
		this.ws = null;
		this.nextId = 1;
		this.pending = new Map();
		this.eventListeners = [];
	}

	async connect() {
		await new Promise((resolve, reject) => {
			const ws = new WebSocket(this.wsUrl);
			this.ws = ws;
			ws.addEventListener('open', () => resolve());
			ws.addEventListener('error', (err) => reject(new Error(`CDP WebSocket error: ${err.message || err.type}`)));
			ws.addEventListener('message', (event) => {
				const msg = JSON.parse(String(event.data));
				if (msg.id !== undefined) {
					const entry = this.pending.get(msg.id);
					if (entry) {
						this.pending.delete(msg.id);
						if (msg.error) {
							entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message} (code=${msg.error.code})`));
						} else {
							entry.resolve(msg.result || {});
						}
					}
				} else if (msg.method) {
					for (const fn of this.eventListeners) {
						try {
							fn(msg);
						} catch {
							// Keep event loop resilient
						}
					}
				}
			});
			ws.addEventListener('close', () => {
				for (const [, entry] of this.pending) {
					entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method}`));
				}
				this.pending.clear();
			});
		});
	}

	send(method, params = {}, sessionId = null) {
		const id = this.nextId++;
		const payload = { id, method, params };
		if (sessionId) payload.sessionId = sessionId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject, method });
			this.ws.send(JSON.stringify(payload));
		});
	}

	onEvent(handler) {
		this.eventListeners.push(handler);
	}

	close() {
		if (this.ws && this.ws.readyState <= 1) {
			try {
				this.ws.close();
			} catch {
				// Ignore
			}
		}
	}
}

class PageSession {
	constructor(cdp, { name, targetId, sessionId, browserContextId }) {
		this.cdp = cdp;
		this.name = name;
		this.targetId = targetId;
		this.sessionId = sessionId;
		this.browserContextId = browserContextId;
		this.cspViolations = [];
		this.runtimeExceptions = [];
		this.consoleErrors = [];
	}

	send(method, params = {}) {
		return this.cdp.send(method, params, this.sessionId);
	}

	async init() {
		this.cdp.onEvent((msg) => {
			if (msg.sessionId !== this.sessionId) return;

			if (msg.method === 'Runtime.exceptionThrown') {
				const details = msg.params?.exceptionDetails;
				const text = details?.exception?.description || details?.text || 'Uncaught runtime exception';
				this.runtimeExceptions.push({
					tab: this.name,
					text,
					url: details?.url || null,
					lineNumber: details?.lineNumber ?? null
				});
			} else if (msg.method === 'Log.entryAdded') {
				const entry = msg.params?.entry;
				if (!entry) return;
				const text = String(entry.text || '');
				if (entry.source === 'security' || /Content Security Policy|Refused to/i.test(text)) {
					this.cspViolations.push({ tab: this.name, source: 'cdp-log', text, url: entry.url || null });
				} else if (entry.level === 'error') {
					this.consoleErrors.push({ tab: this.name, source: 'cdp-log', text, url: entry.url || null });
				}
			} else if (msg.method === 'Runtime.consoleAPICalled') {
				if (msg.params?.type === 'error') {
					const text = (msg.params.args || [])
						.map((a) => a.value ?? a.description ?? '')
						.join(' ')
						.trim();
					const stackUrl = msg.params?.stackTrace?.callFrames?.[0]?.url || null;
					if (/Content Security Policy|Refused to/i.test(text)) {
						this.cspViolations.push({ tab: this.name, source: 'console', text, url: stackUrl });
					} else {
						this.consoleErrors.push({ tab: this.name, source: 'console', text, url: stackUrl });
					}
				}
			}
		});

		await this.send('Page.enable');
		await this.send('Runtime.enable');
		await this.send('Log.enable');
		await this.send('DOM.enable');
		await this.send('Emulation.setDeviceMetricsOverride', {
			width: 1280,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false
		});

		// Record any DOM SecurityPolicyViolationEvent directly inside the page
		await this.send('Page.addScriptToEvaluateOnNewDocument', {
			source: `
				window.__verifyCspViolations = [];
				window.addEventListener('securitypolicyviolation', (e) => {
					window.__verifyCspViolations.push({
						violatedDirective: e.violatedDirective,
						effectiveDirective: e.effectiveDirective,
						blockedURI: e.blockedURI,
						sourceFile: e.sourceFile,
						lineNumber: e.lineNumber
					});
				});
			`
		});
	}

	async navigate(url) {
		await this.send('Page.navigate', { url });
		await this.waitFor(
			`document.readyState === 'complete' && Boolean(document.getElementById('login-form'))`,
			15000,
			`page load at ${url}`
		);
	}

	async eval(expression, { userGesture = true } = {}) {
		const res = await this.send('Runtime.evaluate', {
			expression,
			awaitPromise: true,
			returnByValue: true,
			userGesture
		});
		if (res.exceptionDetails) {
			const msg =
				res.exceptionDetails.exception?.description ||
				res.exceptionDetails.text ||
				'Runtime.evaluate exception';
			throw new Error(`[${this.name}] ${msg}`);
		}
		return res.result?.value;
	}

	async waitFor(predicateJs, timeoutMs, description) {
		const deadline = Date.now() + timeoutMs;
		let lastErr = null;
		while (Date.now() < deadline) {
			try {
				const value = await this.eval(`Boolean((() => { return (${predicateJs}); })())`, {
					userGesture: false
				});
				if (value) return true;
			} catch (err) {
				lastErr = err;
			}
			await sleep(150);
		}
		throw new Error(
			`[${this.name}] Timed out after ${timeoutMs}ms waiting for: ${description}${
				lastErr ? ` (last error: ${lastErr.message})` : ''
			}`
		);
	}

	async collectPageCspViolations() {
		try {
			const list = await this.eval(`window.__verifyCspViolations || []`, { userGesture: false });
			if (Array.isArray(list)) {
				for (const item of list) {
					this.cspViolations.push({ tab: this.name, source: 'securitypolicyviolation', ...item });
				}
			}
		} catch {
			// Best effort
		}
		return this.cspViolations;
	}

	async screenshot(filePath) {
		await this.send('Page.bringToFront');
		await sleep(150);
		const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
		fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
	}
}

async function launchChrome(chromePath, profileDir, timeoutMs) {
	if (!fs.existsSync(chromePath)) {
		throw new Error(`Google Chrome binary not found at: ${chromePath}. Override with --chrome <path> or CHROME_BIN.`);
	}

	const cdpPort = await getFreePort('127.0.0.1');
	const args = [
		'--headless=new',
		`--remote-debugging-port=${cdpPort}`,
		'--remote-debugging-address=127.0.0.1',
		`--user-data-dir=${profileDir}`,
		'--no-first-run',
		'--no-default-browser-check',
		'--disable-background-networking',
		'--disable-gpu',
		'--window-size=1280,900',
		'about:blank'
	];

	const logs = [];
	const child = spawn(chromePath, args, {
		cwd: os.tmpdir(),
		detached: true,
		stdio: ['ignore', 'pipe', 'pipe']
	});
	// A detached Chrome crash reporter may keep a copy of stderr open after
	// the browser exits. Do not block verification on that unrelated process.
	child.once('exit', () => {
		child.stdout.destroy();
		child.stderr.destroy();
	});
	child.stdout.on('data', (chunk) => logs.push(chunk.toString('utf8')));
	child.stderr.on('data', (chunk) => logs.push(chunk.toString('utf8')));

	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
			if (res.ok) {
				const meta = await res.json();
				if (meta.webSocketDebuggerUrl) {
					return { proc: child, pid: child.pid, cdpPort, wsUrl: meta.webSocketDebuggerUrl, browserVersion: meta.Browser, logs };
				}
			}
		} catch {
			// Chrome still booting
		}
		await sleep(150);
	}

	await terminateProcessTree(child.pid, 'chrome');
	throw new Error(`Timed out waiting for Chrome CDP at 127.0.0.1:${cdpPort}.\nLogs:\n${logs.join('')}`);
}

async function createTab(cdp, name, downloadDir = null) {
	const { browserContextId } = await cdp.send('Target.createBrowserContext', {});
	if (downloadDir) {
		await cdp.send('Browser.setDownloadBehavior', {
			behavior: 'allow',
			browserContextId,
			downloadPath: downloadDir,
			eventsEnabled: true
		});
	}
	const { targetId } = await cdp.send('Target.createTarget', {
		url: 'about:blank',
		browserContextId,
		width: 1280,
		height: 900
	});
	const { sessionId } = await cdp.send('Target.attachToTarget', {
		targetId,
		flatten: true
	});
	const page = new PageSession(cdp, { name, targetId, sessionId, browserContextId });
	await page.init();
	return page;
}

async function enterRoom(page, { userName, roomName, password, timeoutMs }) {
	await page.waitFor(
		`document.querySelector('#login-form .door-invite') && !document.querySelector('#login-form .scene')`,
		timeoutMs,
		'unified room entry ready'
	);
	await page.eval(`(() => {
		if (document.documentElement.lang !== 'en') document.getElementById('door-lang').click();
		const mode = ${JSON.stringify(userName === 'AliceE2E' ? 'create' : 'join')};
		document.querySelector('[data-tab="' + mode + '"]').click();
		if (document.getElementById('login-form').dataset.mode !== mode)
			throw Error('Room entry tab mismatch');
	})()`);

	await page.waitFor(
		`Boolean(document.getElementById('userName') && document.getElementById('roomName') && document.getElementById('password'))`,
		timeoutMs,
		'login form inputs'
	);

	await page.eval(`((u, r, p) => {
		const fill = (id, val) => {
			const el = document.getElementById(id);
			el.focus();
			el.value = val;
			el.dispatchEvent(new Event('input', { bubbles: true }));
			el.dispatchEvent(new Event('change', { bubbles: true }));
		};
		fill('userName', u);
		fill('roomName', r);
		fill('password', p);
		const btn = document.querySelector('#login-form .login-btn');
		btn.click();
	})(${JSON.stringify(userName)}, ${JSON.stringify(roomName)}, ${JSON.stringify(password)})`);

	await page.waitFor(
		`(() => {
			const chat = document.getElementById('chat-container');
			return Boolean(chat && getComputedStyle(chat).display !== 'none');
		})()`,
		timeoutMs,
		'chat container visible after join'
	);
}

const SAFETY_NUMBER_REGEX = /^[0-9A-F]{4}( [0-9A-F]{4}){7}$/;

async function waitForPeerJoined(page, peerName, timeoutMs) {
	await page.waitFor(
		`Array.from(document.querySelectorAll('#member-list .member-name')).some(el => el.textContent.includes(${JSON.stringify(
			peerName
		)}))`,
		timeoutMs,
		`peer "${peerName}" secured in #member-list`
	);
}

async function waitForPeerSafetyNumber(page, peerName, timeoutMs) {
	await page.waitFor(
		`(() => {
			const rows = Array.from(document.querySelectorAll('#member-list .member:not(.me)'));
			const row = rows.find(r => r.querySelector('.member-name')?.textContent.includes(${JSON.stringify(peerName)}));
			return Boolean(row && (row.getAttribute('data-safety-number') || '').trim());
		})()`,
		timeoutMs,
		`peer "${peerName}" data-safety-number in #member-list`
	);

	return page.eval(
		`(() => {
			const rows = Array.from(document.querySelectorAll('#member-list .member:not(.me)'));
			const row = rows.find(r => r.querySelector('.member-name')?.textContent.includes(${JSON.stringify(peerName)}));
			return row ? (row.getAttribute('data-safety-number') || '').trim() : '';
		})()`,
		{ userGesture: false }
	);
}

function sha256Buffer(buf) {
	return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForDownloadedFile(downloadDir, fileName, expectedBytes, timeoutMs, downloadState) {
	const targetPath = path.join(downloadDir, fileName);
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const files = fs.readdirSync(downloadDir);
		const hasInProgress = files.some((f) => f.endsWith('.crdownload'));
		if (fs.existsSync(targetPath) && !hasInProgress) {
			const stat = fs.statSync(targetPath);
			if (stat.size === expectedBytes) {
				return targetPath;
			}
		}
		if (downloadState.canceled) {
			throw new Error(`Browser canceled download for ${fileName}`);
		}
		await sleep(150);
	}

	const listing = fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir) : [];
	throw new Error(
		`Timed out waiting for downloaded file "${fileName}" (${expectedBytes} bytes) in ${downloadDir}. Current files: [${listing.join(', ')}]`
	);
}

async function verifyFileTransfer({
	alice,
	bob,
	cdp,
	filePath,
	fileName,
	expectedBytes,
	expectedSha256,
	bobDownloadDir,
	timeoutMs
}) {
	const downloadState = { completed: false, canceled: false, guid: null };
	cdp.onEvent((msg) => {
		if (msg.method === 'Browser.downloadWillBegin' && msg.params?.suggestedFilename === fileName) {
			downloadState.guid = msg.params.guid;
		} else if (msg.method === 'Browser.downloadProgress') {
			if (!downloadState.guid || msg.params?.guid === downloadState.guid) {
				if (msg.params?.state === 'completed') downloadState.completed = true;
				if (msg.params?.state === 'canceled') downloadState.canceled = true;
			}
		}
	});

	// 1. Alice clicks attach button to open real file upload modal
	await alice.eval(`(() => {
		const btn = document.querySelector('.chat-attach-btn');
		if (!btn) throw new Error('Missing .chat-attach-btn');
		btn.click();
	})()`);

	await alice.waitFor(`Boolean(document.getElementById('file-upload-input'))`, timeoutMs, 'file upload modal open');

	// 2. Attach real file via CDP DOM.setFileInputFiles
	const { root } = await alice.send('DOM.getDocument', { depth: -1 });
	const { nodeId } = await alice.send('DOM.querySelector', {
		nodeId: root.nodeId,
		selector: '#file-upload-input'
	});
	if (!nodeId) {
		throw new Error('[alice] Could not locate #file-upload-input in upload modal');
	}
	await alice.send('DOM.setFileInputFiles', { nodeId, files: [filePath] });

	// 3. Wait for Send Files button to enable and click it
	await alice.waitFor(
		`(() => {
			const btn = document.querySelector('.file-upload-send-btn');
			return Boolean(btn && !btn.disabled);
		})()`,
		timeoutMs,
		`file upload send button enabled for ${fileName}`
	);

	await alice.eval(`document.querySelector('.file-upload-send-btn').click()`);

	// 4. Bob waits for file card with matching name AND visible enabled download button
	await bob.waitFor(
		`(() => {
			const cards = Array.from(document.querySelectorAll('#chat-area .file-message'));
			const card = cards.find(c => c.querySelector('.file-name')?.textContent.trim() === ${JSON.stringify(fileName)});
			if (!card) return false;
			const btn = card.querySelector('.file-download-btn');
			if (!btn) return false;
			return getComputedStyle(btn).display !== 'none' && !btn.disabled;
		})()`,
		timeoutMs,
		`Bob received all volumes and download button visible for ${fileName}`
	);

	// Record telemetry from Bob's file transfer entry
	const transferMeta = await bob.eval(`(() => {
		const cards = Array.from(document.querySelectorAll('#chat-area .file-message'));
		const card = cards.find(c => c.querySelector('.file-name')?.textContent.trim() === ${JSON.stringify(fileName)});
		const fileId = card?.getAttribute('data-file-id') || null;
		const t = fileId && window.fileTransfers ? window.fileTransfers.get(fileId) : null;
		return t ? { fileId, totalVolumes: t.totalVolumes, receivedVolumes: t.receivedVolumes?.size ?? 0, status: t.status } : null;
	})()`);

	// 5. Bob clicks the real download button -> triggers fflate inflate + browser blob download
	await bob.eval(`(() => {
		const cards = Array.from(document.querySelectorAll('#chat-area .file-message'));
		const card = cards.find(c => c.querySelector('.file-name')?.textContent.trim() === ${JSON.stringify(fileName)});
		const btn = card?.querySelector('.file-download-btn');
		if (!btn) throw new Error('Download button disappeared before click');
		btn.click();
	})()`);

	// 6. Wait for downloaded file on disk and verify byte-for-byte SHA-256
	const downloadedPath = await waitForDownloadedFile(
		bobDownloadDir,
		fileName,
		expectedBytes,
		timeoutMs,
		downloadState
	);
	const downloadedBuf = fs.readFileSync(downloadedPath);
	const downloadedSha256 = sha256Buffer(downloadedBuf);

	if (downloadedBuf.length !== expectedBytes) {
		throw new Error(
			`Downloaded size mismatch for ${fileName}: expected ${expectedBytes} bytes, got ${downloadedBuf.length} bytes`
		);
	}
	if (downloadedSha256 !== expectedSha256) {
		throw new Error(
			`SHA-256 mismatch for ${fileName}: expected ${expectedSha256}, got ${downloadedSha256}`
		);
	}

	return {
		fileName,
		bytes: expectedBytes,
		sha256: downloadedSha256,
		matched: true,
		totalVolumes: transferMeta?.totalVolumes ?? null,
		receivedVolumes: transferMeta?.receivedVolumes ?? null
	};
}

async function main() {
	const opts = parseArgs(process.argv.slice(2));
	const startedAt = new Date().toISOString();
	const t0 = Date.now();
	const runId = crypto.randomBytes(4).toString('hex');

	// Doctor-only fast path
	if (opts.doctorOnly) {
		const doctor = await runDoctor(opts.url, opts.pid);
		console.log(JSON.stringify(doctor, null, 2));
		process.exit(doctor.ok ? 0 : 1);
	}

	const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'veilroom-verify-'));
	const chromeProfileDir = path.join(tempBase, 'chrome-profile');
	const uploadDir = path.join(tempBase, 'uploads');
	const bobDownloadDir = path.join(tempBase, 'bob-downloads');
	const wranglerStateDir = path.join(tempBase, 'wrangler-state');
	fs.mkdirSync(chromeProfileDir, { recursive: true });
	fs.mkdirSync(uploadDir, { recursive: true });
	fs.mkdirSync(bobDownloadDir, { recursive: true });
	fs.mkdirSync(wranglerStateDir, { recursive: true });

	let wrangler = null;
	let chrome = null;
	let cdp = null;
	let alice = null;
	let bob = null;

	const report = {
		status: 'running',
		startedAt,
		finishedAt: null,
		durationMs: null,
		targetUrl: opts.url,
		managedWrangler: !opts.url,
		ignoreCfJsd: opts.ignoreCfJsd,
		browserVersion: null,
		roomName: `e2e${runId}`,
		doctor: null,
		checks: {
			joinAndTextMessage: null,
			pqSafetyNumberParity: null,
			smallFileTransfer: null,
			multiVolumeFileTransfer: null,
			cspViolations: [],
			ignoredEdgeCspViolations: [],
			runtimeExceptions: []
		},
		screenshots: {},
		cleanup: {
			chrome: null,
			wrangler: null,
			tempDirRemoved: false
		},
		error: null
	};

	let cleanedUp = false;
	async function cleanupAll() {
		if (cleanedUp) return;
		cleanedUp = true;

		if (cdp) {
			cdp.close();
			cdp = null;
		}
		if (chrome?.pid) {
			report.cleanup.chrome = await terminateProcessTree(chrome.pid, 'chrome');
		}
		if (wrangler?.pid) {
			report.cleanup.wrangler = await terminateProcessTree(wrangler.pid, 'wrangler');
		}
		try {
			fs.rmSync(tempBase, { recursive: true, force: true });
			report.cleanup.tempDirRemoved = !fs.existsSync(tempBase);
		} catch {
			report.cleanup.tempDirRemoved = false;
		}
	}

	const onSignal = async (sig) => {
		console.error(`\nReceived ${sig}; running PID-based cleanup...`);
		await cleanupAll();
		process.exit(130);
	};
	process.once('SIGINT', onSignal);
	process.once('SIGTERM', onSignal);

	try {
		// 1. Launch isolated local wrangler dev if --url was not provided
		if (!opts.url) {
			console.log('Launching isolated local wrangler dev...');
			wrangler = await launchLocalWrangler(opts.port, wranglerStateDir, opts.timeoutMs);
			report.targetUrl = wrangler.baseUrl;
			console.log(`  Wrangler ready at ${wrangler.baseUrl} (PID ${wrangler.pid})`);
		}

		// 2. Doctor check
		console.log(`Running Doctor check against ${report.targetUrl}...`);
		report.doctor = await runDoctor(report.targetUrl, wrangler ? wrangler.pid : opts.pid);
		if (!report.doctor.ok) {
			throw new Error(`Doctor check failed:\n  - ${report.doctor.errors.join('\n  - ')}`);
		}
		console.log(
			`  Doctor OK (HTTP ${report.doctor.httpStatus}, /api/health OK, CSP worker-src blob: verified${
				report.doctor.pidOwnership.checked ? `, PID ${wrangler.pid} owns port ${wrangler.port}` : ''
			})`
		);

		// 3. Launch headless Google Chrome and attach Alice & Bob tabs
		console.log('Launching isolated headless Google Chrome (Alice & Bob contexts)...');
		chrome = await launchChrome(opts.chromePath, chromeProfileDir, opts.timeoutMs);
		report.browserVersion = chrome.browserVersion;
		cdp = new CdpClient(chrome.wsUrl);
		await cdp.connect();

		alice = await createTab(cdp, 'alice');
		bob = await createTab(cdp, 'bob', bobDownloadDir);
		console.log(`  Chrome ready (${chrome.browserVersion}, PID ${chrome.pid})`);

		// 4. Test 1: Join room & encrypted text message (Alice -> Bob)
		const roomName = report.roomName;
		const password = `pwd${runId}`;
		const aliceName = 'AliceE2E';
		const bobName = 'BobE2E';

		console.log(`Joining room #${roomName} in Alice & Bob tabs...`);
		await Promise.all([alice.navigate(report.targetUrl), bob.navigate(report.targetUrl)]);
		await enterRoom(alice, { userName: aliceName, roomName, password, timeoutMs: opts.timeoutMs });
		await enterRoom(bob, { userName: bobName, roomName, password, timeoutMs: opts.timeoutMs });

		await Promise.all([
			waitForPeerJoined(alice, bobName, opts.timeoutMs),
			waitForPeerJoined(bob, aliceName, opts.timeoutMs)
		]);

		// Verify PQ Hybrid Safety Number format, parity, and verification modal UX
		const [aliceSeesBob, bobSeesAlice] = await Promise.all([
			waitForPeerSafetyNumber(alice, bobName, opts.timeoutMs),
			waitForPeerSafetyNumber(bob, aliceName, opts.timeoutMs)
		]);

		if (!SAFETY_NUMBER_REGEX.test(aliceSeesBob)) {
			throw new Error(
				`Alice's Safety Number for ${bobName} has invalid format: ${JSON.stringify(aliceSeesBob)} (expected 8x4 uppercase hex groups)`
			);
		}
		if (!SAFETY_NUMBER_REGEX.test(bobSeesAlice)) {
			throw new Error(
				`Bob's Safety Number for ${aliceName} has invalid format: ${JSON.stringify(bobSeesAlice)} (expected 8x4 uppercase hex groups)`
			);
		}
		if (aliceSeesBob !== bobSeesAlice) {
			throw new Error(
				`PQ Safety Number parity mismatch: Alice sees ${JSON.stringify(aliceSeesBob)} for ${bobName}, while Bob sees ${JSON.stringify(bobSeesAlice)} for ${aliceName}`
			);
		}

		// Click Alice's verify shield button for Bob -> opens .safety-number-modal without toggling private chat
		await alice.eval(`((peerName) => {
			const rows = Array.from(document.querySelectorAll('#member-list .member:not(.me)'));
			const row = rows.find(r => r.querySelector('.member-name')?.textContent.includes(peerName));
			const btn = row?.querySelector('.member-verify-btn');
			if (!btn) throw new Error('Missing .member-verify-btn for ' + peerName);
			btn.click();
		})(${JSON.stringify(bobName)})`);

		await alice.waitFor(
			`Boolean(document.querySelector('.safety-number-modal[role="dialog"] .safety-number-grid'))`,
			opts.timeoutMs,
			'Alice Safety Number verification modal open'
		);

		const modalCheck = await alice.eval(`(() => {
			const modal = document.querySelector('.safety-number-modal');
			const grid = modal?.querySelector('.safety-number-grid');
			const groups = Array.from(modal?.querySelectorAll('.safety-number-group') || []).map(el => el.textContent.trim());
			const privateModeActive = Boolean(document.querySelector('.chat-input-area.private-mode'));
			return {
				dataSafetyNumber: grid?.getAttribute('data-safety-number') || '',
				joinedGroups: groups.join(' '),
				groupCount: groups.length,
				privateModeActive
			};
		})()`, { userGesture: false });

		if (modalCheck.privateModeActive) {
			throw new Error('Clicking .member-verify-btn unexpectedly activated private chat mode');
		}
		if (modalCheck.groupCount !== 8 || modalCheck.joinedGroups !== aliceSeesBob || modalCheck.dataSafetyNumber !== aliceSeesBob) {
			throw new Error(
				`Safety Number modal mismatch: expected ${JSON.stringify(aliceSeesBob)}, got ${JSON.stringify(modalCheck)}`
			);
		}

		await alice.eval(`document.querySelector('.peer-match summary').click()`);
		await alice.waitFor(
			`Boolean(document.querySelector('.peer-match canvas:not([hidden])'))`,
			opts.timeoutMs,
			'locally generated peer QR'
		);
		await alice.eval(`((code) => {
			const form = document.querySelector('.peer-match form');
			const input = form.querySelector('input');
			input.value = 'incorrect';
			form.requestSubmit();
			if (!document.querySelector('.peer-match .warning') || document.querySelector('.peer-checked'))
				throw Error('Wrong safety code was not rejected');
			input.value = code;
			form.requestSubmit();
			if (!document.querySelector('.peer-checked')) throw Error('Peer match was not marked');
		})(${JSON.stringify(bobSeesAlice)})`);
		await alice.eval(`document.querySelector('.safety-number-modal .safety-number-close')?.click()`);
		await alice.waitFor(
			`!document.querySelector('.safety-number-modal')`,
			opts.timeoutMs,
			'Alice Safety Number verification modal close'
		);

		report.checks.pqSafetyNumberParity = {
			passed: true,
			safetyNumber: aliceSeesBob
		};
		console.log(`  [PASS] PQ Safety Number parity & verification modal verified (${aliceSeesBob})`);

		const testMessage = `Encrypted hello from Alice (${runId})`;
		await alice.eval(`((msg) => {
			const input = document.querySelector('.input-message-input');
			input.focus();
			input.textContent = msg;
			input.dispatchEvent(new Event('input', { bubbles: true }));
			document.querySelector('.send-message-btn').click();
		})(${JSON.stringify(testMessage)})`);

		await alice.waitFor(
			`Array.from(document.querySelectorAll('#chat-area .bubble.me .bubble-content')).some(el => el.textContent.includes(${JSON.stringify(
				testMessage
			)}))`,
			opts.timeoutMs,
			'Alice sent text bubble visible'
		);
		await bob.waitFor(
			`Array.from(document.querySelectorAll('#chat-area .bubble.other')).some(b =>
				b.querySelector('.bubble-other-name')?.textContent.includes(${JSON.stringify(aliceName)}) &&
				b.querySelector('.bubble-content')?.textContent.includes(${JSON.stringify(testMessage)})
			)`,
			opts.timeoutMs,
			'Bob decrypted Alice text message'
		);
		report.checks.joinAndTextMessage = {
			passed: true,
			sender: aliceName,
			receiver: bobName,
			message: testMessage
		};
		console.log('  [PASS] Encrypted room join & text message (Alice -> Bob)');

		// 5. Test 2: Small file (~2 KB) upload -> relay -> download -> SHA-256 match
		const smallBytes = 2048;
		const smallBuf = crypto.randomBytes(smallBytes);
		const smallName = `small-${runId}.bin`;
		const smallPath = path.join(uploadDir, smallName);
		fs.writeFileSync(smallPath, smallBuf);
		const smallSha256 = sha256Buffer(smallBuf);

		console.log(`Testing small file transfer (${smallBytes} B, SHA-256 ${smallSha256.slice(0, 12)}...)...`);
		report.checks.smallFileTransfer = await verifyFileTransfer({
			alice,
			bob,
			cdp,
			filePath: smallPath,
			fileName: smallName,
			expectedBytes: smallBytes,
			expectedSha256: smallSha256,
			bobDownloadDir,
			timeoutMs: opts.timeoutMs
		});
		console.log(
			`  [PASS] Small file verified byte-for-byte (${smallBytes} B, volumes=${report.checks.smallFileTransfer.totalVolumes}, sha256=${smallSha256})`
		);

		// 6. Test 3: Multi-volume file (~350 KB random incompressible bytes) -> SHA-256 match
		const multiBytes = 350 * 1024;
		const multiBuf = crypto.randomBytes(multiBytes);
		const multiName = `multivol-${runId}.bin`;
		const multiPath = path.join(uploadDir, multiName);
		fs.writeFileSync(multiPath, multiBuf);
		const multiSha256 = sha256Buffer(multiBuf);

		console.log(`Testing multi-volume file transfer (${multiBytes} B incompressible, SHA-256 ${multiSha256.slice(0, 12)}...)...`);
		report.checks.multiVolumeFileTransfer = await verifyFileTransfer({
			alice,
			bob,
			cdp,
			filePath: multiPath,
			fileName: multiName,
			expectedBytes: multiBytes,
			expectedSha256: multiSha256,
			bobDownloadDir,
			timeoutMs: Math.max(opts.timeoutMs, 45000)
		});
		if (!report.checks.multiVolumeFileTransfer.totalVolumes || report.checks.multiVolumeFileTransfer.totalVolumes < 2) {
			throw new Error(
				`Expected multi-volume transfer (>= 2 volumes) for ${multiBytes} B incompressible file, got ${report.checks.multiVolumeFileTransfer.totalVolumes}`
			);
		}
		console.log(
			`  [PASS] Multi-volume file verified byte-for-byte (${multiBytes} B, volumes=${report.checks.multiVolumeFileTransfer.totalVolumes}, sha256=${multiSha256})`
		);

		if (opts.voice) {
			if (opts.evidenceDir) fs.mkdirSync(opts.evidenceDir, { recursive: true });
			console.log('Checking ten-way voice meeting in isolated Chrome contexts...');
			const pages = [alice, bob];
			for (let i = 3; i <= 10; i++) {
				const userName = 'Voice' + i;
				const page = await createTab(cdp, userName);
				pages.push(page);
				await page.navigate(report.targetUrl);
				await enterRoom(page, { userName, roomName, password, timeoutMs: opts.timeoutMs });
				await waitForPeerJoined(alice, userName, opts.timeoutMs);
			}
			report.checks.voice = await verifyVoice(
				pages, opts.timeoutMs, opts.evidenceDir && path.join(opts.evidenceDir, 'voice.png')
			);
			for (const page of pages.slice(2)) {
				if (page.runtimeExceptions.length || (await page.collectPageCspViolations()).length) {
					throw new Error(page.name + ' threw an exception or violated CSP');
				}
				await cdp.send('Target.disposeBrowserContext', { browserContextId: page.browserContextId });
			}
			console.log('  [PASS] 10 microphones, 90 decoded audio streams, no video and clean hangup');
		}

		if (opts.calls) {
			if (opts.evidenceDir) fs.mkdirSync(opts.evidenceDir, { recursive: true });
			console.log('Checking three-way room calls with synthetic media sources...');
			const carol = await createTab(cdp, 'carol');
			await carol.navigate(report.targetUrl);
			await enterRoom(carol, { userName: 'CarolE2E', roomName, password, timeoutMs: opts.timeoutMs });
			await Promise.all([alice, bob].map((page) => waitForPeerJoined(page, 'CarolE2E', opts.timeoutMs)));
			report.checks.calls = await verifyCalls(
				[alice, bob, carol], opts.timeoutMs, opts.evidenceDir && path.join(opts.evidenceDir, 'call.png')
			);
			if (carol.runtimeExceptions.length || (await carol.collectPageCspViolations()).length) {
				throw new Error('Third participant threw an exception or violated CSP');
			}
			console.log('  [PASS] Host-controlled three-way audio, mute, simultaneous camera and screen, wrong keys and teardown');
		}

		// 7. Test 4: Assert 0 app CSP violations & 0 uncaught runtime exceptions
		const allCsp = [
			...(await alice.collectPageCspViolations()),
			...(await bob.collectPageCspViolations())
		];
		const targetOrigin = new URL(report.targetUrl).origin;
		const { violations: appCspViolations, ignoredEdgeCspViolations } = partitionCspViolations(allCsp, {
			ignoreCfJsd: opts.ignoreCfJsd,
			targetOrigin
		});
		const allExceptions = [...alice.runtimeExceptions, ...bob.runtimeExceptions];
		report.checks.cspViolations = appCspViolations;
		report.checks.ignoredEdgeCspViolations = ignoredEdgeCspViolations;
		report.checks.runtimeExceptions = allExceptions;

		if (opts.ignoreCfJsd) {
			console.log(
				`  [INFO] --ignore-cf-jsd active: ignored ${ignoredEdgeCspViolations.length} Cloudflare Edge root-document inline script CSP violation(s), retained ${appCspViolations.length} app violation(s)`
			);
		}

		if (appCspViolations.length > 0) {
			throw new Error(`Detected ${appCspViolations.length} CSP violation(s): ${JSON.stringify(appCspViolations)}`);
		}
		if (allExceptions.length > 0) {
			throw new Error(`Detected ${allExceptions.length} uncaught runtime exception(s): ${JSON.stringify(allExceptions)}`);
		}
		console.log(
			`  [PASS] 0 app CSP violations and 0 uncaught runtime exceptions${
				ignoredEdgeCspViolations.length > 0
					? ` (${ignoredEdgeCspViolations.length} CF Edge JSD inline violation(s) recorded under checks.ignoredEdgeCspViolations)`
					: ''
			}`
		);

		report.status = 'passed';
	} catch (err) {
		report.status = 'failed';
		report.error = err.message || String(err);
		console.error(`\n[FAIL] ${report.error}`);
	} finally {
		// Capture screenshots before tearing down Chrome (even on failure for forensic evidence)
		if (opts.evidenceDir) {
			fs.mkdirSync(opts.evidenceDir, { recursive: true });
			try {
				if (alice) {
					const alicePng = path.join(opts.evidenceDir, 'alice.png');
					await alice.screenshot(alicePng);
					report.screenshots.alice = alicePng;
				}
			} catch {
				// Best effort
			}
			try {
				if (bob) {
					const bobPng = path.join(opts.evidenceDir, 'bob.png');
					await bob.screenshot(bobPng);
					report.screenshots.bob = bobPng;
				}
			} catch {
				// Best effort
			}
		}

		await cleanupAll();

		report.finishedAt = new Date().toISOString();
		report.durationMs = Date.now() - t0;

		if (opts.evidenceDir) {
			const reportPath = path.join(opts.evidenceDir, 'report.json');
			fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
			console.log(`\nEvidence written to ${opts.evidenceDir}:`);
			console.log(`  - ${reportPath}`);
			if (report.screenshots.alice) console.log(`  - ${report.screenshots.alice}`);
			if (report.screenshots.bob) console.log(`  - ${report.screenshots.bob}`);
		}
	}

	if (report.status !== 'passed') {
		process.exit(1);
	}
	console.log(`\nVeilRoom E2E verification PASSED in ${(report.durationMs / 1000).toFixed(2)}s.`);
}

function isDirectExecution() {
	if (!process.argv[1]) return false;
	try {
		return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
	} catch {
		return path.resolve(process.argv[1]) === __filename;
	}
}

if (isDirectExecution()) {
	await main();
}
