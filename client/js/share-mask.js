import { getCurrentLanguage } from './util.i18n.js';
import '../css/share-mask.css';

const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const cancelled = () => new DOMException('Share cancelled', 'AbortError');
const invalidSource = () =>
	new DOMException('Choose and mask the source again', 'NotReadableError');

// Never capture the source or the editor canvas. A separate outgoing canvas
// only receives a completed, opaque composite after explicit confirmation.
function surface() {
	const canvas = document.createElement('canvas');
	const context = canvas.getContext('2d', { alpha: false });
	if (!context) throw invalidSource();
	return { canvas, context };
}

function signature(track) {
	const { width, height, displaySurface, deviceId, aspectRatio } = track.getSettings();
	return JSON.stringify([
		track.id,
		track.label,
		width,
		height,
		displaySurface,
		deviceId,
		aspectRatio,
	]);
}

function rectangle(a, b) {
	if (![a.x, a.y, b.x, b.y].every(Number.isFinite) || a.x === b.x || a.y === b.y) return null;
	// Round outward, including a guard pixel against resampling at each edge.
	const left = Math.floor(Math.min(a.x, b.x)) - 1;
	const top = Math.floor(Math.min(a.y, b.y)) - 1;
	return [
		left,
		top,
		Math.ceil(Math.max(a.x, b.x)) + 1 - left,
		Math.ceil(Math.max(a.y, b.y)) + 1 - top,
	];
}

function redact({ context }, masks) {
	context.fillStyle = '#000';
	for (const mask of masks) context.fillRect(...mask);
}

