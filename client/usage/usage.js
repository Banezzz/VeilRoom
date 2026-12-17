import { incidents } from './forecast.js';
import { operations } from './operations.js';
import { mountPager, validPage } from './pager.js';
import { nodePanel } from './nodes.js';
import { cloudLimitGB, estimate, groupSizes, scenarios } from './capacity.js';
const $ = (id) => document.getElementById(id);
const set = (id, value) => {
	$(id).textContent = value;
};
const GB = 1e9;
const DAY = 86400000;
const t = (zh, en) => (chinese ? zh : en);
const number = (value, digits = 2) =>
	value.toLocaleString(t('zh-CN', 'en-US'), { maximumFractionDigits: digits });
const translations = Array.from(document.querySelectorAll('[data-en]'), (el) => [
	el,
	el.textContent,
]);
let chinese = navigator.language.startsWith('zh');
let snapshot = null;
const nodeDrafts = new Map();
const pages = ['ops', 'node-panel'].map((id) =>
	mountPager($(id), (page) => load(undefined, undefined, page))
);
let accessCode = '';
let request;
let timer;
let failure;
let priorIncidents = '';
let selectedDay;
let notify = false,
	previousAlert = '',
	denied = false;
let transport = 'sfu';
let pendingLimit;
let currentLimit;
let policyNotice = '';

function renderPolicy() {
	const data = snapshot;
	if (!data) return;
	const { ceilingGB, stopGB } = data;
	const mode = $('policy-mode'),
		value = $('policy-value');
	const validLimit = Number.isInteger(ceilingGB) && ceilingGB >= 0 && ceilingGB <= data.includedGB;
	const locked = !validLimit || !!request || !!failure;
	for (const option of mode.options)
		option.disabled = option.value !== 'custom' && Number(option.value) > ceilingGB;
	if (currentLimit !== stopGB) {
		currentLimit = stopGB;
		mode.value = [0, 800, 900, 950].includes(stopGB) ? String(stopGB) : 'custom';
		value.value = stopGB;
	}
	value.max = validLimit ? String(ceilingGB) : '0';
	if (mode.value !== 'custom') value.value = mode.value;
	mode.disabled = locked;
	value.disabled = locked || mode.value !== 'custom';
	const amount = value.valueAsNumber;
	$('policy-apply').disabled =
		locked || !Number.isInteger(amount) || amount < 0 || amount > ceilingGB || amount === stopGB;
	set(
		'policy-limit',
		validLimit
			? t('部署上限 ', 'Deployment ceiling · ') + volume(ceilingGB)
			: t('当前仅可查看', 'Read only')
	);
	set(
		'policy-feedback',
		policyNotice === 'saved'
			? t('云端保护线已更新。', 'Updated for this site.')
			: policyNotice === 'failed'
				? t('未能确认更新，请刷新后核对。', 'Could not verify the change. Refresh to check.')
				: ''
	);
}
function review(event) {
	event.preventDefault();
	if (!snapshot || $('policy-apply').disabled) return;
	const next = $('policy-value').valueAsNumber;
	if (!Number.isInteger(next) || next < 0 || next > snapshot.ceilingGB) return;
	pendingLimit = next;
	clearTimeout(timer);
	set('policy-change', volume(snapshot.stopGB) + ' → ' + volume(next));
	set(
		'policy-impact',
		(next <= size(snapshot.account)
			? t(
					'当前用量已达到新保护线，将暂停新建云端语音和视频连接。',
					'Usage already meets the new limit. New cloud voice and video connections will pause.'
				)
			: t(
					'全站云端语音与视频将共用此保护线。',
					'This limit will apply to managed voice and video across this site.'
				)) +
			t(
				'已有连接不强退，延迟或其他应用仍可能导致超额。',
				' Existing connections continue. Reporting delays and other apps may still cause overages.'
			)
	);
	$('policy-dialog').showModal();
}
$('policy-form').onsubmit = review;
$('policy-mode').onchange = $('policy-value').oninput = () => {
	policyNotice = '';
	renderPolicy();
};
$('policy-cancel').onclick = () => $('policy-dialog').close();
$('policy-dialog').onclose = () => {
	pendingLimit = undefined;
	schedule();
};
$('policy-save').onclick = () => {
	const next = pendingLimit;
	$('policy-dialog').close();
	if (
		!Number.isInteger(next) ||
		!snapshot ||
		request ||
		failure ||
		next > snapshot.ceilingGB ||
		next < 0
	)
		return;
	load(next);
};

