// Import necessary modules
// 导入必要的模块
import { deflate, inflate } from 'fflate';
import { showFileUploadModal } from './util.fileUpload.js';
import { roomsData, activeRoomIndex } from './room.js';
import { t, getCurrentLanguage } from './util.i18n.js';

// Volume chunk size configuration
// Each volume undergoes base64 -> ChaCha20+base64 -> AES-CBC+base64 (~2.37x expansion),
// so 96KB keeps each encrypted WebSocket frame (~230KB) well below the worker's 512KB limit.
export const DEFAULT_VOLUME_SIZE = 96 * 1024; // 96KB

// Maximum allowed file size (single file or combined archive)
// 最大允许文件大小（单文件或合并归档）
export const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

// WebSocket backpressure threshold before yielding batch sends
// WebSocket 背压阈值（超过时暂停发送批次）
const BACKPRESSURE_LIMIT_BYTES = 1024 * 1024; // 1MB
const SEND_BATCH_DELAY_MS = 100;
const RECEIVE_IDLE_MS = 120000;

// File transfer state management
// 文件传输状态管理
if (typeof window !== 'undefined' && !window.fileTransfers) {
	window.fileTransfers = new Map();
}

function getFileTransfers() {
	if (typeof window !== 'undefined') {
		if (!window.fileTransfers) {
			window.fileTransfers = new Map();
		}
		return window.fileTransfers;
	}
	return null;
}

function getActiveRoom() {
	if (activeRoomIndex >= 0 && roomsData[activeRoomIndex]) {
		return roomsData[activeRoomIndex];
	}
	return null;
}

function getActiveRoomId() {
	return getActiveRoom()?.roomId ?? null;
}

function getTransferRoom(transfer) {
	if (transfer && transfer.roomId) {
		const matched = roomsData.find(r => r && r.roomId === transfer.roomId);
		if (matched) return matched;
	}
	return getActiveRoom();
}

// DOM element cache for file progress updates (reduces querySelectorAll calls)
// DOM元素缓存用于文件进度更新（减少querySelectorAll调用）
const fileElementCache = new Map();
const preparing = new Set();

// Register a file element in the cache for efficient updates
// 在缓存中注册文件元素以便高效更新
export function registerFileElement(fileId, element) {
	if (!element) return;
	fileElementCache.set(fileId, {
		element,
		progressContainer: element.querySelector('.file-progress-container'),
		progressBar: element.querySelector('.file-progress'),
		statusText: element.querySelector('.file-status'),
		downloadBtn: element.querySelector('.file-download-btn')
	});
}

// Remove a file element from the cache
// 从缓存中移除文件元素
function unregisterFileElement(fileId) {
	fileElementCache.delete(fileId);
}

// Base64 encoding for binary data (more efficient than hex)
// Base64编码用于二进制数据（比十六进制更高效）
function arrayBufferToBase64(buffer) {
	const uint8Array = new Uint8Array(buffer);
	let binary = '';
	const chunkSize = 0x8000; // 32KB chunks to avoid call stack limits
	
	for (let i = 0; i < uint8Array.length; i += chunkSize) {
		const chunk = uint8Array.subarray(i, i + chunkSize);
		binary += String.fromCharCode.apply(null, chunk);
	}
	
	return btoa(binary);
}

// Base64 decoding back to binary
// Base64解码回二进制数据
function base64ToArrayBuffer(base64) {
	const binary = atob(base64);
	const uint8Array = new Uint8Array(binary.length);
	
	for (let i = 0; i < binary.length; i++) {
		uint8Array[i] = binary.charCodeAt(i);
	}
	
	return uint8Array;
}

// Generate unique file ID
// 生成唯一文件ID
function generateFileId() {
	return 'file_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
}

// Calculate SHA-256 hash for data integrity verification
// 计算SHA-256哈希值用于数据完整性验证
async function calculateHash(data) {
	const hashBuffer = await crypto.subtle.digest('SHA-256', data);
	const hashArray = Array.from(new Uint8Array(hashBuffer));
	return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}



// Threshold for using streaming compression (10MB)
const STREAMING_THRESHOLD = 10 * 1024 * 1024;
// Chunk size for streaming reads (1MB)
const STREAM_CHUNK_SIZE = 1 * 1024 * 1024;

// Compress file into volumes with optimized compression
// 将文件压缩为分卷，优化压缩算法
async function compressFileToVolumes(file, volumeSize = DEFAULT_VOLUME_SIZE) {
	// Use streaming approach for large files
	if (file.size >= STREAMING_THRESHOLD) {
		return compressFileToVolumesStreaming(file, volumeSize);
	}

	// Original approach for smaller files
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = async function(e) {
			const arrayBuffer = new Uint8Array(e.target.result);

			try {
				// Calculate hash of original file for integrity
				const originalHash = await calculateHash(arrayBuffer);

				// Use single compression pass with balanced compression
				// 使用单次压缩，平衡压缩率和速度
				deflate(arrayBuffer, {
					level: 6, // 平衡压缩级别
					mem: 8    // 合理内存使用
				}, (err, compressed) => {
					if (err) {
						reject(err);
						return;
					}

					// Split compressed data into volumes
					const volumes = [];
					for (let i = 0; i < compressed.length; i += volumeSize) {
						const volume = compressed.slice(i, i + volumeSize);
						volumes.push(arrayBufferToBase64(volume));
					}

					resolve({
						volumes,
						originalSize: file.size,
						compressedSize: compressed.length,
						originalHash
					});
				});
			} catch (hashError) {
				reject(hashError);
			}
		};
		reader.onerror = () => reject(reader.error);
		reader.readAsArrayBuffer(file);
	});
}

