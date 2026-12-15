// Authenticated control requests. No media key, chat identity or room name goes here.
import { createHmac, randomBytes } from 'node:crypto';

export function mac(secret, body) {
	return createHmac('sha256', secret)
		.update('veilroom/media-control/v1\n' + body)
		.digest('hex');
}
export function signedRequest(node, payload) {
	const body = JSON.stringify({ ts: Date.now(), nonce: randomBytes(16).toString('hex'), payload });
	return { url: node.control + '/v1/control', signature: mac(node.key, body), body };
}
export async function control(node, payload, timeout = 8000) {
	const { url, body, signature } = signedRequest(node, payload);
	const response = await fetch(url, {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'cache-control': 'no-store',
			'x-veil-mac': signature,
		},
		body,
		redirect: 'manual',
		signal: AbortSignal.timeout(timeout),
	});
	if (!response.ok) throw new Error('Media service unavailable');
	if (payload.op === 'health') {
		const raw = await response.text();
		const parsed = JSON.parse(raw);
		const nonce = JSON.parse(body).nonce;
		parsed.signatureValid =
			response.headers.get('x-veil-response') === mac(node.key, 'reply:' + nonce + ':' + raw);
		return parsed;
	}
	return response.json();
}

// Only an explicitly configured public ingress can appear in a server SDP.
// Reject unknown address-bearing extensions instead of forwarding raw origin SDP.
export function edgeSDP(description, address, first, last) {
	const lines = description.sdp.split(/\r?\n/);
	let candidates = 0;
	const output = [];
	for (const line of lines) {
		if (!line) continue;
		if (line.startsWith('a=candidate:')) {
			const parts = line.split(' ');
			const port = Number(parts[5]);
			if (
				parts[2]?.toLowerCase() !== 'udp' ||
				parts[6] !== 'typ' ||
				parts[7] !== 'host' ||
				!Number.isInteger(port) ||
				port < first ||
				port > last
			)
				continue;
			candidates++;
			output.push('a=candidate:1 1 udp 2130706431 ' + address + ' ' + port + ' typ host');
		} else if (line.startsWith('o=')) {
			output.push('o=- ' + line.split(' ').slice(1, 3).join(' ') + ' IN IP4 0.0.0.0');
		} else if (line.startsWith('c=')) output.push('c=IN IP4 0.0.0.0');
		else if (line.startsWith('a=rtcp:')) output.push('a=rtcp:9 IN IP4 0.0.0.0');
		else if (!line.startsWith('a=remote-candidates:')) {
			if (/(?:\d{1,3}\.){3}\d{1,3}|\bIP6\b|\.local\b/i.test(line))
				throw new Error('Unexpected media address');
			output.push(line);
		}
	}
	if (!candidates) throw new Error('No ingress candidates');
	return { type: description.type, sdp: output.join('\r\n') + '\r\n' };
}

// Rebuild only the application section. No user-provided candidate, hostname or media.
export function probeOffer(v) {
	if (
		!Array.isArray(v) ||
		v.length !== 3 ||
		!v.every((s) => typeof s === 'string') ||
		!/^[a-zA-Z0-9+/]{4,128}$/.test(v[0]) ||
		!/^[a-zA-Z0-9+/]{22,128}$/.test(v[1]) ||
		!/^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(v[2])
	)
		throw Error('Invalid probe');
	return {
		type: 'offer',
		sdp: [
			'v=0',
			'o=- 1 1 IN IP4 0.0.0.0',
			's=-',
			't=0 0',
			'a=group:BUNDLE 0',
			'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
			'c=IN IP4 0.0.0.0',
			'a=ice-ufrag:' + v[0],
			'a=ice-pwd:' + v[1],
			'a=fingerprint:sha-256 ' + v[2],
			'a=setup:actpass',
			'a=mid:0',
			'a=sctp-port:5000',
			'a=max-message-size:1024',
			'',
		].join('\r\n'),
	};
}
