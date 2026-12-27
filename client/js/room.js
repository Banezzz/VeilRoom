import { claimNickname } from './nickname.js';
import { stopSharing } from './online-invite.js';
import { confirmDialog } from './util.dialog.js';
import { receiveReaction, storedNote, changeScope, restoreDraft, trackUnread, roomUnreadCount } from './chat-actions.js';
import {
	trackMessage,
	rememberExpiry,
	forgetMessage,
	clearRoomHistory,
	clearOnMeetingLeave,
	emergencyExit,
	dismissChatNotifications
} from './chat-expiry.js';
export { clearRoomHistory, clearOnMeetingLeave, emergencyExit };
// Room management logic for VeilRoom web client
// VeilRoom 网页客户端的房间管理逻辑

import {
	createAvatarSVG
} from './util.avatar.js';
import {
	renderChatArea,
	addSystemMsg,
	updateChatInputStyle
} from './chat.js';
import {
	renderMainHeader,
	renderUserList
} from './ui.js';
import {
	escapeHTML
} from './util.string.js';
import {
	$id,
	createElement
} from './util.dom.js';
import { getCurrentLanguage, t } from './util.i18n.js';
import {
	handleFileMessage,
	interruptFileReceipts,
	cleanupRoomFileTransfers,
	clearRoomFileTransfers
} from './util.file.js';

import { createRoomCall } from './room-call.js';
import { createCallView } from './call-view.js';
import { refreshInvitation } from './invitations.js';

// Maximum messages to keep per room to prevent memory growth
// 每个房间最大消息数量，防止内存增长
const MAX_MESSAGES_PER_ROOM = 500;

let roomsData = [];
let activeRoomIndex = -1;
let roomIdCounter = 0;

const callServices = { relay: false, sfu: false, ready: false };
let requestedServices = false;
let callView;
function renderCall() {
	const call = roomsData[activeRoomIndex]?.call;
	const state = call?.state();
	if (state?.screen) dismissChatNotifications();
	callView?.render(state ?? {
		roomId: '', connected: false, phase: 'idle', available: callServices, participants: []
	});
}

export function setupRoomCalls() {
	if (callView) return;
	const active = () => roomsData[activeRoomIndex]?.call?.actions;
	const methods = ['join', 'leave', 'hotplug', 'camera', 'share', 'sharePause', 'mute', 'focus', 'control',
		'invite', 'audioSettings', 'videoSettings', 'pip', 'hand', 'react', 'pin', 'quality', 'visible', 'device', 'blur', 'board', 'captions', 'respondMute'];
	callView = createCallView(Object.fromEntries(methods.map((key) =>
		[key, (...args) => active()?.[key](...args)]
	)));
	document.addEventListener('visibilitychange', () => active()?.visibilityChanged());
	window.addEventListener('pagehide', () => active()?.leave());
	// The OS can go offline well before an established WebSocket times out.
	window.addEventListener('offline', () => {
		const room = roomsData.at(activeRoomIndex);
		room?.call?.interrupt();
		if (room) emitConnectionStateChange(room);
	});
	window.addEventListener('online', () => {
		for (const room of roomsData) {
			if (room.chat?.isOpen()) room.call?.resume();
			else room.chat?.resumeNetwork();
		}
		const room = roomsData.at(activeRoomIndex);
		if (room) emitConnectionStateChange(room);
		renderCall();
	});
 navigator.connection?.addEventListener?.('change',()=>roomsData[activeRoomIndex]?.call?.networkChange());
 window.addEventListener('beforeunload',event=>{
 if(roomsData[activeRoomIndex]?.call?.state().phase==='active'){event.preventDefault();event.returnValue=true;}
 });
}

