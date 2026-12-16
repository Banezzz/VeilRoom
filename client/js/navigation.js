import { closeSettingsPanel } from './util.settings.js';
import { getCurrentLanguage } from './util.i18n.js';

const byId = (id) => document.getElementById(id);
const mobile = () => window.innerWidth <= 768;
const isOpen = (node) => node?.classList.contains('mobile-open');
const overlay = () => document.querySelector('dialog[open], .security-info-modal, .login-modal');
let container;
let observer;
let current;

function dismiss(drawer = current) {
	if (!drawer) return;
	if (drawer.id === 'settings-sidebar') closeSettingsPanel();
	else drawer.classList.remove('mobile-open');
	sync();
}

export function closeMemberDrawer() {
	if (isOpen(byId('rightbar'))) dismiss(byId('rightbar'));
}

// Settings, room switches and the meeting view also change these classes.
// Derive focus and interactivity from the visible panels, including after resize.
function sync() {
	const left = byId('sidebar');
	const right = byId('rightbar');
	const settings = byId('settings-sidebar');
	const people = container.dataset.callSide === 'people';
	const small = mobile();
	// Translate an open settings panel when crossing the phone breakpoint.
	if (settings?.matches('.mobile-open, .open')) {
		settings.classList.toggle('mobile-open', small);
		settings.classList.toggle('open', !small);
	}
	const drawers = small && !container.classList.contains('meeting-view') && !people;
	if (!drawers) {
		for (const panel of [left, right, settings]) {
			if (isOpen(panel)) panel.classList.remove('mobile-open');
		}
	}

	const previous = current;
	current = [settings, left, right].find(isOpen);
	const desktopSettings = settings?.classList.contains('open');
	container.querySelector('.main')?.toggleAttribute('inert', !!current);
	left?.toggleAttribute('inert', small ? current !== left : !!desktopSettings);
	right?.toggleAttribute('inert', small && current !== right && !people);
	settings?.toggleAttribute('inert', current !== settings && !desktopSettings);
	byId('mobile-sidebar-mask')?.classList.toggle('active', !!current && current !== right);
	byId('mobile-rightbar-mask')?.classList.toggle('active', !!current && current === right);
	byId('mobile-menu-btn')?.setAttribute('aria-expanded', String(!!current && current !== right));
	byId('mobile-info-btn')?.setAttribute('aria-expanded', String(!!current && current === right));
	if (previous && !current) window.dispatchEvent(new Event('veilroom:drawer-closed'));
	if (current === previous || overlay()) return;
	if (current) {
		current.querySelector('.drawer-close, #settings-back-btn')?.focus({ preventScroll: true });
	} else if (drawers) {
		byId(previous === right ? 'mobile-info-btn' : 'mobile-menu-btn')?.focus({
			preventScroll: true,
		});
	}
}

function handleEscape(event) {
	if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || overlay()) return;
	if (byId('more-menu')?.classList.contains('open')) {
		byId('more-btn').click();
		byId('more-menu').style.display = 'none';
		byId('more-btn').focus();
	} else if (current) {
		dismiss();
	} else if (byId('settings-sidebar')?.classList.contains('open')) {
		closeSettingsPanel();
		sync();
		byId('settings-btn')?.focus();
	} else return;
	event.preventDefault();
}

export function bindDrawers() {
	const root = byId('chat-container');
	if (!root) return;
	const zh = getCurrentLanguage() === 'zh';
	for (const [id, trigger, host] of [
		['sidebar', 'mobile-menu-btn', '.sidebar-user'],
		['rightbar', 'mobile-info-btn', '.rightbar-group'],
	]) {
		const panel = byId(id);
		const button = byId(trigger);
		if (!panel || !button) continue;
		button.setAttribute('aria-controls', id);
		button.onclick = () => {
			panel.classList.add('mobile-open');
			sync();
		};
		let close = panel.querySelector('.drawer-close');
		if (!close) {
			close = document.createElement('button');
			close.type = 'button';
			close.className = 'drawer-close';
			close.textContent = '×';
			close.onclick = () => dismiss(panel);
			panel.querySelector(host)?.append(close);
		}
		close.setAttribute('aria-label', zh ? '关闭面板' : 'Close panel');
	}
	if (container !== root) {
		container = root;
		current = undefined;
		observer?.disconnect();
		observer = new MutationObserver(sync);
		observer.observe(root, { attributeFilter: ['class', 'data-call-side'] });
		for (const item of root.querySelectorAll('#sidebar, #rightbar, #settings-sidebar')) {
			observer.observe(item, { attributeFilter: ['class'] });
		}
		for (const mask of root.querySelectorAll('.mobile-sidebar-mask, .mobile-rightbar-mask')) {
			mask.onclick = () => dismiss();
		}
		window.addEventListener('resize', sync);
		document.addEventListener('keydown', handleEscape, true);
		root.addEventListener('click', (event) => {
			if (
				current === byId('sidebar') &&
				event.target.closest('.room, .join-room, #sidebar-security-btn')
			)
				dismiss();
			const settings = byId('settings-sidebar');
			if (settings?.classList.contains('open') && !settings.contains(event.target))
				closeSettingsPanel();
		});
	}
	sync();
}