// Streaming compression for large files - reads in chunks to avoid UI blocking
// 大文件流式压缩 - 分块读取以避免UI阻塞
async function compressFileToVolumesStreaming(file, volumeSize = DEFAULT_VOLUME_SIZE) {
	const chunks = [];
	let offset = 0;

	// Read file in chunks
	while (offset < file.size) {
		const chunk = file.slice(offset, offset + STREAM_CHUNK_SIZE);
		const buffer = await readBlobAsArrayBuffer(chunk);
		chunks.push(new Uint8Array(buffer));
		offset += STREAM_CHUNK_SIZE;
		// Yield to event loop to avoid blocking UI
		await new Promise(r => setTimeout(r, 0));
	}

	// Combine chunks
	const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
	const combined = new Uint8Array(totalLength);
	let pos = 0;
	for (const chunk of chunks) {
		combined.set(chunk, pos);
		pos += chunk.length;
	}

	// Clear chunk references to allow GC
	chunks.length = 0;

	// Calculate hash
	const originalHash = await calculateHash(combined);

	// Compress
	return new Promise((resolve, reject) => {
		deflate(combined, { level: 6, mem: 8 }, (err, compressed) => {
			if (err) return reject(err);

			const volumes = [];
			for (let i = 0; i < compressed.length; i += volumeSize) {
				volumes.push(arrayBufferToBase64(compressed.slice(i, i + volumeSize)));
			}

			resolve({
				volumes,
				originalSize: file.size,
				compressedSize: compressed.length,
				originalHash
			});
		});
	});
}

// Helper to read blob as ArrayBuffer
// 辅助函数：读取Blob为ArrayBuffer
function readBlobAsArrayBuffer(blob) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(reader.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsArrayBuffer(blob);
	});
}

// Compress multiple files into a single archive with volumes
// 将多个文件压缩为单个分卷归档
async function compressFilesToArchive(files, volumeSize = DEFAULT_VOLUME_SIZE) {	try {
		// Create a simple archive format: [file1_size][file1_name_length][file1_name][file1_data][file2_size]...
		// 创建简单的归档格式
		const archiveData = [];
		const fileManifest = [];
		
		for (const file of files) {
			const fileBuffer = await readFileAsArrayBuffer(file);
			const nameBytes = new TextEncoder().encode(file.name);
			
			// Add file metadata to manifest
			fileManifest.push({
				name: file.name,
				size: file.size,
				offset: 0 // Will be calculated later
			});
			
			// File format: [name_length(4)][name][size(8)][data]
			// Use separate arrays to avoid alignment issues
			const nameLengthBytes = new Uint8Array(4);
			const nameLengthView = new DataView(nameLengthBytes.buffer);
			nameLengthView.setUint32(0, nameBytes.length, true); // little endian
			
			const fileSizeBytes = new Uint8Array(8);
			const fileSizeView = new DataView(fileSizeBytes.buffer);
			fileSizeView.setBigUint64(0, BigInt(file.size), true); // little endian
			
			archiveData.push(
				nameLengthBytes,
				nameBytes,
				fileSizeBytes,
				new Uint8Array(fileBuffer)
			);
		}		
		// Combine all data
		const totalLength = archiveData.reduce((sum, part) => sum + part.length, 0);
		
		const combinedData = new Uint8Array(totalLength);
		let offset = 0;
		
		for (const part of archiveData) {
			combinedData.set(part, offset);
			offset += part.length;
		}
		
		// Calculate hash of the entire archive
		const archiveHash = await calculateHash(combinedData);
		
		// Compress the archive
		return new Promise((resolve, reject) => {
			deflate(combinedData, { 
				level: 6,
				mem: 8
			}, (err, compressed) => {
				if (err) {
					reject(err);
					return;
				}
				
				// Split compressed data into volumes
				const volumes = [];
				for (let i = 0; i < compressed.length; i += volumeSize) {
					const volume = compressed.slice(i, i + volumeSize);
					volumes.push(arrayBufferToBase64(volume));
				}
				
				resolve({
					volumes,
					originalSize: totalLength,
					compressedSize: compressed.length,
					archiveHash,
					fileCount: files.length,
					fileManifest
				});
			});
		});
	} catch (error) {
		throw new Error(`Archive compression failed: ${error.message}`);
	}
}

// Helper function to read file as array buffer
// 辅助函数：将文件读取为ArrayBuffer
function readFileAsArrayBuffer(file) {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = (e) => resolve(e.target.result);
		reader.onerror = () => reject(reader.error);
		reader.readAsArrayBuffer(file);
	});
}