function discoverCallServices() {
	if (requestedServices || !callView) return;
	requestedServices = true;
	// Static and Docker deployments have no managed media API. Direct mode remains opt-in.
	fetch('/api/calls', { mode: 'same-origin', redirect: 'error', cache: 'no-store' })
		.then((r) => r.ok && r.headers.get('content-type')?.includes('application/json') ? r.json() : {})
		.then((data) => {
			callServices.relay = data?.relay === true;
			callServices.sfu = data?.sfu === true;
			callServices.quality = data?.quality;
			callServices.probes = data?.probes || 0;
			callServices.ready = true;
			renderCall();
		})
		.catch(() => {
			requestedServices = false;
			callServices.ready = true;
			renderCall();
		});
}

// Generate a stable unique room ID
// 生成稳定的唯一房间 ID
function generateRoomId() {
	roomIdCounter += 1;
	return `room_${Date.now()}_${roomIdCounter}_${Math.random().toString(36).slice(2, 8)}`;
}

// Dispatch connectionStateChange event for a room
// 派发房间连接状态变更事件
function emitConnectionStateChange(rd) {
	if (!rd) return;
	if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
		window.dispatchEvent(new CustomEvent('connectionStateChange', {
			detail: { roomId: rd.roomId, state: rd.connectionState }
		}));
	}
}

// Update room connectionState and emit event if changed
// 更新房间连接状态并在状态变化时派发事件
function setRoomConnectionState(rd, state) {
	if (!rd || rd.connectionState === state) return false;
	rd.connectionState = state;
	if(state==='reconnecting'&&rd.call?.interrupt)rd.call.interrupt(true);
 else if (state !== 'connected') rd.call?.reset();
	else rd.call?.render();
	emitConnectionStateChange(rd);
	return true;
}

// Append a system message to a specific room and render if active
// 向指定房间追加系统消息，仅在当前激活房间时立即渲染
export function appendRoomSystemMsg(rd, text) {
	if (!rd || !rd.messages) return;
	const ts = Date.now();
	const record = pushMessage(rd, {
		type: 'system',
		text,
		timestamp: ts
	});
	const currentIdx = roomsData.indexOf(rd);
	if (currentIdx !== -1 && activeRoomIndex === currentIdx) {
		addSystemMsg(text, true, ts, record);
	}
}

// Trim messages array if it exceeds the limit
// 如果消息数组超过限制则裁剪
function trimMessages(messages) {
	if (messages && messages.length > MAX_MESSAGES_PER_ROOM) {
		messages.splice(0, messages.length - MAX_MESSAGES_PER_ROOM).forEach(forgetMessage);
	}
}

// Push a message and automatically trim to prevent memory growth
// 推送消息并自动裁剪以防止内存增长
export function pushMessage(rd, msg, sentAt) {
	if (!rd || !rd.messages || !trackMessage(rd, msg, sentAt)) return;
	rd.messages.push(msg);
	trackUnread(rd,msg);
	trimMessages(rd.messages);
	return msg;
}

// Get a new room data object
// 获取一个新的房间数据对象
export function getNewRoomData() {
	return {
		roomId: generateRoomId(),
		roomName: '',
		connectionState: 'connecting',
		userList: [],
		userMap: {},
		myId: null,
		myUserName: '',
		chat: null,
		messages: [],
		prevUserList: [],
		knownUserIds: new Set(),
		get unreadCount() { return roomUnreadCount(this); },
		failedPeerIds: new Set(),
		privateChatPaused: false,
		privateChatTargetId: null,
		privateChatTargetName: null
	};
}

// Switch to another room by index
// 切换到指定索引的房间
export function switchRoom(index) {
	if (index < 0 || index >= roomsData.length) return;
	const changed = activeRoomIndex !== index;
	if (changed) {
		changeScope();
		roomsData[activeRoomIndex]?.call?.leave();
	}
	activeRoomIndex = index;
	renderCall();
	const rd = roomsData[index];
	if (changed) restoreDraft(rd);
	const sidebarUsername = document.getElementById('sidebar-username');
	if (sidebarUsername) sidebarUsername.textContent = rd.myUserName;
	setSidebarAvatar(rd.myUserName);
	renderRooms(index);
	renderMainHeader();
	renderUserList(false);
	renderChatArea();
	updateChatInputStyle()
}

