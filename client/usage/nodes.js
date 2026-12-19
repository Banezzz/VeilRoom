import { standbySeats } from '../../shared/standby.js';
import { bytes } from './operations.js';
// Track only fields edited by this operator. Unedited limits always follow the
// latest snapshot, even when another operator changes a different field.
function bindDraft(form, controls, drafts, id, t) {
	const fields = drafts.get(id) || new Map();
	const status = document.createElement('span');
	status.setAttribute('role', 'status');
	const reset = document.createElement('button');
	reset.type = 'button';
	reset.textContent = t('放弃修改', 'Discard changes');
	form.append(status, reset);
	const current = new Map();
	const render = () => {
		const differences = [];
		for (const [input, { name, value, label }] of current) {
			const field = fields.get(name);
			if (field && field.base !== value)
				differences.push(label + ' · ' + value + ' → ' + input.value);
		}
		reset.hidden = status.hidden = !fields.size;
		status.textContent = differences.length
			? t(
					'线上配置已变化，提交前请核对当前值与草稿。',
					'Live values changed. Check current values against your draft. '
				) + differences.join(' / ')
			: t('尚未提交，刷新将保留本页修改。', 'Unsaved changes will survive dashboard refreshes.');
		if (fields.size) drafts.set(id, fields);
		else drafts.delete(id);
	};
	for (const [name, input] of controls) {
		input.dataset.nodeField = id + '/' + name;
		const value = input.value;
		current.set(input, { name, value, label: input.parentElement.firstChild.textContent });
		const field = fields.get(name);
		if (field && value === field.value) fields.delete(name);
		else if (field) input.value = field.value;
		const update = () => {
			if (input.value === value) fields.delete(name);
			else fields.set(name, { base: fields.get(name)?.base ?? value, value: input.value });
			render();
		};
		input.addEventListener('input', update);
		input.addEventListener('change', update);
	}
	reset.onclick = () => {
		for (const [input, { value }] of current) input.value = value;
		fields.clear();
		render();
		controls.get('state').focus();
	};
	render();
}

