import { bytes } from './operations.js';
// Only opaque pool IDs and aggregate health reach the operator console.
export function nodePanel(container, snapshot, t, submit) {
	container.replaceChildren();
	const nodes = snapshot?.nodes;
	container.hidden = !nodes?.length;
	if (container.hidden) return;
	const add = (parent, tag, text) => {
		const e = document.createElement(tag);
		e.textContent = text;
		parent.append(e);
		return e;
	};
	add(container, 'h2', t('自建媒体池', 'Self-hosted media pool'));
	add(
		container,
		'p',
		t(
			'用量为服务网卡或公网媒体端口 UTC 月累计估算。延迟为控制探测，抖动与丢包来自私网 UDP 探测，不能替代端到端测量。',
			'UTC monthly estimates use service interfaces or public media ports. Latency measures control probes. Jitter and loss measure private UDP probes, not participant links.'
		)
	);
	if (snapshot.mode === 'hybrid')
		add(
			container,
			'p',
			t(
				'优先自建，云端保护上限为站点设置与 900 GB 中的较小值。',
				'Self-hosted first. Cloud cutoff is the lower of 900 GB and your site limit.'
			)
		);
	for (const n of nodes) {
		const card = add(container, 'article', '');
		add(
			card,
			'h3',
			n.id +
				' · ' +
				(n.ok ? (n.exhausted ? t('保护线生效', 'Guard active') : n.state) : t('不可用', 'Offline'))
		);
		if (!n.ok) continue;
		const number = (v) => v.toFixed(1);
		const days = new Date().getUTCDate();
		const remaining = n.limitGB ? Math.max(0, n.limitGB - n.usedGB) : null;
		const forecast =
			remaining !== null && n.usedGB > 0 ? number((days * remaining) / n.usedGB) : '—';
		const rate =
			remaining !== null && n.mbps > 0.01 ? number((remaining * 8) / (n.mbps * 3.6)) : '—';
		const data = [
			[
				t('服务', 'Services'),
				[n.turn ? 'TURN' : '', n.sfu ? 'SFU' : ''].filter(Boolean).join(' + ') || '—',
			],
			[t('会议 / 会话与凭据', 'SFU rooms / sessions and leases'), n.rooms + ' / ' + n.sessions],
			[t('控制延迟 / UDP 抖动', 'Control RTT / UDP jitter'), n.ms + ' / ' + n.jitter + ' ms'],
			[t('UDP 探测丢包率', 'UDP probe loss'), number(n.loss) + '%'],
			[t('系统负载 / 核', 'Load per CPU'), number(n.load)],
			[t('当前出口', 'Current egress'), bytes(n.mbps * 125000) + '/s'],
			[t('本月出站', 'Month to date'), bytes(n.usedGB * 1e9)],
			[t('预计剩余天数', 'Estimated days left'), forecast],
			[t('当前速率下剩余小时', 'Hours at current rate'), rate],
		];
		const dl = add(card, 'dl', '');
		dl.className = 'metrics';
		for (const [name, value] of data) {
			const row = add(dl, 'div', '');
			add(row, 'dt', name);
			add(row, 'dd', value);
		}
		if (!n.combined && n.originLimitGB !== undefined) {
			const origin = add(card, 'form', null, 'node-policy origin-policy');
			const st = add(add(origin, 'label', t('源站状态', 'SFU state')), 'select');
			for (const [v, label] of [
				['active', t('接入', 'Active')],
				['drain', t('排空', 'Drain')],
				['off', t('停用', 'Off')],
			])
				st.add(new Option(label, v));
			st.value = n.originState;
			const cap = add(
				add(origin, 'label', t('源站月上限 GB（0 不限）', 'SFU monthly GB (0 unlimited)')),
				'input'
			);
			Object.assign(cap, {
				type: 'number',
				min: 0,
				max: 1000000,
				required: true,
				value: n.originLimitGB,
			});
			const btn = add(origin, 'button', t('更新源站', 'Update SFU'));
			origin.onsubmit = async (e) => {
				e.preventDefault();
				if (
					!window.confirm(
						n.id +
							' SFU · ' +
							st.value +
							' / ' +
							cap.value +
							' GB · ' +
							t('停用可能中断通话，确认？', 'Disabling may interrupt calls. Continue?')
					)
				)
					return;
				btn.disabled = true;
				try {
					await submit({ id: n.id, origin: true, state: st.value, limitGB: cap.valueAsNumber });
				} finally {
					btn.disabled = false;
				}
			};
			card.append(origin);
		}
		const form = add(card, 'form', '');
		form.className = 'node-policy';
		const state = add(add(form, 'label', t('接入状态', 'Admission')), 'select', '');
		for (const [key, label] of [
			['active', t('正常', 'Active')],
			['drain', t('仅存量', 'Drain')],
			['off', t('停用', 'Off')],
		])
			state.add(new Option(label, key));
		state.value = n.state;
		const fields = [
			['weight', t('权重', 'Weight'), 1, 10],
			['maxSessions', t('会话上限', 'Max sessions'), 1, 64],
			['capacity', t('新接入保护线 (Mbps)', 'Admission limit (Mbps)'), 1, 100000],
			['limitGB', t('月保护线 GB（0 不限）', 'Monthly GB (0 unlimited)'), 0, 1000000],
		];
		const inputs = new Map();
		for (const [name, label, min, max] of fields) {
			const input = add(add(form, 'label', label), 'input', '');
			Object.assign(input, {
				type: 'number',
				required: true,
				min,
				max,
				step: '1',
				value: Reflect.get(n, name),
			});
			inputs.set(name, input);
		}
		const button = add(form, 'button', t('审核变更', 'Review changes'));
		button.type = 'submit';
		button.className = 'primary';
		form.onsubmit = async (e) => {
			e.preventDefault();
			const edit = {
				id: n.id,
				state: state.value,
				...Object.fromEntries([...inputs].map(([key, f]) => [key, f.valueAsNumber])),
			};
			if (
				!window.confirm(
					n.id +
						' · ' +
						state.selectedOptions[0].text +
						'\n' +
						fields.map(([key, label]) => label + ' → ' + Reflect.get(edit, key)).join('\n') +
						'\n' +
						t('停用会中断会议。确定应用？', 'Turning off may interrupt calls. Apply?')
				)
			)
				return;
			button.disabled = true;
			try {
				await submit(edit);
			} finally {
				button.disabled = false;
			}
		};
	}
}