// Set the sidebar avatar
// 设置侧边栏头像
export function setSidebarAvatar(userName) {
	if (!userName) return;
	const svg = createAvatarSVG(userName);
	const el = $id('sidebar-user-avatar');
	if (el) {
		const cleanSvg = svg.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
		el.innerHTML = cleanSvg
	}
}

// Close a specific room by index (used by sidebar quick-close buttons)
async function closeRoomByIndex(index) {
	const target = roomsData[index];
	if (!target) return;
	if (index === activeRoomIndex) {
		if (target.call?.state?.()?.phase === 'active') {
			const zh = getCurrentLanguage() === 'zh';
			const ok = await confirmDialog({
				title: t('action.exit', 'Exit'),
				message: zh
					? '当前仍在通话中，退出房间会立即挂断通话并清除本房间记录。确认退出吗？'
					: 'You are currently in a call. Exiting ends the call and clears this room’s history. Exit anyway?',
				confirmLabel: t('action.exit', 'Exit'),
				danger: true,
			});
			if (!ok || roomsData[activeRoomIndex] !== target) return;
		}
		if (!exitRoom()) location.reload();
		return;
	}
	stopSharing(target);
	target.call?.depart();
	if (target.chat?.destruct) target.chat.destruct();
	else if (target.chat?.disconnect) target.chat.disconnect();
	clearRoomHistory(target);
	target.chat = null;
	target.call = null;
	target.password = target.myUserName = target.roomName = '';
	if (target.messages) {
		target.messages.length = 0;
		target.messages = null;
	}
	if (target.userList) {
		target.userList.length = 0;
		target.userList = null;
	}
	target.userMap = null;
	target.prevUserList = null;
	target.knownUserIds?.clear();
	target.knownUserIds = null;
	target.privateChatTargetId = null;
	target.privateChatTargetName = null;
	target.failedPeerIds?.clear();
	roomsData.splice(index, 1);
	if (activeRoomIndex > index) activeRoomIndex -= 1;
	renderRooms(activeRoomIndex);
}

// Render the room list
export function renderRooms(activeId = 0) {
	const roomList = $id('room-list');
	if (!roomList) return;
	roomList.innerHTML = '';
	const zh = getCurrentLanguage() === 'zh';
	const showClose = roomsData.length > 1;
	roomsData.forEach((rd, i) => {
		const div = createElement('div', {
			class: 'room' + (i === activeId ? ' active' : ''),
			onclick: () => switchRoom(i)
		});
		div.setAttribute('role', 'button');
		div.tabIndex = 0;
		div.setAttribute('aria-current', String(i === activeId));
		div.onkeydown = (event) => {
			if (event.target !== div) return;
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				div.click();
			}
		};
		const safeRoomName = escapeHTML(rd.roomName);
		let unreadHtml = '';
		if (rd.unreadCount && i !== activeId) {
			unreadHtml = `<span class="room-unread-badge">${rd.unreadCount > 99 ? '99+' : rd.unreadCount}</span>`;
		}
		div.innerHTML = `<div class="info"><div class="title">#${safeRoomName}</div></div>${unreadHtml}`;
		if (showClose) {
			const closeBtn = document.createElement('button');
			closeBtn.type = 'button';
			closeBtn.className = 'room-close-btn';
			const closeLabel = (zh ? '退出房间 ' : 'Leave room ') + rd.roomName;
			closeBtn.setAttribute('aria-label', closeLabel);
			closeBtn.title = closeLabel;
			closeBtn.textContent = '×';
			closeBtn.onclick = (event) => {
				event.stopPropagation();
				void closeRoomByIndex(i);
			};
			div.appendChild(closeBtn);
		}
		roomList.appendChild(div);
	});
}

