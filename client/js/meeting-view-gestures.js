import { label, tr } from './meeting-view-ui.js';

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

// Resize the original chat pane without moving or reparenting the composer.
export function attachChatResize(container, panel) {
	const handle = document.createElement('div');
	handle.id = 'call-resizer';
	handle.setAttribute('role', 'separator');
	handle.setAttribute('aria-orientation', 'vertical');
	handle.setAttribute('aria-controls', 'chat-area');
	handle.tabIndex = 0;
	panel.after(handle);
	let requested;
	function resize(value) {
		const max = Math.max(310, Math.min(720, container.clientWidth - 380));
		const width = Math.round(clamp(value ?? Math.min(410, window.innerWidth * 0.29), 310, max));
		container.style.setProperty('--meeting-chat-width', width + 'px');
		handle.setAttribute('aria-valuemin', '310');
		handle.setAttribute('aria-valuemax', String(max));
		handle.setAttribute('aria-valuenow', String(width));
	}
	handle.onpointerdown = (e) => {
		if (!e.isPrimary || e.button !== 0) return;
		handle.setPointerCapture(e.pointerId);
	};
	handle.onpointermove = (e) => {
		if (!handle.hasPointerCapture(e.pointerId)) return;
		requested = container.getBoundingClientRect().right - e.clientX;
		resize(requested);
	};
	handle.onkeydown = (e) => {
		if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
		e.preventDefault();
		requested =
			e.key === 'Home'
				? 310
				: e.key === 'End'
					? 720
					: Number(handle.getAttribute('aria-valuenow')) + (e.key === 'ArrowLeft' ? 24 : -24);
		resize(requested);
	};
	handle.ondblclick = () => {
		requested = undefined;
		resize();
	};
	const update = () => resize(requested);
	if (window.ResizeObserver) new ResizeObserver(update).observe(container);
	else window.addEventListener('resize', update);
	update();
	return () => label(handle, tr('resize'));
}

// Positions are proportional to the free space, so the self view remains
// reachable on rotation, fullscreen exit and side-panel resize.
export function tileGestures(grid, swipe) {
	let start, lastTap;
	function place(tile, x, y) {
		const dx = clamp(x, 0, 100),
			dy = clamp(y, 0, 100);
		tile.style.setProperty('--self-x', dx + '%');
		tile.style.setProperty('--self-y', dy + '%');
	}
	const isSelf = (tile) =>
		grid.parentNode.dataset.layout === 'duo' && tile.dataset.local === 'true';
	grid.addEventListener('pointerdown', (e) => {
		const tile = e.target.closest('.call-tile');
		if (!tile || !e.isPrimary || e.button !== 0 || e.target.closest('button:not(.call-drag)'))
			return;
		const drag = isSelf(tile);
		if (!drag && e.pointerType === 'mouse') return;
		start = {
			tile,
			x: e.clientX,
			y: e.clientY,
			id: e.pointerId,
			left: tile.getBoundingClientRect().left - grid.getBoundingClientRect().left,
			top: tile.getBoundingClientRect().top - grid.getBoundingClientRect().top,
			drag,
		};
		tile.setPointerCapture(e.pointerId);
	});
	function move(tile, left, top) {
		place(
			tile,
			(100 * left) / Math.max(1, grid.clientWidth - tile.offsetWidth),
			(100 * top) / Math.max(1, grid.clientHeight - tile.offsetHeight)
		);
	}
	grid.addEventListener('pointermove', (e) => {
		if (!start?.drag || e.pointerId !== start.id || !isSelf(start.tile)) return;
		move(start.tile, start.left + e.clientX - start.x, start.top + e.clientY - start.y);
	});
	grid.addEventListener('pointercancel', () => {
		start = null;
	});
	grid.addEventListener('pointerup', (e) => {
		if (!start || start.id !== e.pointerId) return;
		const { tile, x, y, drag } = start;
		start = null;
		if (drag) return;
		const dx = e.clientX - x,
			dy = e.clientY - y;
		if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
			lastTap = null;
			swipe(tile.dataset.peer, dx < 0 ? 1 : -1);
		} else if (Math.hypot(dx, dy) < 10) {
			if (lastTap?.tile === tile && e.timeStamp - lastTap.at < 350) {
				tile.querySelector('.call-fit-camera').click();
				lastTap = null;
			} else lastTap = { tile, at: e.timeStamp };
		}
	});
	grid.addEventListener('keydown', (e) => {
		if (!e.target.matches('.call-drag')) return;
		const tile = e.target.closest('.call-tile');
		if (!isSelf(tile) || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key))
			return;
		e.preventDefault();
		move(
			tile,
			tile.getBoundingClientRect().left -
				grid.getBoundingClientRect().left +
				(e.key === 'ArrowLeft' ? -20 : e.key === 'ArrowRight' ? 20 : 0),
			tile.getBoundingClientRect().top -
				grid.getBoundingClientRect().top +
				(e.key === 'ArrowUp' ? -20 : e.key === 'ArrowDown' ? 20 : 0)
		);
	});
	return () => {
		start = lastTap = null;
	};
}