function duration(hours) {
	if (hours === Infinity) return t('不占额度', 'No quota used');
	if (!hours) return t('0 小时', '0 h');
	if (hours < 1 / 60) return t('不足 1 分钟', '< 1 min');
	if (hours < 1) return number(Math.floor(hours * 60)) + t(' 分钟', ' min');
	return number(Math.floor(hours * 100) / 100) + t(' 小时', ' h');
}

function renderCapacity() {
	if (!snapshot) return;
	const data = snapshot;
	const form = $('calculator');
	const used = size(data.account);
	const free = Math.max(0, data.includedGB - used);
	const choice = $('calc-scene').value;
	const limit = cloudLimitGB(data, choice);
	const budget = Math.max(0, limit - used);
	const count = $('calc-count').valueAsNumber;
	const minutes = $('calc-minutes').valueAsNumber;
	const sessions = $('calc-calls').valueAsNumber;
	const rates = {
		voice: $('calc-voice').valueAsNumber,
		camera: $('calc-camera').valueAsNumber,
		screen: $('calc-screen').valueAsNumber,
		overhead: $('calc-overhead').valueAsNumber,
	};
	for (const button of document.querySelectorAll('[data-network]'))
		button.setAttribute('aria-pressed', String(transport === button.dataset.network));
	const validInputs = form.checkValidity();
	set(
		'capacity-budget',
		t('免费余额 ', 'Free balance · ') +
			balance(free, used) +
			t('  ·  距保护线 ', '  ·  Usable before limit ') +
			balance(budget, used) +
			t('  ·  安全预留 ', '  ·  Reserved ') +
			volume(data.includedGB - limit)
	);
	set(
		'capacity-route',
		transport === 'direct'
			? t(
					'直连不占媒体额度。最多 12 人语音或 4 人视频，每人都需同意公开 IP。',
					'Direct uses no media quota. Up to 12 voice or 4 video participants. Everyone must consent to IP exposure.'
				)
			: transport === 'relay'
				? t(
						'TURN 全程中继，语音最多 12 人，视频或屏幕共享最多 4 人。',
						'TURN relays all connections for up to 12 voice or 4 video participants.'
					)
				: t(
						'SFU 按订阅转发，语音、视频与屏幕共享均最多 16 人。',
						'SFU forwards subscribed media for up to 16 participants in every scenario.'
					)
	);
	const plan = validInputs && estimate(data, transport, count, choice, rates, sessions, minutes);
	$('calc-summary').hidden = !plan;
	$('calc-invalid').hidden = !!plan;
	set(
		'calc-invalid',
		plan
			? ''
			: validInputs
				? t(
						'此模式不支持所选人数与场景，请调整人数或切换连接方式。',
						'Unsupported room size for this scenario. Adjust the group size or transport.'
					)
				: t(
						'请输入有效的场次、人数、时长和码率。人数范围为 2 至 16，开销为 0 至 200%。',
						'Check the inputs. Use 2–16 people, valid rates and durations, and 0–200% overhead.'
					)
	);
	if (plan) {
		const name = transport === 'direct' ? 'P2P' : transport === 'relay' ? 'TURN' : 'SFU';
		set('calc-hours', duration(plan.safeHours));
		set(
			'calc-complete',
			plan.rate
				? t('每场 ', 'At ') +
						number(minutes) +
						t(' 分钟，约 ', ' min each · ') +
						number(plan.complete) +
						t(' 场', ' full calls')
				: t('时长受设备与网络限制', 'Subject to network and device limits')
		);
		set('calc-free', duration(plan.freeHours));
		set('calc-rate', name + ' · ' + volume(plan.rate) + t(' / 小时', ' / h'));
		set('calc-add', volume(plan.additional));
		set(
			'calc-charge',
			t('执行后账号预估超额费 ', 'Account overage if run · ') + cost(plan.accountAfter, data)
		);
		set(
			'calc-usage',
			t('本站累计 ', 'Site ') +
				volume(size(data.site)) +
				' → ' +
				volume(plan.siteAfter) +
				t('  ·  账号累计 ', '  ·  Account ') +
				volume(used) +
				' → ' +
				volume(plan.accountAfter)
		);
		const warnings = [];
		if (plan.exceeds)
			warnings.push(
				plan.safe === 0 && choice !== 'audio' && !data.blocked
					? t(
							'已达到云端视频保护线。视频与共享暂停新建，纯语音仍可用。',
							'Cloud video limit reached. New video and sharing connections are paused. Voice-only calls remain available.'
						)
					: plan.safe === 0
						? t(
								'当前已停止新建 Cloudflare TURN 与 SFU 连接。',
								'New Cloudflare TURN and SFU connections are paused.'
							)
						: t('此计划超出保护余量 ', 'Plan exceeds the threshold by ') +
							volume(Math.max(0, plan.additional - plan.safe)) +
							t('。', '.')
			);
		if (plan.rate > 0 && minutes > 55)
			warnings.push(
				t(
					'长会自动续签，期间仍需满足通话授权和额度限制。',
					'Long calls renew subject to authorization and available budget.'
				)
			);
		set('calc-warning', warnings.join(' '));
	}
	const body = $('capacity-table').tBodies[0];
	body.replaceChildren();
	$('capacity-table').hidden = !validInputs;
	if (!validInputs) return;
	const measure = $('calc-view').value;
	const sizes = [...new Set([...groupSizes, count])].sort((a, b) => a - b);
	for (const people of sizes) {
		const row = body.insertRow();
		row.classList.toggle('highlight', people === count);
		const head = document.createElement('th');
		head.scope = 'row';
		const pick = document.createElement('button');
		pick.type = 'button';
		pick.textContent = number(people);
		pick.setAttribute('aria-label', t('设为 ', 'Set ') + people + t(' 人', ' participants'));
		pick.onclick = () => {
			$('calc-count').value = people;
			renderCapacity();
			$('calc-count').focus();
		};
		head.append(pick);
		row.append(head);
		for (const scenario of scenarios) {
			const draft = estimate(data, transport, people, scenario, rates, sessions, minutes);
			const cell = row.insertCell();
			if (!draft) {
				cell.textContent = '—';
				cell.className = 'unavailable';
				continue;
			}
			const result =
				measure === 'rate'
					? draft.rate
					: measure === 'freeHours'
						? draft.freeHours
						: draft.safeHours;
			cell.textContent =
				result === Infinity
					? t('不占用', 'No quota')
					: result > 0 && result < 0.01
						? '< 0.01'
						: number(Math.floor(result * 100) / 100);
			if (scenario === choice) cell.className = 'current';
			cell.title = volume(draft.rate) + t(' / 小时', ' / h');
		}
	}
	set(
		'capacity-legend',
		t(
			'点击人数可改变计划。横线表示超出模式上限。时长按整间会议计算，并非人时。',
			'Choose a row size to update the plan. A dash marks an unsupported size. Hours apply to a whole room, not individual people.'
		)
	);
}
$('calculator').oninput = renderCapacity;
$('calculator').onsubmit = (event) => event.preventDefault();
$('calculator').onreset = () => setTimeout(renderCapacity, 0);
$('calc-view').onchange = renderCapacity;
for (const button of document.querySelectorAll('[data-network]'))
	button.onclick = () => {
		transport = button.dataset.network;
		renderCapacity();
	};

