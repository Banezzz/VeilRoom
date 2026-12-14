// Simple i18n utility for NodeCrypt
// NodeCrypt 简单国际化工具

// Language definitions
// 语言定义
const LANGUAGES = {
	en: {
		code: 'en',
		name: 'English',
		flag: '🇺🇸',
		translations: {
			// Meta tags for SEO
			'meta.description': 'NodeCrypt - True end-to-end encrypted chat system, no database, all messages encrypted locally, server only relays encrypted data, supports Cloudflare Workers, Docker, self-hosting and local development.',
			'meta.keywords': 'end-to-end encryption, post-quantum, ML-KEM-768, ML-DSA-65, X25519, AES-256-GCM, security, chat, WebSocket, Cloudflare Workers, Durable Objects, JavaScript, E2EE, anonymous communication, open source, NodeCrypt, shuaiplus',
			'meta.og_title': 'NodeCrypt - End-to-End Encrypted Chat System',
			'meta.og_description': 'NodeCrypt is a zero-knowledge, end-to-end encrypted open source chat system where all encryption and decryption is done locally on the client side, and servers cannot access plaintext. Supports multi-platform deployment, secure, anonymous, no message history.',
			'meta.twitter_title': 'NodeCrypt - End-to-End Encrypted Chat System',
			'meta.twitter_description': 'NodeCrypt is a zero-knowledge, end-to-end encrypted open source chat system where all encryption and decryption is done locally on the client side, and servers cannot access plaintext.',
			
			// Login and main UI
			'ui.enter_node': 'Enter a Room',
			'ui.username': 'Username',
			'ui.node_name': 'Room Name',
			'ui.node_password': 'Room Password',
			'ui.optional': '(optional)',
			'ui.enter': 'ENTER',
			'ui.connecting': 'Connecting...',
			'ui.node_exists': 'Room already exists',
			'ui.my_name': 'My Name',
			'ui.members': 'Members',
			'ui.message': 'Message',
			'ui.private_message_to': 'Private Message to',
			'ui.me': ' (me)',
			'ui.anonymous': 'Anonymous',
			'ui.start_private_chat': 'Select for private chat',
			'ui.random_node': 'Generate Random Room',
			'ui.show_password': 'Show password',
			'ui.hide_password': 'Hide password',

			// Connection status
			'status.connecting': 'Connecting...',
			'status.connected': 'Connected',
			'status.reconnecting': 'Reconnecting...',
			'status.disconnected': 'Disconnected',
			
			// Settings panel
			'settings.title': 'Settings',
			'settings.notification': 'Notification Settings',
			'settings.theme': 'Theme Settings',
			'settings.language': 'Language Settings',
			'settings.desktop_notifications': 'Desktop Notifications',
			'settings.sound_notifications': 'Sound Notifications',
			'settings.language_switch': 'Language',
			'settings.chinese': 'Chinese',
			'settings.english': 'English',
			'settings.appearance': 'Appearance',
			'settings.dark_mode': 'Dark Mode',
			'settings.dark_mode_desc': 'Toggle light/dark theme',
			'settings.background_theme': 'Background Theme',
			
			// File upload and transfer
			'file.selected_files': 'Selected Files',
			'file.clear_all': 'Clear All',
			'file.cancel': 'Cancel',
			'file.send_files': 'Send Files',			'file.sending': 'Sending',
			'file.receiving': 'Receiving',
			'file.files': 'files',
			'file.total': 'Total',
			'file.files_selected': '{count} files selected, {size} total',
			'file.upload_files': 'Upload Files',
			'file.attach_file': 'Attach file',
			'file.no_password_required': 'No password required',
			'file.drag_drop': 'Drag and drop files here',
			'file.or': 'or',
			'file.browse_files': 'browse files',
			'file.dir_not_supported': 'Folders are not supported directly. Please compress folders into a .zip archive first.',
			'file.too_large': 'File exceeds the 50 MB size limit.',
			'file.failed': 'Failed',
			'file.incomplete': 'Incomplete',
			'file.cancelled': 'Cancelled',
			'file.max_size_hint': 'Max 50 MB per transfer',
			'image.too_large': 'Image is too large (over 8MB)',
			
			// Notifications and messages
			'notification.enabled': 'Notifications enabled',
			'notification.alert_here': 'You will receive alerts here.',
			'notification.not_supported': 'Notifications are not supported by your browser.',
			'notification.allow_browser': 'Please allow notifications in your browser settings.',
			'notification.image': '[image]',
			'notification.private': '(Private)',
			
			// Actions and menu
			'action.share': 'Invite people',
			'action.privacy':'Privacy & security',
			'action.clear_chat': 'Clear Chat & Cache',
			'action.exit': 'Exit',
			'action.emoji': 'Emoji',
			'action.settings': 'Settings',
			'action.back': 'Back',
			'action.copy_message': 'Copy message',
			'action.copied': 'Copied to clipboard!',
			'action.share_copied': 'Share link copied!',
			'action.share_failed': 'Failed to generate share link',
			'action.copy_failed': 'Copy failed, text:',
			'action.copy_url_failed': 'Copy failed, url:',
			'action.nothing_to_copy': 'Nothing to copy',
			'action.copy_not_supported': 'Copy not supported in this environment',
			'action.action_failed': 'Action failed. Please try again.',
			'action.cannot_share': 'Cannot share:',
					// System messages
			'system.security_warning': '⚠️ This link uses an old format. Room data is not encrypted.',
			'system.file_send_failed': 'Failed to send files:',
			'system.joined': 'joined the conversation',
			'system.left': 'left the conversation',
			'system.secured': 'connection secured',
			'system.private_message_failed': 'Cannot send private message to',
			'system.private_file_failed': 'Cannot send private file to',
			'system.user_not_connected': 'User might not be fully connected.',
			'system.not_connected': 'Not connected to room. Waiting to reconnect...',
			'system.empty_room_notice': 'No other online members in this room. Messages are not stored for offline users.',
			'system.password_mismatch': 'Unable to decrypt a member in this room. Please verify everyone entered the exact same room password.',
			'system.send_failed': 'Message failed to send. It may be too large or the connection was lost.',
			'system.chat_cleared': 'Chat history and cached transfers cleared.',
			'system.connection_lost': 'Connection lost. Reconnecting...',
			'system.disconnected': 'Connection closed.',
			'system.reconnect_failed': 'Unable to reconnect to room. Please refresh or rejoin.',
					// Help page
			'help.title': 'User Guide',
			'help.back_to_login': 'Back to Login',
			'help.usage_guide': 'User Guide',
			'help.what_is_nodecrypt': '🔐 What is NodeCrypt?',			'help.what_is_nodecrypt_desc': 'NodeCrypt is a true zero-knowledge end-to-end encrypted chat system. With a database-free architecture, all messages are encrypted locally on your device, and the server serves only as an encrypted data relay station, unable to access any of your plaintext content.',
			'help.how_to_start': '🚀 Quick Start',
			'help.step_username': 'Enter Username',
			'help.step_username_desc': 'Choose a display name for the room, can be any name you like',
			'help.step_node_name': 'Set Room Name',
			'help.step_node_name_desc': 'Unique identifier for the room, equivalent to room number',
			'help.step_password': 'Set Room Password',
			'help.step_password_desc': 'Used to distinguish different rooms while participating in encryption process to enhance security',
			'help.step_join': 'Click "Join Room"',
			'help.step_join_desc': 'System will automatically generate encryption keys and start secure chatting',
			'help.security_features': '🔑 Security Features',
			'help.e2e_encryption': '🛡️ Post-Quantum Hybrid E2EE',
			'help.e2e_encryption_desc': 'Uses X25519 + ML-KEM-768 (FIPS 203) hybrid key exchange and AES-256-GCM AEAD with anti-replay counters, so messages can only be decrypted by you and the recipient',
			'help.password_enhanced_encryption': '🔐 Password-Bound Key Schedule',
			'help.password_enhanced_encryption_desc': 'Room password is stretched with PBKDF2-SHA256 (210k iterations) and bound into the HKDF-SHA256 transcript key schedule, isolating rooms cryptographically',
			'help.no_history': '🚫 Zero History Records',
			'help.no_history_desc': 'All messages exist only in current session, offline users cannot get historical messages',
			'help.anonymous_communication': '🎭 Complete Anonymity',
			'help.anonymous_communication_desc': 'No account registration required, no personal information collected',
			'help.decentralized': '🌐 Decentralized',
			'help.decentralized_desc': 'Supports self-hosted deployment, server does not participate in encryption/decryption process',			'help.usage_tips': '💡 Usage Tips',
			'help.important_note': '⚠️ Important Note',
			'help.room_isolation_note': 'Same room name but different passwords are two completely independent rooms that cannot communicate with each other.',
			'help.tip_private_chat': 'Private Chat',
			'help.tip_private_chat_desc': 'Use complex room names and passwords, share only with specific people',
			'help.tip_group_chat': 'Group Chat',
			'help.tip_group_chat_desc': 'Use simple and memorable room names and passwords for easy multi-user joining',
			'help.tip_security_reminder': 'Security Reminder',
			'help.tip_security_reminder_desc': 'Both room name and password must be exactly the same to enter the same room',
			'help.tip_password_strategy': 'Password Strategy',
			'help.tip_password_strategy_desc': 'Recommend using strong passwords containing letters, numbers and symbols',

			// Welcome wizard
			'welcome.title': 'Welcome to NodeCrypt',
			'welcome.subtitle': 'Zero-Knowledge Encrypted Chat',
			'welcome.language': 'Language',
			'welcome.appearance': 'Appearance',
			'welcome.light': 'Light',
			'welcome.dark': 'Dark',
			'welcome.system': 'System',
			'welcome.continue': 'Continue',

			// Sidebar security entry
			'ui.security_info': 'Security',
			'ui.preferences': 'Preferences',

			// Security framework
			'security.framework_title': 'Security Architecture',
			'security.framework_intro': 'NodeCrypt uses full-stack Post-Quantum Hybrid cryptography, separating peer-to-peer E2EE from the zero-knowledge relay signaling layer:',
			'security.layer1': 'X25519 + ML-KEM-768 (FIPS 203)',
			'security.layer1_desc': 'Post-quantum hybrid peer-to-peer key exchange with 128-bit Safety Number verification',
			'security.layer2': 'PBKDF2-SHA256 (210k) + HKDF-SHA256',
			'security.layer2_desc': 'Room password KDF and transcript-bound directional key schedule',
			'security.layer3': 'AES-256-GCM AEAD + PQ Blind Relay',
			'security.layer3_desc': 'Anti-replay E2EE payload encryption; TLS 1.3 + ML-DSA-65 (FIPS 204) relay authentication + X25519 + ML-KEM-768 + AES-256-GCM for relay signaling only',
			'security.p2p_layer_badge': 'PQ E2EE',
			'security.p2p_layer_title': 'Peer-to-Peer E2EE (Post-Quantum Hybrid)',
			'security.p2p_layer_desc': 'X25519 + ML-KEM-768 (FIPS 203) + PBKDF2-SHA256 (210k) + HKDF-SHA256 + AES-256-GCM AEAD with directional anti-replay counters and 128-bit Safety Number verification.',
			'security.relay_layer_badge': 'RELAY',
			'security.relay_layer_title': 'Relay Signaling Layer (Post-Quantum Hybrid)',
			'security.relay_layer_desc': 'TLS 1.3 + ML-DSA-65 (FIPS 204) + X25519 + ML-KEM-768 + AES-256-GCM over per-room sharded Durable Objects (with WebSocket Hibernation), carrying only routing metadata and E2EE ciphertexts; the server remains zero-knowledge.',
			'security.zero_knowledge': 'Zero Knowledge',
			'security.zero_knowledge_desc': 'Server only relays routing metadata and E2EE ciphertexts — never plaintext or peer session keys',
			'security.no_storage': 'No Storage',
			'security.no_storage_desc': 'Messages exist only in memory, rooms disappear when empty',
			'security.forward_secrecy': 'Ephemeral Forward Secrecy',
			'security.forward_secrecy_desc': 'Fresh per-session hybrid keys and zero message history — offline users cannot retrieve past messages',

			// Safety Number verification
			'security.pq_badge': 'PQ',
			'security.verify_safety_number': 'Verify Safety Number',
			'security.verify_peer_label': 'Verify Safety Number for {name}',
			'security.safety_number_title': 'Safety Number',
			'security.safety_number_peer': 'Peer',
			'security.cipher_suite_label': 'Cipher Suite',
			'security.default_cipher_suite': 'X25519 + ML-KEM-768 · AES-256-GCM',
			'security.safety_number_desc': 'Compare all 8 groups below with {name} out-of-band (voice call, in person, or a separate trusted channel). An exact match confirms your post-quantum hybrid session has not been intercepted by an active MITM attack.',
			'security.copy_fingerprint': 'Copy Fingerprint',
			'security.fingerprint_copied': 'Safety Number copied to clipboard!',
			'security.copy_fingerprint_failed': 'Copy failed, safety number:',
			'security.close': 'Close',

			// Room calls
			'call.encryption': 'Post-quantum key exchange · AES-256-GCM · No recording by NodeCrypt.',
			'call.unsupported': 'Encrypted calls are unavailable here. Use HTTPS and an up-to-date Chrome, Edge, Firefox or Safari. Text chat remains available.',
			'call.room': 'Room call',
			'call.invited': 'Call in progress · {count} joined',
			'call.waiting': 'Waiting for others',
			'call.active': 'In call · {count}',
			'call.joining': 'Joining…',
			'call.kind': 'Call type',
			'call.standard': 'Voice & video · up to {limit}',
			'call.voice': 'Voice only · up to {limit}',
			'call.voiceActive': 'Voice only · {count}/{limit}',
			'call.full': 'Call full',
			'call.routeFailed': 'Offline · rejoin to retry',
			'call.mode': 'Connection',
			'call.relay': 'Private relay',
			'call.sfu': 'Group call',
			'call.direct': 'Free direct',
			'call.directInfo': 'Media goes directly to each peer. Your browser contacts stun.cloudflare.com to find your public IP. More participants require more upload bandwidth.',
			'call.relayInfo': 'Each peer connection uses TURN. Other callers see the relay IP. The relay sees your IP and connection times. Rejoin after 55 minutes to continue.',
			'call.sfuInfo': 'Upload once to the SFU, which forwards encrypted media and sees your IP and connection times. Rejoin after 55 minutes to continue.',
			'call.consent': 'I agree that everyone who joins this call may see my public IP address.',
			'call.unavailable': 'This connection mode is unavailable on this site.',
			'call.access': 'Meeting creation password',
			'call.hint': 'Use the code from the site operator. It is sent only to this site. Never enter the room password.',
			'call.video': 'Start with camera on',
			'call.start': 'Start call',
			'call.join': 'Join call',
			'call.mute': 'Mute microphone',
			'call.unmute': 'Unmute microphone',
			'call.camera': 'Turn on camera',
			'call.cameraOff': 'Turn off camera',
			'call.share': 'Share screen',
			'call.shareOff': 'Stop sharing',
			'call.focus': 'Show speaker only',
			'call.focusOff': 'Show all videos',
			'call.leave': 'Hang up',
			'call.cancel': 'Cancel',
			'call.play': 'Resume playback',
			'call.me': 'You',
			'call.muted': 'Muted',
			'call.speaking': 'Speaking',
			'call.screen': 'Sharing screen',
			'call.fullscreen': 'Full screen',
		}
	},
	zh: {
		code: 'zh',
		name: '中文',
		flag: '🇨🇳',
		translations: {
			// Meta tags for SEO
			'meta.description': 'NodeCrypt - 真正的端到端加密聊天系统，无数据库，所有消息本地加密，服务器仅做加密数据中转，支持 Cloudflare Workers、Docker、自托管和本地开发。',
			'meta.keywords': '端到端加密, 后量子加密, ML-KEM-768, ML-DSA-65, X25519, AES-256-GCM, 安全, 聊天, WebSocket, Cloudflare Workers, Durable Objects, JavaScript, E2EE, 匿名通信, 开源, NodeCrypt, shuaiplus',
			'meta.og_title': 'NodeCrypt - 端到端加密聊天系统',
			'meta.og_description': 'NodeCrypt 是一个端到端加密的开源聊天系统，所有加密解密均在客户端本地完成，服务器无法获取明文。支持多平台部署，安全、匿名、无历史消息。',
			'meta.twitter_title': 'NodeCrypt - 端到端加密聊天系统',
			'meta.twitter_description': 'NodeCrypt 是一个端到端加密的开源聊天系统，所有加密解密均在客户端本地完成，服务器无法获取明文。',
			
			// Login and main UI
			'ui.enter_node': '进入新的房间',
			'ui.username': '用户名',
			'ui.node_name': '房间名称',
			'ui.node_password': '房间密码',
			'ui.optional': '（可选）',
			'ui.enter': '确定',
			'ui.connecting': '连接中...',
			'ui.node_exists': '此房间已存在',
			'ui.my_name': '我的名字',
			'ui.members': '在线成员',
			'ui.message': '消息',
			'ui.private_message_to': '私信给',
			'ui.me': '（我）',
			'ui.anonymous': '匿名用户',
			'ui.start_private_chat': '选择用户开始私信',
			'ui.random_node': '随机生成安全房间',
			'ui.show_password': '显示密码',
			'ui.hide_password': '隐藏密码',

			// Connection status
			'status.connecting': '连接中...',
			'status.connected': '已连接',
			'status.reconnecting': '重连中...',
			'status.disconnected': '已断开',
			
			// Settings panel
			'settings.title': '设置',
			'settings.notification': '通知设置',
			'settings.theme': '主题设置',
			'settings.language': '语言设置',
			'settings.desktop_notifications': '桌面通知',
			'settings.sound_notifications': '声音通知',
			'settings.language_switch': '语言',
			'settings.chinese': '中文',
			'settings.english': 'English',
			'settings.appearance': '外观设置',
			'settings.dark_mode': '深色模式',
			'settings.dark_mode_desc': '切换明亮/深色主题',
			'settings.background_theme': '背景主题',
			
			// File upload and transfer
			'file.selected_files': '已选择的文件',
			'file.clear_all': '清空所有',
			'file.cancel': '取消',
			'file.send_files': '发送文件',			'file.sending': '发送中',
			'file.receiving': '接收中',
			'file.files': '个文件',
			'file.total': '总计',
			'file.files_selected': '选中 {count} 个文件，总计 {size}',
			'file.upload_files': '上传文件',
			'file.attach_file': '附加文件',
			'file.no_password_required': '无需密码',
			'file.drag_drop': '拖拽文件到此处',
			'file.or': '或',
			'file.browse_files': '浏览文件',
			'file.dir_not_supported': '暂不支持直接上传文件夹，请先将其压缩为 .zip 文件后再上传。',
			'file.too_large': '文件超过 50 MB 大小限制。',
			'file.failed': '传输失败',
			'file.incomplete': '接收不完整',
			'file.cancelled': '已取消',
			'file.max_size_hint': '单次传输最大 50 MB',
			'image.too_large': '图片过大（超过 8MB）',
			
			// Notifications and messages
			'notification.enabled': '通知已启用',
			'notification.alert_here': '您将在此处收到通知。',
			'notification.not_supported': '您的浏览器不支持通知功能。',
			'notification.allow_browser': '请在浏览器设置中允许通知。',
			'notification.image': '[图片]',
			'notification.private': '（私信）',
			
			// Actions and menu
			'action.share': '邀请成员',
			'action.privacy':'隐私与安全',
			'action.clear_chat': '清空聊天与缓存',
			'action.exit': '退出',
			'action.emoji': '表情',
			'action.settings': '设置',
			'action.back': '返回',
			'action.copy_message': '复制消息',
			'action.copied': '已复制到剪贴板！',
			'action.share_copied': '分享链接已复制！',
			'action.share_failed': '生成分享链接失败',
			'action.copy_failed': '复制失败，文本：',
			'action.copy_url_failed': '复制失败，链接：',
			'action.nothing_to_copy': '没有内容可复制',
			'action.copy_not_supported': '此环境不支持复制功能',
			'action.action_failed': '操作失败，请重试。',
			'action.cannot_share': '无法分享：',
					// System messages
			'system.security_warning': '⚠️ 此链接使用旧格式，房间数据未加密。',
			'system.file_send_failed': '文件发送失败：',
			'system.joined': '加入了对话',
			'system.left': '离开了对话',
			'system.secured': '已建立端到端安全连接',
			'system.private_message_failed': '无法发送私信给',
			'system.private_file_failed': '无法发送私密文件给',
			'system.user_not_connected': '用户可能未完全连接。',
			'system.not_connected': '未连接到房间，正在等待重连...',
			'system.empty_room_notice': '当前房间暂无其他在线成员。消息不会为离线用户保存。',
			'system.password_mismatch': '无法解密房间内某位成员的数据，请确认所有人输入了完全一致的房间密码。',
			'system.send_failed': '消息发送失败，内容可能过大或连接已断开。',
			'system.chat_cleared': '已清空聊天记录与本地传输缓存。',
			'system.connection_lost': '连接已断开，正在尝试重连...',
			'system.disconnected': '连接已关闭。',
			'system.reconnect_failed': '重连房间失败，请刷新页面或重新加入房间。',
			
			// Help page
			'help.title': '使用说明',
			'help.back_to_login': '返回登录',
			'help.usage_guide': '使用说明',
			'help.what_is_nodecrypt': '🔐 什么是 NodeCrypt？',			'help.what_is_nodecrypt_desc': 'NodeCrypt 是一个真正的端到端加密聊天系统。采用无数据库架构，所有消息在您的设备上本地加密，服务器仅作为加密数据的中转站，无法获取您的任何明文内容。',
			'help.how_to_start': '🚀 快速开始',
			'help.step_username': '输入用户名',
			'help.step_username_desc': '选择一个在房间中显示的昵称，可以是任何您喜欢的名称',
			'help.step_node_name': '设置房间名',
			'help.step_node_name_desc': '房间的唯一标识符，相当于房间号',
			'help.step_password': '设置房间密码',
			'help.step_password_desc': '用于区分不同房间，同时参与加密过程，提升安全性',
			'help.step_join': '点击"加入房间"',
			'help.step_join_desc': '系统将自动生成加密密钥，开始安全聊天',
			'help.security_features': '🔑 安全特性',
			'help.e2e_encryption': '🛡️ 后量子混合端到端加密',
			'help.e2e_encryption_desc': '采用 X25519 + ML-KEM-768（FIPS 203）混合密钥交换与带防重放计数器的 AES-256-GCM 认证加密，消息仅您和接收者可解密',
			'help.password_enhanced_encryption': '🔐 密码绑定密钥调度',
			'help.password_enhanced_encryption_desc': '房间密码经 PBKDF2-SHA256（21 万次迭代）派生并绑定至 HKDF-SHA256 握手转录密钥调度，实现房间级密码学隔离',
			'help.no_history': '🚫 零历史记录',
			'help.no_history_desc': '所有消息仅存在于当前会话，离线用户无法获取历史消息',
			'help.anonymous_communication': '🎭 完全匿名',
			'help.anonymous_communication_desc': '无需注册账户，不收集任何个人信息',
			'help.decentralized': '🌐 去中心化',
			'help.decentralized_desc': '支持自托管部署，服务器不参与加密解密过程',			'help.usage_tips': '💡 使用技巧',
			'help.important_note': '⚠️ 重要提示',
			'help.room_isolation_note': '相同房间名但不同密码的是两个完全独立的房间，无法相互通信。',
			'help.tip_private_chat': '私人对话',
			'help.tip_private_chat_desc': '使用复杂的房间名和密码，只分享给特定人员',
			'help.tip_group_chat': '群聊',
			'help.tip_group_chat_desc': '使用简单易记的房间名和密码，方便多人加入',
			'help.tip_security_reminder': '安全提醒',
			'help.tip_security_reminder_desc': '房间名和密码都需要完全一致才能进入同一个房间',
			'help.tip_password_strategy': '密码策略',
			'help.tip_password_strategy_desc': '建议使用包含字母、数字和符号的强密码',

			// Welcome wizard
			'welcome.title': '欢迎使用 NodeCrypt',
			'welcome.subtitle': '零知识端到端加密聊天',
			'welcome.language': '语言',
			'welcome.appearance': '外观',
			'welcome.light': '浅色',
			'welcome.dark': '深色',
			'welcome.system': '跟随系统',
			'welcome.continue': '继续',

			// Sidebar security entry
			'ui.security_info': '安全说明',
			'ui.preferences': '偏好设置',

			// Security framework
			'security.framework_title': '安全架构',
			'security.framework_intro': 'NodeCrypt 采用全栈后量子混合密码学，将端到端加密（E2EE）与零知识中继信令层严格分离：',
			'security.layer1': 'X25519 + ML-KEM-768（FIPS 203）',
			'security.layer1_desc': '后量子混合端到端密钥交换，支持 128 位安全码（Safety Number）防中间人校验',
			'security.layer2': 'PBKDF2-SHA256（21 万次）+ HKDF-SHA256',
			'security.layer2_desc': '房间密码密钥派生与绑定握手转录的双向密钥调度',
			'security.layer3': 'AES-256-GCM AEAD + 后量子盲中继',
			'security.layer3_desc': '端到端防重放认证加密；中继信令层采用 TLS 1.3 + ML-DSA-65（FIPS 204）中继认证 + X25519 + ML-KEM-768 + AES-256-GCM（仅传输路由元数据与密文）',
			'security.p2p_layer_badge': 'PQ E2EE',
			'security.p2p_layer_title': '端到端加密（后量子混合）',
			'security.p2p_layer_desc': 'X25519 + ML-KEM-768（FIPS 203）+ PBKDF2-SHA256（21 万次）+ HKDF-SHA256 + AES-256-GCM AEAD，配备双向防重放计数器与 128 位带外安全码校验。',
			'security.relay_layer_badge': '中继信令',
			'security.relay_layer_title': '中继信令层（后量子混合）',
			'security.relay_layer_desc': '基于按房间分片的 Durable Objects（支持 WebSocket Hibernation），采用 TLS 1.3 + ML-DSA-65（FIPS 204）+ X25519 + ML-KEM-768 + AES-256-GCM，仅承载路由元数据与端到端密文，中继服务器始终保持零知识。',
			'security.zero_knowledge': '零知识',
			'security.zero_knowledge_desc': '服务器仅中转路由元数据与端到端密文，永远无法读取明文或端到端密钥',
			'security.no_storage': '无存储',
			'security.no_storage_desc': '消息仅存于内存，房间空置即消失',
			'security.forward_secrecy': '临时前向保密',
			'security.forward_secrecy_desc': '每次会话生成独立临时混合密钥且无历史消息，离线用户无法获取过往内容',

			// Safety Number verification
			'security.pq_badge': 'PQ',
			'security.verify_safety_number': '验证身份验证码',
			'security.verify_peer_label': '验证 {name} 的身份验证码',
			'security.safety_number_title': '身份验证码验证',
			'security.safety_number_peer': '对端成员',
			'security.cipher_suite_label': '密码套件',
			'security.default_cipher_suite': 'X25519 + ML-KEM-768 · AES-256-GCM',
			'security.safety_number_desc': '请通过其他可信渠道（语音通话、当面或独立通信工具）与 {name} 逐组核对以下 8 组安全码。完全一致即可确认当前后量子混合加密会话未遭受主动中间人（MITM）攻击。',
			'security.copy_fingerprint': '复制指纹',
			'security.fingerprint_copied': '身份验证码已复制到剪贴板！',
			'security.copy_fingerprint_failed': '复制失败，身份验证码：',
			'security.close': '关闭',

			// Room calls
			'call.encryption': '后量子密钥协商 · AES-256-GCM · 本应用不录制。',
			'call.unsupported': '当前环境不支持加密通话。请使用 HTTPS 和新版 Chrome、Edge、Firefox 或 Safari，文字聊天仍可使用。',
			'call.room': '房间通话',
			'call.invited': '通话进行中 · {count} 人已加入',
			'call.waiting': '等待其他人加入',
			'call.active': '通话中 · {count} 人',
			'call.joining': '正在加入…',
			'call.kind': '通话类型',
			'call.standard': '语音与视频 · 最多 {limit} 人',
			'call.voice': '纯语音会议 · 最多 {limit} 人',
			'call.voiceActive': '纯语音会议 · {count}/{limit} 人',
			'call.full': '通话已满',
			'call.routeFailed': '连接失败，请重新加入',
			'call.mode': '连接方式',
			'call.relay': '隐私中继',
			'call.sfu': '多人会议',
			'call.direct': '免费直连',
			'call.directInfo': '浏览器向 stun.cloudflare.com 查询公网 IP，并向每位成员分别发送加密媒体。人数越多，占用的上传带宽越大。',
			'call.relayInfo': '每对成员通过 TURN 单独中继。中继可见你的 IP 和连接时间，其他成员看到的是中继 IP。每次限 55 分钟，到时可重新加入。',
			'call.sfuInfo': '只上传一路加密媒体，由 SFU 分发。SFU 可见你的 IP 和连接时间。每次限 55 分钟，到时可重新加入。',
			'call.consent': '我同意向本次通话的所有参与者（包括稍后加入的人）公开我的公网 IP。',
			'call.unavailable': '本站未启用该通话模式。',
			'call.access': '会议创建密码',
			'call.hint': '请输入站长提供的会议创建密码。访问码仅发给本站，请勿输入房间密码。',
			'call.video': '加入时开启摄像头',
			'call.start': '发起通话',
			'call.join': '加入通话',
			'call.mute': '麦克风静音',
			'call.unmute': '解除静音',
			'call.camera': '开启摄像头',
			'call.cameraOff': '关闭摄像头',
			'call.share': '共享屏幕',
			'call.shareOff': '停止共享',
			'call.focus': '仅看主讲人',
			'call.focusOff': '显示全部画面',
			'call.leave': '挂断',
			'call.cancel': '取消',
			'call.play': '恢复播放',
			'call.me': '我',
			'call.muted': '已静音',
			'call.speaking': '正在说话',
			'call.screen': '正在共享屏幕',
			'call.fullscreen': '全屏观看',
		}
	}
};

