import { getCurrentLanguage } from './util.i18n.js';
import { label } from './meeting-view-ui.js';

const colors = ['#ff4058', '#fce345', '#21e6c1', '#64afff'];
const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const SCALE = 65535;
const tools = [
	['laser', '激光笔', 'Laser pointer', 'M4 20l8-8m4 0v5m0-14v4m-5 1-3-3m12 8-2-2m0-3 3-3'],
	['pen', '画笔', 'Pen', 'M4 20l1-5L16 4q4-2 4 3L9 19zM14 6l4 4'],
	['arrow', '箭头', 'Arrow', 'M5 19 19 5M7 5h12v12'],
	['ellipse', '椭圆', 'Ellipse', 'M3 12a9 7 0 1 0 18 0a9 7 0 1 0-18 0'],
	['clear', '清空标注', 'Clear annotations', 'M4 6h16M6 6l1 15h10l1-15M10 6V3h4v3'],
	['pan', '返回浏览', 'Stop annotating', 'M5 5l14 14M19 5 5 19'],
];

function control([tool, , , d]) {
	const button = document.createElement('button');
	button.id = 'call-mark-' + tool;
	button.type = 'button';
	const caption = tool === 'laser' || tool === 'pen' ? '' : '<span class="call-mark-label"></span>';
	button.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="2" aria-hidden="true"><path d="${d}"/></svg>${caption}`;
	return button;
}
function paint(canvas, { tool, points, ink }) {
	const ctx = canvas.getContext('2d');
	if (!ctx) return;
	const x = (points[0] * canvas.width) / SCALE,
		y = (points[1] * canvas.height) / SCALE;
	const u = (points[2] * canvas.width) / SCALE,
		v = (points[3] * canvas.height) / SCALE;
	const hue = colors.at(ink);
	ctx.lineJoin = ctx.lineCap = 'round';
	ctx.strokeStyle = hue;
	ctx.lineWidth = 5;
	ctx.shadowBlur = 3;
	ctx.shadowColor = '#14171e';
	ctx.beginPath();
	if (tool === 'laser') {
		ctx.shadowColor = hue;
		ctx.shadowBlur = 14;
		ctx.arc(x, y, 11, 0, Math.PI * 2);
		ctx.fillStyle = 'white';
		ctx.fill();
	} else if (tool === 'ellipse') {
		ctx.ellipse(
			(x + u) / 2,
			(y + v) / 2,
			Math.abs(x - u) / 2,
			Math.abs(y - v) / 2,
			0,
			0,
			Math.PI * 2
		);
	} else {
		ctx.moveTo(x, y);
		for (let i = 2; i < points.length; i += 2)
			ctx.lineTo((points.at(i) * canvas.width) / SCALE, (points.at(i + 1) * canvas.height) / SCALE);
		if (tool === 'arrow') {
			const a = Math.atan2(v - y, u - x);
			const size = Math.min(32, Math.hypot(v - y, u - x) / 2);
			for (const offset of [-0.5, 0.5]) {
				ctx.moveTo(u, v);
				ctx.lineTo(u - size * Math.cos(a + offset), v - size * Math.sin(a + offset));
			}
		}
	}
	ctx.stroke();
}

export function createInk(get, video) {
	const content = get('content');
	const bar = get('presentation-tools');
	const row = document.createElement('div');
	row.id = 'call-draw-tools';
	row.hidden = true;
	bar.before(row);
	const ink = document.createElement('canvas');
	const transient = document.createElement('canvas');
	ink.className = 'call-ink';
	transient.className = 'call-ink call-marker';
	content.append(ink, transient);
	const buttons = new Map();
	let api,
		mode = 'pan',
		color = 0,
		stream,
		selected,
		page;
	let points = [],
		contact = null,
		flushId,
		fading,
		last = 0;
	const lasers = new Map();
	const toolsOpen = () => mode !== 'pan';
	const clear = (canvas) => canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);
	function finish() {
		points = [];
		contact = null;
		clearTimeout(flushId);
		flushId = null;
	}
	function clearLayers() {
		finish();
		clear(ink);
		clear(transient);
		clearTimeout(fading);
		lasers.clear();
	}
	function change(next) {
		finish();
		mode = next;
		row.hidden = !toolsOpen();
		transient.style.pointerEvents = toolsOpen() ? 'auto' : 'none';
		transient.style.cursor = mode === 'laser' ? 'none' : 'crosshair';
		for (const [name, button] of buttons)
			button.setAttribute('aria-pressed', String(mode === name));
		redraw();
	}
	function redraw() {
		clearTimeout(fading);
		clear(transient);
		const now = Date.now();
		for (const [id, laser] of lasers) {
			if (laser.until <= now) lasers.delete(id);
			else paint(transient, laser);
		}
		if (lasers.size) fading = setTimeout(redraw, 150);
		if (contact !== null && points.length >= 4)
			paint(transient, { tool: mode, points, ink: color });
	}
	for (const item of tools) {
		const button = control(item);
		const [name] = item;
		buttons.set(name, button);
		if (name === 'laser' || name === 'pen') bar.insertBefore(button, get('zoom-out'));
		else row.append(button);
		button.onclick = () => {
			if (name === 'clear') {
				if (page?.selfId === selected) api?.clearScreen();
				else clearLayers();
				return;
			}
			change(mode === name ? 'pan' : name);
		};
	}
	const palette = colors.map((hex, i) => {
		const swatch = document.createElement('button');
		swatch.type = 'button';
		swatch.className = 'call-swatch';
		swatch.style.setProperty('--color', hex);
		swatch.setAttribute('aria-pressed', String(i === color));
		swatch.onclick = () => {
			finish();
			color = i;
			palette.forEach((el, j) => el.setAttribute('aria-pressed', String(j === color)));
		};
		row.insertBefore(swatch, buttons.get('clear'));
		return swatch;
	});

	// Cover only the contained video. The two layers move inside the same scroll
	// surface as the zoomed image; the black letterbox is never a drawing target.
	function resize() {
		const w = video.videoWidth,
			h = video.videoHeight;
		if (!w || !h || !video.clientWidth || !video.clientHeight) return;
		const ratio = Math.min(video.clientWidth / w, video.clientHeight / h);
		for (const canvas of [ink, transient]) {
			Object.assign(canvas.style, {
				left: video.offsetLeft + (video.clientWidth - w * ratio) / 2 + 'px',
				top: video.offsetTop + (video.clientHeight - h * ratio) / 2 + 'px',
				width: w * ratio + 'px',
				height: h * ratio + 'px',
			});
			if (canvas.dataset.blank) {
				const stretch = 1600 / Math.max(w, h);
				canvas.width = Math.max(1, Math.round(w * stretch));
				canvas.height = Math.max(1, Math.round(h * stretch));
				delete canvas.dataset.blank;
			}
			canvas.hidden = false;
		}
	}
	if (window.ResizeObserver) new ResizeObserver(resize).observe(video);
	video.addEventListener('resize', resize);
	video.addEventListener('loadedmetadata', resize);
	function toPoint(e) {
		const rect = transient.getBoundingClientRect();
		const unit = (n) => Math.round(Math.max(0, Math.min(n, 1)) * SCALE);
		return [unit((e.clientX - rect.left) / rect.width), unit((e.clientY - rect.top) / rect.height)];
	}
	function flush() {
		clearTimeout(flushId);
		flushId = null;
		if (mode === 'pen' && points.length >= 4) {
			api?.mark(mode, points, color);
			points = points.slice(-2);
			redraw();
		}
	}
	function pointer(e) {
		if (!api || !toolsOpen() || !e.isPrimary) return;
		const pos = toPoint(e),
			now = performance.now();
		if (mode === 'laser') {
			if (e.type === 'pointerdown' || now - last >= 75) {
				last = now;
				api.mark(mode, pos, color);
			}
			return;
		}
		if (contact !== e.pointerId) return;
		if (mode === 'pen') {
			points.push(...pos);
			if (points.length >= 64) flush();
			else if (!flushId) flushId = setTimeout(flush, 100);
		} else points = [...points.slice(0, 2), ...pos];
		redraw();
	}
	transient.onpointerdown = (e) => {
		if (e.button !== 0 || !e.isPrimary) return;
		transient.setPointerCapture(e.pointerId);
		contact = e.pointerId;
		points = toPoint(e);
		pointer(e);
	};
	transient.onpointermove = pointer;
	transient.onpointerup = (e) => {
		if (contact !== e.pointerId) return;
		pointer(e);
		if (mode === 'pen') flush();
		else if (points.length === 4) api?.mark(mode, points, color);
		finish();
		redraw();
	};
	transient.onlostpointercapture = () => {
		finish();
		redraw();
	};
	function onDrawing(data, id) {
		if (!data) {
			clearLayers();
			change('pan');
			refreshButtons();
			return;
		}
		if (data.tool === 'laser') {
			lasers.set(id, { ...data, until: Date.now() + 850 });
			redraw();
		} else paint(ink, data);
	}
	function refreshButtons() {
		for (const [name, zh, en] of tools) {
			const button = buttons.get(name);
			const clearLocal = name === 'clear' && page?.selfId !== selected;
			const text = clearLocal ? t('仅清空我的视图', 'Clear my view') : t(zh, en);
			label(button, text);
			const span = button.querySelector('.call-mark-label');
			if (span) {
				span.textContent =
					name === 'clear'
						? t('清空', 'Clear')
						: name === 'pan'
							? t('结束', 'Done')
							: t(zh, en);
			}
			button.disabled = !api?.screenId;
		}
		palette.forEach((el, i) =>
			label(el, t(['红', '黄', '绿', '蓝'].at(i), ['Red', 'Yellow', 'Green', 'Blue'].at(i)))
		);
	}
	return {
		render(state, next) {
			page = state;
			const track = next?.screenStream?.getVideoTracks()[0];
			if (api !== state.collab) {
				api?.onDrawing(null);
				api = state.collab;
				api?.onDrawing(onDrawing);
			}
			if (next?.id !== selected || track !== stream) {
				selected = next?.id;
				stream = track;
				clearLayers();
				change('pan');
				ink.hidden = transient.hidden = true;
				ink.dataset.blank = transient.dataset.blank = '1';
				if (selected) api?.selectScreen(selected);
				if (track) resize();
			}
			refreshButtons();
		},
	};
}
