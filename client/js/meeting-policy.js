import { getCurrentLanguage } from './util.i18n.js';
import '../css/meeting-policy.css';

const policies = new WeakMap();
const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
export function roomPolicy(form) {
	return policies.get(form);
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
		<fieldset>
		<label>${t('连接方式', 'Connection')}
			<select name="connection" id="room-mode">
			<option value="auto">${t('自动选择', 'Automatic')}</option>
			<option value="direct">${t('P2P · 免费直连', 'P2P · Direct')}</option>
			<option value="relay">${t('TURN · 隐私中继', 'TURN · Private relay')}</option>
			<option value="sfu">${t('SFU · 多人会议', 'SFU · Group meeting')}</option>
			</select>
		</label>
		<p class="policy-hint"></p>
		<label><input type="checkbox" name="muted"> ${t('入会时默认静音', 'Start muted')}</label>
		<label><input type="checkbox" name="allowShare" checked> ${t('允许成员共享屏幕', 'Allow members to present')}</label>
		<label><input type="checkbox" name="approval"> ${t('参会需房主批准', 'Host approval to join a call')}</label>
		</fieldset>
		<footer><button value="cancel">${t('取消', 'Cancel')}</button><button value="apply">${t('保存', 'Save')}</button></footer>
		</form>`;
		document.body.append(dialog);
		const { kind, connection, muted, allowShare, approval } = dialog.querySelector('form').elements;
		if (previous) {
			kind.value = previous.chatOnly ? 'chat' : previous.voiceOnly ? 'voice' : 'standard';
			connection.value = previous.connection;
			muted.checked = previous.muted;
			allowShare.checked = previous.allowShare;
			approval.checked = previous.approval;
		}
		function update() {
			dialog.querySelector('fieldset').hidden = kind.value === 'chat';
			allowShare.parentElement.hidden = kind.value === 'voice';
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
								'房主首次发起时需要站点通话访问码。',
								'The host needs the site call code to start the first meeting.'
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
				});
				describe();
			}
			dialog.remove();
		};
		dialog.showModal();
	};
}