// Join a room
// 加入一个房间
export function joinRoom(userName, roomName, password, modal = null, onResult, meetingPolicy, invitation = null, generated = false) {
	const previous = activeRoomIndex >= 0 ? roomsData.at(activeRoomIndex) : null;
	const newRd = getNewRoomData();
	newRd.roomName = roomName;
	newRd.myUserName = userName;
	newRd.password = password;
	newRd.invitation = invitation;
	// A cancelled add-room or invitation must not end the active meeting,
	// run its leave-expiry policy, or move the composer to another audience.
	let staged = Boolean(modal || invitation);
	const activate = () => {
		staged = false;
		newRd.call = createRoomCall(newRd, () => {
			if (roomsData[activeRoomIndex] === newRd) renderCall();
			refreshInvitation(newRd);
		}, callServices);
		newRd.connectionState = 'connecting';
		roomsData.push(newRd);
		switchRoom(roomsData.length - 1);
		emitConnectionStateChange(newRd);
	};
	if (!staged) activate();
	// An added room must not displace an active one before peer authentication.
	// The first empty roster is the only case with no peer available to verify.
	let pending = true;
	const getRoomIndex = () => roomsData.indexOf(newRd);
	let chatInst = null;
	let verificationTimer, initialMeeting;
	let occupied = false;
	function discardAttempt() {
		clearTimeout(verificationTimer);
		initialMeeting = null;
		pending = false;
		onResult = null;
		chatInst.destruct();
		newRd.password = newRd.roomName = newRd.myUserName = '';
	}
	function rejectSwitch(reason) {
		if (!staged || !pending) return;
		const report = onResult;
		discardAttempt();
		report?.(false, reason);
	}
	function applyMeeting(message) {
		rememberExpiry(newRd, message.state?.policy);
		newRd.call.update(message);
		refreshInvitation(newRd);
	}
	function connected() {
		clearTimeout(verificationTimer);
		if (staged) activate();
		if (initialMeeting) {
			applyMeeting(initialMeeting);
			initialMeeting = null;
		}
		discoverCallServices();
		setRoomConnectionState(newRd, 'connected');
		if (modal) {
			modal.close?.();
			modal.remove();
		}
		else {
			const loginContainer = $id('login-container');
			if (loginContainer) loginContainer.style.display = 'none';
			const chatContainer = $id('chat-container');
			if (chatContainer) chatContainer.style.display = '';
		}
		if (pending) {
			pending = false;
			onResult?.(true);
			onResult = null;
		}
		appendRoomSystemMsg(newRd, getCurrentLanguage() === 'zh'
			? '已连接中继，等待成员验证。'
			: 'Connected to the relay. Waiting for member authentication.');
	}
	const callbacks = {
		chooseNickname: claimNickname,
		onNicknameChanged: (name, incomplete) => {
			newRd.myUserName = name;
			if (roomsData.at(activeRoomIndex) === newRd) {
				window.dispatchEvent(new Event('updateSidebarUsername'));
				renderUserList(true);
				newRd.call?.render();
			}
			const reason = incomplete
				? ['部分成员暂未响应，', 'Some members have not responded. ']
				: ['昵称前缀已有人使用，', 'That nickname prefix is taken. '];
			appendRoomSystemMsg(newRd, getCurrentLanguage() === 'zh'
				? reason[0] + '你在本房间的昵称为 ' + name
				: reason[1] + 'Your name in this room is ' + name);
		},
		onServerClosed: (info) => {
			if (staged) {
				if (modal && previous) return rejectSwitch('timeout');
				return onResult?.(false);
			}
			stopSharing(newRd);
			newRd.failedPeerIds.clear();
			if (newRd.privateChatTargetId) pausePrivateChat(newRd);
			// Local socket loss invalidates this roster, not the other members'
			// presence. Wait for their authenticated handshakes before listing them.
			newRd.userList.length = 0;
			newRd.userMap = {};
			newRd.knownUserIds.clear();
			newRd.myId = null;
			newRd.initCount = 0;
			newRd.isInitialized = false;
			if (getRoomIndex() === activeRoomIndex) {
				updateChatInputStyle();
				renderUserList(true);
			}
			interruptFileReceipts(newRd.roomId);
			const hasCredentials = Boolean(chatInst && chatInst.credentials);
			const isReconnecting = info && typeof info.reconnecting === 'boolean'
				? info.reconnecting
				: hasCredentials;
			const maxRetriesReached = Boolean(info && info.maxRetriesReached);
			if (!maxRetriesReached) {
				const nextState = isReconnecting ? 'reconnecting' : 'disconnected';
				const changed = setRoomConnectionState(newRd, nextState);
				if (changed) {
					const msg = nextState === 'reconnecting'
						? t('system.connection_lost', 'Connection lost. Reconnecting...')
						: t('system.disconnected', 'Connection closed.');
					appendRoomSystemMsg(newRd, msg);
				}
			}
			if (pending) onResult?.(false);
		},
		onReconnectFailed: () => {
			if (staged) return onResult?.(false);
			const changed = setRoomConnectionState(newRd, 'disconnected');
			if (changed) {
				appendRoomSystemMsg(
					newRd,
					t('system.reconnect_failed', 'Unable to reconnect to room. Please refresh or rejoin.')
				);
			}
			if (pending) onResult?.(false);
		},
		onServerSecured: () => {
			if (staged && !pending) return;
			// Sending a join to the relay does not prove the room password.
			if (staged && modal && previous) {
				clearTimeout(verificationTimer);
				verificationTimer = setTimeout(() => rejectSwitch('timeout'), 15000);
				return;
			}
			connected();
		},
		onClientSecured: (user) => {
			if (staged) {
				if (!pending) return;
				connected();
			}
			handleClientSecured(getRoomIndex(), user);
		},
		onClientList: (list, selfId) => {
			if (staged) {
				if (!pending) return;
				newRd.myId = selfId;
				const peers = Object.keys(chatInst.channel || {});
				if (peers.length && !list.length) {
					occupied = true;
					if (peers.every(id => newRd.failedPeerIds.has(id))) rejectSwitch('authentication');
					return;
				}
				// A peer disappearing mid-handshake is not proof of an empty room.
				if (occupied && !list.length) return rejectSwitch('timeout');
				connected();
			}
			handleClientList(getRoomIndex(), list, selfId);
		},
		onClientLeft: (clientId) => handleClientLeft(getRoomIndex(), clientId),
		onClientMessage: (msg) => handleClientMessage(getRoomIndex(), msg),
		onReaction: (id, data) => receiveReaction(newRd, id, data),
		onCallSignal: (id, signal) => newRd.call?.receive(id, signal),
		onMeeting: (message) => {
			if (staged) {
				if (pending && message.state) initialMeeting = message;
				return;
			}
			applyMeeting(message);
		},
		onClientDecryptFailed: ({ clientId }) => {
			newRd.failedPeerIds.add(clientId);
			if (staged) {
				if (Object.keys(chatInst.channel).every(id => newRd.failedPeerIds.has(id)))
					rejectSwitch('authentication');
				return;
			}
			if (getRoomIndex() === activeRoomIndex) updateChatInputStyle();
			appendRoomSystemMsg(
				newRd,
				t(
					'system.password_mismatch',
					'Could not decrypt a member in this room. Please verify that everyone is using the same room password.'
				)
			);
		}
	};
	chatInst = new window.NodeCrypt({ ...window.config, meetingPolicy }, callbacks);
	chatInst.setCredentials(userName, roomName, password, generated);
	newRd.chat = chatInst;
	if (chatInst.connect() === false) callbacks.onServerClosed({ reconnecting: false });
	return () => {
		if (!pending || (!staged && roomsData[activeRoomIndex] !== newRd)) return;
		if (staged) return discardAttempt();
		pending = false;
		onResult = null;
		exitRoom(false, previous);
	};
}

