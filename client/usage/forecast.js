const day = 86400000;
const GB = 1e9;
export function forecast(node, now = Date.now()) {
	const date = new Date(now),
		today = Math.floor(now / day),
		elapsed = now / day - today;
	const next = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
	const rows = Object.entries(node.history?.days || {}).filter(
		([d, v]) => +d < today && +d >= today - 7 && v.intervals >= 14400
	);
	const current = node.history?.days?.[today];
	// For the first day use only actually observed time and mark the estimate provisional.
	const hours = Object.entries(node.history?.hours || {}).filter(
		([h, v]) => +h >= now / 3600000 - 24 && v.intervals > 0
	);
	const duration = hours.reduce((sum, [, row]) => sum + row.intervals * 5, 0);
	const pace =
		duration >= 300 ? (hours.reduce((v, [, r]) => v + r.tx, 0) / duration) * 86400 : null;
	const mean = rows.length ? rows.reduce((v, [, r]) => v + r.tx, 0) / rows.length : null;
	const rate = mean == null ? pace : pace == null ? mean : 0.7 * mean + 0.3 * pace;
	const estimate = rate == null ? null : node.usedGB + ((rate / GB) * (next - now)) / day;
	const spike = mean != null && elapsed > 0.05 && current?.tx > Math.max(GB, mean * elapsed * 2);
	return {
		estimate,
		spike,
		provisional: rows.length < 3,
		daysLeft:
			node.limitGB && rate > 0 ? (Math.max(0, node.limitGB - node.usedGB) * GB) / rate : null,
	};
}
export function incidents(nodes, t, now = Date.now()) {
	const warnings = [];
	for (const n of nodes || []) {
		const add = (zh, en) => warnings.push(n.id + ' · ' + t(zh, en));
		if (!n.ok) {
			add('入口无响应', 'Unreachable gateway');
			continue;
		}
		if (n.maintenance || n.state === 'off') continue;
		// Reports from older deployments omit capabilities. Keep those warnings conservative.
		if ((n.turnEnabled !== false && !n.turn) || (n.sfuEnabled !== false && !n.sfu))
			add('媒体探测失败', 'Media probe failed');
		if (!n.verified) add('运行版本未核实', 'Unverified media release');
		if (!n.current?.measured) add('出站计数中断', 'Egress counters stale');
		if (n.exhausted || (n.sfuEnabled !== false && n.originExhausted))
			add('已达保护线', 'Usage limit reached');
		if (n.sfuEnabled !== false && (n.loss >= 5 || n.jitter >= 60))
			add('链路丢包或抖动异常', 'Elevated loss or jitter');
		if (n.sessions >= n.maxSessions || n.mbps >= n.capacity * 0.9)
			add('接近接入上限', 'Capacity pressure');
		const prediction = forecast(n, now);
		if (prediction.spike) add('今日流量异常增长', 'Traffic spike');
		if (n.limitGB && prediction.estimate >= n.limitGB)
			add('预计本月超出保护线', 'Projected monthly overrun');
	}
	return warnings;
}