// Current language
// 当前语言
let currentLanguage = 'en';

// Get translation for a key
// 获取翻译文本
export function t(key, fallback = key) {
	const lang = LANGUAGES[currentLanguage];
	if (lang && lang.translations && lang.translations[key]) {
		return lang.translations[key];
	}
	return fallback;
}

// Set current language
// 设置当前语言
export function setLanguage(langCode) {
	if (LANGUAGES[langCode]) {
		currentLanguage = langCode;
		// Update document language attribute
		// 更新文档语言属性
		document.documentElement.lang = langCode;
		
		// Update static HTML texts
		// 更新HTML中的静态文本
		updateStaticTexts();
		
		// Dispatch language change event for other components to listen
		// 派发语言变更事件供其他组件监听
		window.dispatchEvent(new CustomEvent('languageChange', { 
			detail: { language: langCode } 
		}));
	}
}

// Get current language
// 获取当前语言
export function getCurrentLanguage() {
	return currentLanguage;
}

// Get all available languages
// 获取所有可用语言
export function getAvailableLanguages() {
	return Object.keys(LANGUAGES).map(code => ({
		code,
		name: LANGUAGES[code].name,
		flag: LANGUAGES[code].flag
	}));
}

// Initialize i18n with settings
// 根据设置初始化国际化
export function initI18n(settings) {
	if (settings && settings.language) {
		setLanguage(settings.language);
	} else {
		// Auto-detect browser language
		// 自动检测浏览器语言
		const browserLang = detectBrowserLanguage();
		setLanguage(browserLang);
	}
}