// Handle the client list update
// 处理客户端列表更新
export function handleClientList(idx, list, selfId) {
	const rd = roomsData[idx];
	if (!rd) return;
	// The public roster contains only authenticated peers. The relay channel
	// also contains pending peers and removes them when their socket leaves.
	for (const id of rd.failedPeerIds) {
		if (rd.chat?.channel && !Object.hasOwn(rd.chat.channel, id)) rd.failedPeerIds.delete(id);
	}
	const oldUserIds = new Set((rd.userList || []).map(u => u.clientId));
	const newUserIds = new Set(list.map(u => u.clientId));
	for (const oldId of oldUserIds) {
		if (!newUserIds.has(oldId)) {
			handleClientLeft(idx, oldId);
		}
	}
	const prevMap = rd.userMap || {};
	const mergedList = list.map((u) => {
		const prev = prevMap[u.clientId] || {};
		const safetyNumber = u.safetyNumber || prev.safetyNumber || (rd.chat?.getPeerSafetyNumber?.(u.clientId) ?? null);
		const cipherSuite = u.cipherSuite || prev.cipherSuite || null;
		return {
			...prev,
			...u,
			...(safetyNumber ? { safetyNumber } : {}),
			...(cipherSuite ? { cipherSuite } : {})
		};
	});
	rd.userList = mergedList;
	rd.userMap = {};
	mergedList.forEach((u) => {
		rd.userMap[u.clientId] = u;
	});
	if (selfId !== undefined) {
		rd.myId = selfId;
		rd.call?.render();
	}
	if (activeRoomIndex === idx) {
		updateChatInputStyle();
		renderUserList(true);
	}
	rd.initCount = (rd.initCount || 0) + 1;
	if (rd.initCount === 2) {
		rd.isInitialized = true;
		rd.knownUserIds = new Set(mergedList.map(u => u.clientId));
	}
}

