// Only coarse RTCStats fields reach the UI. Never pass candidates or host labels.
export function diagnosis(report, zh) {
	const t = (a, b) => (zh ? a : b);
	if (!report) return '';
	if (report.quality === 'reconnecting') return t('正在重建媒体连接', 'Reconnecting media');
	if (report.uplinkLoss >= 5 || (report.availableKbps > 0 && report.availableKbps < 220))
		return t('上行受限，已优先保留语音', 'Uplink constrained · voice prioritized');
	if (report.loss >= 3)
		return t('接收丢包偏高，可能出现断音', 'Incoming packet loss can interrupt audio');
	if (report.jitter >= 40) return t('到达时间波动，可能卡顿', 'Arrival jitter can cause stalls');
	if (report.cameraStalled || report.screenStalled)
		return t('已收到数据，画面尚未解码', 'Packets arriving without new decoded video');
	if (report.rtt >= 230) return t('往返耗时偏长', 'High round-trip time');
	return t('连接稳定', 'Stable');
}
export function liveSummary(state, zh) {
	const rows = (state.participants || []).map((p) => p.quality).filter(Boolean);
	if (!rows.length) return zh ? '等待通话数据…' : 'Waiting for call data…';
	const worst = rows.reduce((a, b) => (rank(a) > rank(b) ? a : b));
	const t = (a, b) => (zh ? a : b);
	const mode = state.mode === 'direct' ? 'P2P' : state.mode === 'relay' ? 'TURN' : 'SFU';
	const parts = [
		mode,
		diagnosis(worst, zh),
		t('往返 ', 'RTT ') + Math.round(worst.rtt || 0) + ' ms',
		t('抖动 ', 'Jitter ') + Math.round(worst.jitter || 0) + ' ms',
		t('接收丢包 ', 'Receive loss ') + (worst.loss || 0) + '%',
		t('发送丢包 ', 'Send loss ') + (worst.uplinkLoss || 0) + '%',
		t('接收 ', 'Download ') + Math.round(rows.reduce((n, r) => n + (r.bitrate || 0), 0)) + ' kbps',
	];
	// Mesh has one sender per peer. Every SFU report repeats the shared publisher rate.
	const upload =
		state.mode === 'sfu' ? worst.uplink : rows.reduce((n, r) => n + (r.uplink || 0), 0);
	if (upload) parts.push(t('发送 ', 'Upload ') + Math.round(upload) + ' kbps');
	if (worst.width)
		parts.push(worst.width + ' × ' + worst.height + ' · ' + Math.round(worst.fps || 0) + ' fps');
	if (worst.layer === 'preview') parts.push(t('低带宽画面', 'Preview layer'));
	if (worst.screenWidth)
		parts.push(t('共享 ', 'Presentation ') + worst.screenWidth + ' × ' + worst.screenHeight);
	return parts.join(' · ');
}
function rank(q) {
	return (
		(q.quality === 'reconnecting' ? 10000 : 0) +
		(q.rtt || 0) +
		(q.loss || 0) * 40 +
		(q.uplinkLoss || 0) * 30 +
		(q.jitter || 0) * 5
	);
}
export function selectSpeaker(peers, selected, pinned, now, holdUntil = 0) {
	const choices = Array.from(peers).filter((p) => p.video);
	const current = choices.find((p) => p.id === selected);
	const stable = choices.filter((p) => p.speaking && !p.muted && now - p.speakingSince >= 520);
	return (
		choices.find((p) => p.id === pinned)?.id ||
		(now < holdUntil && current?.id) ||
		stable.find((p) => p === current)?.id ||
		// A short playout gap should not tear down the focused camera.
		(current && !current.muted && now - current.lastVoice < 1300 && current.id) ||
		stable[0]?.id ||
		current?.id ||
		choices[0]?.id ||
		null
	);
}
