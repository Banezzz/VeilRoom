import { getCurrentLanguage } from './util.i18n.js';
import { confirmDialog } from './util.dialog.js';
import '../css/meeting-board.css';

const palette = ['#263448', '#e45423', '#087f73', '#4454ce', '#b03388', '#ffffff'];
const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);

// The current canvas is the entire board. Do not retain a stroke log, upload
// snapshots, or replay material from before a participant joined.
export function meetingBoard({ send, isHost, onChange }) {
	const canvas = document.createElement('canvas');
	canvas.width = 1280;
	canvas.height = 720;
	canvas.setAttribute('aria-label', t('共享白板', 'Shared whiteboard'));
	const ctx = canvas.getContext('2d');
	if (!ctx) return null;
	function reset() {
		ctx.fillStyle = 'white';
		ctx.fillRect(0, 0, canvas.width, canvas.height);
	}
	reset();
	let dialog,
		color = 0,
		points = [],
		pointer,
		timer;
	function receive(data, host) {
		if (data?.clear === true) {
			if (host) reset();
			return;
		}
		const { ink, xy } = data || {};
		if (
			!Number.isInteger(ink) ||
			ink < 0 ||
			ink >= palette.length ||
			!Array.isArray(xy) ||
			xy.length < 4 ||
			xy.length > 128 ||
			xy.length % 2 ||
			xy.some((n) => !Number.isInteger(n) || n < 0 || n > 1280)
		)
			return;
		ctx.strokeStyle = palette.at(ink);
		ctx.lineWidth = ink === 5 ? 24 : 4;
		ctx.lineCap = ctx.lineJoin = 'round';
		ctx.beginPath();
		ctx.moveTo(xy[0], xy[1]);
		for (let i = 2; i < xy.length; i += 2) ctx.lineTo(xy.at(i), xy.at(i + 1));
		ctx.stroke();
	}
	function flush() {
		clearTimeout(timer);
		timer = null;
		if (points.length >= 4) send({ ink: color, xy: points });
		points = points.slice(-2);
	}
	function finish() {
		flush();
		pointer = null;
		points = [];
	}
	function draw(e) {
		if (e.pointerId !== pointer) return;
		const box = canvas.getBoundingClientRect();
		const x = Math.round(Math.min(1280, Math.max(0, ((e.clientX - box.left) * 1280) / box.width)));
		const y = Math.round(Math.min(720, Math.max(0, ((e.clientY - box.top) * 720) / box.height)));
		if (!points.length) points.push(x, y);
		points.push(x, y);
		receive({ ink: color, xy: points.slice(-4) });
		if (points.length >= 128) flush();
		else if (!timer) timer = setTimeout(flush, 90);
	}
	canvas.onpointerdown = (e) => {
		if (pointer !== null && pointer !== undefined) return;
		canvas.setPointerCapture(e.pointerId);
		pointer = e.pointerId;
		draw(e);
	};
	canvas.onpointermove = draw;
	canvas.onlostpointercapture = finish;
	function close() {
		if (!dialog) return;
		finish();
		dialog.onclose = null;
		dialog.close();
		dialog.remove();
		dialog = null;
		onChange(false);
	}
	function toggle() {
		if (dialog) return close();
		dialog = document.createElement('dialog');
		dialog.className = 'meeting-board';
		dialog.innerHTML = `<header><b>${t('加密白板', 'Encrypted whiteboard')}</b><button type="button">${t('收起', 'Close')}</button></header>
			<p>${t('只在本次会议内同步新笔迹。新加入的成员看不到此前内容。', 'Only live strokes are shared. Late arrivals do not see earlier drawings.')}</p>
			<footer></footer>`;
		dialog.querySelector('header button').onclick = close;
		const footer = dialog.querySelector('footer');
		dialog.insertBefore(canvas, footer);
		palette.forEach((hex, i) => {
			const button = document.createElement('button');
			button.type = 'button';
			button.setAttribute(
				'aria-label',
				t(
					['深蓝', '橙色', '绿色', '蓝色', '紫色', '橡皮擦'].at(i),
					['Navy', 'Orange', 'Green', 'Blue', 'Purple', 'Eraser'].at(i)
				)
			);
			button.setAttribute('aria-pressed', String(color === i));
			if (i === 5) button.textContent = t('擦除', 'Erase');
			else button.style.backgroundColor = hex;
			button.onclick = () => {
				finish();
				color = i;
				footer.querySelector('[aria-pressed=true]')?.setAttribute('aria-pressed', 'false');
				button.setAttribute('aria-pressed', 'true');
			};
			footer.append(button);
		});
		if (isHost()) {
			const clear = document.createElement('button');
			clear.type = 'button';
			clear.textContent = t('清空', 'Clear');
			clear.onclick = async () => {
				if (!isHost()) return;
				const ok = await confirmDialog({
					title: t('清空白板', 'Clear whiteboard'),
					message: t('确认清空当前会议中所有人的白板画面吗？', 'Clear the whiteboard for everyone in this meeting?'),
					confirmLabel: t('清空', 'Clear'),
					danger: true,
				});
				if (ok && isHost()) {
					finish();
					reset();
					send({ clear: true });
				}
			};
			footer.append(clear);
		}
		document.body.append(dialog);
		dialog.onclose = close;
		dialog.showModal();
		onChange(true);
	}
	return {
		toggle,
		receive,
		close,
		destroy() {
			close();
			clearTimeout(timer);
			canvas.width = canvas.height = 0;
		},
	};
}
