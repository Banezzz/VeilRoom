import { MAX_MEDIA_NODES } from '../../shared/media-pool.js';

// Probe the same UDP endpoints as conferences without opening capture devices.
// The only channel is negotiated and unordered. Don't send local candidates.
export function summarize(times) {
	const valid = times.filter(Number.isFinite);
	if (!valid.length) return null;
	const ordered = valid.slice().sort((a, b) => a - b);
	const median = ordered[Math.floor(ordered.length / 2)];
	const variation = valid.slice(1).reduce((sum, v, i) => sum + Math.abs(v - valid.at(i)), 0);
	return [
		Math.round(Math.min(2000, median)),
		Math.round(Math.min(2000, variation / Math.max(1, valid.length - 1))),
		8 - valid.length,
	];
}
function sample({ pc, channel }, answer, signal) {
	if (!answer) return null;
	return new Promise((resolve) => {
		const sent = [],
			times = new Array(8).fill(null);
		let done = false,
			interval,
			finishTimer;
		const finish = () => {
			if (done) return;
			done = true;
			clearInterval(interval);
			clearTimeout(finishTimer);
			signal.removeEventListener('abort', finish);
			resolve(summarize(times));
		};
		signal.addEventListener('abort', finish, { once: true });
		channel.onopen = () => {
			if (done) return;
			interval = setInterval(() => {
				if (channel.readyState !== 'open' || signal.aborted) return finish();
				const i = sent.length;
				sent.push(performance.now());
				try {
					channel.send('p' + i);
				} catch {
					return finish();
				}
				if (sent.length === 8) {
					clearInterval(interval);
					finishTimer = setTimeout(finish, 620);
				}
			}, 38);
		};
		channel.onmessage = (e) => {
			if (typeof e.data !== 'string' || !/^p[0-7]$/.test(e.data)) return;
			const i = Number(e.data[1]);
			if (sent.at(i) === undefined || times.at(i) !== null) return;
			times.splice(i, 1, performance.now() - sent.at(i));
			if (times.every(Number.isFinite)) finish();
		};
		channel.onerror = channel.onclose = finish;
		if (signal.aborted) return finish();
		pc.setRemoteDescription(answer).catch(finish);
	});
}
export async function measurePaths(count, token, parent, mayRetry) {
	const start = performance.now();
	const partial = await batch(count, token, parent, false);
	if (!partial || !mayRetry || parent.aborted) return partial;
	// Spread retries beyond the first wave of 6.5s gateway connections.
	// Count time spent probing, while respecting the 3s server cooldown.
	const delay = Math.max(3200, 6600 - (performance.now() - start));
	function schedule(ms, last) {
		if (parent.aborted) return;
		const cancel = () => clearTimeout(timer);
		const timer = setTimeout(
			async () => {
				parent.removeEventListener('abort', cancel);
				if (parent.aborted || !mayRetry()) return;
				const again = await batch(count, token, parent, true);
				if (!last && again === true && !parent.aborted && mayRetry()) schedule(3300, true);
			},
			ms + Math.floor(Math.random() * 400)
		);
		parent.addEventListener('abort', cancel, { once: true });
	}
	schedule(delay, false);
	return partial;
}

async function batch(count, token, parent, retry) {
	if (!Number.isInteger(count) || count < 2 || count > MAX_MEDIA_NODES || parent.aborted) return;
	const links = [];
	try {
		const signal = AbortSignal.any([parent, AbortSignal.timeout(4200)]);
		const post = async (suffix, values, abort) => {
			const response = await fetch('/api/calls/probe' + suffix, {
				method: 'POST',
				headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
				body: JSON.stringify({ values }),
				mode: 'same-origin',
				cache: 'no-store',
				referrerPolicy: 'strict-origin',
				redirect: 'error',
				signal: abort,
			});
			if (!response.ok) throw Error();
			return response.json();
		};
		const offers = await Promise.all(
			Array.from({ length: count }, async () => {
				const pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
				const link = { pc };
				links.push(link);
				link.channel = pc.createDataChannel('route', {
					negotiated: true,
					id: 2,
					ordered: false,
					maxRetransmits: 0,
				});
				const offer = await pc.createOffer();
				await pc.setLocalDescription(offer);
				const field = (k) =>
					offer.sdp
						.split(/\r?\n/)
						.find((l) => l.startsWith(k))
						?.slice(k.length);
				return [field('a=ice-ufrag:'), field('a=ice-pwd:'), field('a=fingerprint:sha-256 ')];
			})
		);
		const { answers } = await post('', offers, signal);
		if (answers.length !== count) return;
		// Preserve the join deadline. A background retry can give ICE,
		// DTLS and SCTP their own window after the gateway control round trip.
		const sampling = retry ? AbortSignal.any([parent, AbortSignal.timeout(4200)]) : signal;
		const values = await Promise.all(links.map((link, i) => sample(link, answers.at(i), sampling)));
		// Report even an empty batch so the server can consume its slots and
		// authorize a retry. Missing answers are never inferred to be reachable.
		if (!parent.aborted) {
			const report = await post(
				'/report',
				values,
				AbortSignal.any([parent, AbortSignal.timeout(1100)])
			);
			return retry ? report.recheck === true : values.includes(null);
		}
	} catch {
		// Probes are advisory. A blocked data channel cannot force a direct call or cloud use.
	} finally {
		for (const { pc } of links) pc.close();
	}
}