// Handle client secured event
// 处理客户端安全连接事件
export function handleClientSecured(idx, user) {
	const rd = roomsData[idx];
	if (!rd) return;
	const prev = (rd.userMap && rd.userMap[user.clientId]) || {};
	const safetyNumber = user.safetyNumber || prev.safetyNumber || (rd.chat?.getPeerSafetyNumber?.(user.clientId) ?? null);
	const cipherSuite = user.cipherSuite || prev.cipherSuite || null;
	const mergedUser = {
		...prev,
		...user,
		...(safetyNumber ? { safetyNumber } : {}),
		...(cipherSuite ? { cipherSuite } : {})
	};
	rd.userMap[mergedUser.clientId] = mergedUser;
	const existingUserIndex = rd.userList.findIndex(u => u.clientId === mergedUser.clientId);
	rd.failedPeerIds.delete(user.clientId);
	if (existingUserIndex === -1) rd.userList.push(mergedUser);
	else rd.userList[existingUserIndex] = mergedUser;
	rd.call?.render?.();
	if (existingUserIndex === -1) {
		rd._emptyRoomNoticeShown = false;
		const name = mergedUser.username || mergedUser.userName || mergedUser.name || t('ui.anonymous', 'Anonymous');
		appendRoomSystemMsg(rd, getCurrentLanguage() === 'zh'
			? `已与 ${name} 建立端到端加密连接。`
			: `End-to-end encryption established with ${name}.`);
	}
	if (activeRoomIndex === idx) {
		updateChatInputStyle();
		renderUserList(true);
	}
	rd.call?.announce(user.clientId);
	if (!rd.isInitialized) {
		return;
	}
	const isNew = !rd.knownUserIds.has(mergedUser.clientId);
	if (isNew) {
		rd.knownUserIds.add(mergedUser.clientId);
		const name = mergedUser.userName || mergedUser.username || mergedUser.name || t('ui.anonymous', 'Anonymous');
		const msg = `${name} ${t('system.joined', 'joined the conversation')}`;
		if (window.notifyMessage) {
			window.notifyMessage(rd.roomName, 'system', msg);
		}
	}
}