// Detect browser language and return supported language code
// 检测浏览器语言并返回支持的语言代码
function detectBrowserLanguage() {
	const navigatorLang = navigator.language || navigator.userLanguage || 'en';
	
	// Extract language code (e.g., 'zh-CN' -> 'zh', 'en-US' -> 'en')
	const langCode = navigatorLang.split('-')[0].toLowerCase();
	
	// Check if we support this language
	if (LANGUAGES[langCode]) {
		return langCode;
	}
	
	// Default fallback to English
	return 'en';
}

// Update static HTML text elements
// 更新HTML中的静态文本元素
export function updateStaticTexts() {
	// 如果DOM还没准备好，等待DOM准备好再更新
	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', () => updateStaticTexts());
		return;
	}
	
	// Update login title
	const loginTitle = document.getElementById('login-title');
	if (loginTitle) {
		loginTitle.textContent = t('ui.enter_node', 'Enter a Room');
	}
		// Update login form content with new translations
	const loginFormContainer = document.getElementById('login-form');
	if (loginFormContainer) {
		// Use a custom event to trigger form regeneration instead of dynamic import
		// 使用自定义事件触发表单重新生成，而不是动态导入
		window.dispatchEvent(new CustomEvent('regenerateLoginForm'));
	}
	
	// Update sidebar username label
	const sidebarUsername = document.getElementById('sidebar-username');
	if (sidebarUsername) {
		// Use a custom event to update sidebar username instead of dynamic import
		// 使用自定义事件更新侧边栏用户名，而不是动态导入
		window.dispatchEvent(new CustomEvent('updateSidebarUsername'));
	}
		// Update "Enter a Room" text in sidebar
	const joinRoomText = document.getElementById('join-room-text');
	if (joinRoomText) {
		joinRoomText.textContent = t('ui.enter_node', 'Enter a Room');
	}
	
	// Update Members title in rightbar
	const membersTitle = document.getElementById('members-title');
	if (membersTitle) {
		membersTitle.textContent = t('ui.members', 'Members');
	}
	
	// Update settings title
	const settingsTitle = document.getElementById('settings-title');
	if (settingsTitle) {
		settingsTitle.textContent = t('settings.title', 'Settings');
	}
	
	// Update message placeholder
	const messagePlaceholder = document.querySelector('.input-field-placeholder');
	if (messagePlaceholder) {
		messagePlaceholder.textContent = t('ui.message', 'Message');
	}
	
	// Update attach button title
	const attachBtn = document.querySelector('.chat-attach-btn');
	if (attachBtn) {
		attachBtn.title = t('file.attach_file', 'Attach file');
	}
	
	// Update emoji button title
	const emojiBtn = document.querySelector('.chat-emoji-btn');
	if (emojiBtn) {
		emojiBtn.title = t('action.emoji', 'Emoji');
	}
		// Update settings button title
	const settingsBtn = document.getElementById('settings-btn');
	if (settingsBtn) {
		settingsBtn.title = t('action.settings', 'Settings');
		settingsBtn.setAttribute('aria-label', t('action.settings', 'Settings'));
	}
		// Update back button title
	const backBtn = document.getElementById('settings-back-btn');
	if (backBtn) {
		backBtn.title = t('action.back', 'Back');
		backBtn.setAttribute('aria-label', t('action.back', 'Back'));
	}
	
	// Update all elements with data-i18n attribute
	// 更新所有具有data-i18n属性的元素
	const i18nElements = document.querySelectorAll('[data-i18n]');
	i18nElements.forEach(element => {
		const key = element.getAttribute('data-i18n');
		if (key) {
			element.textContent = t(key, element.textContent || key);
		}
	});
	
	// Update all elements with data-i18n-title attribute
	// 更新所有具有data-i18n-title属性的元素
	const i18nTitleElements = document.querySelectorAll('[data-i18n-title]');
	i18nTitleElements.forEach(element => {
		const key = element.getAttribute('data-i18n-title');
		if (key) {
			element.title = t(key, element.title || key);
		}
	});
	
	// Update meta tags
	// 更新meta标签
	updateMetaTags();
}