// Decompress volumes back to file
// 将分卷解压回文件
async function decompressVolumesToFile(volumes, fileName, originalHash, available) {
	try {
		// Combine all volumes using base64 decoding
		const combinedData = volumes.map(volume => {
			return base64ToArrayBuffer(volume);
		});
		
		const totalLength = combinedData.reduce((sum, arr) => sum + arr.length, 0);
		const compressed = new Uint8Array(totalLength);
		let offset = 0;
		
		for (const data of combinedData) {
			compressed.set(data, offset);
			offset += data.length;
		}
				// Decompress
		return new Promise((resolve, reject) => {
			inflate(compressed, async (err, decompressed) => {
				if (err) {
					reject(err);
					return;
				}
				
				// Verify hash if provided
				if (originalHash) {
					try {
						const calculatedHash = await calculateHash(decompressed);
						if (calculatedHash !== originalHash) {
							reject(new Error('File integrity check failed: hash mismatch'));
							return;
						}
					} catch (hashError) {
						reject(new Error('File integrity check failed: ' + hashError.message));
						return;
					}
				}
				
				if (!available()) return resolve();
				// Create blob and download
				const blob = new Blob([decompressed]);
				const url = URL.createObjectURL(blob);
				const a = document.createElement('a');
				a.href = url;
				a.download = fileName;
				document.body.appendChild(a);
				a.click();
				document.body.removeChild(a);
				URL.revokeObjectURL(url);
				
				resolve();
			});
		});
	} catch (error) {
		console.error('Decompression error:', error);
		throw error;
	}
}

// Decompress archive volumes to multiple files
// 将归档分卷解压为多个文件
async function decompressArchiveToFiles(volumes, fileManifest, archiveHash, available) {
	try {
		// Combine all volumes using base64 decoding
		const combinedData = volumes.map(volume => {
			return base64ToArrayBuffer(volume);
		});
		
		const totalLength = combinedData.reduce((sum, arr) => sum + arr.length, 0);
		const compressed = new Uint8Array(totalLength);
		let offset = 0;
		
		for (const data of combinedData) {
			compressed.set(data, offset);
			offset += data.length;
		}
		
		// Decompress archive
		return new Promise((resolve, reject) => {
			inflate(compressed, async (err, decompressed) => {
				if (err) {
					reject(err);
					return;
				}
				
				// Verify archive hash if provided
				if (archiveHash) {
					try {
						const calculatedHash = await calculateHash(decompressed);
						if (calculatedHash !== archiveHash) {
							reject(new Error('Archive integrity check failed: hash mismatch'));
							return;
						}
					} catch (hashError) {
						reject(new Error('Archive integrity check failed: ' + hashError.message));
						return;
					}
				}
						// Extract files from archive
				let dataOffset = 0;
				const extractedFiles = [];
						for (let i = 0; i < fileManifest.length; i++) {
					// Read file metadata: [name_length(4)][name][size(8)][data]
					const nameLengthBytes = decompressed.slice(dataOffset, dataOffset + 4);
					const nameLengthView = new DataView(nameLengthBytes.buffer);
					const nameLength = nameLengthView.getUint32(0, true); // little endian
					dataOffset += 4;
					
					const nameBytes = decompressed.slice(dataOffset, dataOffset + nameLength);
					const fileName = new TextDecoder().decode(nameBytes);
					dataOffset += nameLength;
					
					// Use DataView to read BigUint64 safely
					const fileSizeBytes = decompressed.slice(dataOffset, dataOffset + 8);
					const fileSizeView = new DataView(fileSizeBytes.buffer);
					const fileSize = Number(fileSizeView.getBigUint64(0, true)); // little endian
					dataOffset += 8;
					
					const fileData = decompressed.slice(dataOffset, dataOffset + fileSize);
					dataOffset += fileSize;
					
					if (!available()) return resolve();
					// Create and download file
					const blob = new Blob([fileData]);
					const url = URL.createObjectURL(blob);
					const a = document.createElement('a');
					a.href = url;
					a.download = fileName;
					document.body.appendChild(a);
					a.click();
					document.body.removeChild(a);
					URL.revokeObjectURL(url);
					
					extractedFiles.push(fileName);
					
					// Add small delay between downloads to avoid overwhelming the browser
					await new Promise(resolve => setTimeout(resolve, 100));
				}
				
				resolve(extractedFiles);
			});
		});
	} catch (error) {
		console.error('Archive decompression error:', error);
		throw error;
	}
}

