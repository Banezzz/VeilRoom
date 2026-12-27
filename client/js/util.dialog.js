import { getCurrentLanguage } from './util.i18n.js';
import '../css/private-dialog.css';

const tr = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);

// Close a native <dialog> when clicking directly on its backdrop outside its box.
export function bindBackdropClose(dialog, onClose = null) {
	if (!dialog || dialog._backdropCloseBound) return;
	dialog._backdropCloseBound = true;
	dialog.addEventListener('click', (event) => {
		if (event.target !== dialog) return;
		const rect = dialog.getBoundingClientRect();
		if (
			event.clientX < rect.left ||
			event.clientX > rect.right ||
			event.clientY < rect.top ||
			event.clientY > rect.bottom
		) {
			if (typeof onClose === 'function') onClose();
			else dialog.close();
		}
	});
}

// Show an accessible, theme-aware confirmation dialog in place of window.confirm.
export function confirmDialog({
	title = '',
	message = '',
	confirmLabel = tr('确认', 'Confirm'),
	cancelLabel = tr('取消', 'Cancel'),
	danger = false,
} = {}) {
	return new Promise((resolve) => {
		const dialog = document.createElement('dialog');
		dialog.className = 'private-dialog confirm-dialog';
		const headingId = 'confirm-dialog-title-' + Math.random().toString(36).slice(2, 8);
		dialog.setAttribute('aria-labelledby', headingId);

		const header = document.createElement('header');
		const heading = document.createElement('h2');
		heading.id = headingId;
		heading.textContent = title || tr('请确认', 'Confirm action');
		const dismiss = document.createElement('button');
		dismiss.type = 'button';
		dismiss.className = 'dismiss';
		dismiss.setAttribute('aria-label', tr('关闭', 'Close'));
		dismiss.textContent = '×';
		header.append(heading, dismiss);

		const body = document.createElement('p');
		body.textContent = message;

		const footer = document.createElement('footer');
		const cancelBtn = document.createElement('button');
		cancelBtn.type = 'button';
		cancelBtn.textContent = cancelLabel;
		const okBtn = document.createElement('button');
		okBtn.type = 'button';
		okBtn.className = danger ? 'primary danger' : 'primary';
		okBtn.textContent = confirmLabel;
		footer.append(cancelBtn, okBtn);

		dialog.append(header, body, footer);
		document.body.append(dialog);

		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			if (dialog.open) dialog.close();
			dialog.remove();
			resolve(value);
		};

		dismiss.onclick = () => finish(false);
		cancelBtn.onclick = () => finish(false);
		okBtn.onclick = () => finish(true);
		dialog.addEventListener('cancel', (event) => {
			event.preventDefault();
			finish(false);
		});
		dialog.addEventListener('close', () => finish(false), { once: true });
		bindBackdropClose(dialog, () => finish(false));

		dialog.showModal?.();
		(danger ? cancelBtn : okBtn).focus({ preventScroll: true });
	});
}

// Show an accessible, theme-aware informational dialog in place of window.alert.
export function alertDialog({
	title = '',
	message = '',
	okLabel = tr('知道了', 'OK'),
} = {}) {
	return new Promise((resolve) => {
		const dialog = document.createElement('dialog');
		dialog.className = 'private-dialog confirm-dialog';
		const headingId = 'alert-dialog-title-' + Math.random().toString(36).slice(2, 8);
		dialog.setAttribute('aria-labelledby', headingId);

		const header = document.createElement('header');
		const heading = document.createElement('h2');
		heading.id = headingId;
		heading.textContent = title || tr('提示', 'Notice');
		const dismiss = document.createElement('button');
		dismiss.type = 'button';
		dismiss.className = 'dismiss';
		dismiss.setAttribute('aria-label', tr('关闭', 'Close'));
		dismiss.textContent = '×';
		header.append(heading, dismiss);

		const body = document.createElement('p');
		body.textContent = message;

		const footer = document.createElement('footer');
		const okBtn = document.createElement('button');
		okBtn.type = 'button';
		okBtn.className = 'primary';
		okBtn.textContent = okLabel;
		footer.append(okBtn);

		dialog.append(header, body, footer);
		document.body.append(dialog);

		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (dialog.open) dialog.close();
			dialog.remove();
			resolve();
		};

		dismiss.onclick = finish;
		okBtn.onclick = finish;
		dialog.addEventListener('cancel', (event) => {
			event.preventDefault();
			finish();
		});
		dialog.addEventListener('close', finish, { once: true });
		bindBackdropClose(dialog, finish);

		dialog.showModal?.();
		okBtn.focus({ preventScroll: true });
	});
}
