// Messages travel only inside the existing authenticated, per-recipient PQ envelope.
// Never use room chat history, a server-side counter or a persistent vote record.
const nonce = /^[0-9a-f-]{36}$/;
const idOK = (value) => typeof value === 'string' && nonce.test(value);
const line = (value, max) =>
	typeof value === 'string' && value.length > 0 && value.length <= max && value === value.trim();
const vector = (values, size) =>
	Array.isArray(values) &&
	values.length === size &&
	values.every((v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff);
function sameRoster(a, b) {
	return Array.isArray(a) && a.length === b.length && a.every((member, i) => member === b.at(i));
}
function validMark(tool, points) {
	if (!['pen', 'laser', 'arrow', 'ellipse'].includes(tool) || !Array.isArray(points)) return false;
	if (
		tool === 'pen'
			? points.length < 4 || points.length > 64 || points.length % 2
			: points.length !== (tool === 'laser' ? 2 : 4)
	)
		return false;
	return points.every((n) => Number.isInteger(n) && n >= 0 && n <= 65535);
}

export function createCollaboration({
	send,
	selfId,
	hostId,
	participants,
	presenter,
	presenters,
	render,
}) {
	const members = () => [...participants()].sort();
	let dead = false;
	let round = null;
	let retired = null;
	let expires;
	let ownScope = null;
	let screenId = null;
	const sharing = () => presenters?.() ?? [presenter()].filter(Boolean);
	let speaker = null;
	let draw = null;
	let retry;
	let attempts = 0;
	const seen = new Map();
	const rate = new Map();

	function wipeRound() {
		clearTimeout(expires);
		if (!round) return;
		retired = round.id;
		round.masks.fill(0);
		round.submissions.clear();
		round.partners.clear();
		round.ready.clear();
		round = null;
	}
	function cancel() {
		if (!round) return;
		wipeRound();
		render();
	}
	function allowed() {
		const people = members();
		return (
			people.length >= 3 &&
			people.length <= 16 &&
			people.includes(selfId) &&
			people.includes(hostId())
		);
	}
	function acceptPoll(owner, data) {
		if (
			owner !== hostId() ||
			!allowed() ||
			!idOK(data.id) ||
			data.id === retired ||
			!sameRoster(data.roster, members()) ||
			!line(data.title, 140) ||
			!Array.isArray(data.choices) ||
			data.choices.length < 2 ||
			data.choices.length > 6 ||
			!data.choices.every((c) => line(c, 60)) ||
			new Set(data.choices).size !== data.choices.length
		)
			return false;
		const roster = [...data.roster];
		wipeRound();
		round = {
			id: data.id,
			owner,
			roster,
			title: data.title,
			choices: [...data.choices],
			masks: new Uint32Array(data.choices.length + 1),
			partners: new Set(),
			ready: new Set([selfId]),
			submissions: new Map(),
			tally: null,
			started: false,
		};
		expires = setTimeout(cancel, 180000);
		if (owner !== selfId) send({ op: 'ready', id: data.id }, owner);
		return true;
	}
	function openPoll(title, choices) {
		if (dead || selfId !== hostId() || (round && !round.tally)) return false;
		const setup = { op: 'open', id: crypto.randomUUID(), roster: members(), title, choices };
		if (!acceptPoll(selfId, setup)) return false;
		send(setup);
		render();
		return true;
	}
	// Each edge in the full mesh generates exactly one random vector per ballot.
	// The lower ID adds it and the higher ID subtracts it, modulo 2^32. No peer
	// sees the masks exchanged by two other peers. Never publish partial totals.
	function exchange() {
		if (round.started) return;
		round.started = true;
		for (const peer of round.roster) {
			if (selfId >= peer) continue;
			const mask = crypto.getRandomValues(new Uint32Array(round.masks.length));
			round.masks.forEach((n, i) => {
				round.masks.set([n + mask.at(i)], i);
			});
			round.partners.add(peer);
			send({ op: 'mask', id: round.id, values: [...mask] }, peer);
			mask.fill(0);
		}
	}
	function collect(id, values) {
		if (round.submissions.has(id) || !vector(values, round.masks.length)) return;
		round.submissions.set(id, [...values]);
		if (round.submissions.size !== round.roster.length) return;
		const total = new Uint32Array(round.masks.length);
		for (const packet of round.submissions.values()) {
			total.forEach((n, i) => {
				total.set([n + packet.at(i)], i);
			});
		}
		if (total.reduce((a, b) => a + b, 0) !== round.roster.length) return cancel();
		round.tally = [...total];
		round.submissions.clear();
		round.partners.clear();
		round.ready.clear();
		clearTimeout(expires);
	}
	function canVote() {
		return (
			round &&
			!round.tally &&
			round.started &&
			round.partners.size === round.roster.length - 1 &&
			!round.submissions.has(selfId)
		);
	}
	function vote(index) {
		if (
			dead ||
			!canVote() ||
			!sameRoster(round.roster, members()) ||
			!Number.isInteger(index) ||
			index < 0 ||
			index >= round.masks.length
		)
			return;
		const packet = {
			op: 'vote',
			id: round.id,
			values: Array.from(round.masks, (mask, i) => (mask + Number(i === index)) >>> 0),
		};
		round.masks.fill(0);
		collect(selfId, packet.values);
		send(packet);
		render();
	}
	function closePoll() {
		if (!round || dead || hostId() !== selfId) return;
		send({ op: 'close', id: round.id });
		cancel();
	}
	function pollMessage(id, data) {
		if (data.op === 'open') {
			if (round?.id === data.id || !acceptPoll(id, data)) return;
		} else {
			if (
				!round ||
				data.id !== round.id ||
				round.owner !== hostId() ||
				!sameRoster(round.roster, members())
			)
				return;
			if (data.op === 'close' && id === round.owner) return cancel();
			if (round.tally) return;
			switch (data.op) {
				case 'ready':
					if (selfId !== round.owner || round.ready.has(id)) return;
					round.ready.add(id);
					if (round.ready.size === round.roster.length) {
						send({ op: 'exchange', id: round.id });
						exchange();
					}
					break;
				case 'exchange':
					if (id !== round.owner || round.started) return;
					exchange();
					break;
				case 'mask':
					if (id >= selfId || round.partners.has(id) || !vector(data.values, round.masks.length))
						return;
					round.partners.add(id);
					round.masks.forEach((n, i) => {
						round.masks.set([n - data.values.at(i)], i);
					});
					break;
				case 'vote':
					if (round.submissions.has(id)) return;
					collect(id, data.values);
					break;
				default:
					return;
			}
		}
		render();
	}
	function replaceScreen(value) {
		screenId = value;
		draw?.(null);
		if (value) clearTimeout(retry);
	}
	function newScreen() {
		if (dead || !sharing().includes(selfId)) return;
		ownScope = crypto.randomUUID();
		if (speaker === selfId) replaceScreen(ownScope);
		send({ op: 'scope', id: ownScope });
	}
	function askScreen() {
		if (dead || !speaker || speaker === selfId || screenId || attempts >= 4) return;
		attempts++;
		send({ op: 'query' }, speaker);
		retry = setTimeout(askScreen, 1800);
	}
	function selectScreen(id) {
		if (dead || speaker === id) return;
		clearTimeout(retry);
		speaker = id;
		replaceScreen(speaker === selfId ? ownScope : null);
		attempts = 0;
		askScreen();
	}
	function sync() {
		if (dead) return;
		if (round && (!sameRoster(round.roster, members()) || round.owner !== hostId())) cancel();
		const ids = sharing();
		if (!ids.includes(selfId)) ownScope = null;
		if (!ids.includes(speaker)) selectScreen(ids[0] || null);
		for (const group of [seen, rate])
			for (const key of group.keys()) if (!participants().includes(key)) group.delete(key);
	}
	function mark(tool, points, ink) {
		if (dead || !screenId || !speaker || !sharing().includes(speaker) || !validMark(tool, points))
			return;
		const data = { op: 'mark', id: screenId, source: speaker, tool, points, ink };
		draw?.(data, selfId);
		send(data);
	}
	function receive(id, data) {
		if (
			dead ||
			id === selfId ||
			!participants().includes(id) ||
			!data ||
			typeof data.op !== 'string'
		)
			return;
		if (data.op === 'query') {
			if (!sharing().includes(selfId) || !ownScope || (seen.get(id) || 0) > Date.now() - 1000)
				return;
			seen.set(id, Date.now());
			send({ op: 'scope', id: ownScope }, id);
		} else if (data.op === 'scope') {
			if (id !== speaker || !sharing().includes(id) || !idOK(data.id) || screenId === data.id)
				return;
			replaceScreen(data.id);
		} else if (data.op === 'mark') {
			if (
				!screenId ||
				screenId !== data.id ||
				data.source !== speaker ||
				!speaker ||
				!sharing().includes(speaker) ||
				!Number.isInteger(data.ink) ||
				data.ink < 0 ||
				data.ink > 3 ||
				!validMark(data.tool, data.points)
			)
				return;
			const now = Date.now();
			if (!rate.has(id) || rate.get(id).until < now) rate.set(id, { count: 0, until: now + 1000 });
			if (++rate.get(id).count <= 32) draw?.(data, id);
		} else pollMessage(id, data);
	}
	sync();
	return {
		sync,
		selectScreen,
		receive,
		openPoll,
		closePoll,
		vote,
		newScreen,
		clearScreen: newScreen,
		mark,
		onDrawing(handler) {
			draw = handler;
		},
		get selected() {
			return speaker;
		},
		get screenId() {
			return screenId;
		},
		get poll() {
			if (!round) return null;
			return {
				id: round.id,
				title: round.title,
				choices: [...round.choices],
				canVote: !!canVote(),
				voted: round.submissions.has(selfId),
				tally: round.tally,
				count: round.tally ? round.roster.length : round.submissions.size,
				total: round.roster.length,
			};
		},
		destroy() {
			dead = true;
			ownScope = null;
			speaker = null;
			wipeRound();
			clearTimeout(retry);
			replaceScreen(null);
			draw = null;
			rate.clear();
			seen.clear();
		},
	};
}
