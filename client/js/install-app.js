import { getCurrentLanguage } from './util.i18n.js';
import { alertDialog } from './util.dialog.js';

// Install the web app without a service worker, offline content or URL fragments.
let offer;
window.addEventListener('beforeinstallprompt', (event) => {
	event.preventDefault();
	offer = event;
});
window.addEventListener('appinstalled', () => {
	offer = null;
	document.getElementById('install-app')?.remove();
});
export function enableInstall() {
	const button = document.getElementById('install-app');
	if (!button || window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone)
		return;
	button.hidden = false;
	const label = () => {
		button.textContent = getCurrentLanguage() === 'zh' ? '安装应用' : 'Install app';
	};
	label();
	window.addEventListener('languageChange', label);
	button.onclick = async () => {
		if (offer) {
			const prompt = offer;
			offer = null;
			await prompt.prompt();
			return;
		}
		await alertDialog({
			title: getCurrentLanguage() === 'zh' ? '安装 VeilRoom' : 'Install VeilRoom',
			message:
				getCurrentLanguage() === 'zh'
					? '在 Safari 的共享菜单选择“添加到主屏幕”或“添加到程序坞”。在 Chrome 或 Edge 的菜单中选择安装应用。安装后仍需联网。'
					: 'In Safari, choose Share → Add to Home Screen or Add to Dock. In Chrome or Edge, use Install app in the browser menu. A network connection is still required.',
		});
	};
}
