// Managed calls only. Send a bounded delta for the whole receiver, without
// track IDs, names, RTP contents or an additional network connection.
export function mediaTotals(report) {
	const previous = new Map();
	let totals = { audio: 0, camera: 0, screen: 0 };
	function flush() {
		if (totals.audio + totals.camera + totals.screen > 0) report(totals);
		totals = { audio: 0, camera: 0, screen: 0 };
	}
	const interval = setInterval(flush, 60000);
	return {
		observe(id, bytes) {
			if (!bytes) return;
			const last = previous.get(id);
			for (const key of ['audio', 'camera', 'screen']) {
				const now = bytes[key];
				if (!Number.isSafeInteger(now) || now < 0) continue;
				const before = last?.[key] || 0;
				totals[key] += now >= before ? now - before : now;
			}
			previous.set(id, { ...bytes });
		},
		forget: (id) => previous.delete(id),
		close() {
			clearInterval(interval);
			flush();
			previous.clear();
		},
	};
}