// Setup file sending functionality
// 设置文件发送功能
export function setupFileSend({
	_inputSelector,
	attachBtnSelector,
	_fileInputSelector,
	onSend
}) {
	const attachBtn = document.querySelector(attachBtnSelector);

	if (attachBtn) {
		// 点击附件按钮显示文件上传模态框
		// Click attach button to show file upload modal
		attachBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();

			// Capture the audience before opening the picker. A participant may leave
			// while the user is still choosing a file, or before an explicit retry.
			const room = getActiveRoom();
			if (!room) return;
			const uploadContext = {
				roomId: room.roomId,
				userName: room.myUserName,
				privateChatTargetId: room.privateChatTargetId ?? null,
				privateChatTargetName: room.privateChatTargetName ?? null
			};
			const target = uploadContext.privateChatTargetId;
			if (!target) uploadContext.audience = room.chat?.fileAudience() ?? null;
			const sameScope = () => room === getActiveRoom() &&
				(room.privateChatTargetId ?? null) === target;
			const sameAudience = () => target
				? room.chat?.isPeerSecured(target)
				: uploadContext.audience && uploadContext.audience === room.chat?.fileAudience();
			const reselect = () => {
				if (room === getActiveRoom()) {
					window.addSystemMsg?.(getCurrentLanguage() === 'zh'
						? '接收人或连接已变化，请确认对象后重新选择文件。'
						: 'Recipient or connection changed. Confirm recipients and select the file again.');
				}
				return false;
			};
			showFileUploadModal(async (files) => {
				if (!sameScope() || (!target && !sameAudience())) return reselect();
				const upload = () => handleFilesUpload(files, (msg) => {
					// Compression and backpressure can both yield to roster changes.
					if (!target && !sameAudience()) {
						if (msg.type === 'file_start') forgetFileTransfer(msg.fileId, room.roomId);
						return reselect();
					}
					return onSend({ ...msg, userName: uploadContext.userName }, uploadContext);
				}, uploadContext.roomId, retry);
				const retry = () => {
					if (!sameScope() || !room.chat?.isOpen?.() || !sameAudience()) return reselect();
					void upload();
					return true;
				};
				await upload();
			}, target
				? (getCurrentLanguage() === 'zh' ? '仅发送给 · ' : 'Only to · ') + uploadContext.privateChatTargetName
				: (getCurrentLanguage() === 'zh' ? '全房间 · 当前加密成员' : 'Room · Currently connected encrypted peers'));
		});
	}
}

// Handle files upload
// 处理文件上传
async function handleFilesUpload(files, onSend, roomId = null, retry = null) {
	if (!files || files.length === 0) return;

	const transfers = getFileTransfers();
	if (!transfers) return;

	// Validate file size limits before compressing
	let totalSize = 0;
	for (const file of files) {
		if (file.size > MAX_FILE_SIZE) {
			if (window.addSystemMsg) {
				window.addSystemMsg(
					`${t('file.too_large', `File exceeds the ${formatFileSize(MAX_FILE_SIZE)} limit`)}: ${file.name}`
				);
			}
			return;
		}
		totalSize += file.size;
	}
	if (totalSize > MAX_FILE_SIZE) {
		if (window.addSystemMsg) {
			window.addSystemMsg(
				t('file.too_large', `Total file size exceeds the ${formatFileSize(MAX_FILE_SIZE)} limit`)
			);
		}
		return;
	}

	const fileId = generateFileId();
	const transferRoomId = roomId !== null && roomId !== undefined ? roomId : getActiveRoomId();
	const pending = { roomId: transferRoomId };
	preparing.add(pending);

	try {
		// Progress tracking (stubs for future use)
		function showProgress(_message) {
			// Reserved for progress display
		}

		function updateProgress(_message) {
			// Reserved for progress updates
		}

		if (files.length === 1) {
			// Single file upload
			const file = files[0];
			showProgress();

			const { volumes, originalSize, compressedSize, originalHash } = await compressFileToVolumes(file);
			if (!preparing.has(pending)) return;

			updateProgress();

			// Create file transfer state tracked by stable roomId
			const fileTransfer = {
				fileId,
				fileName: file.name,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				sentVolumes: 0,
				status: 'sending',
				originalHash,
				roomId: transferRoomId
			};

			transfers.set(fileId, fileTransfer);

			// Send file start message
			const startResult = onSend({
				type: 'file_start',
				fileId,
				fileName: file.name,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				originalHash
			});

			if (startResult === false) {
				fileTransfer.status = 'failed';
				updateFileProgress(fileId);
				if (window.addSystemMsg && transferRoomId === getActiveRoomId() && !retry) {
					window.addSystemMsg(`${t('system.file_send_failed', 'Failed to send files:')} ${file.name}`);
				}
				return;
			}

			// Send volumes
			await sendVolumes(fileId, volumes, onSend, updateProgress, file.name, !retry);

		} else {
			// Multiple files upload - create archive
			showProgress();

			const { volumes, originalSize, compressedSize, archiveHash, fileCount, fileManifest } = await compressFilesToArchive(files);
			if (!preparing.has(pending)) return;

			updateProgress();

			// Create file transfer state for archive tracked by stable roomId
			const fileTransfer = {
				fileId,
				fileName: `${files.length} files.zip`, // Virtual archive name
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				sentVolumes: 0,
				status: 'sending',
				archiveHash,
				fileCount,
				fileManifest,
				isArchive: true,
				roomId: transferRoomId
			};

			transfers.set(fileId, fileTransfer);

			// Send archive start message
			const startResult = onSend({
				type: 'file_start',
				fileId,
				fileName: `${files.length} files`,
				originalSize,
				compressedSize,
				totalVolumes: volumes.length,
				archiveHash,
				fileCount,
				fileManifest,
				isArchive: true
			});

			if (startResult === false) {
				fileTransfer.status = 'failed';
				updateFileProgress(fileId);
				if (window.addSystemMsg && transferRoomId === getActiveRoomId() && !retry) {
					window.addSystemMsg(`${t('system.file_send_failed', 'Failed to send files:')} ${files.length} files`);
				}
				return;
			}

			// Send volumes
			await sendVolumes(fileId, volumes, onSend, updateProgress, `${files.length} files`, !retry);
		}

	} catch {
		if (!preparing.has(pending)) return;
		if (window.addSystemMsg && transferRoomId === getActiveRoomId()) {
			window.addSystemMsg(getCurrentLanguage() === 'zh' ? '无法压缩，请重新选择文件。' : 'Compression failed. Select the files again.');
		}
	} finally {
		const transfer = transfers.get(fileId);
		if (transfer?.status === 'failed' && retry) {
			transfer.retry = retry;
			updateFileProgress(fileId);
		}
		preparing.delete(pending);
	}
}