function notificationLabel() {
	$('notify').hidden = !('Notification' in window);
	$('notify').setAttribute('aria-pressed', String(notify));
	set(
		'notify',
		denied
			? t('提醒权限未开启', 'Permission denied')
			: notify
				? t('关闭提醒', 'Disable alerts')
				: t('开启提醒', 'Enable alerts')
	);
}
$('notify').onclick = async () => {
	if (notify) notify = false;
	else {
		const grant = await Notification.requestPermission();
		if (!snapshot) return;
		notify = grant === 'granted';
		denied = !notify;
	}
	previousAlert = '';
	if (notify) {
		$('auto').checked = true;
		schedule();
	}
	render();
};

function volume(gb) {
	const [scale, label] =
		gb === 0 || gb >= 1
			? [1, 'GB']
			: gb >= 0.001
				? [1e3, 'MB']
				: gb >= 0.000001
					? [1e6, 'kB']
					: [GB, 'B'];
	return number(gb * scale) + ' ' + label;
}

function cost(used, data) {
	const usd = Math.max(0, used - data.includedGB) * data.pricePerGB;
	return usd > 0 && usd < 0.01 ? '< $0.01' : '$' + usd.toFixed(2);
}

// Do not round a small amount of usage back up to the full allowance.
function balance(gb, used) {
	if (gb >= 1 && used > 0 && used < 0.01) {
		return number(gb, used < 0.000001 ? 9 : 6) + ' GB';
	}
	return volume(gb);
}

