// Import DOM helpers
// 导入 DOM 辅助函数
import {
	$,
	on
} from './util.dom.js';
import Picker from 'emoji-picker-element/picker.js';
import { emojiCatalog } from './emoji-catalog.js';
// Add emoji picker styles to document
const addEmojiPickerStyles = () => {
	if (document.querySelector('#emoji-picker-styles')) return;
	const style = document.createElement('style');
	style.id = 'emoji-picker-styles';
	style.textContent = `emoji-picker{--background:var(--bg-elevated,#fff);--border-color:var(--border-primary,rgba(0,0,0,0.1));--input-border-color:var(--border-primary,rgba(0,0,0,0.15));--input-font-color:var(--text-primary,#18181b);--button-hover-background:var(--hover-bg,rgba(0,0,0,0.06));--indicator-color:var(--accent-500,#ff6b35);--category-font-color:var(--text-secondary,#52525b);--border-radius:10px;--emoji-padding:0.4rem;--category-emoji-size:1.2rem;--font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;position:absolute;bottom:60px;left:22px;max-width:calc(100vw - 24px);max-height:min(400px,55dvh);z-index:5;box-shadow:var(--shadow-lg,0 3px 12px rgba(0,0,0,0.15));display:none;opacity:0;transform:translateY(-10px) scale(0.95);transition:opacity 0.3s ease,transform 0.3s ease}emoji-picker.show{opacity:1;transform:translateY(0) scale(1)}@media (max-width:768px){emoji-picker{left:0}}`;
	document.head.appendChild(style)
};
// Setup emoji picker for chat input
// 为聊天输入框设置 emoji 选择器
export function setupEmojiPicker({
	btnSelector = '.chat-emoji-btn',
	inputSelector = '.input-message-input'
} = {}) {
	const btn = $(btnSelector);
	const input = $(inputSelector);
	if (!btn || !input) return;
	try {
		addEmojiPickerStyles();
		const oldPicker = $('emoji-picker', btn.parentNode);
		if (oldPicker) oldPicker.remove();
		let picker, hideTimer;
		function createPicker() {
			const dataSource = __VEILROOM_EMOJI__.source;
			const database = emojiCatalog(__VEILROOM_EMOJI__);
			// The pinned picker reuses the constructor database if its locale
			// and dataSource agree. Never initialize its persistent default.
			const element = new Picker({ locale: database.locale, dataSource, database });
			btn.parentNode.style.position = 'relative';
			btn.parentNode.appendChild(element);
			element.addEventListener('emoji-click', event => {
				insertEmoji(input, event.detail.unicode);
				hidePickerWithAnimation();
			});
			return element;
		}

		function showPickerWithAnimation() {
			clearTimeout(hideTimer);
			if (picker?.database.failed) {
				picker.remove();
				picker = null;
			}
			if (!picker) picker = createPicker();
			picker.style.display = 'block';
			// 强制触发重绘，然后添加打开动画
			picker.offsetHeight; // 强制重绘
			picker.classList.add('show');
		}

		function hidePickerWithAnimation() {
			if (!picker?.classList.contains('show')) return;
			picker.classList.remove('show');
			hideTimer = setTimeout(() => {
				picker.style.display = 'none';
			}, 300);
		}

		// Button click toggles picker
		// 按钮点击切换选择器显示
		on(btn, 'click', (ev) => {
			ev.stopPropagation();
			if (!picker?.classList.contains('show')) {
				showPickerWithAnimation();
			} else {
				hidePickerWithAnimation();
			}
		});
		// Hide picker when clicking outside or pressing Escape
		on(document, 'click', (ev) => {
			if (picker && !picker.contains(ev.target) && !btn.contains(ev.target)) {
				hidePickerWithAnimation();
			}
		});
		on(document, 'keydown', (ev) => {
			if (ev.key === 'Escape' && picker?.classList.contains('show')) {
				hidePickerWithAnimation();
				btn.focus({ preventScroll: true });
			}
		});
		for (const eventName of ['nodecrypt:discard-draft', 'veilroom:close-emoji']) {
			window.addEventListener(eventName, hidePickerWithAnimation);
		}
	} catch (error) {
		console.error('Failed to initialize emoji picker:', error)
	}
}
// Insert emoji into input at cursor
// 在光标处插入 emoji 到输入框
function insertEmoji(input, emoji) {
	input.focus();
	if (document.getSelection && window.getSelection) {
		let sel = window.getSelection();
		if (!sel.rangeCount) return;
		let range = sel.getRangeAt(0);
		range.deleteContents();
		range.insertNode(document.createTextNode(emoji));
		range.collapse(false);
		sel.removeAllRanges();
		sel.addRange(range)
	} else {
		input.innerText += emoji
	}
	input.dispatchEvent(new Event('input'))
}