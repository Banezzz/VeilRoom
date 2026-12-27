// File upload modal and batch processing utilities
// 文件上传模态框和批量处理工具

import {
	$,
	createElement,
	on,
	addClass,
	removeClass
} from './util.dom.js';
import { formatFileSize, MAX_FILE_SIZE } from './util.file.js';
import { escapeHTML } from './util.string.js';
import { getCurrentLanguage, t } from './util.i18n.js';

// File upload modal state
// 文件上传模态框状态
let uploadModal = null;
let selectedFiles = new Map();
let onSendCallback = null;


// Click handler for browse files button
// 浏览文件按钮点击处理器
function handleBrowseClick() {
	if (!uploadModal) return;
	const fileInput = $('#file-upload-input', uploadModal);
	if (fileInput) {
		fileInput.click();
	}
}

// Format max file size hint safely across i18n translations
// 格式化最大文件大小提示
function getMaxSizeHintText() {
	const sizeLabel = formatFileSize(MAX_FILE_SIZE);
	const hint = t('file.max_size_hint', `Max ${sizeLabel}`);
	return hint.includes('{size}') ? hint.replace('{size}', sizeLabel) : hint;
}

// Show inline warning notice inside the upload modal
// 在上传模态框中显示内联错误/警告提示
function showUploadWarning(message) {
	if (!uploadModal || !message) return;
	const warningEl = $('#file-upload-warning', uploadModal);
	if (!warningEl) return;
	warningEl.textContent = message;
	warningEl.style.display = 'block';
}

// Clear inline warning notice inside the upload modal
// 清除上传模态框中的内联警告提示
function clearUploadWarning() {
	if (!uploadModal) return;
	const warningEl = $('#file-upload-warning', uploadModal);
	if (!warningEl) return;
	warningEl.textContent = '';
	warningEl.style.display = 'none';
}

// Listen for language changes to update modal text
// 监听语言变更以更新模态框文本
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
	window.addEventListener('languageChange', () => {
		if (uploadModal) {
			updateModalTexts();
		}
	});
}

// Update modal texts when language changes
// 语言切换时更新模态框文本
function updateModalTexts() {
	if (!uploadModal) return;
	
	// Update modal title
	const modalTitle = uploadModal.querySelector('.file-upload-header h3');
	if (modalTitle) {
		modalTitle.textContent = t('file.upload_files', 'Upload Files');
	}
	
	// Update file list title
	const fileListTitle = uploadModal.querySelector('.file-list-title');
	if (fileListTitle) {
		fileListTitle.textContent = t('file.selected_files', 'Selected Files');
	}
	
	// Update add more button
	const addMoreBtn = uploadModal.querySelector('.file-add-more-btn');
	if (addMoreBtn) {
		addMoreBtn.textContent = getCurrentLanguage() === 'zh' ? '+ 继续添加' : '+ Add more';
	}

	// Update clear all button
	const clearAllBtn = uploadModal.querySelector('.file-clear-all-btn');
	if (clearAllBtn) {
		clearAllBtn.textContent = t('file.clear_all', 'Clear All');
	}
	
	// Update cancel button
	const cancelBtn = uploadModal.querySelector('.file-upload-cancel-btn');
	if (cancelBtn) {
		cancelBtn.textContent = t('file.cancel', 'Cancel');
	}
	
	// Update send files button
	const sendBtn = uploadModal.querySelector('.file-upload-send-btn');
	if (sendBtn) {
		sendBtn.textContent = t('file.send_files', 'Send Files');
	}
	
	// Update drag drop text
	const dragDropText = uploadModal.querySelector('.file-drop-text');
	if (dragDropText) {
		dragDropText.innerHTML = `
			<p><strong>${escapeHTML(t('file.drag_drop', 'Drag and drop files here'))}</strong></p>
			<p>${escapeHTML(t('file.or', 'or'))} <button class="file-browse-btn" type="button">${escapeHTML(t('file.browse_files', 'browse files'))}</button></p>
			<p class="file-max-size-hint" style="font-size: 12px; opacity: 0.75;">${escapeHTML(getMaxSizeHintText())}</p>
		`;

		// Re-attach browse button event
		const browseBtn = dragDropText.querySelector('.file-browse-btn');
		if (browseBtn) {
			on(browseBtn, 'click', handleBrowseClick);
		}
	}

	// Update summary if files are selected
	if (selectedFiles.size > 0) {
		updateFileList();
	}
}