const dateAt = (ms) => new Date(ms).toISOString().slice(0, 10);
const size = (row) => (row.turnBytes + row.sfuBytes) / GB;

// Missing days or fields must not look like a verified zero.
function valid(data) {
	if (data?.mode === 'self-hosted' || data?.cloudUnavailable)
		return Array.isArray(data.nodes) && data.nodes.length > 0;
	const count = (x) => Number.isFinite(x) && x >= 0;
	const bytes = (row) => count(row?.turnBytes) && count(row?.sfuBytes);
	if (
		!bytes(data?.account) ||
		!bytes(data.site) ||
		!count(data.includedGB) ||
		!data.includedGB ||
		!count(data.pricePerGB) ||
		!count(data.stopGB) ||
		!count(data.videoStopGB) ||
		data.stopGB > data.includedGB ||
		typeof data.blocked !== 'boolean' ||
		!Array.isArray(data.daily)
	)
		return false;
	const start = Date.parse(data.start);
	const end = Date.parse(data.end);
	const at = Date.parse(data.asOf);
	return (
		start <= at &&
		at < end &&
		end - start <= 32 * DAY &&
		data.daily.length === Math.floor((at - start) / DAY) + 1 &&
		data.daily.every((row, i) => bytes(row) && row.date === dateAt(start + i * DAY))
	);
}