// Cancel an in-flight file transfer cleanly
// 取消进行中的文件传输
export function cancelFileTransfer(fileId) {
	const transfers = getFileTransfers();
	if (!transfers) return false;
	const transfer = transfers.get(fileId);
	if (!transfer) return false;
	if (transfer.status === 'completed' || transfer.status === 'failed' || transfer.status === 'cancelled') {
		return false;
	}
	if (transfer._sendTimer) {
		clearTimeout(transfer._sendTimer);
		transfer._sendTimer = null;
	}
	clearTimeout(transfer._receiveTimer);
	if (transfer.volumeData) transfer.volumeData.length = 0;
	transfer.status = 'cancelled';
	updateFileProgress(fileId);
	if (typeof transfer._resolveSend === 'function') {
		transfer._resolveSend(false);
	}
	return true;
}

// Forget one transfer by both room and file ID, including a running sender.
export function forgetFileTransfer(fileId, roomId) {
	const transfers = getFileTransfers();
	const transfer = transfers?.get(fileId);
	if (!transfer || roomId === null || roomId === undefined) return false;
	const owner = typeof roomId === 'string' ? transfer.roomId : transfer.roomIndex;
	if (owner !== roomId) return false;
	clearTimeout(transfer._receiveTimer);
	if (transfer._sendTimer) clearTimeout(transfer._sendTimer);
	if (transfer.status === 'sending' || transfer.status === 'receiving') {
		transfer.status = 'cancelled';
	}
	transfer._resolveSend?.(false);
	transfer.retry = null;
	transfer.receivedVolumes?.clear();
	if (transfer.volumeData) transfer.volumeData.length = 0;
	unregisterFileElement(fileId);
	transfers.delete(fileId);
	return true;
}

export function cleanupRoomFileTransfers(roomId) {
	const transfers = getFileTransfers();
	if (!transfers || roomId === undefined || roomId === null) return 0;
	for (const pending of preparing) {
		if (pending.roomId === roomId) preparing.delete(pending);
	}
	let removed = 0;
	for (const fileId of transfers.keys()) {
		if (forgetFileTransfer(fileId, roomId)) removed++;
	}
	return removed;
}

// Alias for clearing a room's file transfers (e.g., Clear Chat & Cache)
// 清理房间文件传输的别名（用于清空聊天与缓存）
export function clearRoomFileTransfers(roomId) {
	return cleanupRoomFileTransfers(roomId);
}

// Send volumes with progress tracking, error handling, and WebSocket backpressure control
// 发送分卷并跟踪进度，处理发送失败与 WebSocket 背压控制
export function sendVolumes(fileId, volumes, onSend, updateProgress = () => {}, fileName = '', reportFailure = true) {
	const transfers = getFileTransfers();
	const fileTransfer = transfers ? transfers.get(fileId) : null;
	if (!fileTransfer) return Promise.resolve(false);

	let currentVolume = 0;
	const batchSize = 5; // 每批发送5个分卷

	return new Promise((resolve) => {
		function finish(ok) {
			if (fileTransfer._sendTimer) {
				clearTimeout(fileTransfer._sendTimer);
				fileTransfer._sendTimer = null;
			}
			fileTransfer._resolveSend = null;
			resolve(ok);
		}

		function markFailed() {
			fileTransfer.status = 'failed';
			updateFileProgress(fileId);
			if (reportFailure && window.addSystemMsg) {
				const label = fileName || fileTransfer.fileName || fileId;
				window.addSystemMsg(`${t('system.file_send_failed', 'Failed to send files:')} ${label}`);
			}
			finish(false);
		}

		fileTransfer._resolveSend = finish;

		function sendNextBatch() {
			fileTransfer._sendTimer = null;

			// Stop if transfer was cancelled, removed, or already failed
			if (
				!transfers.has(fileId) ||
				fileTransfer.status === 'cancelled' ||
				fileTransfer.status === 'failed'
			) {
				finish(false);
				return;
			}

			// WebSocket backpressure check: yield without dropping volumes when buffer > 1MB
			const rd = getTransferRoom(fileTransfer);
			const bufferedAmount = rd?.chat?.connection?.bufferedAmount ?? 0;
			if (bufferedAmount > BACKPRESSURE_LIMIT_BYTES) {
				fileTransfer._sendTimer = setTimeout(sendNextBatch, SEND_BATCH_DELAY_MS);
				return;
			}

			if (currentVolume >= volumes.length) {
				// 发送完成消息
				const completeResult = onSend({
					type: 'file_complete',
					fileId
				});
				if (completeResult === false) {
					markFailed();
					return;
				}

				fileTransfer.status = 'completed';
				updateFileProgress(fileId);
				updateProgress(`✓ Sent ${fileName} successfully`);
				finish(true);
				return;
			}

			// 发送当前批次
			const batchEnd = Math.min(currentVolume + batchSize, volumes.length);

			for (let i = currentVolume; i < batchEnd; i++) {
				if (!transfers.has(fileId) || fileTransfer.status === 'cancelled') {
					finish(false);
					return;
				}
				const volumeMsg = {
					type: 'file_volume',
					fileId,
					volumeIndex: i,
					volumeData: volumes[i],
					isLast: i === volumes.length - 1
				};
				const sendResult = onSend(volumeMsg);
				if (sendResult === false) {
					markFailed();
					return;
				}
				fileTransfer.sentVolumes = i + 1;
			}

			// 更新发送进度
			updateFileProgress(fileId);
			currentVolume = batchEnd;

			// 继续发送下一批，使用较短的延迟
			fileTransfer._sendTimer = setTimeout(sendNextBatch, SEND_BATCH_DELAY_MS);
		}

		// 开始发送
		sendNextBatch();
	});
}

