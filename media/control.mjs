import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mac } from '../shared/media-gateway.js';

export function key(name) {
	const file = process.env[name + '_FILE'];
	const value = file ? readFileSync(file, 'utf8').trim() : process.env[name];
	if (!/^[a-f0-9]{64}$/.test(value)) throw Error('Missing 32 byte deployment key: ' + name);
	return value;
}

export function serve({ key, processRequest, host = '127.0.0.1', port }) {
	const seen = new Map();
	const server = createServer({ requestTimeout: 12000, headersTimeout: 5000 }, async (req, res) => {
		res.setHeader('Cache-Control', 'no-store');
		res.setHeader('Content-Type', 'application/json');
		function fail(status) {
			if (res.headersSent || res.destroyed) return res.destroy();
			res.writeHead(status);
			res.end('{}');
		}
		try {
			if (req.method !== 'POST' || req.url !== '/v1/control') return fail(404);
			const hash = req.headers['x-veil-mac'];
			if (!/^[a-f0-9]{64}$/.test(hash)) return fail(403);
			const chunks = [];
			let size = 0;
			for await (const chunk of req) {
				if ((size += chunk.length) > 300000) return fail(413);
				chunks.push(chunk);
			}
			const data = Buffer.concat(chunks).toString('utf8');
			if (!timingSafeEqual(Buffer.from(mac(key, data), 'hex'), Buffer.from(hash, 'hex')))
				return fail(403);
			const { nonce, ts, payload } = JSON.parse(data),
				now = Date.now();
			for (const [k, v] of seen) {
				if (v > now) break;
				seen.delete(k);
			}
			if (
				!Number.isSafeInteger(ts) ||
				Math.abs(ts - now) > 30000 ||
				!/^[a-f0-9]{32}$/.test(nonce) ||
				seen.has(nonce) ||
				seen.size >= 10000
			)
				return fail(403);
			seen.set(nonce, now + 61000);
			const result = await processRequest(payload);
			if (typeof result === 'function') await result(res);
			else {
				const raw = JSON.stringify(result);
				if (payload.op === 'health')
					res.setHeader('x-veil-response', mac(key, 'reply:' + nonce + ':' + raw));
				res.end(raw);
			}
		} catch {
			fail(503);
		}
	});
	server.maxConnections = 128;
	server.listen(port, host);
	return server;
}
