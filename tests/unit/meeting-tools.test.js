import { describe, it, expect, vi, afterEach } from 'vitest';
import { createCollaboration } from '../../client/js/meeting-tools-session.js';

// Deliver each packet only to its authenticated recipient(s), as room-call does.
function room(count = 3) {
	const roster = Array.from({ length: count }, (_, i) => 'peer-' + i);
	const network = { host: roster.at(-1), roster, screens: [] };
	const packets = [],
		queue = [];
	const peers = new Map();
	for (const selfId of roster) {
		const participant = createCollaboration({
			selfId,
			participants: () => network.roster,
			hostId: () => network.host,
			presenters: () => network.screens,
			render: vi.fn(),
			send(data, target) {
				const packet = { from: selfId, target, data: JSON.parse(JSON.stringify(data)) };
				packets.push(packet);
				queue.push(packet);
			},
		});
		peers.set(selfId, participant);
	}
	function deliver() {
		while (queue.length) {
			const { from, target, data } = queue.shift();
			for (const [id, p] of peers) {
				if (id !== from && (!target || id === target)) p.receive(from, data);
			}
		}
	}
	return {
		...network,
		network,
		peers,
		host: peers.get(network.host),
		deliver,
		packets,
		sync() {
			for (const p of peers.values()) p.sync();
		},
		close() {
			for (const p of peers.values()) p.destroy();
		},
	};
}

afterEach(() => vi.useRealTimers());

describe('anonymous aggregation', () => {
	it.each([3, 10, 16])(
		'publishes only a complete count with %i participants, including abstentions',
		(n) => {
			const { peers, host, packets, deliver, close } = room(n);
			try {
				expect(host.openPoll('Tea?', ['Yes', 'No'])).toBe(true);
				deliver();
				const masks = packets.filter((m) => m.data.op === 'mask');
				expect(masks).toHaveLength((n * (n - 1)) / 2);
				expect(masks.every((p) => !!p.target && p.target !== p.from)).toBe(true);
				const wanted = [0, 0, 0];
				let i = 0;
				for (const p of peers.values()) {
					expect(p.poll.canVote).toBe(true);
					expect(p.poll.tally).toBeNull();
					p.vote(i % 3);
					p.vote(1);
					wanted.splice(i % 3, 1, wanted.at(i % 3) + 1);
					i++;
					deliver();
				}
				expect(packets.filter((p) => p.data.op === 'vote')).toHaveLength(n);
				for (const p of peers.values()) {
					expect(p.poll.tally).toEqual(wanted);
					expect(p.poll.canVote).toBe(false);
				}
				host.closePoll();
				deliver();
				for (const p of peers.values()) expect(p.poll).toBeNull();
			} finally {
				close();
			}
		}
	);
	it('refuses unapproved initiators and cancels when a participant or host changes', () => {
		const { peers, network, host, deliver, sync, close } = room();
		try {
			const guest = peers.get('peer-0');
			expect(guest.openPoll('test', ['A', 'B'])).toBe(false);
			expect(host.openPoll('test', ['A', 'A'])).toBe(false);
			host.openPoll('test', ['A', 'B']);
			deliver();
			guest.vote(1);
			deliver();
			host.receive('peer-0', { op: 'close', id: host.poll.id });
			expect(host.poll.count).toBe(1);
			network.host = 'peer-1';
			sync();
			for (const p of peers.values()) expect(p.poll).toBeNull();
			network.host = 'peer-2';
			host.openPoll('new', ['a', 'b']);
			deliver();
			network.roster.shift();
			sync();
			for (const p of peers.values()) expect(p.poll).toBeNull();
			expect(host.openPoll('test', ['A', 'B'])).toBe(false);
		} finally {
			close();
		}
	});
	it('never releases partial tallies and discards delayed messages on timeout or teardown', () => {
		vi.useFakeTimers();
		const { host, packets, peers, deliver, close } = room();
		host.openPoll('new', ['a', 'b']);
		deliver();
		host.vote(0);
		deliver();
		const guest = peers.get('peer-1');
		expect(guest.poll.tally).toBeNull();
		vi.advanceTimersByTime(180001);
		expect(guest.poll).toBeNull();
		guest.receive('peer-2', packets[0].data);
		expect(guest.poll).toBeNull();
		close();
		expect(host.openPoll('test', ['A', 'B'])).toBe(false);
	});
});

describe('presentation overlays', () => {
	it('separates both presenters, rotates on clear, and ignores stale or malformed marks', () => {
		const { peers, network, deliver, sync, close, packets } = room();
		try {
			const [a, b, c] = peers.values();
			const onDraw = vi.fn();
			c.onDrawing(onDraw);
			network.screens = ['peer-0', 'peer-1'];
			sync();
			a.newScreen();
			b.newScreen();
			deliver();
			expect(c.screenId).toBe(a.screenId);
			a.mark('pen', [1, 2, 100, 150], 1);
			deliver();
			const old = packets.at(-1).data;
			expect(onDraw).toHaveBeenLastCalledWith(old, 'peer-0');
			b.selectScreen('peer-1');
			c.selectScreen('peer-1');
			deliver();
			expect(c.screenId).toBe(b.screenId);
			onDraw.mockClear();
			c.receive('peer-0', old);
			c.receive('peer-1', { ...old, id: b.screenId });
			c.receive('peer-1', { ...old, id: b.screenId, source: 'peer-1', points: [1, 2, 3, 65536] });
			c.receive('outside', { ...old, id: b.screenId, source: 'peer-1' });
			expect(onDraw).not.toHaveBeenCalled();
			b.mark('laser', [0, 0], 2);
			deliver();
			expect(onDraw).toHaveBeenCalledOnce();
			const previous = c.screenId;
			b.clearScreen();
			deliver();
			expect(c.screenId).not.toBe(previous);
			network.screens = [];
			sync();
			expect(c.screenId).toBeNull();
			expect(onDraw).toHaveBeenLastCalledWith(null);
		} finally {
			close();
		}
	});
});