function renderTotals() {
	const data = snapshot;
	const used = size(data.account);
	const remaining = Math.max(0, data.includedGB - used);
	const ratio = used / data.includedGB;
	const threshold = (data.stopGB / data.includedGB) * 100 + '%';
	const start = Date.parse(data.start);
	const end = Date.parse(data.end);
	const at = Date.parse(data.asOf);
	const days = (at - start) / DAY;
	const average = days > 0 ? used / days : null;
	const projected = average === null ? null : average * ((end - start) / DAY);
	set('period', data.start + ' – ' + dateAt(end - DAY) + ' · UTC');
	set('used', volume(used));
	set('allowance', '/ ' + volume(data.includedGB));
	set('percent', ratio > 0 && ratio < 0.0001 ? '< 0.01%' : number(ratio * 100) + '%');
	$('progress').setAttribute('width', Math.min(100, ratio * 100) + '%');
	for (const attr of ['x1', 'x2']) $('threshold').setAttribute(attr, threshold);
	set('remaining', t('免费剩余 ', 'Free remaining · ') + balance(remaining, used));
	const guardLabel = t('新建保护线 ', 'New session limit · ') + volume(data.stopGB);
	const margin =
		data.stopGB > used
			? t('，距保护线 ', ' · Remaining until limit ') + balance(data.stopGB - used, used)
			: '';
	const videoMargin =
		data.videoStopGB < data.stopGB
			? t(' · 视频及共享保护线 ', ' · Video and sharing limit ') + volume(data.videoStopGB)
			: '';
	set('guard', guardLabel + margin + videoMargin);
	const prior = data.daily.slice(0, -1);
	const baseline = prior.length ? prior.reduce((sum, r) => sum + size(r), 0) / prior.length : 0;
	const spike = prior.length >= 2 && size(data.daily.at(-1)) > Math.max(1, baseline * 2);
	const videoWarning =
		data.videoStopGB < data.stopGB &&
		(used >= data.videoStopGB * 0.8 || projected >= data.videoStopGB);
	const warning =
		videoWarning ||
		data.videoBlocked ||
		spike ||
		used >= data.stopGB * 0.8 ||
		projected >= data.stopGB;
	// Keep the deduplication identity independent of the displayed language.
	const condition = data.blocked
		? 'paused'
		: data.videoBlocked
			? 'videoPaused'
			: spike
				? 'spike'
				: videoWarning
					? 'videoWarning'
					: warning
						? 'warning'
						: '';
	const messages = {
		paused: t('已暂停新的云端会议连接。', 'New cloud connections paused.'),
		videoPaused: t(
			'云端视频和共享暂停新建，纯语音仍可用。',
			'Cloud video and sharing paused. Voice-only calls remain available.'
		),
		spike: t(
			'今日流量超过此前日均的两倍，请核对用量。',
			'Traffic today exceeds twice the previous daily average.'
		),
		videoWarning: t(
			'已达到视频和共享保护线的 80% 或预计本期将触发保护。',
			'Usage reached 80% of the video and sharing limit or is projected to cross it.'
		),
		warning: t(
			'已达到保护线的 80% 或预计本期将触发保护。',
			'Usage reached 80% of the limit or is projected to cross it.'
		),
	};
	const alert = condition && Reflect.get(messages, condition);
	set('alert-summary', alert);
	if (
		notify &&
		!failure &&
		alert &&
		condition !== previousAlert &&
		Notification.permission === 'granted'
	) {
		try {
			new Notification('VeilRoom', { body: alert, tag: 'nodecrypt-usage' });
		} catch {
			notify = false;
			denied = true;
		}
	}
	if (!failure) previousAlert = condition;
	const eta =
		average > 0 && projected >= data.includedGB && remaining > 0
			? dateAt(Math.min(end - 1, at + (remaining / average) * DAY))
			: remaining === 0
				? t('已用完', 'Depleted')
				: t('本期预计不会用完', 'Not expected this cycle');
	set(
		'estimate',
		t('按当前日均，免费额度预计用完时间 · ', 'Estimated allowance exhaustion · ') +
			eta +
			t(' · 提醒仅在面板打开并刷新时生效。', ' · Alerts require an open, refreshing panel.')
	);
	for (const kind of ['audio', 'camera', 'screen']) {
		const bytes = data.traffic?.[kind];
		set(
			'mix-' + kind,
			Number.isFinite(bytes) && bytes > 0 ? volume(bytes / GB) : t('暂无采样', 'No samples')
		);
	}
	$('status').className = failure || data.blocked ? 'blocked' : warning ? 'warn' : '';
	set(
		'status',
		failure
			? t('历史快照', 'Stale data')
			: data.blocked
				? t('已暂停新建', 'New sessions paused')
				: warning
					? t('关注用量', 'Watch usage')
					: t('正常', 'On track')
	);
	set(
		'notice',
		t(
			'达到保护线或查询失败时，本站停止签发新 Cloudflare TURN 凭据及创建 SFU 会话。既有连接仍可继续计费，保护线无法保证零超额。',
			'At the threshold or on a failed check, this site stops issuing new Cloudflare TURN credentials and SFU sessions. Existing connections can still incur overages.'
		)
	);
	set('price', t('超出后 ', 'Overage · ') + '$' + data.pricePerGB + ' / GB');
	set('charge', cost(used, data));
	set('average', average === null ? '—' : volume(average));
	set('projected', average === null ? '—' : volume(projected));
	set(
		'projected-charge',
		average === null
			? '—'
			: t('按当前日均预计超额 ', 'Projected overage · ') + cost(projected, data)
	);
	for (const [name, item] of [
		['account', data.account],
		['site', data.site],
	]) {
		set(name + '-turn', volume(item.turnBytes / GB));
		set(name + '-sfu', volume(item.sfuBytes / GB));
		set(name + '-total', volume(size(item)));
	}
	set(
		'updated',
		t('数据时间 ', 'Data as of ') +
			new Date(at).toISOString().slice(0, 19).replace('T', ' ') +
			' UTC'
	);
}

function svg(parent, tag, attrs, label) {
	const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
	for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
	if (label) el.textContent = label;
	parent.append(el);
	return el;
}