// Handle client left event
// 处理客户端离开事件
export function handleClientLeft(idx, clientId) {
	const rd = roomsData[idx];
	if (!rd) return;
	interruptFileReceipts(rd.roomId, clientId);
	rd.call?.drop(clientId);
	rd.failedPeerIds.delete(clientId);
	if (rd.privateChatTargetId === clientId) pausePrivateChat(rd);
	const user = rd.userMap[clientId];
	const name = user ? (user.userName || user.username || user.name || 'Anonymous') : 'Anonymous';
	const msg = `${name} ${t('system.left', 'left the conversation')}`;
	appendRoomSystemMsg(rd, msg);
	rd.userList = rd.userList.filter(u => u.clientId !== clientId);
	delete rd.userMap[clientId];
	if (activeRoomIndex === idx) {
		updateChatInputStyle();
		renderUserList(true);
	}
}

// Handle client message event
// 处理客户端消息事件
export function handleClientMessage(idx, msg) {
	const newRd = roomsData[idx];
	if (!newRd) return;

	// Prevent processing own messages unless it's a private message sent to oneself
	if (msg.clientId === newRd.myId && msg.userName === newRd.myUserName && !(msg.type || '').includes('_private')) {
		return;
	}

	let msgType = msg.type || 'text';

	// Handle file messages
	if (msgType.startsWith('file_')) {
		if (msgType.replace(/_private$/, '') !== msg.data?.type) return;
		const isPrivate = msgType.includes('_private');
		const isActiveRoom = activeRoomIndex === idx;

		let record;
		if (msgType === 'file_start' || msgType === 'file_start_private') {
			const fileId = msg.data?.fileId;
			if (!fileId || window.fileTransfers?.has(fileId)) return;
			const user = newRd.userMap?.[msg.clientId];
			const realUserName = user?.username || user?.userName || user?.name || msg.userName || msg.username || msg.data.userName;
			record = pushMessage(newRd, storedNote(newRd, {
				type: 'other',
				text: msg.data,
				userName: realUserName,
				avatar: realUserName,
				msgType: isPrivate ? 'file_private' : 'file',
				timestamp: Date.now()
			}, msg.note, msg.clientId, realUserName), msg.sentAt);
			if (!record) return;
			if (msg.data.fileName) {
				window.notifyMessage?.(newRd.roomName, isPrivate ? 'private file' : 'file', msg.data.fileName, realUserName);
			}
		}

		// Part 2: Always pass file protocol messages to file engine (even for inactive rooms)
		const fileMessageHandler = (typeof window !== 'undefined' && typeof window.handleFileMessage === 'function')
			? window.handleFileMessage
			: handleFileMessage;
		fileMessageHandler(msg.data, isPrivate, newRd.roomId, isActiveRoom, record, msg.clientId);

		// Part 3: Refresh unread badge for inactive rooms on file_start
		if (!isActiveRoom && (msgType === 'file_start' || msgType === 'file_start_private')) {
			renderRooms(activeRoomIndex);
		}
		return; // File messages are fully handled.
	}

	// Handle image messages (both new and legacy formats)
	if (msgType === 'image' || msgType === 'image_private') {
		// Already has correct type
	} else if (!msgType.includes('_private')) {
		// Handle legacy image detection
		if (msg.data && typeof msg.data === 'string' && msg.data.startsWith('data:image/')) {
			msgType = 'image';
		} else if (msg.data && typeof msg.data === 'object' && msg.data.image) {
			msgType = 'image';
		}
	}
	const sender = newRd.userMap?.[msg.clientId];
	const realUserName = sender?.username || sender?.userName || sender?.name || msg.username || msg.userName;

	// Add message to messages array for chat history
	const record = pushMessage(newRd, storedNote(newRd, {
		type: 'other',
		text: msg.data,
		userName: realUserName,
		avatar: realUserName,
		msgType: msgType,
		timestamp: Date.now()
	}, msg.note, msg.clientId, realUserName), msg.sentAt);
	if (!record) return;

	// Only add message to chat display if it's for the active room
	if (activeRoomIndex === idx) {
		if (window.addOtherMsg) {
			window.addOtherMsg(msg.data, realUserName, realUserName, false, msgType, record.timestamp, record);
		}
	} else {
		renderRooms(activeRoomIndex);
	}

	const notificationMsgType = msgType.includes('_private') ? `private ${msgType.split('_')[0]}` : msgType;
	if (window.notifyMessage) {
		window.notifyMessage(newRd.roomName, notificationMsgType, msg.data, realUserName);
	}
}