// Generate unique file ID
// 生成唯一文件ID
function generateFileId() {
	return 'upload_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
}

// Create file upload modal
// 创建文件上传模态框
function createUploadModal() {
	const modal = createElement('dialog', {
		'aria-labelledby': 'file-upload-title',
		class: 'file-upload-modal'
	}, `
		<div class="file-upload-overlay"></div>		<div class="file-upload-container">
			<div class="file-upload-header">
				<h3 id="file-upload-title">${t('file.upload_files', 'Upload Files')}</h3>
				<button type="button" class="file-upload-close" aria-label="${t('security.close','Close')}">&times;</button>
			</div>
			<div class="file-upload-content"><p class="file-audience" hidden></p>				<div class="file-drop-zone" id="file-drop-zone">
					<div class="file-drop-icon">📁</div>
					<div class="file-drop-text">
						<p><strong>${escapeHTML(t('file.drag_drop', 'Drag and drop files here'))}</strong></p>
						<p>${escapeHTML(t('file.or', 'or'))} <button class="file-browse-btn" type="button">${escapeHTML(t('file.browse_files', 'browse files'))}</button></p>
						<p class="file-max-size-hint" style="font-size: 12px; opacity: 0.75;">${escapeHTML(getMaxSizeHintText())}</p>
					</div>
					<input type="file" id="file-upload-input" multiple style="display: none;" accept="*/*">
				</div>
				<div class="file-upload-warning" id="file-upload-warning" role="alert" style="display: none; margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.35); color: var(--error, #dc2626); font-size: 13px; line-height: 1.4;"></div>
				<div class="file-list-container" id="file-list-container" style="display: none;">
					<div class="file-list-header">
						<span class="file-list-title">${t('file.selected_files', 'Selected Files')}</span>
						<div class="file-list-actions">
							<button class="file-add-more-btn" type="button">${getCurrentLanguage() === 'zh' ? '+ 继续添加' : '+ Add more'}</button>
							<button class="file-clear-all-btn" type="button">${t('file.clear_all', 'Clear All')}</button>
						</div>
					</div>
					<div class="file-list" id="file-list"></div>
					<div class="file-list-summary" id="file-list-summary"></div>
				</div>
			</div>
			<div class="file-upload-footer">
				<button class="file-upload-cancel-btn" type="button">${t('file.cancel', 'Cancel')}</button>
				<button class="file-upload-send-btn" type="button" disabled>${t('file.send_files', 'Send Files')}</button>
			</div>
		</div>
	`);

	return modal;
}

// Show file upload modal
// 显示文件上传模态框
export function showFileUploadModal(onSend, audience = '') {
	hideUploadModal();
	onSendCallback = onSend;
	selectedFiles.clear();
	uploadModal = createUploadModal();
	const destination = $('.file-audience', uploadModal);
	destination.textContent = audience;
	destination.hidden = !audience;
	document.body.appendChild(uploadModal);
	setupModalEvents();
	addClass(uploadModal, 'show');
	uploadModal.showModal();
}

function hideUploadModal() {
	if (!uploadModal) return;
	const closing = uploadModal;
	uploadModal = null;
	onSendCallback = null;
	selectedFiles.clear();
	closing.close();
	closing.remove();
	document.querySelector('.chat-attach-btn:not(:disabled)')?.focus({preventScroll:true});
}