function findFileElement(fileId) {
	if (typeof document === 'undefined') return null;
	const targetId = String(fileId ?? '');
	const elements = document.querySelectorAll('[data-file-id]');
	for (const el of elements) {
		if (el.getAttribute('data-file-id') === targetId) {
			return el;
		}
	}
	return null;
}

// Update file progress in chat using cached DOM elements
// 使用缓存的DOM元素更新聊天中的文件进度
export function updateFileProgress(fileId) {
	const transfers = getFileTransfers();
	const transfer = transfers ? transfers.get(fileId) : null;
	if (!transfer) return;

	let cached = fileElementCache.get(fileId);

	// Cache miss or element disconnected - try to find and cache it
	if (!cached || !cached.element?.isConnected) {
		// Clear stale cache entry
		if (cached) {
			fileElementCache.delete(fileId);
		}
		const element = findFileElement(fileId);
		if (!element) return;
		registerFileElement(fileId, element);
		cached = fileElementCache.get(fileId);
	}

	const { element, progressContainer, progressBar, statusText, downloadBtn } = cached;
	const terminalStatusClasses = ['file-status-failed', 'file-status-incomplete', 'file-status-cancelled'];

	if (element) {
		element.setAttribute('data-status', transfer.status);
		const existingCancel = element.querySelector('.file-cancel-btn');
		if (transfer.status === 'sending' || transfer.status === 'receiving') {
			if (!existingCancel) {
				const cancelBtn = document.createElement('button');
				cancelBtn.type = 'button';
				cancelBtn.className = 'file-cancel-btn';
				cancelBtn.textContent = t('file.cancel', 'Cancel');
				cancelBtn.onclick = (event) => {
					event.stopPropagation();
					cancelFileTransfer(fileId);
				};
				element.append(cancelBtn);
			}
		} else {
			existingCancel?.remove();
		}
		if (transfer.retry && !element.querySelector('.file-retry')) {
			const button = document.createElement('button');
			button.type = 'button';
			button.className = 'file-retry';
			button.textContent = getCurrentLanguage() === 'zh' ? '重新发送' : 'Retry send';
			button.onclick = () => {
				if (transfer.retry?.()) {
					transfer.retry = null;
					button.remove();
				}
			};
			element.append(button);
		}
	}

	// Determine if sender (sender has no receivedVolumes/volumeData)
	const isSender = !transfer.receivedVolumes && (!transfer.volumeData || transfer.volumeData.length === 0);

	if (transfer.status === 'sending') {
		const progress = transfer.totalVolumes > 0 ? (transfer.sentVolumes / transfer.totalVolumes) * 100 : 0;
		if (progressContainer) {
			progressContainer.style.display = 'block';
			progressContainer.classList.remove('fade-out');
		}
		if (progressBar) {
			progressBar.classList.remove(...terminalStatusClasses);
			progressBar.style.width = `${progress}%`;
		}
		if (statusText) {
			statusText.classList.remove(...terminalStatusClasses);
			statusText.textContent = `${t('file.sending', 'Sending')} ${Math.floor(progress)}% · ${transfer.sentVolumes}/${transfer.totalVolumes}`;
		}
		if (downloadBtn) {
			downloadBtn.classList.remove('show', 'animate-in');
			downloadBtn.style.display = 'none';
		}
	} else if (transfer.status === 'receiving') {
		const receivedCount = transfer.receivedVolumes ? transfer.receivedVolumes.size : 0;
		const progress = transfer.totalVolumes > 0 ? (receivedCount / transfer.totalVolumes) * 100 : 0;
		if (progressContainer) {
			progressContainer.style.display = 'block';
			progressContainer.classList.remove('fade-out');
		}
		if (progressBar) {
			progressBar.classList.remove(...terminalStatusClasses);
			progressBar.style.width = `${progress}%`;
		}
		if (statusText) {
			statusText.classList.remove(...terminalStatusClasses);
			statusText.textContent = `${t('file.receiving', 'Receiving')} ${Math.floor(progress)}% · ${receivedCount}/${transfer.totalVolumes}`;
		}
		if (downloadBtn) {
			downloadBtn.classList.remove('show', 'animate-in');
			downloadBtn.style.display = 'none';
		}
	} else if (transfer.status === 'failed') {
		if (progressContainer) {
			progressContainer.style.display = 'block';
			progressContainer.classList.remove('fade-out');
		}
		if (progressBar) {
			progressBar.classList.remove(...terminalStatusClasses);
			progressBar.classList.add('file-status-failed');
			progressBar.style.width = '100%';
		}
		if (statusText) {
			statusText.classList.remove(...terminalStatusClasses);
			statusText.classList.add('file-status-failed');
			statusText.textContent = t('file.failed', 'Failed');
		}
		if (downloadBtn) {
			downloadBtn.classList.remove('show', 'animate-in');
			downloadBtn.style.display = 'none';
		}
		unregisterFileElement(fileId);
	} else if (transfer.status === 'incomplete') {
		const receivedCount = transfer.receivedVolumes ? transfer.receivedVolumes.size : 0;
		const progress = transfer.totalVolumes > 0 ? (receivedCount / transfer.totalVolumes) * 100 : 0;
		if (progressContainer) {
			progressContainer.style.display = 'block';
			progressContainer.classList.remove('fade-out');
		}
		if (progressBar) {
			progressBar.classList.remove(...terminalStatusClasses);
			progressBar.classList.add('file-status-incomplete');
			progressBar.style.width = `${progress}%`;
		}
		if (statusText) {
			statusText.classList.remove(...terminalStatusClasses);
			statusText.classList.add('file-status-incomplete');
			statusText.textContent = `${t('file.incomplete', 'Incomplete')} ${receivedCount}/${transfer.totalVolumes}`;
		}
		if (downloadBtn) {
			downloadBtn.classList.remove('show', 'animate-in');
			downloadBtn.style.display = 'none';
		}
		unregisterFileElement(fileId);
	} else if (transfer.status === 'cancelled') {
		if (progressContainer) {
			progressContainer.style.display = 'block';
			progressContainer.classList.remove('fade-out');
		}
		if (progressBar) {
			progressBar.classList.remove(...terminalStatusClasses);
			progressBar.classList.add('file-status-cancelled');
			progressBar.style.width = '100%';
		}
		if (statusText) {
			statusText.classList.remove(...terminalStatusClasses);
			statusText.classList.add('file-status-cancelled');
			statusText.textContent = t('file.cancelled', 'Cancelled');
		}
		if (downloadBtn) {
			downloadBtn.classList.remove('show', 'animate-in');
			downloadBtn.style.display = 'none';
		}
		unregisterFileElement(fileId);
	} else if (transfer.status === 'completed') {
		// Completion animation sequence
		if (progressContainer) {
			progressContainer.classList.add('fade-out');
			setTimeout(() => {
				progressContainer.style.display = 'none';
			}, 400);
		}

		if (downloadBtn) {
			// Only show download button for receiver
			if (isSender) {
				downloadBtn.classList.remove('show', 'animate-in');
				downloadBtn.style.display = 'none';
			} else {
				// Delay showing download button until progress bar fades
				setTimeout(() => {
					downloadBtn.style.display = 'flex';
					downloadBtn.classList.add('show');
					downloadBtn.disabled = false;
					setTimeout(() => {
						downloadBtn.classList.add('animate-in');
					}, 50);
					setTimeout(() => {
						downloadBtn.classList.remove('animate-in');
					}, 550);
				}, 200);
			}
		}

		// Clean up cache after completion animation
		setTimeout(() => unregisterFileElement(fileId), 1000);
	}
}

