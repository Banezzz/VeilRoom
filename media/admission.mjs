// A health read and a reservation are not atomic. Two overlapping reads may
// both report the same free slot or count an in-flight allocation twice.
// Collect arrivals during a read and spend the observed budget exactly once.
// The next batch starts only after all previous allocations have settled.
export function admissions(read, authorize, create) {
	const pending = new Set();
	let running = false;
	async function drain() {
		running = true;
		try {
			while (pending.size) {
				let report;
				try {
					report = await read();
				} catch {}
				const batch = [...pending];
				pending.clear();
				let issued = 0;
				await Promise.all(
					batch.map(async ({ msg, resolve, reject }) => {
						try {
							if (!report || !authorize(msg, report, issued)) throw Error('Unavailable');
							issued++;
							resolve(await create(msg));
						} catch {
							reject(Error('Media allocation unavailable'));
						}
					})
				);
			}
		} finally {
			running = false;
		}
	}
	return {
		start(msg) {
			if (pending.size >= 128) throw Error('Too many pending allocations');
			return new Promise((resolve, reject) => {
				pending.add({ msg, resolve, reject });
				if (!running) void drain();
			});
		},
		cancel({ scope, owner }) {
			for (const item of pending)
				if (item.msg.scope === scope && item.msg.owner === owner) {
					pending.delete(item);
					item.reject(Error('Seat released'));
				}
		},
	};
}
