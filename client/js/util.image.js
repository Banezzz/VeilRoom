// Import DOM helpers
// 导入 DOM 辅助函数
import {
	$,
	on,
	createElement
} from './util.dom.js';
import { getCurrentLanguage, t as i18nT } from './util.i18n.js';

// Maximum data URL size (chars) so double-encrypted WebSocket frames stay well under the 512 KB Worker cap
export const MAX_IMAGE_DATA_URL_CHARS = 180 * 1024;

const IMAGE_QUALITY_STEPS = [0.85, 0.75, 0.65, 0.55, 0.5];
const IMAGE_SCALE_STEP = 0.75;
const IMAGE_MIN_DIMENSION = 160;
const IMAGE_MAX_SCALE_ATTEMPTS = 6;

// Encode canvas to WebP (falling back to JPEG if the browser does not support WebP encoding)
function encodeCanvasDataUrl(canvas, quality) {
	const webp = canvas.toDataURL('image/webp', quality);
	if (webp && webp.startsWith('data:image/webp')) {
		return webp;
	}
	return canvas.toDataURL('image/jpeg', quality);
}

// Process and adaptively compress image file within MAX_IMAGE_DATA_URL_CHARS
// 处理并自适应压缩图片文件，使其控制在传输预算内
export async function processImage(file, callback, maxChars = MAX_IMAGE_DATA_URL_CHARS, fail = () => {}) {
	const img = new Image();
	img.onload = function() {
		try {
			const maxW = 1280;
			const maxH = 1280;
			let w = img.naturalWidth || img.width;
			let h = img.naturalHeight || img.height;

			if (w > maxW || h > maxH) {
				const scale = Math.min(maxW / w, maxH / h);
				w = Math.max(1, Math.round(w * scale));
				h = Math.max(1, Math.round(h * scale));
			}

			const canvas = createElement('canvas');
			const ctx = canvas.getContext('2d');
			let dataUrl = '';

			for (let attempt = 0; attempt < IMAGE_MAX_SCALE_ATTEMPTS; attempt++) {
				canvas.width = w;
				canvas.height = h;
				ctx.clearRect(0, 0, w, h);
				ctx.drawImage(img, 0, 0, w, h);

				for (const quality of IMAGE_QUALITY_STEPS) {
					dataUrl = encodeCanvasDataUrl(canvas, quality);
					if (dataUrl.length <= maxChars) {
						callback(dataUrl);
						return;
					}
				}

				if (Math.max(w, h) <= IMAGE_MIN_DIMENSION) {
					break;
				}
				w = Math.max(1, Math.round(w * IMAGE_SCALE_STEP));
				h = Math.max(1, Math.round(h * IMAGE_SCALE_STEP));
			}

			fail();
		} catch {
			fail();
		}
	};
	img.onerror = fail;

	const reader = new FileReader();
	reader.onload = function(e) {
		img.src = e.target.result;
	};
	reader.onerror = reader.onabort = fail;
	try { reader.readAsDataURL(file); } catch { fail(); }
}

// Notify image size error cleanly
function notifyImageTooLarge() {
	const msg = i18nT('image.too_large', 'Image is too large (over 8MB)');
	if (typeof window !== 'undefined' && typeof window.addSystemMsg === 'function') {
		window.addSystemMsg(msg);
	} else if (typeof alert === 'function') {
		alert(msg);
	}
}

// Create image preview element for input
// 为输入框创建图片预览元素
function createImagePreview(dataUrl) {
	const preview = createElement('div', {
		class: 'input-image-preview'
	});
	
	const img = createElement('img', {
		src: dataUrl,
		class: 'input-image-preview-img'
	});
	
	const removeBtn = createElement('button', {
		class: 'input-image-remove-btn',
		'aria-label': getCurrentLanguage() === 'zh' ? '移除图片' : 'Remove image',
		type: 'button'
	}, '×');
	
	preview.appendChild(img);
	preview.appendChild(removeBtn);
	
	return { preview, removeBtn };
}

