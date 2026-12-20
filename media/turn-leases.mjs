import { createHmac, randomBytes } from 'node:crypto';

const SHORT_MS = 120000;
// Control requests have at most 30 seconds of skew in either direction.
const LATE_MS = 61000;
const valid = (id) => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const seat = ({ scope, owner }) => {
	if (!valid(scope) || !valid(owner)) throw Error('Missing TURN seat');
	return scope + ':' + owner;
};

// coturn checks the REST username on new allocations. Existing authenticated
// transports can refresh past that timestamp. Keep active seats reserved and
// never release capacity for a credential still usable on a new connection.
export function turnLeases(secret) {
	const slots = new Set();
	const revoked = new Map();
	function sweep(now = Date.now()) {
		// Retry credentials each occupy a slot while they can still allocate.
		// Afterward retain one live-seat reservation per room and epoch.
		const active = new Map();
		for (const item of slots) {
			if (item.until <= now) slots.delete(item);
			else if (item.key && item.acceptUntil <= now) {
				const previous = active.get(item.key);
				if (!previous) active.set(item.key, item);
				else {
					previous.until = Math.max(previous.until, item.until);
					slots.delete(item);
				}
			}
		}
		for (const [key, until] of revoked) if (until <= now) revoked.delete(key);
	}

	function reusable(key, now) {
		for (const item of slots)
			if (item.key === key && item.acceptUntil <= now && item.until > now) return item;
	}

	function issue(msg) {
		const now = Date.now();
		const short = msg.body?.shortTurn === true;
		const key = short ? seat(msg) : null;
		if (short && revoked.get(key) > now) throw Error('Seat released');
		const end = short ? Math.min(msg.expires, now + SHORT_MS) : msg.expires;
		const ttl = Math.min(3300, Math.floor((end - now) / 1000));
		if (ttl < 1) throw Error('Expired grant');
		const timestamp = Math.floor(end / 1000);
		const username = timestamp + ':' + randomBytes(16).toString('hex');
		const credential = createHmac('sha1', secret).update(username).digest('base64');
		// coturn compares whole seconds inclusively. A replacement can use
		// this same reservation only after the old admission window closes.
		const acceptUntil = (timestamp + 1) * 1000;
		const slot = (short && reusable(key, now)) || {};
		slot.key = key;
		slot.acceptUntil = acceptUntil;
		slot.until = Math.max(slot.until || 0, msg.expires, acceptUntil);
		slots.add(slot);
		return { ttl, username, credential, ...(short ? { shortTurn: true } : {}) };
	}

	function renew(msg, until) {
		const key = seat(msg);
		for (const item of slots)
			if (item.key === key && item.until >= msg.expires) item.until = Math.max(item.until, until);
	}

	function release(msg) {
		const key = seat(msg);
		const now = Date.now();
		revoked.set(key, now + LATE_MS);
		for (const item of slots) {
			if (item.key !== key) continue;
			// A concurrent renewal may still be waiting on the origin.
			item.key = null;
			item.until = item.acceptUntil;
			if (item.until <= now) slots.delete(item);
		}
	}

	return {
		issue,
		release,
		renew,
		sweep,
		canReuse: (msg) => msg.body?.shortTurn === true && !!reusable(seat(msg), Date.now()),
		get size() {
			return slots.size;
		},
	};
}