// Handle incoming file messages
// 处理接收到的文件消息
export function handleFileMessage(message, isPrivate = false, roomId = null, isActiveRoom = true, record = null, senderId = null) {
	if (!message || !message.type) return;
	const { type, fileId } = message;
	const existing = getFileTransfers()?.get(fileId);
	if (existing) {
		if (type === 'file_start' || existing.status !== 'receiving' ||
			(roomId !== null && existing.roomId !== roomId) ||
			existing.senderId !== senderId || existing.isPrivate !== isPrivate) return;
		// Background timers may not have run before a late packet arrived.
		if (Date.now() >= existing.receiveUntil) return finishReceipt(existing, false);
	}

	switch (type) {
		case 'file_start':
			handleFileStart(message, isPrivate, roomId, isActiveRoom, record, senderId);
			break;
		case 'file_volume':
			handleFileVolume(message);
			break;
		case 'file_complete':
			if (existing) finishReceipt(existing, true);
			break;
	}
}

// Handle file start message
// 处理文件开始消息
function handleFileStart(message, isPrivate, roomId, isActiveRoom, record, senderId) {
	const transfers = getFileTransfers();
	if (!transfers) return;

	const {
		fileId,
		fileName,
		originalSize,
		compressedSize,
		totalVolumes,
		originalHash,
		archiveHash,
		fileCount,
		fileManifest,
		isArchive,
		userName
	} = message;

	const resolvedRoomId = roomId !== null && roomId !== undefined ? roomId : getActiveRoomId();
	const safeTotalVolumes = Number.isInteger(totalVolumes) && totalVolumes >= 0 ? totalVolumes : 0;

	const fileTransfer = {
		fileId,
		fileName,
		originalSize,
		compressedSize,
		totalVolumes: safeTotalVolumes,
		receivedVolumes: new Set(),
		volumeData: new Array(safeTotalVolumes),
		status: 'receiving',
		senderId,
		isPrivate,
		originalHash,
		archiveHash,
		fileCount,
		fileManifest,
		isArchive,
		userName, // 记录发送者名字
		roomId: resolvedRoomId // Track stable roomId for cleanup
	};

	transfers.set(fileId, fileTransfer);
	extendReceipt(fileTransfer);

	// Only render immediately in chat when this is the active room;
	// inactive rooms already stored metadata in room.messages and render on switchRoom.
	if (isActiveRoom && window.addOtherMsg) {
		let displayData;
		if (isArchive) {
			displayData = {
				type: 'file',
				fileId,
				fileName: `${fileCount} files`,
				originalSize,
				totalVolumes,
				fileCount,
				isArchive: true,
				archiveHash,
				userName
			};
		} else {
			displayData = {
				type: 'file',
				fileId,
				fileName,
				originalSize,
				totalVolumes,
				originalHash,
				userName
			};
		}

		window.addOtherMsg(displayData, userName, userName, false, isPrivate ? 'file_private' : 'file', record?.timestamp, record);
	}
}