// Setup modal event listeners
// 设置模态框事件监听器
function setupModalEvents() {
	if (!uploadModal) return;

	const overlay = $('.file-upload-overlay', uploadModal);
	const closeBtn = $('.file-upload-close', uploadModal);
	const cancelBtn = $('.file-upload-cancel-btn', uploadModal);
	const sendBtn = $('.file-upload-send-btn', uploadModal);
	const browseBtn = $('.file-browse-btn', uploadModal);
	const addMoreBtn = $('.file-add-more-btn', uploadModal);
	const fileInput = $('#file-upload-input', uploadModal);
	const dropZone = $('#file-drop-zone', uploadModal);
	const fileListContainer = $('#file-list-container', uploadModal);
	const clearAllBtn = $('.file-clear-all-btn', uploadModal);

	// Close modal events
	on(overlay, 'click', hideUploadModal);
	on(closeBtn, 'click', hideUploadModal);
	on(cancelBtn, 'click', hideUploadModal);

	// Browse files
	on(browseBtn, 'click', handleBrowseClick);
	on(addMoreBtn, 'click', handleBrowseClick);
	on(fileInput, 'change', handleFileInputChange);

	// Drag and drop on both the initial drop zone and the selected-files view
	for (const target of [dropZone, fileListContainer]) {
		on(target, 'dragover', handleDragOver);
		on(target, 'dragleave', handleDragLeave);
		on(target, 'drop', handleDrop);
	}

	// Clear all files
	on(clearAllBtn, 'click', clearAllFiles);

	// Send files
	on(sendBtn, 'click', handleSendFiles);

	on(uploadModal, 'cancel', event => {
		event.preventDefault();
		hideUploadModal();
	});
}

// Handle file input change
// 处理文件输入变化
function handleFileInputChange(e) {
	// A native picker may return after a room or recipient change replaced this dialog.
	const files = Array.from(e.target.files);
	e.target.value = '';
	if (!onSendCallback || !uploadModal?.contains(e.target)) return;
	addFiles(files);
}

// Handle drag over
// 处理拖拽悬停
function handleDragOver(e) {
	e.preventDefault();
	e.stopPropagation();
	addClass(e.currentTarget, 'drag-over');
}

// Handle drag leave
// 处理拖拽离开
function handleDragLeave(e) {
	e.preventDefault();
	e.stopPropagation();
	removeClass(e.currentTarget, 'drag-over');
}

// Handle drop
// 处理文件拖放
function handleDrop(e) {
	e.preventDefault();
	e.stopPropagation();
	removeClass(e.currentTarget, 'drag-over');

	const items = e.dataTransfer?.items ? Array.from(e.dataTransfer.items) : [];
	const fallbackFiles = Array.from(e.dataTransfer?.files || []);
	let hasDirectory = false;
	let validFiles = [];

	if (items.length > 0 && items.some(item => typeof item.webkitGetAsEntry === 'function')) {
		items.forEach((item, index) => {
			const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
			if (entry?.isDirectory) {
				hasDirectory = true;
				return;
			}
			if (!item.kind || item.kind === 'file') {
				const file = typeof item.getAsFile === 'function' ? item.getAsFile() : fallbackFiles[index];
				if (file) {
					validFiles.push(file);
				}
			}
		});
	} else {
		validFiles = fallbackFiles;
	}

	const warnings = [];
	if (hasDirectory) {
		warnings.push(
			t(
				'file.dir_not_supported',
				'Folders cannot be uploaded directly. Please compress folders into a ZIP archive first.'
			)
		);
	}

	addFiles(validFiles, warnings);
}

