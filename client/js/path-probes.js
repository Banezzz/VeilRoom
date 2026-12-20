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
export async function measurePaths(count, token, parent) {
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
		const values = await Promise.all(links.map((link, i) => sample(link, answers.at(i), signal)));
		if (answers.some(Boolean) && !parent.aborted) {
			await post('/report', values, AbortSignal.any([parent, AbortSignal.timeout(1100)]));
			return values.includes(null);
		}
	} catch {
		// Probes are advisory. A blocked data channel cannot force a direct call or cloud use.
	} finally {
		for (const { pc } of links) pc.close();
	}
}