function renderChart() {
	if (!snapshot) return;
	const chart = $('chart');
	const width = chart.clientWidth;
	if (!width) return;
	const rows = snapshot.daily;
	const index = Math.max(
		0,
		rows.findIndex((r) => r.date === selectedDay)
	);
	const peak = Math.max(...rows.map(size));
	const left = peak ? 70 : 0;
	const step = (width - left) / rows.length;
	const baseline = 137;
	const maxBar = 122;
	const barWidth = Math.min(step * 0.73, 40);
	const center = (i) => left + step * (i + 0.5);
	chart.replaceChildren();
	const plot = svg(chart, 'svg', { viewBox: '0 0 ' + width + ' 165', 'aria-hidden': 'true' });
	for (const part of [0, 0.5, 1]) {
		const y = baseline - maxBar * part;
		svg(plot, 'line', { x1: left, x2: width, y1: y, y2: y });
		if (peak) svg(plot, 'text', { x: 0, y: y + 3 }, volume(peak * part));
	}
	if (!peak)
		svg(
			plot,
			'text',
			{ x: width / 2, y: 75, 'text-anchor': 'middle' },
			t('本期暂无出站流量', 'No egress this period')
		);
	const spacing = Math.max(1, Math.ceil(44 / step));
	rows.forEach((row, i) => {
		const x = center(i);
		let y = baseline;
		for (const [name, value] of [
			['turn', row.turnBytes],
			['sfu', row.sfuBytes],
		]) {
			if (!value) continue;
			const height = (value / GB / peak) * maxBar;
			y -= height;
			svg(plot, 'rect', { x: x - barWidth / 2, y, width: barWidth, height, class: name });
		}
		if (
			(i === 0 && rows.length > spacing) ||
			((rows.length - 1 - i) % spacing === 0 && (i >= spacing || rows.length - 1 === i))
		)
			svg(
				plot,
				'text',
				{ x: Math.max(18, Math.min(width - 18, x)), y: 157, 'text-anchor': 'middle' },
				row.date.slice(5).replace('-', '/')
			);
	});
	const cursor = svg(plot, 'rect', { y: 0, width: step, height: baseline, class: 'cursor' });
	function select(i) {
		const n = Math.min(rows.length - 1, Math.max(0, i));
		const row = rows.at(n);
		selectedDay = row.date;
		cursor.setAttribute('x', left + step * n);
		const day =
			row.date + ' · TURN ' + volume(row.turnBytes / GB) + ' · SFU ' + volume(row.sfuBytes / GB);
		set('day', day);
		chart.setAttribute('aria-valuenow', n + 1);
		chart.setAttribute('aria-valuetext', day);
	}
	chart.setAttribute('role', 'slider');
	chart.setAttribute('aria-label', t('按天查看流量', 'Inspect traffic by day'));
	chart.setAttribute('aria-valuemin', 1);
	chart.setAttribute('aria-valuemax', rows.length);
	chart.tabIndex = 0;
	chart.onpointermove = chart.onpointerdown = (e) => {
		if (e.type === 'pointermove' && e.pointerType === 'touch') return;
		select(Math.floor((e.clientX - chart.getBoundingClientRect().left - left) / step));
	};
	chart.onkeydown = (e) => {
		const current = Number(chart.getAttribute('aria-valuenow')) - 1;
		const positions = new Map([
			['ArrowLeft', current - 1],
			['ArrowDown', current - 1],
			['ArrowRight', current + 1],
			['ArrowUp', current + 1],
			['Home', 0],
			['End', rows.length - 1],
		]);
		if (!positions.has(e.key)) return;
		e.preventDefault();
		select(positions.get(e.key));
	};
	select(index);
}

function errorMessage() {
	switch (failure) {
		case 401:
		case 403:
			return t('请核对本站的站长管理密码。', 'Check the operator password for this site.');
		case 404:
		case 405:
			return t('本站尚未启用用量查询。', 'Usage monitoring is not enabled on this site.');
		case 429:
			return t('请求过于频繁，请稍后再试。', 'Too many requests. Please try again later.');
		case 503:
			return t(
				'统计服务暂不可用，请检查站点的分析权限或稍后重试。',
				'Analytics unavailable. Check site permissions or retry later.'
			);
		case 'insecure':
			return t('请用 HTTPS 打开查询面板。', 'Use HTTPS to access the usage panel.');
		case 'timeout':
			return t('请求超时，请稍后重试。', 'Request timed out. Please try again.');
		case 'invalid':
			return t(
				'未收到完整的用量数据，请核对服务配置。',
				'Incomplete usage data. Check the service configuration.'
			);
		default:
			return t(
				'请检查网络。若站点启用了 Access，请刷新页面重新验证身份。',
				'Check your connection. If Access is enabled, reload to refresh your session.'
			);
	}
}

