// Unified message sending utilities
// 统一的消息发送工具

import { t } from './util.i18n.js';

/**
 * Send an encrypted message (private or public)
 * 发送加密消息（私聊或公聊）
 * @param {Object} rd - Room data object containing chat instance
 * @param {string} messageType - Type of message ('text', 'image', 'file_start', etc.)
 * @param {*} messageContent - Content to send (string, object, etc.)
 * @param {Object} options - Options including isPrivate flag
 * @returns {{ success: boolean, error?: string }}
 */
export function sendEncryptedMessage(rd, messageType, messageContent, options = {}) {
	const { isPrivate = false } = options;

	if (!rd?.chat) {
		return { success: false, error: 'no_chat_instance' };
	}

	const type = isPrivate ? `${messageType}_private` : messageType;

	if (isPrivate && rd.privateChatTargetId) {
		if (typeof rd.chat.isPeerSecured !== 'function' || !rd.chat.isPeerSecured(rd.privateChatTargetId)) {
			return {
				success: false,
				error: 'user_not_connected',
				message: `${t('system.private_message_failed', 'Cannot send private message to')} ${rd.privateChatTargetName}. ${t('system.user_not_connected', 'User might not be fully connected.')}`
			};
		}

		const sent = Boolean(rd.chat.sendPrivateMessage(rd.privateChatTargetId, type, messageContent));
		if (!sent) {
			return {
				success: false,
				error: 'send_failed',
				message: t('system.send_failed', 'Message failed to send. It may be too large or the connection was lost.')
			};
		}

		return { success: true };
	} else if (!isPrivate) {
		// Public channel message
		const sent = Boolean(rd.chat.sendChannelMessage(messageType, messageContent));
		if (!sent) {
			return {
				success: false,
				error: 'send_failed',
				message: t('system.send_failed', 'Message failed to send. It may be too large or the connection was lost.')
			};
		}
		return { success: true };
	}

	return { success: false, error: 'invalid_state' };
}

/**
 * Check if private chat is available for the current room
 * 检查当前房间是否可以进行私聊
 * @param {Object} rd - Room data object
 * @returns {boolean}
 */
export function isPrivateChatAvailable(rd) {
	if (!rd?.privateChatTargetId || !rd?.chat) return false;
	return typeof rd.chat.isPeerSecured === 'function' && rd.chat.isPeerSecured(rd.privateChatTargetId);
}
