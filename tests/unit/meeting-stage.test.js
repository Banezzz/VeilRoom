import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCallView } from '../../client/js/call-view.js';

beforeEach(() => {
	vi.useFakeTimers();
	// happy-dom validates srcObject against its built-in stream and omits getTracks().
	vi.stubGlobal(
		'MediaStream',
		class extends MediaStream {
			getTracks() {
				return [...this.getAudioTracks(), ...this.getVideoTracks()];
			}
		}
	);
	vi.stubGlobal('Option', function (label, value) {
		return Object.assign(document.createElement('option'), { textContent: label, value });
	});
	document.body.innerHTML = `<main id="chat-container">
   <header id="main-header"></header>
   <div id="chat-area"></div>
   <aside id="rightbar"><div id="member-list"></div></aside>
 </main>`;
});
afterEach(() => {
	document.body.replaceChildren();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function meeting() {
	const camera = () => new MediaStream([{ kind: 'video', readyState: 'live' }]);
	const peers = [
		{ id: 'local', local: true, name: 'Local' },
		{ id: 'a', local: false, name: 'A', stream: camera() },
		{ id: 'b', local: false, name: 'B', stream: camera() },
	];
	const state = {
		phase: 'active',
		roomId: 'test',
		mode: 'sfu',
		connected: true,
		meeting: {
			owner: 'local',
			participants: peers.map((p) => p.id),
			policy: {},
			admitted: [],
			waiting: [],
			presenters: [],
		},
		selfId: 'local',
		isOwner: true,
		users: peers,
		startedAt: Date.now(),
		focus: false,
	};
	const view = createCallView({
		visible() {},
		focus() {
			state.focus = !state.focus;
			render();
		},
	});
	function render() {
		// In SFU speaker mode the controller provides a single remote camera.
		view.render({
			...state,
			participants: peers.map((p) => ({ ...p, video: !p.local && (!state.focus || p.id === 'a') })),
		});
	}
	render();
	return {
		share(value) {
			peers[1].screen = value;
			render();
		},
	};
}

const click = (id) => document.getElementById('call-' + id).click();
const pictures = () =>
	document.querySelectorAll('.call-tile[data-local=false] video:not([hidden])');

it('restores all gallery cameras after manually returning to a presentation', () => {
	const session = meeting();
	click('speaker');
	expect(pictures()).toHaveLength(1);
	click('focus');
	expect(pictures()).toHaveLength(2);
	session.share(true);
	click('speaker');
	click('present');
	session.share(false);
	expect(document.getElementById('call-stage').dataset.layout).toBe('grid');
	expect(pictures()).toHaveLength(2);
});
