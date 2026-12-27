import { getCurrentLanguage, t } from './util.i18n.js';

// Only developer-supplied paths and keys are used to build the static controls.
const paths = new Map(
	Object.entries({
		duo: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2M13 11h6v6h-6z',
		quiet: 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5M9 12h6',
		switch: 'M4 8a9 9 0 0 1 15-2l2 3m-6 0h6V3M20 16a9 9 0 0 1-15 2l-2-3m6 0H3v6',
		drag: 'M4 12h16M12 4v16M4 12l3-3m-3 3 3 3m13-3-3-3m3 3-3 3M12 4l-3 3m3-3 3 3m-3 13-3-3m3 3 3-3',
		fit: 'M3 6h18v12H3zM9 10l-3 2 3 2m6-4 3 2-3 2',
		wave: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
		mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3',
		camera:
			'M5 5h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM16 10l5-3v10l-5-3',
		share:
			'M6 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2M12 21V9m-4 4 4-4 4 4',
		focus: 'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M9 11a3 3 0 1 1 6 0 3 3 0 0 1-6 0M7 18q5-5 10 0',
		grid: 'M4 4h6v6H4zM14 4h6v6h-6zM14 14h6v6h-6zM4 14h6v6H4z',
		leave: 'M2 13c2-7 18-7 20 0v3l-5 1-1-4a15 15 0 0 0-8 0l-1 4-5-1z',
		expand: 'M7 10l5 5 5-5',
		fullscreen: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
		compact:
			'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 11h7v6h-7z',
		shield: 'M12 2l8 3v6c0 5-4 9-8 11-4-2-8-6-8-11V5zM8 12l3 3 5-6',
		people:
			'M4 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2M6 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M17 4a3 3 0 0 1 0 6m1 4q3 1 3 4v2',
		chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2zM7 9h10M7 13h6',
		hand: 'M6 13V6a1.5 1.5 0 0 1 3 0v5-7a1.5 1.5 0 0 1 3 0v7-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7h-2c-3 0-5-2-7-5l-3-5q1-2 3-1l3 4',
		smile: 'M2 12a10 10 0 1 1 20 0 10 10 0 1 1-20 0M8 10v.3M16 10v.3M8 15q4 4 8 0',
		board: 'M3 3h18v14H3zM12 17v4M8 21h8M7 13l4-5 2 3 4-4',
		gear: 'M4 6h3m4 0h9M4 12h9m4 0h3M4 18h5m4 0h7M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M9 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
		pin: 'M9 3h6l-1 8 4 4H6l4-4zM12 15v6',
		close: 'M6 6l12 12M6 18 18 6',
		cc: 'M3 5h18v14H3zM10 10a2.5 2.5 0 1 0 0 4M17 10a2.5 2.5 0 1 0 0 4',
		more: 'M5 12h.3M12 12h.3M19 12h.3',
		wifi: 'M4 20v-2M9 20v-6M14 20V9M19 20V4',
		speaker: 'M4 8h4l5-4v16l-5-4H4zM16 9a5 5 0 0 1 0 6M19 6a9 9 0 0 1 0 12',
	})
);