// Only opaque pool IDs and aggregate health reach the operator console.
export function nodePanel(container, snapshot, t, submit, drafts = new Map()) {
	const nodes = snapshot?.nodes;
	container.hidden = !nodes?.length;
	if (container.hidden) {
		container.replaceChildren();
		delete container.dataset.configuration;
		return;
	}
	// A metrics poll must not replace the focused editor, even during IME input.
	// Rebuild only when the topology, editable policy or language changes.
	const configuration = JSON.stringify([
		t('zh', 'en'),
		snapshot.mode,
		nodes.map((n) => [
			n.id,
			n.ok,
			n.state,
			n.weight,
			n.maxSessions,
			n.capacity,
			n.limitGB,
			n.combined,
			n.originState,
			n.originLimitGB,
		]),
	]);
	const refresh = container.dataset.configuration === configuration;
	const focused =
		container.contains(document.activeElement) && document.activeElement?.dataset.nodeField;
	if (!refresh) {
		container.replaceChildren();
		container.dataset.configuration = configuration;
	}
	const add = (parent, tag, text) => {
		const e = document.createElement(tag);
		e.textContent = text;
		parent.append(e);
		return e;
	};
	if (!refresh) {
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
	}
	const existing = container.querySelectorAll('article');
	for (const [index, n] of nodes.entries()) {
		const card = refresh ? existing[index] : add(container, 'article', '');
		const metrics = document.createDocumentFragment();
		add(
			metrics,
			'h3',
			n.id +
				(n.region ? ' · ' + n.region : '') +
				' · ' +
				(n.ok ? (n.exhausted ? t('保护线生效', 'Guard active') : n.state) : t('不可用', 'Offline'))
		);
		if (!n.ok) {
			card.replaceChildren(metrics);
			continue;
		}
		const number = (v) => v.toFixed(1);
		const days = new Date().getUTCDate();
		const remaining = n.limitGB ? Math.max(0, n.limitGB - n.usedGB) : null;
		const forecast =
			remaining !== null && n.usedGB > 0 ? number((days * remaining) / n.usedGB) : '—';
		const rate =
			remaining !== null && n.mbps > 0.01 ? number((remaining * 8) / (n.mbps * 3.6)) : '—';
		const current = n.current || {};
		const pct = (v) => (Number.isFinite(v) ? v + '%' : '—');
		const gate = (load, enabled) =>
			!enabled ? '—' : load >= 1 ? t('暂停', 'Paused') : t('正常', 'OK');
		const cpuLabel = (scoped) =>
			scoped ? t('配额占用', 'quota usage') : t('进程 CPU', 'process CPU');
		const data = [
			[
				t('服务', 'Services'),
				[n.turn ? 'TURN' : '', n.sfu ? 'SFU' : ''].filter(Boolean).join(' + ') || '—',
			],
			[t('会议 / 会话与凭据', 'SFU rooms / sessions and leases'), n.rooms + ' / ' + n.sessions],
			[t('控制延迟 / UDP 抖动', 'Control RTT / UDP jitter'), n.ms + ' / ' + n.jitter + ' ms'],
			[t('UDP 探测丢包率', 'UDP probe loss'), number(n.loss) + '%'],
			...(n.turnLoad === undefined
				? [[t('旧版负载 / 核', 'Legacy load per CPU'), number(n.load)]]
				: [
						[
							t('负载保护 · TURN / SFU', 'CPU guard · TURN / SFU'),
							gate(n.turnLoad, n.turn) + ' / ' + gate(n.load, n.sfu),
						],
						[
							t('宿主 CPU · 入口 / SFU', 'Host CPU · gateway / SFU'),
							pct(current.cpu) + ' / ' + pct(current.sfuHostCpu),
						],
						[t('入口 ', 'Gateway ') + cpuLabel(current.edgeScoped), pct(current.edgeCpu)],
						['SFU ' + cpuLabel(current.sfuScoped), pct(current.sfuCpu)],
						[
							t('事件循环 · 入口 / SFU', 'Event loop · gateway / SFU'),
							pct(current.edgeLoop) + ' / ' + pct(current.sfuLoop),
						],
					]),
			[
				t('可预留人数 · 首条 / 大会第二条', 'Reserve seats · first / second for 12+'),
				standbySeats(n) + ' / ' + standbySeats(n, true),
			],
			...(current.sfuWorkers
				? [
						[t('SFU 实例数', 'SFU instances'), String(current.sfuWorkers)],
						[
							t('各实例会话数', 'Sessions per instance'),
							current.workerSessions?.join(' / ') || '—',
						],
						[
							t('各实例事件循环', 'Event loop per instance'),
							current.workerLoops?.map(pct).join(' / ') || '—',
						],
					]
				: []),
			[t('当前出口', 'Current egress'), bytes(n.mbps * 125000) + '/s'],
			[t('本月出站', 'Month to date'), bytes(n.usedGB * 1e9)],
			[t('预计剩余天数', 'Estimated days left'), forecast],
			[t('当前速率下剩余小时', 'Hours at current rate'), rate],
		];
		const dl = add(metrics, 'dl', '');
		dl.className = 'metrics';
		for (const [name, value] of data) {
			const row = add(dl, 'div', '');
			add(row, 'dt', name);
			add(row, 'dd', value);
		}
		if (refresh) {
			card.querySelector('h3').remove();
			card.querySelector('dl').remove();
			card.prepend(metrics);
			for (const button of card.querySelectorAll('button:not([type="button"])'))
				button.disabled = false;
			continue;
		}
		card.append(metrics);
		if (!n.combined && n.originLimitGB !== undefined) {
			const origin = add(card, 'form', '');
			origin.className = 'node-policy origin-policy';
			const st = add(add(origin, 'label', t('源站状态', 'SFU state')), 'select');
			for (const [v, label] of [
				['active', t('接入', 'Active')],
				['drain', t('排空', 'Drain')],
				['off', t('停用', 'Off')],
			])
				add(st, 'option', label).value = v;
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
			bindDraft(
				origin,
				new Map([
					['state', st],
					['limitGB', cap],
				]),
				drafts,
				'origin/' + n.id,
				t
			);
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
			add(state, 'option', label).value = key;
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
		bindDraft(form, new Map([['state', state], ...inputs]), drafts, 'node/' + n.id, t);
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
	if (!refresh && focused) {
		const control = Array.from(container.querySelectorAll('[data-node-field]')).find(
			(e) => e.dataset.nodeField === focused
		);
		control?.focus({ preventScroll: true });
	}
}
