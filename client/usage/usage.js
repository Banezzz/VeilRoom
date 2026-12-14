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
let accessCode = '';
let request;
let timer;
let failure;
let selectedDay;
let notify = false,
	previousAlert = '',
	denied = false;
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
	const count = (x) => Number.isFinite(x) && x >= 0;
	const bytes = (row) => count(row?.turnBytes) && count(row?.sfuBytes);
	if (
		!bytes(data?.account) ||
		!bytes(data.site) ||
		!count(data.includedGB) ||
		!data.includedGB ||
		!count(data.pricePerGB) ||
		!count(data.stopGB) ||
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
	const projected = average * ((end - start) / DAY);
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
	set('guard', guardLabel + margin);
	const prior = data.daily.slice(0, -1);
	const baseline = prior.length ? prior.reduce((sum, r) => sum + size(r), 0) / prior.length : 0;
	const spike = prior.length >= 2 && size(data.daily.at(-1)) > Math.max(1, baseline * 2);
	const warning = spike || used >= data.stopGB * 0.8 || projected >= data.stopGB;
	const alert = data.blocked
		? t('已暂停新的托管会议连接。', 'New managed connections paused.')
		: data.videoBlocked
			? t('视频保护线已触发，请优先使用纯语音。', 'Video limit reached. Use voice-only meetings.')
			: spike
				? t(
						'今日流量超过此前日均的两倍，请核对用量。',
						'Traffic today exceeds twice the previous daily average.'
					)
				: warning
					? t(
							'已达到保护线的 80% 或预计本期将触发保护。',
							'Usage reached 80% of the limit or is projected to cross it.'
						)
					: '';
	set('alert-summary', alert);
	if (
		notify &&
		!failure &&
		alert &&
		alert !== previousAlert &&
		Notification.permission === 'granted'
	) {
		try {
			new Notification('NodeCrypt', { body: alert, tag: 'nodecrypt-usage' });
		} catch {
			notify = false;
			denied = true;
		}
	}
	if (!failure) previousAlert = alert;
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
			t(' · 视频保护线 ', ' · Video limit ') +
			volume(data.videoStopGB ?? data.stopGB) +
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
			'达到保护线或查询失败时，本站停止签发新 TURN 凭据及创建 SFU 会话。既有连接仍可继续计费，保护线无法保证零超额。',
			'At the threshold or on a failed check, this site stops issuing new TURN credentials and SFU sessions. Existing connections can still incur overages.'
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
			return t('请核对本站的专用用量查询码。', 'Check the dedicated usage code for this site.');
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
				'查询失败，请检查网络后重试。',
				'Could not load usage. Check your connection and retry.'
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
		set('login-button', t('查看用量', 'View usage'));
	}
	$('error').hidden = !snapshot || !failure;
	$('login-error').hidden = !!snapshot || !failure;
	if (failure)
		set(
			snapshot ? 'error' : 'login-error',
			errorMessage() +
				(snapshot ? t(' 下方保留上次成功的数据。', ' Showing the last successful update.') : '')
		);
	if (snapshot) {
		renderTotals();
		renderChart();
	}
}

function schedule() {
	clearTimeout(timer);
	if ((!document.hidden || notify) && $('auto').checked && snapshot && !request)
		timer = setTimeout(load, 60000);
}

function signOut() {
	notify = false;
	previousAlert = '';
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

async function load() {
	if (request || !accessCode) return;
	clearTimeout(timer);
	const current = new AbortController();
	request = current;
	const timeout = setTimeout(() => current.abort(), 15000);
	render();
	try {
		const response = await fetch('/stats/api/usage', {
			method: 'POST',
			headers: { Authorization: 'Bearer ' + accessCode },
			mode: 'same-origin',
			referrerPolicy: 'strict-origin',
			redirect: 'error',
			cache: 'no-store',
			credentials: 'omit',
			signal: current.signal,
		});
		if (!response.ok) throw response.status;
		const data = await response.json().catch(() => null);
		if (!valid(data)) throw 'invalid';
		if (request !== current) return;
		if (snapshot?.start !== data.start || selectedDay === snapshot?.daily.at(-1).date)
			selectedDay = data.daily.at(-1).date;
		snapshot = data;
		failure = null;
	} catch (err) {
		if (request !== current) return;
		if (snapshot && [401, 403, 404].includes(err)) signOut();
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