// Setup image paste functionality
// 设置图片粘贴功能
export function setupImagePaste(inputSelector) {
	const input = $(inputSelector);
	if (!input) return;

	let generation = 0;
	let currentImageDatas = []; // 支持多张图片
	const imagePreviewContainer = createElement('div', { class: 'image-preview-container' });
	input.parentNode.insertBefore(imagePreviewContainer, input);

	// Function to update placeholder visibility
	function updatePlaceholderVisibility() {
		const placeholder = input.parentNode.querySelector('.input-field-placeholder');
		if (!placeholder) return;

		const hasText = input.innerText.trim().length > 0;
		const hasImages = currentImageDatas.length > 0;

		if (hasText || hasImages) {
			placeholder.style.opacity = '0';
			input.classList.remove('is-empty'); // 确保移除 is-empty
		} else {
			placeholder.style.opacity = '1';
			input.classList.add('is-empty'); // 确保添加 is-empty
		}
	}

	// Initial check for placeholder
	updatePlaceholderVisibility();

	// Listen to input events to update placeholder
	on(input, 'input', updatePlaceholderVisibility);
	on(input, 'focus', updatePlaceholderVisibility);
	on(input, 'blur', () => {
		// Defer blur check slightly to allow click on remove button
		setTimeout(updatePlaceholderVisibility, 100);
	});

	on(input, 'paste', function(e) {
		if (!e.clipboardData) return;

		let imageProcessed = false;
		for (const item of e.clipboardData.items) {
			if (item.type.startsWith('image/')) {
				const file = item.getAsFile();
				if (!file) continue;

				if (file.size > 8 * 1024 * 1024) {
					notifyImageTooLarge();
					continue;
				}

				const draft = generation;
				// Reserve the position on paste, not on completion of asynchronous decode.
				const slot = { dataUrl: null, previewElement: document.createElement('span') };
				slot.previewElement.className = 'image-pending';
				slot.previewElement.setAttribute('role', 'status');
				slot.previewElement.textContent = getCurrentLanguage() === 'zh' ? '正在处理图片…' : 'Preparing image…';
				imagePreviewContainer.appendChild(slot.previewElement);
				currentImageDatas.push(slot);
				updatePlaceholderVisibility();
				const remove = () => {
					slot.previewElement.remove();
					currentImageDatas = currentImageDatas.filter(img => img !== slot);
					updatePlaceholderVisibility();
				};
				const fail = () => {
					if (generation !== draft) return;
					remove();
					window.addSystemMsg?.(getCurrentLanguage() === 'zh'
						? '图片处理失败，未发送。请重新粘贴或改用文件发送。'
						: 'Image processing failed. Paste again or send as a file.');
				};
				processImage(file, (dataUrl) => {
					if (generation !== draft) return;
					const { preview, removeBtn } = createImagePreview(dataUrl);
					slot.previewElement.replaceWith(preview);
					slot.previewElement = preview;
					slot.dataUrl = dataUrl;
					on(removeBtn, 'click', remove);
					updatePlaceholderVisibility();
				}, MAX_IMAGE_DATA_URL_CHARS, fail);
				imageProcessed = true;
			}
		}
		if (imageProcessed) {
			e.preventDefault();
		}
	});
	return {
		hasPending: () => currentImageDatas.some(img => !img.dataUrl),
		removeSent: count => {
			for (const img of currentImageDatas.splice(0, count)) img.previewElement.remove();
			updatePlaceholderVisibility();
		},
		getCurrentImages: () => currentImageDatas.map(img => img.dataUrl), // 返回所有图片数据
		clearImages: () => {
			generation++;
			imagePreviewContainer.innerHTML = ''; // 清空预览容器
			currentImageDatas = [];
			updatePlaceholderVisibility();
		},
		refreshPlaceholder: updatePlaceholderVisibility // 暴露 placeholder 更新函数
	};
}

// Setup legacy image send functionality (for backward compatibility)
// 设置旧版图片发送功能（向后兼容）
export function setupImageSend({
	inputSelector,
	attachBtnSelector,
	fileInputSelector,
	onSend
}) {
	const input = $(inputSelector);
	const attachBtn = $(attachBtnSelector);
	const fileInput = $(fileInputSelector);
	
	if (fileInput) fileInput.setAttribute('accept', 'image/*');
	
	if (attachBtn && fileInput) {
		// Click attach triggers file input
		// 点击附件按钮触发文件选择
		on(attachBtn, 'click', () => fileInput.click());
		
		// Handle file input change
		// 处理文件选择变化
		on(fileInput, 'change', async function() {
			if (!fileInput.files || !fileInput.files.length) return;
			const file = fileInput.files[0];
			
			// Only allow image files
			// 只允许图片文件
			if (!file.type.startsWith('image/')) return;
			
			// Check file size
			// 检查文件大小
			if (file.size > 5 * 1024 * 1024) {
				notifyImageTooLarge();
				return
			}
			
			processImage(file, (dataUrl) => {
				if (typeof onSend === 'function') onSend(dataUrl)
			});
			fileInput.value = ''
		})
	}
	
	if (input) {
		// Paste image from clipboard
		// 从剪贴板粘贴图片
		on(input, 'paste', function(e) {
			if (!e.clipboardData) return;
			for (const item of e.clipboardData.items) {
				// Only handle image type
				// 只处理图片类型
				if (item.type.startsWith('image/')) {
					const file = item.getAsFile();
					if (!file) continue;
					
					// Check file size
					// 检查文件大小
					if (file.size > 5 * 1024 * 1024) {
						notifyImageTooLarge();
						continue
					}
					
					processImage(file, (dataUrl) => {
						if (typeof onSend === 'function') onSend(dataUrl)
					});
					e.preventDefault();
					break
				}
			}
		})
	}
}
