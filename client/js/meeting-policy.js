import { getCurrentLanguage } from './util.i18n.js';
import '../css/meeting-policy.css';

const policies = new WeakMap();
const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
export function expiryOptions() {
	return [
		['off', t('不自动清除', 'Keep until exit')],
		['read10', t('阅后 10 秒', '10 seconds after reading')],
		['read60', t('阅后 1 分钟', '1 minute after reading')],
		['sent300', t('发送后 5 分钟', '5 minutes after sending')],
		['sent1800', t('发送后 30 分钟', '30 minutes after sending')],
		['leave', t('离开会议时清除', 'Clear when leaving a call')],
	]
		.map(([key, label]) => '<option value="' + key + '">' + label + '</option>')
		.join('');
}

export function roomPolicy(form) {
	return policies.get(form);
}

export function selectScenario(form, key) {
	form.dataset.scenario = key;
	form.dataset.preflight = 'yes';
	policies.set(form, {
		allowShare: true,
		approval: false,
		multiShare: false,
		expiry: 'off',
		...policies.get(form),
		chatOnly: key === 'chat',
		voiceOnly: key === 'voice',
		connection: 'auto',
		muted: key === 'group',
	});
}

export function installRoomPolicy(form, button) {
	if (!form || !button) return;
	const describe = () => {
		const p = policies.get(form);
		const kind = p?.chatOnly
			? t('仅聊天', 'Chat only')
			: p?.voiceOnly
				? t('语音会议', 'Voice')
				: t('音视频', 'Video');
		button.textContent = t('新建房间设置', 'New room settings') + (p ? ' · ' + kind : '') + '  ›';
	};
	describe();
	button.onclick = () => {
		const previous = policies.get(form);
		const dialog = document.createElement('dialog');
		dialog.className = 'room-policy';
		dialog.setAttribute('aria-labelledby', 'room-policy-title');
		dialog.innerHTML = `<form method="dialog">
		<h2 id="room-policy-title">${t('新建房间设置', 'New room settings')}</h2>
		<p>${t('仅创建新房间时生效。加入已有房间时沿用房主的设置。', 'These settings apply only if you create a new room. Existing rooms follow their host.')}</p>
		<label>${t('房间类型', 'Room type')}
			<select name="kind" id="room-kind">
			<option value="standard">${t('聊天与音视频会议', 'Chat and video calls')}</option>
			<option value="voice">${t('聊天与纯语音会议', 'Chat and voice meetings')}</option>
			<option value="chat">${t('仅文字聊天', 'Chat only')}</option>
			</select>
		</label>
		<label>${t('消息保留', 'Message lifetime')}<select name="expiry" id="room-expiry">${expiryOptions()}</select></label>
		<p>${t('仅影响新消息。阅后从本机看到时起算，不能收回已保存的副本。', 'Applies to new messages. Read timers are local. Saved copies cannot be recalled.')}</p>
		<fieldset>
		<label>${t('连接方式', 'Connection')}
			<select name="connection" id="room-mode">
			<option value="auto">${t('自动选择', 'Automatic')}</option>
			<option value="direct">${t('免费直连', 'P2P · Direct')}</option>
			<option value="relay">${t('隐私中继', 'TURN · Private relay')}</option>
			<option value="sfu">${t('多人会议', 'SFU · Group meeting')}</option>
			</select>
		</label>
		<p class="policy-hint"></p>
		<label><input type="checkbox" name="muted"> ${t('入会时默认静音', 'Start muted')}</label>
		<label><input type="checkbox" name="allowShare" checked> ${t('允许成员共享屏幕', 'Allow members to present')}</label>
		<label><input type="checkbox" name="multiShare"> ${t('允许两人同时共享屏幕', 'Allow two simultaneous presentations')}</label>
		<label><input type="checkbox" name="approval"> ${t('参会需房主批准', 'Host approval to join a call')}</label>
		</fieldset>
		<footer><button value="cancel">${t('取消', 'Cancel')}</button><button value="apply">${t('保存', 'Save')}</button></footer>
		</form>`;
		document.body.append(dialog);
		const { kind, connection, muted, allowShare, approval, multiShare, expiry } =
			dialog.querySelector('form').elements;
		if (previous) {
			kind.value = previous.chatOnly ? 'chat' : previous.voiceOnly ? 'voice' : 'standard';
			connection.value = previous.connection;
			muted.checked = previous.muted;
			allowShare.checked = previous.allowShare;
			approval.checked = previous.approval;
			multiShare.checked = previous.multiShare;
			expiry.value = previous.expiry || 'off';
		}
		function update() {
			dialog.querySelector('fieldset').hidden = kind.value === 'chat';
			allowShare.parentElement.hidden = multiShare.parentElement.hidden = kind.value === 'voice';
			dialog.querySelector('.policy-hint').textContent =
				connection.value === 'direct'
					? t(
							'直连可能向所有参会者公开你的公网 IP。',
							'Direct calls may expose your public IP to all attendees.'
						)
					: connection.value === 'auto'
						? t(
								'优先使用可用的中继或多人转发服务。没有托管服务时，需明确同意后才可直连。',
								'Prefer managed services when configured. Direct calls always require consent.'
							)
						: t(
								'已准入的成员可以发起会议，均沿用房间设置。',
								'Participants follow the host’s room settings.'
							);
		}
		dialog.onchange = update;
		update();
		dialog.onclose = () => {
			if (dialog.returnValue === 'apply') {
				policies.set(form, {
					connection: connection.value,
					voiceOnly: kind.value === 'voice',
					chatOnly: kind.value === 'chat',
					muted: muted.checked,
					allowShare: allowShare.checked,
					approval: approval.checked,
					multiShare: multiShare.checked,
					expiry: expiry.value,
				});
				form.dataset.scenario =
					kind.value === 'standard'
						? connection.value === 'sfu' || (muted.checked && form.dataset.scenario === 'group')
							? 'group'
							: 'call'
						: kind.value;
				describe();
				form.onpolicychange?.();
			}
			dialog.remove();
		};
		dialog.showModal();
	};
}