function render() {
	notificationLabel();
	$('gate').hidden = !!snapshot;
	$('lock').hidden = $('dashboard').hidden = !snapshot;
	$('refresh').disabled = $('login-button').disabled = $('code').disabled = !!request;
	if (request) set(snapshot ? 'refresh' : 'login-button', t('查询中…', 'Loading…'));
	else {
		set('refresh', t('刷新', 'Refresh'));
		set('login-button', t('进入面板', 'Open dashboard'));
	}
	$('error').hidden = !snapshot || !failure;
	$('login-error').hidden = !!snapshot || !failure;
	if (failure)
		set(
			snapshot ? 'error' : 'login-error',
			errorMessage() +
				(snapshot ? t(' 下方保留上次成功的数据。', ' Showing the last successful update.') : '')
		);
	for (const renderPage of pages) renderPage(snapshot?.nodePage, t, !!request);
	if (!snapshot || !request) operations($('ops'), snapshot, t);
	if (!snapshot || !request)
		nodePanel($('node-panel'), snapshot, t, (edit) => load(undefined, edit), nodeDrafts);
	else
		for (const button of $('node-panel').querySelectorAll('button:not([type="button"])'))
			button.disabled = true;
	const localOnly = snapshot?.mode === 'self-hosted' || snapshot?.cloudUnavailable === true;
	$('cloud-report').hidden = localOnly;
	$('notify').hidden = !('Notification' in window);
	if (!request && snapshot) {
		const alerts = failure ? ['monitor-offline'] : incidents(snapshot.nodes, (_zh, en) => en);
		if (snapshot.cloudUnavailable) alerts.push('cloud-offline');
		const key = alerts.sort().join('|');
		if (notify && key && key !== priorIncidents && Notification.permission === 'granted') {
			try {
				new Notification('VeilRoom', {
					body: t(
						'媒体线路或用量需要检查，请打开站长面板。',
						'Check media health and usage in the operator dashboard.'
					),
					tag: 'vr-media',
				});
			} catch {
				notify = false;
				denied = true;
			}
		}
		priorIncidents = notify ? key : '';
	}
	if (localOnly)
		set(
			'period',
			snapshot.cloudUnavailable
				? t('云端额度暂时无法核验', 'Cloud usage unavailable')
				: t('自建服务', 'Self-hosted')
		);
	if (snapshot && !localOnly) {
		renderPolicy();
		renderCapacity();
		renderTotals();
		renderChart();
	}
}

function schedule() {
	clearTimeout(timer);
	if (
		!$('policy-dialog').open &&
		(!document.hidden || notify) &&
		$('auto').checked &&
		snapshot &&
		!request
	)
		timer = setTimeout(() => load(), 60000);
}

function signOut() {
	nodeDrafts.clear();
	if ($('policy-dialog').open) $('policy-dialog').close();
	currentLimit = undefined;
	pendingLimit = undefined;
	policyNotice = '';
	transport = 'sfu';
	$('policy-form').reset();
	$('calculator').reset();
	$('calc-view').value = 'safeHours';
	$('capacity-table').tBodies[0].replaceChildren();
	notify = false;
	previousAlert = '';
	priorIncidents = '';
	request?.abort();
	request = null;
	snapshot = null;
	selectedDay = null;
	accessCode = '';
	failure = null;
	$('code').value = '';
	$('auto').checked = false;
	clearTimeout(timer);
	for (const el of $('dashboard').querySelectorAll(
		'span[id], strong[id], dd, td, small[id], p[id], #day, #updated'
	)) {
		el.textContent = '';
	}
	$('progress').removeAttribute('width');
	$('threshold').removeAttribute('x1');
	$('threshold').removeAttribute('x2');
	$('chart').removeAttribute('aria-valuetext');
	$('chart').replaceChildren();
	$('chart').onpointermove = $('chart').onpointerdown = $('chart').onkeydown = null;
	render();
}

