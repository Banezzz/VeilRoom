// Refresh short leases within the same authenticated seat. A lost HTTP response
// can be recovered only via the encrypted room socket, never via an old token.
export function manageLease({ signal, current, recover, install, expire, notify }) {
	let timer,
		deadline,
		revision = 0;
	function schedule(token, remaining) {
		clearTimeout(timer);
		clearTimeout(deadline);
		const id = ++revision;
		const ms = Math.max(0, remaining);
		const valid = () => !signal.aborted && revision === id && current(token);
		deadline = setTimeout(() => {
			if (valid()) expire();
		}, ms);
		async function attempt() {
			if (!valid()) return;
			try {
				const res = await fetch('/api/calls/renew', {
					method: 'POST',
					headers: { Authorization: 'Bearer ' + token },
					cache: 'no-store',
					redirect: 'error',
					mode: 'same-origin',
					signal: AbortSignal.any([signal, AbortSignal.timeout(9000)]),
				});
				const next = res.ok ? await res.json() : await recover();
				if (!valid()) return;
				if (
					!next?.token ||
					next.token === token ||
					!Number.isFinite(next.remaining) ||
					next.remaining <= 0
				)
					throw Error();
				await install(next.token, valid);
				if (current(next.token) && id === revision && !signal.aborted)
					schedule(next.token, next.remaining);
			} catch {
				if (valid()) {
					notify();
					timer = setTimeout(attempt, 12000);
				}
			}
		}
		timer = setTimeout(attempt, Math.max(0, ms - 9 * 60000 - Math.random() * 25000));
	}
	signal.addEventListener(
		'abort',
		() => {
			revision++;
			clearTimeout(timer);
			clearTimeout(deadline);
		},
		{ once: true }
	);
	return schedule;
}