// Handle file volume message
// 处理文件分卷消息
function handleFileVolume(message) {
	const transfers = getFileTransfers();
	if (!transfers) return;
	const { fileId, volumeIndex, volumeData } = message;
	const transfer = transfers.get(fileId);

	if (!transfer || transfer.status !== 'receiving') return;
	if (!Number.isInteger(volumeIndex) || volumeIndex < 0 || volumeIndex >= transfer.totalVolumes) {
		return;
	}

	if (transfer.receivedVolumes.has(volumeIndex)) return;
	extendReceipt(transfer);
	transfer.receivedVolumes.add(volumeIndex);
	transfer.volumeData[volumeIndex] = volumeData;

	updateFileProgress(fileId);
}

// A cancelled or failed upload may never send its terminal frame. Only
// progress extends the deadline, so slow large transfers can keep going.
function extendReceipt(transfer) {
	clearTimeout(transfer._receiveTimer);
	transfer.receiveUntil = Date.now() + RECEIVE_IDLE_MS;
	transfer._receiveTimer = setTimeout(() => {
		if (getFileTransfers()?.get(transfer.fileId) === transfer) finishReceipt(transfer, false);
	}, RECEIVE_IDLE_MS);
}

function finishReceipt(transfer, complete) {
	if (transfer.status !== 'receiving') return;
	clearTimeout(transfer._receiveTimer);
	transfer._receiveTimer = null;
	if (complete && transfer.totalVolumes > 0 && transfer.receivedVolumes.size === transfer.totalVolumes) {
		transfer.status = 'completed';
	} else {
		transfer.status = 'incomplete';
		transfer.volumeData.length = 0;
	}
	updateFileProgress(transfer.fileId);
}

export function interruptFileReceipts(roomId, senderId = null) {
	for (const transfer of getFileTransfers()?.values() || []) {
		if (transfer.roomId !== roomId || (senderId !== null && senderId !== transfer.senderId)) continue;
		finishReceipt(transfer, false);
	}
}

// Download file from volumes
// 从分卷下载文件
export async function downloadFile(fileId) {
	const transfer = window.fileTransfers.get(fileId);
	if (!transfer || transfer.status !== 'completed') return;
	const available = () => window.fileTransfers.get(fileId) === transfer;
	
	try {
		if (transfer.isArchive) {
			// Download archive as multiple files
			await decompressArchiveToFiles(transfer.volumeData, transfer.fileManifest, transfer.archiveHash, available);
			// 删除系统提示
		} else {
			// Download single file
			await decompressVolumesToFile(transfer.volumeData, transfer.fileName, transfer.originalHash, available);
			// 删除系统提示
		}
	} catch (error) {
		if (!available()) return;
		console.error('Download error:', error);
		const prefix = getCurrentLanguage() === 'zh' ? '文件下载失败：' : 'Failed to download: ';
		window.addSystemMsg(`${prefix}${error.message}`);
	}
}

// Format file size
// 格式化文件大小
export function formatFileSize(bytes) {
	if (bytes === 0) return '0 Bytes';
	const k = 1024;
	const sizes = ['Bytes', 'KB', 'MB', 'GB'];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Legacy image send function for backward compatibility
// 向后兼容的图片发送函数
export function setupImageSend(config) {
	setupFileSend(config);
}