async function load(limit, edit, page = snapshot?.nodePage?.number) {
	const updating = Number.isInteger(limit);
	if (request || !accessCode || $('policy-dialog').open) return;
	policyNotice = '';
	clearTimeout(timer);
	const current = new AbortController();
	request = current;
	const timeout = setTimeout(() => current.abort(), 15000);
	render();
	try {
		const payload = edit || (updating ? { stopGB: limit, page } : page ? { page } : undefined);
		const response = await fetch(
			edit ? '/stats/api/nodes' : updating ? '/stats/api/policy' : '/stats/api/usage',
			{
				method: 'POST',
				headers: {
					Authorization: 'Bearer ' + accessCode,
					...(payload ? { 'Content-Type': 'application/json' } : {}),
				},
				body: payload ? JSON.stringify(payload) : undefined,
				mode: 'same-origin',
				referrerPolicy: 'strict-origin',
				redirect: 'error',
				cache: 'no-store',
				// Forward the path-scoped Access cookie only to our own operator API.
				credentials: 'same-origin',
				signal: current.signal,
			}
		);
		if (!response.ok) throw response.status;
		const data = await response.json().catch(() => null);
		if (!validPage(data)) throw 'invalid';
		if (data?.mode === 'hybrid' && data.account) {
			data.stopGB = cloudLimitGB(data, 'audio');
			data.ceilingGB = Math.min(data.ceilingGB, 900);
			data.blocked = data.blocked || size(data.account) >= data.stopGB;
		}
		if (data?.account && Number.isFinite(data.stopGB)) {
			data.videoStopGB = cloudLimitGB(data, 'gallery');
			data.videoBlocked = !!data.videoBlocked || size(data.account) >= data.videoStopGB;
		}
		if (edit) {
			if (request !== current || !snapshot) return;
			if (!Array.isArray(data?.nodes)) throw 'invalid';
			snapshot = { ...snapshot, nodes: data.nodes, nodePage: data.nodePage };
			failure = null;
			return;
		}
		if (!valid(data) || (updating && data.stopGB !== limit)) throw 'invalid';
		if (request !== current) return;
		if (
			data.daily &&
			(snapshot?.start !== data.start || selectedDay === snapshot?.daily?.at(-1)?.date)
		)
			selectedDay = data.daily.at(-1).date;
		snapshot = data;
		if (updating) policyNotice = 'saved';
		failure = null;
	} catch (err) {
		if (request !== current) return;
		if (snapshot && [401, 403, 404].includes(err)) signOut();
		if (updating) policyNotice = 'failed';
		failure = current.signal.aborted ? 'timeout' : err;
		if (!snapshot) accessCode = '';
	} finally {
		clearTimeout(timeout);
		if (current === request || !request) {
			request = null;
			render();
			schedule();
		}
	}
}

function translate() {
	document.documentElement.lang = t('zh-CN', 'en');
	for (const [el, zh] of translations) el.textContent = t(zh, el.dataset.en);
	set('language', t('English', '中文'));
	$('language').lang = t('en', 'zh-CN');
	$('theme').setAttribute('aria-label', t('切换主题', 'Toggle theme'));
	render();
}

$('login').onsubmit = (event) => {
	event.preventDefault();
	if (request) return;
	if (!window.isSecureContext) {
		$('code').value = '';
		failure = 'insecure';
		render();
		return;
	}
	accessCode = $('code').value.trim();
	$('code').value = '';
	load();
};
$('lock').onclick = () => {
	signOut();
	$('code').focus();
};
$('language').onclick = () => {
	chinese = !chinese;
	translate();
};
$('theme').onclick = () => document.documentElement.classList.toggle('dark');
$('refresh').onclick = load;
$('auto').onchange = schedule;
document.addEventListener('visibilitychange', schedule);
window.addEventListener('pagehide', signOut);
new ResizeObserver(renderChart).observe($('chart'));
document.documentElement.classList.toggle(
	'dark',
	matchMedia('(prefers-color-scheme: dark)').matches
);
translate();
