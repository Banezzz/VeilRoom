import { cloudLimitGB } from './capacity.js';
import { forecast, incidents } from './forecast.js';
const DAY = 86400000;
const gb = 1e9;
const sum = (rows, key) => rows.reduce((s, r) => s + (r?.[key] || 0), 0);
const pretty = (x) =>
	Number.isFinite(x) ? x.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—';
export function bytes(value) {
	if (!Number.isFinite(value)) return '—';
	const scale = value >= gb ? 3 : value >= 1e6 ? 2 : value >= 1000 ? 1 : 0;
	return pretty(value / 1000 ** scale) + ' ' + ['B', 'kB', 'MB', 'GB'][scale];
}
function item(parent, tag, label, cls) {
	const el = document.createElement(tag);
	if (label != null) el.textContent = label;
	if (cls) el.className = cls;
	parent.append(el);
	return el;
}
function table(parent, columns, rows) {
	const el = item(item(parent, 'div', null, 'scroll'), 'table', null, 'ops-table');
	const tr = item(el.createTHead(), 'tr');
	for (const col of columns) item(tr, 'th', col).scope = 'col';
	const body = el.createTBody();
	for (const row of rows) {
		const line = item(body, 'tr');
		for (const [i, v] of row.entries()) item(line, i ? 'td' : 'th', v);
	}
	return el;
}
function indicators(root, rows) {
	const dl = item(root, 'dl', null, 'metrics');
	for (const [k, v] of rows) {
		const cell = item(dl, 'div');
		item(cell, 'dt', k);
		item(cell, 'dd', v);
	}
}
export function breakdown(data, now = Date.now()) {
	const start = data.start
		? Date.parse(data.start)
		: Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
	const day = Math.floor(now / DAY),
		first = Math.floor(start / DAY);
	const nodes = data.nodes || [];
	const covered = nodes.length > 0 && nodes.every((n) => n.ok && n.current?.measured && n.history);
	const rows = nodes.flatMap((n) =>
		Object.entries(n.history?.days || {})
			.filter(([d]) => Number(d) >= first && Number(d) <= day)
			.map(([, r]) => r)
	);
	const partial =
		!covered ||
		nodes.some((n) => !n.history?.days?.[first]) ||
		rows.length < nodes.length * (day - first + 1) ||
		rows.some((r) => r.intervals !== r.metered);
	const local = rows.some((r) => r.metered > 0);
	const turn = local ? sum(rows, 'turn') : null,
		sfu = local ? sum(rows, 'sfu') : null;
	const cloud =
		data.mode === 'self-hosted' ? 0 : data.site ? data.site.turnBytes + data.site.sfuBytes : null;
	const own = local ? turn + sfu : null;
	const total = !data.nodePage && own != null && cloud != null ? own + cloud : null;
	const over = data.account
		? (data.account.turnBytes + data.account.sfuBytes) / gb - data.includedGB
		: 0;
	const saved =
		!data.nodePage && own != null && data.account
			? data.pricePerGB * (Math.max(0, over + own / gb) - Math.max(0, over))
			: null;
	return { first, turn, sfu, cloud, own, total, partial, saved };
}
let period = 24;
function chart(root, nodes, t, scoped) {
	const box = item(root, 'div', null, 'ops-chart');
	const header = item(box, 'div', null, 'row');
	item(header, 'strong', scoped(t('自建出站趋势', 'Self-hosted egress')));
	const buttons = item(header, 'div', null, 'segments');
	const plot = item(box, 'div');
	const readout = item(box, 'small');
	function draw() {
		plot.replaceChildren();
		const hourly = period === 24;
		const key = hourly ? 'hours' : 'days',
			step = hourly ? 3600000 : DAY;
		const end = Math.floor(Date.now() / step);
		const rows = Array.from({ length: period }, (_, i) => {
			const time = end - period + 1 + i;
			const values = nodes.map((n) => n.history?.[key]?.[time]);
			return {
				label:
					new Date(time * step)
						.toISOString()
						.slice(5, hourly ? 13 : 10)
						.replace('T', ' ') + (hourly ? ':00' : ''),
				values,
				total: sum(values, 'tx'),
			};
		});
		const max = Math.max(1, ...rows.map((r) => r.total));
		const bars = item(plot, 'div', null, 'ops-bars');
		for (const r of rows) {
			const details =
				r.label +
				' UTC · ' +
				nodes.map((n, i) => n.id + ' ' + bytes(r.values[i]?.tx)).join('  /  ');
			const b = item(bars, 'button');
			b.type = 'button';
			b.title = details;
			b.setAttribute('aria-label', details);
			b.onfocus =
				b.onclick =
				b.onmouseenter =
					() => {
						readout.textContent = details;
					};
			const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('viewBox', '0 0 10 100');
			svg.setAttribute('preserveAspectRatio', 'none');
			let y = 100;
			for (const row of r.values) {
				const h = ((row?.tx || 0) / max) * 96;
				y -= h;
				const rect = document.createElementNS(svg.namespaceURI, 'rect');
				for (const [k, v] of Object.entries({ x: 0, y, width: 10, height: h }))
					rect.setAttribute(k, String(v));
				svg.append(rect);
			}
			b.append(svg);
			readout.textContent = details;
		}
		const axis = item(plot, 'div', null, 'row');
		item(axis, 'small', rows[0].label);
		item(
			axis,
			'small',
			t('峰值 ', 'Peak ') + bytes(max === 1 && !rows.some((r) => r.total) ? 0 : max)
		);
		item(axis, 'small', rows.at(-1).label);
		for (const btn of buttons.children)
			btn.setAttribute('aria-pressed', String(Number(btn.value) === period));
	}
	for (const [v, label] of [
		[24, '24h'],
		[7, '7d'],
		[30, '30d'],
	]) {
		const b = item(buttons, 'button', label);
		b.type = 'button';
		b.value = v;
		b.onclick = () => {
			period = v;
			draw();
		};
	}
	draw();
}
export function operations(root, data, t) {
	root.replaceChildren();
	root.hidden = !data?.nodes?.length;
	if (root.hidden) return;
	const nodes = data.nodes;
	const paged = !!data.nodePage;
	const scoped = (label) => (paged ? t('本页 · ', 'Page · ') + label : label);
	const { turn, sfu, cloud, own, total, saved, partial, first } = breakdown(data);
	const pct = (v) => (total && v != null ? pretty((v / total) * 100) + '%' : '—');
	const act = data.activity;
	const routes = act?.routes || [];
	item(root, 'h2', t('本周期媒体流量', 'Media egress this cycle'));
	if (paged)
		item(
			root,
			'p',
			t(
				'自建流量、趋势、告警和自动刷新仅覆盖当前页。实时会议、切换记录和云端用量覆盖全站。翻页保留未提交的节点修改。',
				'Self-hosted egress, trends, alerts and refreshes cover only this page. Live calls, switches and cloud usage are site-wide. Unsaved node edits survive page changes.'
			)
		);
	const alerts = incidents(nodes, t);
	if (alerts.length) {
		const el = item(root, 'p', alerts.join(' · '), 'ops-warning');
		el.setAttribute('role', 'status');
	}
	const days = Object.entries(act?.days || {})
		.filter(([d]) => Number(d) >= first)
		.map(([, r]) => r);
	indicators(
		root,
		paged
			? [
					[scoped(t('自建出站', 'Self-hosted')), bytes(own)],
					[t('全站 Cloudflare', 'Site Cloudflare'), bytes(cloud)],
				]
			: [
					[t('自建占比', 'Self-hosted share'), pct(own)],
					[t('自建出站', 'Self-hosted'), bytes(own)],
					['Cloudflare', bytes(cloud)],
					[
						t('预计避免超额费', 'Estimated overage avoided'),
						saved == null ? '—' : '$' + saved.toFixed(2),
					],
				]
	);
	const live = (path, kind) =>
		routes.filter(
			(r) => r.kind === kind && (path === 'own' ? r.path.startsWith('n') : r.path === path)
		);
	const count = (path, kind, k) => (act ? sum(live(path, kind), k) : '—');
	const values = [
		[t('自建 TURN', 'Self-hosted TURN'), turn, 'own', 'turn'],
		[t('自建 SFU', 'Self-hosted SFU'), sfu, 'own', 'sfu'],
		['Cloudflare TURN', data.site?.turnBytes, 'cloud', 'turn'],
		['Cloudflare SFU', data.site?.sfuBytes, 'cloud', 'sfu'],
		['P2P', null, 'direct', 'direct'],
	];
	table(
		root,
		[
			t('实际路径', 'Path'),
			t('出站', 'Egress'),
			...(paged ? [] : [t('占比', 'Share')]),
			paged ? t('全站会议', 'Site calls') : t('当前会议', 'Live calls'),
			paged ? t('全站人数', 'Site people') : t('参会人数', 'People'),
		],
		values.map(([label, v, path, kind]) => [
			label,
			paged && path === 'own' ? scoped(bytes(v)) : bytes(v),
			...(paged ? [] : [pct(v)]),
			count(path, kind, 'rooms'),
			count(path, kind, 'people'),
		])
	);
	item(
		root,
		'p',
		paged
			? t(
					'跨页浏览时不估算全站自建占比和节省金额。云端用量取本站 Analytics，可能延迟。',
					'Site-wide savings and self-hosted share are hidden in paged views. Site Analytics can lag.'
				)
			: t(
					'自建按公网媒体端口计数，含传输开销，不重复加隧道。云端取本站 Analytics，可能延迟。节省额按账号当前额度模拟。',
					'Self-hosted counters include transport overhead and exclude duplicate tunnel hops. Site Analytics can lag. Savings use the account allowance.'
				)
	);
	if (partial || cloud == null)
		item(
			root,
			'small',
			t(
				'部分时段缺少计数或云端数据，仅显示已测数据。缺失数据用 — 表示。',
				'Partial coverage. Figures cover measured intervals only. Dashes indicate missing data.'
			),
			'ops-warning'
		);
	item(
		root,
		'small',
		t('P2P 已结束通话时长与发起次数', 'P2P completed minutes and starts') +
			' · ' +
			(act ? pretty(sum(days, 'seconds') / 60) + ' min / ' + sum(days, 'direct') : '—') +
			' · ' +
			t(
				'直连流量不计入中继。实时人数按心跳估计。',
				'Direct bytes excluded. Live counts use heartbeats.'
			)
	);
	if (data.mode === 'hybrid')
		item(
			root,
			'p',
			t(
				'自建无可用路径时才考虑云端。距保护线余量（纯语音 / 视频和共享）',
				'Cloud only when self-hosted paths are unavailable. Margin to cutoff (voice / video and sharing)'
			) +
				' · ' +
				(data.account
					? ['audio', 'gallery']
							.map((scenario) =>
								bytes(
									Math.max(
										0,
										cloudLimitGB(data, scenario) * gb -
											data.account.turnBytes -
											data.account.sfuBytes
									)
								)
							)
							.join(' / ')
					: '—')
		);
	if (data.siteDaily?.length) {
		const details = item(root, 'details');
		item(
			details,
			'summary',
			paged
				? t('本页节点与全站云端流量 · UTC', 'Page nodes and site cloud traffic · UTC')
				: t('逐日对账 · 本站 UTC', 'Daily reconciliation · site UTC')
		);
		table(
			details,
			[
				t('日期', 'Date'),
				scoped(t('自建 TURN', 'Local TURN')),
				scoped(t('自建 SFU', 'Local SFU')),
				'Cloudflare TURN',
				'Cloudflare SFU',
			],
			[...data.siteDaily].reverse().map((day) => {
				const values = nodes
					.map((n) => n.history?.days?.[Math.floor(Date.parse(day.date) / DAY)])
					.filter((v) => v?.metered);
				return [
					day.date,
					values.length ? bytes(sum(values, 'turn')) : '—',
					values.length ? bytes(sum(values, 'sfu')) : '—',
					bytes(day.turnBytes),
					bytes(day.sfuBytes),
				];
			})
		);
	}
	item(root, 'h2', scoped(t('服务器资源与出站', 'Resources and infrastructure')));
	const utc = new Date(),
		today = Math.floor(utc.getTime() / DAY),
		start = today - utc.getUTCDate() + 1;
	const hostRows = [];
	for (const n of nodes) {
		if (!n.ok) {
			hostRows.push([n.id, t('离线', 'Offline'), ...Array(8).fill('—')]);
			continue;
		}
		const c = n.current || {};
		const week = Object.entries(n.history?.days || {})
			.filter(([d]) => Number(d) >= today - 6)
			.map(([, v]) => v);
		const fmt = (v) => (v == null ? '—' : pretty(v) + '%');
		const add = (label, prefix, tx, monthly, monthlyCap) => {
			const rate = prefix ? 'originOutMbps' : 'outMbps';
			const rateIn = prefix ? 'originInMbps' : 'inMbps';
			const out = c[rate];
			hostRows.push([
				n.id + ' · ' + label,
				fmt(c[prefix ? 'originCpu' : 'cpu']),
				fmt(c[prefix ? 'originMemory' : 'memory']),
				pretty(c[rateIn]),
				pretty(out),
				bytes(n.history?.days?.[today]?.[tx]),
				week.some((r) => r[tx] != null) ? bytes(sum(week, tx)) : '—',
				bytes(monthly * gb),
				monthlyCap ? bytes(monthlyCap * gb) : t('不限', 'Open'),
				monthlyCap && out > 0
					? pretty((Math.max(0, monthlyCap - monthly) * 8000) / out / 3600) + 'h'
					: '—',
			]);
		};
		add(
			n.combined ? t('入口 + 源站', 'Edge + SFU') : t('入口', 'Edge'),
			'',
			'tx',
			n.usedGB,
			n.limitGB
		);
		if (!n.combined)
			add(t('源站', 'Origin'), 'origin', 'originTx', n.originUsedGB, n.originLimitGB);
	}
	table(
		root,
		[
			t('主机', 'Server'),
			'CPU',
			t('内存', 'RAM'),
			'↓ Mbps',
			'↑ Mbps',
			t('今日', 'Today'),
			'7d',
			t('本月', 'Month'),
			t('月上限', 'Cap'),
			t('按当前速率', 'At current rate'),
		],
		hostRows
	);
	item(
		root,
		'small',
		t(
			'时间按 UTC。分离节点按服务网卡计量，合设节点仅计公网媒体端口。服务器流量不能相加当作业务流量。',
			'UTC. Dedicated nodes use service interfaces. Combined nodes count public media ports. Do not add infrastructure hops to delivery totals.'
		)
	);
	item(root, 'h2', scoped(t('节点运行版本与月末预测', 'Node builds and month-end forecast')));
	const estimates = nodes
		.filter((n) => n.ok)
		.map((n) => {
			const p = forecast(n);
			const traffic = Object.entries(n.history?.days || {})
				.filter(([d]) => Number(d) >= start)
				.map(([, v]) => v);
			return [
				n.id,
				n.verified ? t('摘要匹配', 'Matched') : t('未核实', 'Unverified'),
				n.maintenance ? t('维护', 'Maintenance') : n.state,
				n.bridges?.incoming ?? '—',
				n.bridges?.outgoing ?? '—',
				bytes(sum(traffic, 'bridge')),
				p.estimate == null ? '—' : bytes(p.estimate * gb) + (p.provisional ? ' *' : ''),
				p.daysLeft == null ? '—' : pretty(p.daysLeft),
			];
		});
	table(
		root,
		[
			t('线路', 'Path'),
			t('媒体版本', 'Release'),
			t('接入', 'Admission'),
			t('级联入站', 'Imports'),
			t('级联出站', 'Exports'),
			t('本月级联', 'Bridge traffic'),
			t('预计月末', 'Projection'),
			t('剩余天数', 'Days left'),
		],
		estimates
	);
	item(
		root,
		'small',
		(paged
			? t('全站级联会议 ', 'Site cascaded meetings ')
			: t('当前级联会议 ', 'Cascaded meetings ')) +
			(act?.cascaded ?? '—') +
			t(
				' · 级联流量单列，不重复计入参会端交付量。预测结合近 7 天和近 24 小时。* 完整样本不足三天。',
				' · Bridge traffic excludes duplicate delivery. Forecasts use recent days and hours. * Fewer than three full days.'
			)
	);
	chart(root, nodes, t, scoped);
	item(root, 'h2', scoped(t('线路健康与可用容量', 'Health and spare capacity')));
	const rows = nodes
		.filter((n) => n.ok)
		.map((n) => {
			const history = Object.entries(n.history?.days || {})
				.filter(([d]) => Number(d) >= start)
				.map(([, v]) => v);
			const checks = sum(history, 'checks');
			const availability = (enabled, key) =>
				enabled !== false && checks ? pretty((sum(history, key) / checks) * 100) + '%' : '—';
			const available =
				n.state === 'active' &&
				!n.exhausted &&
				n.sfu &&
				!n.originExhausted &&
				n.originState === 'active' &&
				n.load < 1;
			const seats = available
				? Math.max(
						0,
						Math.min(
							Math.floor((n.maxSessions - n.sessions) / 2),
							Math.floor((n.capacity - n.mbps) / 3)
						)
					)
				: 0;
			const r = act?.nodes?.[n.id] ? [act.nodes[n.id]] : routes.filter((r) => r.path === n.id);
			return [
				n.id,
				n.turnEnabled === false ? '—' : n.turn ? '✓' : '×',
				n.sfuEnabled === false ? '—' : n.sfu ? '✓' : '×',
				act ? sum(r, 'rooms') : '—',
				act ? sum(r, 'people') : '—',
				Math.round(n.ms) + ' / ' + Math.round(n.privateMs || 0),
				pretty(n.jitter),
				pretty(n.loss) + '%',
				availability(n.sfuEnabled, 'up') + ' / ' + availability(n.turnEnabled, 'turnUp'),
				(n.sfuEnabled !== false ? sum(history, 'faults') : 0) +
					(n.turnEnabled !== false ? sum(history, 'turnFaults') : 0),
				seats,
			];
		});
	table(
		root,
		[
			t('线路', 'Path'),
			'TURN',
			'SFU',
			t('会议', 'Rooms'),
			t('人数', 'People'),
			t('控制 / 内网 ms', 'Control / LAN ms'),
			t('抖动 ms', 'Jitter ms'),
			t('丢包', 'Loss'),
			t('可用率 SFU / TURN', 'Availability SFU / TURN'),
			t('故障', 'Faults'),
			t('可增人数', 'Spare seats'),
		],
		rows
	);
	item(
		root,
		'small',
		t(
			'按每人 2 个 SFU 会话、3 Mbps 估算，实际受订阅数和画质影响。可用率只覆盖有采样的时间。',
			'Estimate uses two sessions and 3 Mbps per person. Availability covers sampled intervals only.'
		)
	);
	const labels = {
		cascade: t('启用跨区级联', 'Cascade started'),
		consolidate: t('合并到单节点', 'Consolidated'),
		bridge: t('级联回退', 'Bridge fallback'),
		maintenance: t('滚动维护', 'Maintenance'),
		quality: t('参会端实测改善', 'Better participant path'),
		unreachable: t('健康检查失败', 'Health check'),
		off: t('人工停用', 'Disabled'),
		limit: t('流量上限', 'Traffic limit'),
		budget: t('云端保护线', 'Cloud cutoff'),
		fallback: t('自建不可用', 'No local route'),
		ended: t('无可用备用', 'No fallback'),
	};
	const log = act?.events || [];
	item(root, 'h2', t('切换与云端回退 · UTC', 'Switches and fallback · UTC'));
	if (log.length)
		table(
			root,
			[
				t('小时', 'Hour'),
				t('类型', 'Mode'),
				t('路径', 'Path'),
				t('原因', 'Reason'),
				t('次数', 'Count'),
			],
			log
				.slice(0, 18)
				.map((r) => [
					new Date(r.hour * 3600000).toISOString().slice(0, 13).replace('T', ' '),
					r.kind.toUpperCase(),
					(r.reason === 'fallback' ? '—' : r.from) + ' → ' + (r.reason === 'ended' ? '—' : r.to),
					labels[r.reason] || '—',
					r.count,
				])
		);
	else
		item(
			root,
			'small',
			act ? t('暂无切换记录', 'No switches recorded') : t('暂无路由统计', 'Route data unavailable')
		);
}
