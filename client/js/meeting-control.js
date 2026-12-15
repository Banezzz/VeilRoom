import { callProfile } from './call-media.js';
import { getCurrentLanguage } from './util.i18n.js';

const messages = {
	owner: ['仅房主可以修改会议设置。', 'Only the host can change meeting settings.'],
	locked: ['会议已锁定。', 'The meeting is locked.'],
	approval: ['请先申请加入，等待房主同意。', 'Request access and wait for the host.'],
	forbidden: ['未获准执行此操作。', 'Permission denied.'],
	full: ['会议已满。', 'This meeting is full.'],
	stale: ['会议信息已变化，请重新加入。', 'The meeting changed. Please rejoin.'],
	active: ['会议进行中，结束后才能修改设置。', 'End the meeting before changing the settings.'],
	not_started: ['请等待房主发起会议。', 'Wait for the host to start the meeting.'],
	access_code: [
		'请用独立的站点通话访问码授权，勿输入房间密码。',
		'Use the site call code, never the room password.',
	],
	unavailable: [
		'本站未配置所选的连接方式，请联系房主。',
		'This transport is not configured. Contact the host.',
	],
	presenter: ['已达到同时共享人数上限。', 'All presentation slots are in use.'],
	'route-ended': [
		'原媒体服务不可用，请重新入会。若仅剩直连，需重新确认 IP 提示。',
		'Media service unavailable. Rejoin to select a healthy route. Direct calls need fresh IP consent.',
	],
	budget: [
		'托管服务已暂停，本次会议已结束。免费直连会向参会者公开 IP，需重新确认。',
		'Managed calls paused. This session ended. Direct calls disclose your IP and require new consent.',
	],
	deny: ['房主未批准申请。', 'The host declined your request.'],
	kick: ['你已被移出本次会议。', 'You were removed from this meeting.'],
	expired: ['已到托管通话时限，请重新加入。', 'Your managed call expired. Rejoin to continue.'],
	timeout: ['会议控制连接已中断，请重试。', 'Meeting controls are unavailable. Please retry.'],
	policy: ['房间策略不允许此操作。', 'Room policy does not allow this action.'],
};

export function messageFor(code) {
	const entry = Object.hasOwn(messages, code) ? Reflect.get(messages, code) : messages.policy;
	return entry[getCurrentLanguage() === 'zh' ? 0 : 1];
}

// The relay owns the meeting. Only a host without a live meeting resolves an
// automatic preference. The resulting transport remains fixed until it ends.
export function resolveProfile(state, services, count) {
	if (!state) return null;
	if (state.mode) return callProfile(state.mode);
	const { connection, voiceOnly } = state.policy;
	let mode = state.directOnly ? 'direct' : connection;
	if (mode === 'auto') {
		if (services.sfu && (!services.relay || count >= (voiceOnly ? 5 : 3))) mode = 'sfu';
		else mode = services.relay ? 'relay' : 'direct';
	}
	return callProfile(voiceOnly ? 'voice-' + mode : mode);
}

export function meetingControl(room, changed) {
	const pending = new Map();
	const admitting = new Set();
	let state = null;
	let electionTimer;
	let budgetTimer;

	function command(op, fields = {}) {
		const requestId = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(requestId);
				reject(new Error('timeout'));
			}, 12000);
			const finish = (msg) => {
				clearTimeout(timer);
				pending.delete(requestId);
				if (msg.ok) resolve(msg);
				else reject(new Error(msg.error || 'timeout'));
			};
			pending.set(requestId, finish);
			if (!room.chat?.sendMeeting?.(op, requestId, fields)) finish({ ok: false });
		});
	}

	function admitPeers() {
		if (
			!state ||
			state.owner !== room.chat?.clientId ||
			state.locked ||
			state.policy.approval ||
			state.policy.chatOnly
		)
			return;
		for (const { clientId: target } of room.userList) {
			if (
				admitting.has(target) ||
				state.admitted.includes(target) ||
				state.blocked.includes(target) ||
				!room.chat.isPeerSecured(target)
			)
				continue;
			admitting.add(target);
			command('admit', { target })
				.catch(() => {})
				.finally(() => admitting.delete(target));
		}
	}
	function checkBudget() {
		if (!state) return;
		if (state.meetingId && !state.participants.includes(room.chat?.clientId)) return;
		room.chat?.sendMeeting?.('budget', crypto.randomUUID());
	}
	function update(msg) {
		const before = state;
		if (msg.state && (!state || msg.state.revision >= state.revision)) {
			state = msg.state;
			if (state.metered && (!budgetTimer || before?.meetingId !== state.meetingId)) {
				clearInterval(budgetTimer);
				checkBudget();
				budgetTimer = setInterval(
					checkBudget,
					state.meetingId && !state.mode.endsWith('direct') ? 8000 : 60000
				);
			}
			clearTimeout(electionTimer);
			if (!state.owner) electionTimer = setTimeout(() => command('sync').catch(() => {}), 5000);
			admitPeers();
		}
		pending.get(msg.requestId)?.(msg);
		changed(before, msg.event?.type);
	}
	function reset() {
		clearInterval(budgetTimer);
		budgetTimer = null;
		clearTimeout(electionTimer);
		state = null;
		admitting.clear();
		for (const finish of pending.values()) finish({ ok: false });
	}
	return {
		get state() {
			return state;
		},
		command,
		checkBudget,
		update,
		reset,
		admitPeers,
	};
}