// Add files to selection with size validation
// 添加文件到选择列表并校验文件大小
function addFiles(files, initialWarnings = []) {
	const warnings = [...initialWarnings];
	const rejectedNames = [];
	let currentTotalSize = Array.from(selectedFiles.values()).reduce((sum, f) => sum + (f.size || 0), 0);

	(files || []).forEach(file => {
		const fileSize = file?.size || 0;
		if (fileSize > MAX_FILE_SIZE || (currentTotalSize + fileSize) > MAX_FILE_SIZE) {
			rejectedNames.push(file.name || 'unnamed');
			return;
		}
		const fileId = generateFileId();
		selectedFiles.set(fileId, file);
		currentTotalSize += fileSize;
	});

	if (rejectedNames.length > 0) {
		const maxSizeLabel = formatFileSize(MAX_FILE_SIZE);
		const tooLargeTemplate = t('file.too_large', `Exceeds the ${maxSizeLabel} maximum size limit`);
		const tooLargeBase = tooLargeTemplate.includes('{size}')
			? tooLargeTemplate.replace('{size}', maxSizeLabel)
			: tooLargeTemplate;
		warnings.push(`${tooLargeBase}: ${rejectedNames.join(', ')}`);
	}

	if (warnings.length > 0) {
		showUploadWarning(warnings.join(' '));
	} else {
		clearUploadWarning();
	}

	updateFileList();
	updateSendButton();
}

// Remove file from selection
// 从选择列表中移除文件
function removeFile(fileId) {
	selectedFiles.delete(fileId);
	clearUploadWarning();
	updateFileList();
	updateSendButton();
}

// Clear all files
// 清空所有文件
function clearAllFiles() {
	selectedFiles.clear();
	clearUploadWarning();
	updateFileList();
	updateSendButton();
}

// Update file list display
// 更新文件列表显示
function updateFileList() {
	if (!uploadModal) return;

	const fileList = $('#file-list', uploadModal);
	const fileListContainer = $('#file-list-container', uploadModal);
	const fileListSummary = $('#file-list-summary', uploadModal);
	const dropZone = $('#file-drop-zone', uploadModal);

	if (selectedFiles.size === 0) {
		fileListContainer.style.display = 'none';
		dropZone.style.display = 'flex';
		return;
	}

	fileListContainer.style.display = 'block';
	dropZone.style.display = 'none';

	// Update file list
	fileList.innerHTML = '';

	for (const [fileId, file] of selectedFiles) {
		const safeFileName = escapeHTML(file.name);
		const fileItem = createElement('div', {
			class: 'file-item',
			'data-file-id': fileId
		}, `
			<div class="file-item-info">
				<div class="file-item-name" title="${safeFileName}">${safeFileName}</div>
				<div class="file-item-size">${formatFileSize(file.size)}</div>
			</div>
			<button class="file-item-remove" type="button" data-file-id="${fileId}">&times;</button>
		`);

		fileList.appendChild(fileItem);

		// Add remove event
		const removeBtn = $('.file-item-remove', fileItem);
		on(removeBtn, 'click', (e) => {
			e.preventDefault();
			removeFile(fileId);
		});
	}
	// Update summary
	const totalSize = Array.from(selectedFiles.values()).reduce((sum, file) => sum + file.size, 0);
	const summaryText = t('file.files_selected', '{count} files selected, {size} total')
		.replace('{count}', selectedFiles.size)
		.replace('{size}', formatFileSize(totalSize));
	fileListSummary.textContent = summaryText;
}

// Update send button state
// 更新发送按钮状态
function updateSendButton() {
	if (!uploadModal) return;

	const sendBtn = $('.file-upload-send-btn', uploadModal);
	sendBtn.disabled = selectedFiles.size === 0;
}

// Handle send files
// 处理发送文件
async function handleSendFiles() {
	if (selectedFiles.size === 0 || !onSendCallback) return;

	const files = Array.from(selectedFiles.values());
	const submit = onSendCallback;

	try {
		// Close modal first
		hideUploadModal();
		
		// Send files through callback
		await submit(files);
		
	} catch (error) {
		console.error('Error sending files:', error);
		if (window.addSystemMsg) {
			window.addSystemMsg(`${t('system.file_send_failed', 'Failed to send files:')} ${error.message}`);
		}
	}
}
