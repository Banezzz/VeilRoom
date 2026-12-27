import { button, localize, setText, tr } from './meeting-view-ui.js';
import { confirmDialog } from './util.dialog.js';

// Keep the existing member rows, private-message actions and safety-number controls.
export function createMembers(actions, close, openChat) {
	const right = document.getElementById('rightbar');
	const list = document.getElementById('member-list');
	const tools = document.createElement('div');
	tools.id = 'call-host';
	tools.className = 'call-ui';
	tools.hidden = true;
	tools.innerHTML = `
		<div class="call-actions">
			<strong id="call-roster-title"></strong>
			${button('roster-invite', null, 'invitePeople', true)}
			${button('people-close', 'close', 'close')}
		</div>
		<div class="call-actions" id="call-host-actions">
			${button('lock', null, 'lock', true)}
			${button('end', null, 'end', true)}
		</div>`;
	right.prepend(tools);
	const get = (id) => tools.querySelector('#call-' + id);
	let state;
	let lastRoleKey;
	async function confirm(op, key, user) {
		const confirmed = await confirmDialog({
			title: tr(key),
			message: tr(key) + (user ? ' · ' + user.name : '') + '?',
			confirmLabel: tr(key),
			danger: op === 'end' || op === 'kick',
		});
		if (confirmed && state?.isOwner) {
			actions.control(op, user ? { target: user.id } : {});
		}
	}
	get('lock').onclick = () => actions.control('lock', { locked: !state.meeting.locked });
	get('end').onclick = () => confirm('end', 'end');
	get('roster-invite').onclick = () => actions.invite?.();
	get('people-close').onclick = close;

	function decorate() {
		const mt = state?.meeting;
		for (const row of list.querySelectorAll('.member[data-client-id]')) {
			const prev = row.querySelector('.call-member-actions');
			prev?.remove();
			row.classList.remove('call-member');
			if (!mt || tools.hidden) continue;
			const id = row.dataset.clientId;
			const user = state.users.find((item) => item.id === id);
			if (!user) continue;
			const actionsEl = document.createElement('div');
			actionsEl.className = 'call-member-actions call-ui';
			actionsEl.onclick = (event) => event.stopPropagation();
			const action = (op, key, confirmFirst = false) => {
				const button = document.createElement('button');
				button.type = 'button';
				button.textContent = tr(key);
				button.dataset.op = op;
				button.setAttribute('aria-label', tr(key) + ' · ' + user.name);
				button.onclick = () => {
					if (!state?.isOwner) return;
					if (confirmFirst) confirm(op, key, user);
					else actions.control(op, { target: id });
				};
				actionsEl.append(button);
			};
			const here = mt.participants.includes(id);
			const person = state.participants.find((p) => p.id === id);
			const badges = [];
			if (mt.owner === id) badges.push(tr('host'));
			if (here) badges.push(tr('inMeeting'));
			if (person?.muted) badges.push(tr('muted'));
			if (person?.hand) badges.push('✋');
			if (badges.length) {
				const text = document.createElement('span');
				text.textContent = badges.join(' · ');
				actionsEl.append(text);
			}
			if (state.isOwner && id !== state.selfId) {
				if (mt.waiting.includes(id)) {
					action('admit', 'approve');
					action('deny', 'deny');
				} else {
					if (mt.admitted.includes(id)) action('transfer', 'transfer', true);
					if (here && !person?.listenOnly && !person?.muted) action('mute', 'askMute');
					if (here) action('kick', 'remove', true);
				}
			}
			if (!actionsEl.childElementCount) continue;
			row.classList.add('call-member');
			row.append(actionsEl);
		}
	}

	const observer = new MutationObserver(decorate);
	observer.observe(list, { childList: true });
	list.addEventListener('click', (event) => {
		if (
			event.target.closest('.member:not(.me)') &&
			!event.target.closest('button,.call-member-actions')
		)
			openChat();
	});
	function render(next, side, force = false) {
		state = next;
		const mt = state.meeting;
		tools.hidden = !mt || (!mt.meetingId && !mt.waiting.length && side !== 'people');
		localize(tools);
		setText(get('roster-title'), tr('people') + ' · ' + (state.users?.length || 0));
		get('people-close').hidden = side !== 'people';
		get('host-actions').hidden = !mt || !state.isOwner;
		get('end').hidden = !mt?.meetingId;
		setText(get('lock'), tr(mt?.locked ? 'unlock' : 'lock'));
		get('lock').setAttribute('aria-pressed', String(!!mt?.locked));
		get('lock').title = get('lock').textContent;
		get('lock').setAttribute('aria-label', get('lock').title);
		const roleKey = JSON.stringify([
			tools.hidden,
			state.roomId,
			mt?.revision,
			state.isOwner,
			state.users?.map((u) => u.id),
			state.participants?.map((p) => [p.id, p.hand, p.muted, p.listenOnly]),
		]);
		if (roleKey !== lastRoleKey || force) {
			lastRoleKey = roleKey;
			decorate();
		}
	}
	return { render };
}