function editor({ canvas, context }, masks, original, confirm, cancel) {
	const panel = document.createElement('dialog');
	panel.className = 'share-mask';
	panel.setAttribute('aria-labelledby', 'share-mask-title');
	panel.innerHTML = `<header><span>${t('本机预览 · 尚未共享', 'Local preview · Not shared yet')}</span>
	<h2 id="share-mask-title">${t('遮住敏感区域', 'Mask sensitive areas')}</h2></header>
	<p id="share-mask-help">${t('拖动添加黑色遮罩。遮罩固定在画面坐标，滚动页面或移动窗口可能露出内容。换来源或改变大小后需重新设置。', 'Drag to add black rectangles. Masks stay at fixed coordinates. Scrolling or moving windows can reveal content. Mask again after switching or resizing.')}</p>
	<div class="share-mask-stage"></div>
	<div class="share-mask-edit"><output aria-live="polite"></output>
	<button id="share-mask-undo" type="button">${t('撤销', 'Undo')}</button>
	<button id="share-mask-reset" type="button">${t('重新框选', 'Reset')}</button></div>
	<footer><button id="share-mask-cancel" type="button">${t('取消', 'Cancel')}</button>
	<button id="share-mask-apply" type="button" disabled>${t('确认遮罩并共享', 'Share masked screen')}</button></footer>`;
	const button = (id) => panel.querySelector('#share-mask-' + id);
	const undo = button('undo'),
		reset = button('reset'),
		apply = button('apply');
	const count = panel.querySelector('output');
	canvas.tabIndex = 0;
	canvas.setAttribute(
		'aria-label',
		t(
			'遮罩画布，方向键移动，回车开始或完成选区',
			'Mask editor. Arrow keys move, Enter starts or finishes a selection.'
		)
	);
	canvas.setAttribute('aria-describedby', 'share-mask-help');
	panel.querySelector('.share-mask-stage').append(canvas);
	let origin = null,
		pointer = null,
		cursor = null;
	function draw() {
		context.drawImage(original.canvas, 0, 0);
		redact({ context }, masks);
		if (!cursor) return;
		context.strokeStyle = '#ff8433';
		context.lineWidth = 2;
		if (origin) {
			const box = rectangle(origin, cursor);
			if (box) {
				context.fillStyle = '#000';
				context.fillRect(...box);
				context.strokeRect(...box);
			}
		}
		context.strokeRect(cursor.x - 6, cursor.y - 6, 12, 12);
	}
	function refresh() {
		apply.disabled = !masks.length || !!origin;
		undo.disabled = reset.disabled = !masks.length && !origin;
		count.textContent = t('已遮罩 ' + masks.length + ' 处', 'Masks: ' + masks.length);
		draw();
	}
	function finish(keep) {
		const box = keep && origin && cursor && rectangle(origin, cursor);
		if (box) masks.push(box);
		origin = pointer = cursor = null;
		refresh();
	}
	const point = (x, y) => ({
		x: Math.max(0, Math.min(x, canvas.width)),
		y: Math.max(0, Math.min(y, canvas.height)),
	});
	function at(event) {
		const rect = canvas.getBoundingClientRect();
		return point(
			((event.clientX - rect.left) * canvas.width) / rect.width,
			((event.clientY - rect.top) * canvas.height) / rect.height
		);
	}
	canvas.onpointerdown = (e) => {
		if (e.button !== 0 || pointer !== null) return;
		canvas.setPointerCapture(e.pointerId);
		pointer = e.pointerId;
		origin = cursor = at(e);
		refresh();
	};
	canvas.onpointermove = (e) => {
		if (e.pointerId === pointer) {
			cursor = at(e);
			draw();
		}
	};
	canvas.onpointerup = (e) => {
		if (e.pointerId === pointer) {
			cursor = at(e);
			finish(true);
		}
	};
	canvas.onlostpointercapture = (e) => {
		if (e.pointerId === pointer) finish(false);
	};
	canvas.onkeydown = (e) => {
		if (pointer !== null) return;
		if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;
		e.preventDefault();
		const { x, y } = cursor || point(canvas.width / 2, canvas.height / 2);
		const step = e.shiftKey ? 1 : Math.max(5, Math.round(canvas.width / 60));
		if (e.key === 'Enter') {
			if (origin) finish(true);
			else {
				origin = cursor = point(x, y);
				refresh();
			}
			return;
		}
		cursor = point(
			x + step * ((e.key === 'ArrowRight') - (e.key === 'ArrowLeft')),
			y + step * ((e.key === 'ArrowDown') - (e.key === 'ArrowUp'))
		);
		draw();
	};
	undo.onclick = () => {
		if (!origin) masks.pop();
		finish(false);
	};
	reset.onclick = () => {
		masks.length = 0;
		finish(false);
	};
	apply.onclick = () => {
		if (!apply.disabled) confirm();
	};
	button('cancel').onclick = cancel;
	panel.oncancel = (e) => {
		e.preventDefault();
		cancel();
	};
	panel.onclose = cancel;
	document.body.append(panel);
	try {
		panel.showModal();
		refresh();
	} catch (error) {
		panel.remove();
		throw error;
	}
	return {
		draw,
		close() {
			panel.onclose = panel.oncancel = null;
			panel.close();
			panel.remove();
			canvas.onpointerdown =
				canvas.onpointermove =
				canvas.onpointerup =
				canvas.onlostpointercapture =
				canvas.onkeydown =
					null;
		},
	};
}

// Prefer frame objects with immutable dimensions. Safari and some other
// engines expose capture through a local muted video element instead.
function consume(track, consumeFrame, fail) {
	if (typeof globalThis.MediaStreamTrackProcessor === 'function') {
		const reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 1 }).readable.getReader();
		(async () => {
			while (true) {
				const { done, value } = await reader.read();
				if (done) return fail();
				try {
					consumeFrame(value, value.displayWidth, value.displayHeight);
				} finally {
					value.close();
				}
			}
		})().catch(fail);
		return () => reader.cancel().catch(() => {});
	}
	const video = document.createElement('video');
	video.muted = true;
	video.playsInline = true;
	video.srcObject = new MediaStream([track]);
	let request;
	function frame() {
		try {
			consumeFrame(video, video.videoWidth, video.videoHeight);
			if (video.srcObject) request = video.requestVideoFrameCallback(frame);
		} catch {
			fail();
		}
	}
	video.onerror = fail;
	video
		.play()
		.then(() => {
			if (video.srcObject) request = video.requestVideoFrameCallback(frame);
		})
		.catch(fail);
	return () => {
		if (request !== undefined) video.cancelVideoFrameCallback(request);
		video.onerror = null;
		video.pause();
		video.srcObject = null;
	};
}

