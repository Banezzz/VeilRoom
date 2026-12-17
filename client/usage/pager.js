// A failed refresh must leave the pager pointing at the displayed snapshot.
export function validPage(data) {
	const page = data?.nodePage;
	if (page === undefined) return true;
	if (!page || !Array.isArray(data.nodes)) return false;
	const { number, size, total } = page;
	return (
		Number.isInteger(number) &&
		number > 0 &&
		size === 10 &&
		Number.isInteger(total) &&
		total > size &&
		total <= 1000 &&
		number <= Math.ceil(total / size) &&
		data.nodes.length === Math.min(size, total - (number - 1) * size)
	);
}

export function mountPager(before, load) {
	const root = document.createElement('div');
	root.className = 'node-pager row';
	root.hidden = true;
	const label = document.createElement('strong');
	label.setAttribute('aria-live', 'polite');
	const controls = document.createElement('div');
	const prev = document.createElement('button');
	const next = document.createElement('button');
	prev.type = next.type = 'button';
	const picker = document.createElement('select');
	controls.append(prev, picker, next);
	root.append(label, controls);
	before.before(root);
	prev.onclick = () => load(Number(picker.value) - 1);
	next.onclick = () => load(Number(picker.value) + 1);
	picker.onchange = () => load(Number(picker.value));
	return (page, t, busy) => {
		root.hidden = !page;
		if (!page) {
			picker.replaceChildren();
			label.textContent = '';
			return;
		}
		const { number, size, total } = page;
		const count = Math.ceil(total / size);
		const range = (number - 1) * size + 1 + '–' + Math.min(number * size, total);
		label.textContent = t(
			'节点 ' + range + ' · 共 ' + total + ' 个',
			'Nodes ' + range + ' of ' + total
		);
		prev.textContent = t('上一页', 'Previous');
		next.textContent = t('下一页', 'Next');
		picker.setAttribute('aria-label', t('节点页码', 'Node page'));
		if (picker.options.length !== count) {
			picker.replaceChildren();
			for (let i = 1; i <= count; i++) {
				const opt = document.createElement('option');
				opt.value = String(i);
				opt.textContent = i + ' / ' + count;
				picker.append(opt);
			}
		}
		picker.value = String(number);
		prev.disabled = busy || number === 1;
		next.disabled = busy || number === count;
		picker.disabled = busy;
	};
}