function pausePrivateChat(rd) {
	rd.privateChatPaused = true;
	if (roomsData[activeRoomIndex] === rd) document.querySelector('.file-upload-close')?.click();
}

// Toggle private chat with a user
// 切换与某用户的私聊
export function togglePrivateChat(targetId, targetName) {
	const rd = roomsData[activeRoomIndex];
	if (!rd || (rd.privateChatPaused && targetId !== rd.privateChatTargetId)) return;
	changeScope(rd.privateChatPaused);
	if (rd.privateChatTargetId === targetId) {
		rd.privateChatPaused = false;
		rd.privateChatTargetId = null;
		rd.privateChatTargetName = null
	} else {
		rd.privateChatTargetId = targetId;
		rd.privateChatTargetName = targetName
	}
	restoreDraft(rd);
	renderUserList();
	updateChatInputStyle()
}


// Exit the current room
// 退出当前房间
export function exitRoom(discardAll = false, returnTo = null) {
	if (activeRoomIndex >= 0 && roomsData[activeRoomIndex]) {
		const rd = roomsData[activeRoomIndex];
		stopSharing(rd);
		rd.call?.depart();

		// 1. Disconnect chat instance
		if (rd.chat?.destruct) rd.chat.destruct();
		else if (rd.chat?.disconnect) rd.chat.disconnect();

		// 2. Clean up file transfers for this room by stable roomId
		clearRoomHistory(rd);

		// 3. Clean up all room data to avoid dangling references
		rd.chat = null;
		rd.call = null;
		rd.password = rd.myUserName = rd.roomName = '';
		if (rd.messages) {
			rd.messages.length = 0;
			rd.messages = null;
		}
		if (rd.userList) {
			rd.userList.length = 0;
			rd.userList = null;
		}
		rd.userMap = null;
		rd.prevUserList = null;
		if (rd.knownUserIds) {
			rd.knownUserIds.clear();
			rd.knownUserIds = null;
		}
		rd.privateChatTargetId = null;
		rd.privateChatTargetName = null;

		// 4. Remove room from array
		rd.failedPeerIds.clear();
		roomsData.splice(activeRoomIndex, 1);
		activeRoomIndex = -1;
		if (discardAll) {
			activeRoomIndex = roomsData.length - 1;
			return roomsData.length > 0;
		}

		// 5. Reset activeRoomIndex
		if (roomsData.length > 0) {
			switchRoom(Math.max(0, roomsData.indexOf(returnTo)));
			return true;
		} else {
			activeRoomIndex = -1;
			renderCall();
			return false;
		}
	}
	return false;
}

export { roomsData, activeRoomIndex, cleanupRoomFileTransfers, clearRoomFileTransfers };

// Listen for sidebar username update event
// 监听侧边栏用户名更新事件
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
	window.addEventListener('updateSidebarUsername', () => {
		if (activeRoomIndex >= 0 && roomsData[activeRoomIndex]) {
			const rd = roomsData[activeRoomIndex];
			const sidebarUsername = document.getElementById('sidebar-username');
			if (sidebarUsername && rd.myUserName) {
				sidebarUsername.textContent = rd.myUserName;
			}
			// Also update the avatar to ensure consistency
			if (rd.myUserName) {
				setSidebarAvatar(rd.myUserName);
			}
		}
	});
}