export async function maskShare(rawStream, signal, onFailure) {
	return new Promise((resolve, reject) => {
		const [track] = rawStream.getVideoTracks();
		const audio = rawStream.getAudioTracks();
		const masks = [];
		const lifetime = new AbortController();
		const opts = { signal: lifetime.signal };
		let original, preview, outgoing, controller, stopFrames, source, stream, sealed;
		let closed = false;
		let published = false;
		const deadline = setTimeout(fail, 12000);
		function close() {
			if (closed) return;
			closed = true;
			clearTimeout(deadline);
			signal.removeEventListener('abort', cancel);
			lifetime.abort();
			stopFrames?.();
			controller?.close();
			for (const item of new Set([...rawStream.getTracks(), track, ...audio])) item?.stop();
			stream?.getVideoTracks().forEach((item) => item.stop());
			for (const s of [original, preview, outgoing]) if (s) s.canvas.width = s.canvas.height = 0;
			masks.length = 0;
		}
		function cancel() {
			close();
			reject(cancelled());
		}
		function fail() {
			if (closed) return;
			close();
			if (published) onFailure(invalidSource());
			else reject(invalidSource());
		}
		function valid() {
			return !closed && track.readyState === 'live' && !track.muted && signature(track) === source;
		}
		function confirm() {
			try {
				if (!valid() || !masks.length) return fail();
				// Keep the published rectangles and pixels independent of all editor
				// controls, even if a delayed event fires after the dialog closes.
				sealed = masks.map((box) => box.slice());
				redact(original, sealed);
				controller.close();
				controller = null;
				preview.canvas.removeEventListener('contextlost', fail);
				preview.canvas.width = preview.canvas.height = 0;
				preview = null;
				outgoing = surface();
				const { canvas, context } = outgoing;
				canvas.width = original.canvas.width;
				canvas.height = original.canvas.height;
				canvas.addEventListener('contextlost', fail, opts);
				const [masked] = canvas.captureStream().getVideoTracks();
				if (!masked) throw invalidSource();
				masked.addEventListener('ended', fail, opts);
				stream = new MediaStream([masked, ...audio]);
				context.drawImage(original.canvas, 0, 0);
				published = true;
				resolve({ stream, close });
			} catch {
				fail();
			}
		}
		function frame(bitmap, width, height) {
			if (closed) return;
			if (!source) {
				if (!width || !height) return;
				clearTimeout(deadline);
				source = signature(track);
				original = surface();
				preview = surface();
				for (const s of [original, preview]) {
					s.canvas.width = width;
					s.canvas.height = height;
					s.canvas.addEventListener('contextlost', fail, opts);
				}
				original.context.drawImage(bitmap, 0, 0);
				controller = editor(preview, masks, original, confirm, cancel);
				return;
			}
			if (!valid() || width !== original.canvas.width || height !== original.canvas.height)
				return fail();
			original.context.drawImage(bitmap, 0, 0);
			if (stream) {
				redact(original, sealed);
				outgoing.context.drawImage(original.canvas, 0, 0);
			} else controller.draw();
		}
		try {
			if (signal.aborted) return cancel();
			if (!track || track.readyState !== 'live' || rawStream.getVideoTracks().length !== 1)
				return fail();
			signal.addEventListener('abort', cancel, { once: true });
			for (const type of ['ended', 'mute', 'capturehandlechange', 'configurationchange']) {
				track.addEventListener(type, fail, opts);
			}
			rawStream.addEventListener('addtrack', fail, opts);
			rawStream.addEventListener('removetrack', fail, opts);
			window.addEventListener('pagehide', cancel, opts);
			stopFrames = consume(track, frame, fail);
		} catch {
			fail();
		}
	});
}
