import { getCurrentLanguage } from './util.i18n.js';
import { bindBackdropClose } from './util.dialog.js';
import { icon, label, setText } from './meeting-view-ui.js';
import { meetingPip } from './meeting-tools-pip.js';
import '../css/meeting-tools.css';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const element = (tag, text) => {
	const el = document.createElement(tag);
	if (text !== undefined) el.textContent = text;
	return el;
};
function button(text, action) {
	const b = element('button', text);
	b.type = 'button';
	b.onclick = action;
	return b;
}

export function createMeetingTools(get, actions, notify) {
	const tools = button('', open);
	tools.id = 'call-tools';
	tools.setAttribute('aria-haspopup', 'dialog');
	tools.innerHTML = icon('more') + '<span hidden></span>';
	get('devices').before(tools);
	const modal = element('dialog');
	modal.id = 'call-tools-dialog';
	modal.setAttribute('aria-labelledby', 'call-tools-title');
	modal.innerHTML = `<div class="call-dialog-title"><strong id="call-tools-title"></strong>
 <button type="button" id="call-tools-close">${icon('close')}</button></div>
 <div class="call-tools-top"><button type="button" id="call-pip"></button><small id="call-pip-help"></small></div>
 <h3 id="call-poll-label"></h3><div id="call-poll"></div><p id="call-poll-info"></p>`;
	get('panel').append(modal);
	const pip = meetingPip(get, actions, notify);
	const wrap = get('poll');
	const systemPip = get('pip');
	systemPip.onclick = () => {
		modal.close();
		pip.open();
	};
	get('tools-close').onclick = () => modal.close();
	bindBackdropClose(modal);
	modal.addEventListener('close', clear);
	let state,
		signature,
		lastPoll,
		resultSeen,
		unread = false;
	const owner = () => state?.selfId === state?.meeting?.owner;
	const count = () => state?.meeting?.participants?.length || 0;
	const voting = () => state?.collab?.poll;
	function clear() {
		wrap.replaceChildren();
		signature = '';
	}
	function compose() {
		if (count() < 3) {
			wrap.append(
				element(
					'p',
					t(
						'至少三位参会者才能进行匿名投票。',
						'At least three people are required for an anonymous poll.'
					)
				)
			);
			return;
		}
		if (!owner()) {
			wrap.append(element('p', t('等待房主发起投票。', 'The host can start a poll.')));
			return;
		}
		const form = element('form');
		function field(parent, copy, maxLength) {
			const input = element('input');
			input.type = 'text';
			input.autocomplete = 'off';
			input.spellcheck = false;
			input.placeholder = copy;
			input.maxLength = maxLength;
			input.required = true;
			input.setAttribute('aria-label', copy);
			parent.append(input);
			return input;
		}
		const title = field(form, t('投票问题', 'Question'), 140);
		title.id = 'call-poll-question';
		const choices = element('section');
		const controls = element('div');
		controls.className = 'call-actions';
		const add = button(t('＋ 添加选项', '＋ Add option'), () => appendChoice().focus());
		const remove = button(t('移除末项', 'Remove last'), () => {
			if (choices.childElementCount > 2) choices.lastElementChild.remove();
			refresh();
		});
		const submit = element('button', t('发起投票', 'Start poll'));
		submit.type = 'submit';
		submit.id = 'call-poll-start';
		const hint = element('p');
		hint.setAttribute('role', 'alert');
		function refresh() {
			add.disabled = choices.childElementCount >= 6;
			remove.disabled = choices.childElementCount <= 2;
		}
		function appendChoice() {
			const input = field(choices, t('选项 ', 'Option ') + (choices.childElementCount + 1), 60);
			refresh();
			return input;
		}
		appendChoice();
		appendChoice();
		controls.append(add, remove, submit);
		form.append(choices, controls, hint);
		form.onsubmit = (event) => {
			event.preventDefault();
			const answers = [...choices.children].map((el) => el.value.trim());
			if (!state.collab?.openPoll(title.value.trim(), answers)) {
				setText(
					hint,
					t('请检查问题和选项，选项需要各不相同。', 'Enter a question and distinct answers.')
				);
			}
		};
		wrap.append(form);
	}
	function pollUI() {
		if (!modal.open) return;
		const poll = voting();
		// Keep a host's in-progress question intact during meter and speaker updates.
		const key = JSON.stringify([getCurrentLanguage(), owner(), Math.min(count(), 3), poll]);
		if (signature === key) return;
		clear();
		signature = key;
		if (!poll) {
			compose();
			return;
		}
		const title = element('strong', poll.title);
		title.dir = 'auto';
		const progress = element('p');
		progress.setAttribute('role', 'status');
		const status = poll.tally
			? t('已结束', 'Finished')
			: poll.voted
				? t('已提交', 'Submitted')
				: poll.canVote
					? t('选择一项', 'Choose one')
					: t('等待所有人连接', 'Waiting for everyone to connect');
		setText(progress, status + ' · ' + poll.count + ' / ' + poll.total);
		wrap.append(title, progress);
		const items = element('div');
		items.className = 'poll-choices';
		[...poll.choices, t('弃权', 'Abstain')].forEach((choice, i) => {
			const b = button('', () => state.collab?.vote(i));
			const answer = element('bdi', choice);
			b.append(answer);
			if (poll.tally) {
				const n = poll.tally.at(i);
				b.append(element('b', String(n)));
				b.style.setProperty('--count', Math.round((n / poll.total) * 100) + '%');
				b.className = 'total';
			}
			b.disabled = !poll.canVote;
			items.append(b);
		});
		wrap.append(items);
		if (owner()) {
			const close = button(
				poll.tally ? t('结束并清除', 'Clear results') : t('取消投票', 'Cancel poll'),
				() => state.collab?.closePoll()
			);
			close.id = 'call-poll-close';
			wrap.append(close);
		}
	}
	function open() {
		if (state?.phase !== 'active') return;
		unread = false;
		tools.querySelector('span').hidden = true;
		modal.showModal();
		labels();
		pollUI();
	}
	function labels() {
		const text = t('会议工具', 'Meeting tools');
		label(tools, unread ? text + t(' · 新投票', ' · New poll') : text);
		setText(get('tools-title'), text);
		label(get('tools-close'), t('关闭', 'Close'));
		setText(get('poll-label'), t('匿名投票', 'Anonymous poll'));
		setText(
			get('poll-info'),
			t(
				'通过加密通道交换随机掩码，只公布总票数。所有人需投票或弃权，名单变化或 3 分钟内未完成将取消。多人串通或一致选择可能透露个人意向。',
				'Encrypted pairwise masks keep individual choices out of the totals. Everyone must vote or abstain. A roster change or three-minute timeout cancels the poll. Collusion or unanimous results can reveal choices.'
			)
		);
		pip.updateButton(systemPip);
		setText(
			get('pip-help'),
			systemPip.disabled
				? t(
						'请使用支持画中画的浏览器并打开视频。',
						'Use a browser with picture-in-picture support and an active video.'
					)
				: t('离开标签页时让会议保持可见。', 'Keep the call visible outside this tab.')
		);
	}
	function render(next) {
		const changed = next.collab !== state?.collab;
		state = next;
		pip.render(state);
		if (changed || state.phase !== 'active') {
			if (modal.open) modal.close();
			clear();
			lastPoll = null;
			resultSeen = false;
			unread = false;
		}
		if (state.phase !== 'active') return;
		const poll = voting();
		if (poll && (poll.id !== lastPoll || (!resultSeen && poll.tally))) {
			resultSeen = !!poll.tally;
			if (!modal.open) {
				unread = true;
				notify(
					poll.tally
						? t('投票已完成，在会议工具中查看结果。', 'See results in Meeting tools.')
						: t('有新投票，请打开会议工具。', 'New poll in Meeting tools.')
				);
			}
		}
		if (!poll) {
			if (lastPoll && !resultSeen && !owner()) notify(t('投票已取消。', 'Poll cancelled.'));
			unread = false;
			resultSeen = false;
		}
		lastPoll = poll?.id;
		tools.querySelector('span').hidden = !unread;
		labels();
		pollUI();
	}
	return { render };
}