// UI-only strings use the same language selection as the chat.
const labels = new Map(
	Object.entries({
		auto: ['智能选择', 'Automatic'],
		chatOnly: ['仅文字聊天', 'Text chat only'],
		chat: ['聊天', 'Chat'],
		meeting: ['进入会议视图', 'Meeting view'],
		compact: ['返回聊天 · 小窗', 'Back to chat · Mini view'],
		roomPolicy: ['房主设置', 'Host settings'],
		host: ['房主', 'Host'],
		people: ['成员', 'People'],
		security: ['后量子端到端加密', 'Post-quantum E2EE'],
		save: ['保存房间设置', 'Save room settings'],
		unsaved: ['请先保存设置再发起会议。', 'Save your settings before starting.'],
		confirm: ['确认', 'Confirm'],
		defaultMute: ['默认静音入会', 'Mute on entry'],
		mutedStart: ['加入时静音', 'Join muted'],
		standby: [
			'快速切换 · 主线路可用同节点 TCP 中继，最多预连两个备用 SFU，接管前不向备用发送音视频',
			'Fast failover · Allow same-node TCP and up to two spare SFUs. No media goes to spares before takeover.',
		],
		measure: [
			'入会和会中测速 · 候选节点可见你的 IP',
			'Test on join and during calls · candidate servers see your IP',
		],
		networkAdvanced: ['高级网络选项', 'Advanced network options'],
		listen: ['仅收听，不申请麦克风权限', 'Listen only · No microphone permission'],
		listener: ['仅收听', 'Listening'],
		listenerRoute: [
			'部分网络下仅收听可能无法直连。请房主在可用时选择中继。',
			'Some networks block listen-only direct calls. Ask the host about a relay if available.',
		],
		cancelMic: ['取消开启麦克风', 'Cancel microphone request'],
		cancelCamera: ['取消开启摄像头', 'Cancel camera request'],
		cancelShare: ['取消屏幕共享申请', 'Cancel screen sharing request'],
		enableMic: ['授权并开启麦克风', 'Allow and unmute microphone'],
		approval: ['新成员需审批', 'Require approval'],
		sharing: ['允许成员共享屏幕', 'Allow participants to present'],
		lock: ['锁定会议', 'Lock meeting'],
		unlock: ['解锁会议', 'Unlock meeting'],
		locked: ['会议已锁定', 'Meeting locked'],
		end: ['结束所有人的会议', 'End meeting for everyone'],
		approve: ['允许加入', 'Admit'],
		deny: ['拒绝申请', 'Deny'],
		awaitingApproval: ['等待房主批准', 'Waiting for approval'],
		alone: ['已入会 · 1 人', 'In call · Just you'],
		voiceAlone: ['语音 · 1 人', 'Voice call · Just you'],
		backToChat: ['返回聊天', 'Back to chat'],
		pendingRequests: ['待审批', 'Pending requests'],
		micPaused: ['麦克风暂停', 'Mic paused'],
		cameraPaused: ['摄像头暂停', 'Camera paused'],
		viewOnly: ['此浏览器只能观看他人共享的屏幕，无法发起共享。', 'This browser can view shared screens but cannot share your screen.'],
		waitHost: ['等待房主发起会议', 'Waiting for the host to start'],
		request: ['申请加入会议', 'Request to join'],
		connecting: ['正在同步房间设置', 'Syncing room settings'],
		transfer: ['转让房主', 'Transfer host'],
		remove: ['移出会议', 'Remove from meeting'],
		askMute: ['请求静音', 'Ask to mute'],
		muteRequested: ['房主请求你静音', 'The host asked you to mute'],
		ignore: ['忽略', 'Ignore'],
		close: ['关闭', 'Close'],
		pin: ['固定画面', 'Pin'],
		unpin: ['取消固定', 'Unpin'],
		grid: ['宫格视图', 'Gallery'],
		speaker: ['主讲视图', 'Speaker'],
		present: ['共享视图', 'Presentation'],
		duo: ['双人沉浸', 'Two-person view'],
		quiet: ['专注模式', 'Focus mode'],
		exitQuiet: ['退出专注', 'Exit focus'],
		chooseLayout: ['切换布局', 'Layout'],
		resize: ['调整聊天宽度（左右方向键）', 'Resize chat with left or right arrow'],
		drag: ['移动我的画面（可用方向键）', 'Move self view with arrow keys'],
		fillCamera: ['填满画面', 'Fill frame'],
		contain: ['完整画面', 'Fit frame'],
		test: ['入会前检查', 'Before you join'],
		localOnly: ['仅你可见', 'Only you'],
		previewCamera: ['预览摄像头', 'Preview camera'],
		micJoin: ['入会开麦', 'Join unmuted'],
		micOn: ['麦克风开', 'Mic on'],
		micOff: ['已静音', 'Muted'],
		camOn: ['摄像头开', 'Camera on'],
		camOff: ['摄像头关', 'Camera off'],
		quickMic: ['检测麦克风', 'Mic check'],
		quickNetwork: ['测延迟', 'Latency'],
		quickSpeaker: ['试听', 'Test sound'],
		checking: ['检测中…', 'Checking…'],
		saveData: ['省流量模式', 'Data saver'],
		dataHint: [
			'降低发送画质和帧率，优先保障语音。',
			'Send fewer pixels and frames to prioritize speech.',
		],
		controls: ['会议控制', 'Meeting controls'],
		devices: ['音视频设置', 'Audio & video'],
		microphone: ['麦克风', 'Microphone'],
		preview: ['本地预览', 'Preview'],
		testMic: ['测试麦克风', 'Test microphone'],
		stopTest: ['停止测试', 'Stop test'],
		retryMic: ['重试检测', 'Retry mic'],
		micRetryUnfiltered: ['关闭降噪并重试', 'Turn off AI noise reduction and retry'],
		micFilterError: [
			'本地 AI 降噪无法启动，检测已停止。',
			'Local AI noise reduction could not start. The check stopped.',
		],
		micStarting: ['正在申请麦克风权限…', 'Requesting microphone access…'],
		micPreparing: ['正在准备麦克风…', 'Preparing microphone…'],
		micListen: [
			'请说几句话。仅检测音量，不录音、不回放。',
			'Speak now. The meter checks volume without recording or playback.',
		],
		micHeard: ['已检测到声音。', 'Sound detected.'],
		micFading: [
			'刚才有声音，现在没有输入。请再说几句话。',
			'Input went quiet. Try speaking again.',
		],
		micFaded: [
			'只检测到早先的声音。请检查麦克风、耳机和系统静音后再试。',
			'No recent sound. Check the microphone, headset and system mute, then retry.',
		],
		micQuiet: [
			'暂未检测到声音，请靠近麦克风说话。',
			'No sound yet. Try speaking closer to the microphone.',
		],
		micSilent: [
			'未检测到声音。请检查耳机和所选麦克风，靠近麦克风重试。',
			'No sound detected. Check mute, Bluetooth audio or your selected microphone.',
		],
		micRecovering: ['音频暂停，正在恢复…', 'Audio paused. Resuming…'],
		micInterrupted: [
			'麦克风输入中断。请结束其他占用麦克风的通话后重试。',
			'Microphone interrupted. End other calls using the microphone and retry.',
		],
		micDenied: [
			'请在浏览器的网站设置中允许使用麦克风，然后重试。',
			'Allow microphone access in the browser’s site settings and retry.',
		],
		micUnavailable: [
			'麦克风不可用。请检查设备或切换麦克风后重试。',
			'Microphone unavailable. Check or switch your microphone and retry.',
		],
		output: ['扬声器', 'Speakers'],
		testSpeaker: ['测试扬声器', 'Test speakers'],
		system: ['系统默认', 'System default'],
		deviceError: [
			'设备不可用。请检查权限或更换设备。',
			'Device unavailable. Check permissions or select a different device.',
		],
		speakerError: ['扬声器切换失败。请检查权限。', 'Could not switch speakers. Check permissions.'],
		previewTip: [
			'预览和测试仅在本机进行，关闭后即停止采集。',
			'Preview and tests stay on this device. Closing stops capture.',
		],
		previewOff: ['摄像头已关闭', 'Camera off'],
		cameraDevice: ['摄像头', 'Camera'],
		facing: ['切换摄像头', 'Switch camera'],
		quality: ['发送画质', 'Send quality'],
		low: ['省流量', 'Low bandwidth'],
		standardQuality: ['标准', 'Standard'],
		high: ['高清', 'High'],
		blur: ['背景模糊', 'Blur background'],
		offline: ['本机不支持此功能', 'Unavailable on this device'],
		captions: ['实时字幕', 'Live captions'],
		captionNotice: [
			'在本机识别自己的语音，临时字幕经加密发送给参会者。',
			'Transcribe your speech on this device and send temporary encrypted captions to participants.',
		],
		captionLang: ['说话语言', 'Spoken language'],
		startCaptions: ['开启我的字幕', 'Share my captions'],
		stopCaptions: ['停止我的字幕', 'Stop sharing my captions'],
		hand: ['举手', 'Raise hand'],
		lower: ['放下手', 'Lower hand'],
		reactions: ['表情回应', 'Reactions'],
		board: ['加密白板', 'Encrypted whiteboard'],
		move: ['切换共享内容', 'Change source'],
		privacyCenter: ['隐私与快捷键', 'Privacy & shortcuts'],
		invitePeople: ['邀请成员', 'Invite people'],
		expiry: ['消息保留', 'Message lifetime'],
		expiryHint: [
			'仅影响新消息。阅后从本机看到时起算，无法收回已保存的副本。',
			'Only new messages. Read timers start locally and cannot recall saved copies.',
		],
		directOnly: [
			'托管通话已暂停。仅可免费直连，房友可能看到你的公网 IP。',
			'Managed calls paused. Only direct calls are available. Other participants may see your public IP.',
		],
		multiShare: ['允许两人同时共享', 'Two presenters'],
		shareOptions: ['共享选项', 'Presentation settings'],
		tabAudio: ['同时共享音频（若浏览器支持）', 'Include audio if your browser supports it'],
		preset: ['共享内容', 'Content type'],
		text: ['文档与代码', 'Documents & code'],
		slides: ['演示文稿', 'Slides'],
		motion: ['动态视频', 'Motion video'],
		pause: ['暂停共享', 'Pause sharing'],
		resume: ['继续共享', 'Resume sharing'],
		paused: ['共享已暂停', 'Sharing paused'],
		mask: ['选择来源后遮挡敏感区域', 'Redact sensitive areas before sharing'],
		shareHint: [
			'建议只分享单个窗口。应用会隐藏新消息通知，请另行关闭系统通知。遮罩固定在画面位置，不会跟随滚动内容。',
			'Prefer a single tab. Chat alerts are hidden. Silence system notifications separately. Redactions stay fixed when content scrolls.',
		],
		shareSource: ['选择要共享的内容', 'Choose what to share'],
		shareLocked: [
			'他人正在共享或房主已限制共享',
			'Another person is presenting or the host has restricted sharing',
		],
		zoomIn: ['放大', 'Zoom in'],
		zoomOut: ['缩小', 'Zoom out'],
		fit: ['适应窗口', 'Fit to window'],
		good: ['良好', 'Good'],
		fair: ['一般', 'Fair'],
		poor: ['较差', 'Poor'],
		reconnecting: ['正在重连', 'Reconnecting'],
		qualityLabel: ['网络质量', 'Connection quality'],
		latency: ['延迟', 'RTT'],
		loss: ['丢包率', 'Loss'],
		jitter: ['抖动', 'Jitter'],
		bitrate: ['码率', 'Bitrate'],
		network: ['测试到站点的延迟', 'Test site latency'],
		networkError: ['无法连接站点', 'Cannot reach site'],
		shortcut: ['快捷键', 'Shortcuts'],
		voiceMeeting: ['仅允许语音', 'Audio only'],
		videoMeeting: ['允许语音和视频', 'Audio and video allowed'],
		fullscreenMeeting: ['切换全屏', 'Toggle full screen'],
		hideSpeaker: ['隐藏发言人小窗', 'Hide speaker preview'],
		showPresentation: ['小窗显示共享画面', 'Preview shared screen'],
		showSpeaker: ['显示发言人小窗', 'Show speaker preview'],
		participant: ['参会成员', 'Participant'],
		inMeeting: ['会议中', 'In meeting'],
	})
);
export const tr = (key) => {
	const pair = labels.get(key);
	return pair ? (getCurrentLanguage() === 'zh' ? pair[0] : pair[1]) : t('call.' + key);
};
export function icon(name) {
	return `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="${name === 'more' ? 4 : 1.9}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths.get(name)}"/></svg>`;
}
export function label(button, text) {
	button.title = text;
	button.setAttribute('aria-label', text);
}
export function setText(el, content) {
	if (el.textContent !== content) el.textContent = content;
}
export function button(id, name, copy, visible = false) {
	return `<button type="button" id="call-${id}" data-tip="${copy}">${name ? icon(name) : ''}${visible ? `<span data-call-label="${copy}"></span>` : ''}</button>`;
}
export const check = (id, key) =>
	`<label class="call-check"><input type="checkbox" id="call-${id}" autocomplete="off"><span data-call-label="${key}"></span></label>`;
export function localize(root) {
	for (const node of root.querySelectorAll('[data-call-label]'))
		setText(node, tr(node.dataset.callLabel));
	for (const node of root.querySelectorAll('[data-tip]')) label(node, tr(node.dataset.tip));
}