// Update meta tags with current language
// 使用当前语言更新meta标签
function updateMetaTags() {
	// Update description meta tag
	const metaDescription = document.querySelector('meta[name="description"]');
	if (metaDescription) {
		metaDescription.content = t('meta.description', metaDescription.content);
	}
	
	// Update keywords meta tag
	const metaKeywords = document.querySelector('meta[name="keywords"]');
	if (metaKeywords) {
		metaKeywords.content = t('meta.keywords', metaKeywords.content);
	}
	
	// Update og:title meta tag
	const metaOgTitle = document.querySelector('meta[property="og:title"]');
	if (metaOgTitle) {
		metaOgTitle.content = t('meta.og_title', metaOgTitle.content);
	}
	
	// Update og:description meta tag
	const metaOgDescription = document.querySelector('meta[property="og:description"]');
	if (metaOgDescription) {
		metaOgDescription.content = t('meta.og_description', metaOgDescription.content);
	}
	
	// Update twitter:title meta tag
	const metaTwitterTitle = document.querySelector('meta[name="twitter:title"]');
	if (metaTwitterTitle) {
		metaTwitterTitle.content = t('meta.twitter_title', metaTwitterTitle.content);
	}
	
	// Update twitter:description meta tag
	const metaTwitterDescription = document.querySelector('meta[name="twitter:description"]');
	if (metaTwitterDescription) {
		metaTwitterDescription.content = t('meta.twitter_description', metaTwitterDescription.content);
	}
}
