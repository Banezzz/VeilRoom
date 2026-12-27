import { chatPreview } from './meeting-chat-preview.js';
import { checkVisibleMessages } from './chat-actions.js';
import { attachChatResize } from './meeting-view-gestures.js';
import { privacyHotkey, shortcutFor, showPrivacy, updatePrivacy } from './privacy-center.js';
import { createMeetingTools } from './meeting-tools.js';
import '../css/calls.css';
import { getCurrentLanguage } from './util.i18n.js';
import { bindBackdropClose, confirmDialog } from './util.dialog.js';
import { createDevices } from './meeting-view-devices.js';
import { createGallery } from './meeting-view-gallery.js';
import { createMembers } from './meeting-view-members.js';
import { panelTemplate } from './meeting-view-template.js';
import { icon, label, localize, setText, tr } from './meeting-view-ui.js';

function awaitingApproval(state) {
	return !state.isOwner && !state.meeting?.admitted.includes(state.selfId) &&
		state.meeting?.waiting.includes(state.selfId);
}

function summaryKey(state) {
	if (state.reconnecting) return 'reconnecting';
	if (state.phase === 'active') {
		if (state.participants.length === 1) return state.voiceOnly ? 'voiceAlone' : 'alone';
		return state.voiceOnly ? 'voiceActive' : 'active';
	}
	if (state.phase === 'joining') return state.tryingRelay ? 'joiningRelay' : 'joining';
	if (!state.meeting) return 'connecting';
	if (state.meeting.policy.chatOnly) return 'chatOnly';
	if (awaitingApproval(state)) return 'awaitingApproval';
	return state.meeting.meetingId ? 'invited' : 'room';
}

export function createCallView(actions) {
	const container = document.getElementById('chat-container');
	const panel = document.createElement('section');
	panel.id = 'call-panel';
	panel.className = 'call-ui';
	panel.hidden = true;
	panel.innerHTML = panelTemplate();
	const header = document.getElementById('main-header');
	header.after(panel);
	const get = (id) => (id === 'panel' ? panel : panel.querySelector('#call-' + id));
	const toggle = get('toggle');
	const body = get('body');
	const code = get('access');
	const consent = get('consent');
	const mode = get('mode');
	const kind = get('kind');
	const join = get('join');
	const chatArea = document.getElementById('chat-area');
	const chatClose = document.createElement('button');
	chatClose.id = 'call-chat-close';
	chatClose.type = 'button';
	chatClose.hidden = true;
	chatClose.innerHTML = icon('close');
	panel.after(chatClose);
	const labelResizer = attachChatResize(container, panel);

	let current;
	const preflight = new WeakSet();
	let reloaded = performance.getEntriesByType?.('navigation')[0]?.type === 'reload';
	let noticeTimer, lastNotice;
	let timer;
	let side = '';
	let setupKey;
	let layout = 'auto';
	let quiet = false;
	let priorQuality = 'auto';
	let previousPresenter;
	let hadCamera;
	let previousPin;
	let layoutBeforeShare;
	let stage = false;
	let lastVisible;
	const active = () => current?.phase === 'active';
	const preview = chatPreview(chatArea, () => expand(true), syncPreview);
	const tools = createMeetingTools(get, actions, notify);
	const toolSheet = get('tools-dialog');
	const extra = get('extra');
	toolSheet.querySelector('.call-dialog-title').after(extra);
	extra.hidden = false;
	extra.addEventListener(
		'click',
		(event) => {
			if (event.target.closest('button') && toolSheet.open) toolSheet.close();
		},
		true
	);
	const social = get('social');
	function arrangeControls() {
		const small = panel.clientWidth < 650;
		if (small && social.parentElement !== extra) extra.prepend(social);
		else if (!small && social.parentElement === extra) get('chat').before(social);
	}
	if (window.ResizeObserver) new ResizeObserver(arrangeControls).observe(panel);
	else window.addEventListener('resize', arrangeControls);
	const gallery = createGallery(
		get,
		{
			pin(id) {
				actions.pin(id);
				if (id) chooseLayout('speaker');
			},
		},
		notify
	);
	const devices = createDevices(get, actions, gallery.setOutput, notify);
	const members = createMembers(
		actions,
		() => setSide(''),
		() => {
			if (stage) setSide('chat');
			else if (side === 'people') setSide('');
		}
	);
	const onclick = (id, handler) => {
		get(id).onclick = handler;
	};

	function notify(message = '') {
		clearTimeout(noticeTimer);
		setText(get('notice'), message);
		if (message) noticeTimer = setTimeout(() => notify(), 5000);
	}

	// Release capture separately from the user's privacy choices. Only switching
	// rooms may reset a choice to join muted or without a microphone.
	function clearInputs(resetPrivacy = false) {
		devices.clear();
		code.value = '';
		consent.checked = get('video').checked = get('preblur').checked = false;
		if (resetPrivacy) get('listen').checked = get('start-muted').checked = false;
		if (current?.meeting?.policy.muted || current?.invitation?.muted)
			get('start-muted').checked = true;
	}

	function showDialog(id) {
		const dialog = get(id + '-dialog');
		if (!dialog.open) {
			dismissKeyboard();
			dialog.showModal();
		}
	}
	function closeDialogs() {
		for (const dialog of panel.querySelectorAll('dialog[open]')) dialog.close();
	}
	for (const close of panel.querySelectorAll('dialog [data-close]')) {
		close.onclick = () => close.closest('dialog').close();
	}
	for (const dialog of panel.querySelectorAll('dialog')) {
		bindBackdropClose(dialog);
	}

	function control(id, pressed, key, disabled = false) {
		const el = get(id);
		el.setAttribute('aria-pressed', String(pressed));
		el.disabled = disabled;
		label(el, tr(key));
	}

	const narrow = window.matchMedia('(max-width: 768px)');
	// Safari can pan the visual viewport after resizing it for the keyboard.
	// Use its origin and size together for chat, the stage and dialogs.
	const composer = container.querySelector('.input-message-input');
	const viewport = window.visualViewport;
	const touch = window.matchMedia('(pointer: coarse)');
	function fitViewport() {
		const composing = composer && document.activeElement === composer;
		const fit =
			viewport &&
			(narrow.matches || touch.matches) &&
			(!body.hidden || composing) &&
			Math.abs(viewport.scale - 1) < 0.01 &&
			viewport.width > 0 &&
			viewport.height > 0;
		if (composing && fit) container.dataset.composing = viewport.height < 260 ? 'short' : 'normal';
		else delete container.dataset.composing;
		const dimension = (name, value) => {
			if (fit) container.style.setProperty(name, Math.floor(value) + 'px');
			else container.style.removeProperty(name);
		};
		dimension('--meeting-width', viewport?.width);
		dimension('--meeting-height', viewport?.height);
		dimension('--meeting-left', viewport?.offsetLeft);
		dimension('--meeting-top', viewport?.offsetTop);
	}
	function dismissKeyboard() {
		const el = document.activeElement;
		if (
			(narrow.matches || touch.matches) &&
			(el?.isContentEditable || el?.matches('input,textarea,select'))
		)
			el.blur();
	}
	composer?.addEventListener('focus', fitViewport);
	composer?.addEventListener('blur', fitViewport);
	viewport?.addEventListener('resize', fitViewport);
	viewport?.addEventListener('scroll', fitViewport);
	window.addEventListener('resize', fitViewport);
	if (window.ResizeObserver) {
		const barSize = new ResizeObserver(() =>
			container.style.setProperty('--meeting-controls', get('bottom').offsetHeight + 'px')
		);
		barSize.observe(get('bottom'));
	}
	function syncPreview() {
		preview.render(current, active() && (side === 'chat' || !stage));
		reportVisibility();
	}
	function reportVisibility() {
		const visible =
			active() &&
			!document.hidden &&
			(preview.visible || (stage && (side !== 'chat' || !narrow.matches)));
		if (active() && visible !== lastVisible) {
			lastVisible = visible;
			actions.visible(visible);
		} else if (!active()) lastVisible = undefined;
	}
	narrow.addEventListener?.('change', reportVisibility);
	document.addEventListener('visibilitychange', () => {
		if (document.hidden && !active()) {
			closeDialogs();
			clearInputs();
			if (current?.phase === 'idle') updateForm();
		}
		reportVisibility();
	});
	window.addEventListener('pagehide', () => clearInputs());

	function setSide(target) {
		if (side === 'chat' && target !== 'chat') dismissKeyboard();
		side = target;
		if (target && quiet) setQuiet(false);
		container.dataset.callSide = side;
		fitViewport();
		chatClose.hidden = side !== 'chat';
		get('people').setAttribute('aria-pressed', String(side === 'people'));
		control('chat', side === 'chat', 'chat');
		syncPreview();
		if (side === 'chat' || !stage) {
			chatArea.scrollTop = chatArea.scrollHeight;
			checkVisibleMessages();
		}
		if (current) members.render(current, side);
	}
	chatClose.onmousedown = (event) => {
		if (document.activeElement === composer) event.preventDefault();
	};
	chatClose.onclick = () => setSide('');
	function labelToggle() {
		const back = get('back');
		back.hidden = body.hidden || current?.phase !== 'idle';
		const summary = get('summary').textContent;
		const action = active() ? tr(stage ? 'compact' : 'meeting') : back.hidden ? '' : tr('backToChat');
		label(toggle, [summary, action].filter(Boolean).join(' ') || tr('room'));
	}
	function expand(open) {
		if (open) dismissKeyboard();
		stage = !!(active() && open);
		if (!stage) setQuiet(false);
		container.classList.toggle('meeting-view', stage);
		panel.classList.toggle('is-compact', active() && !stage);
		body.hidden = !open;
		if (open) panel.scrollTop = panel.scrollLeft = get('setup').scrollTop = 0;
		fitViewport();
		toggle.setAttribute('aria-expanded', String(open));
		labelToggle();
		if (!open) clearInputs();
		if (!open || stage) setSide('');
		if (active()) renderLayout();
		reportVisibility();
	}
	toggle.onclick = () => {
		expand(body.hidden);
		if (current?.phase === 'idle') updateForm();
	};
	onclick('chat', () => {
		if (!stage) expand(true);
		setSide(side === 'chat' ? '' : 'chat');
	});
	onclick('people', () => {
		if (active() && !stage) expand(true);
		setSide(side === 'people' ? '' : 'people');
	});
	onclick('full', () => {
		if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
		else container.requestFullscreen?.().catch(() => notify(tr('offline')));
	});

	function policyFromForm() {
		return {
			connection: current.meeting?.directOnly ? current.meeting.policy.connection : mode.value,
			voiceOnly: kind.value === 'voice',
			chatOnly: kind.value === 'chat',
			muted: get('default-muted').checked,
			allowShare: get('allow-share').checked,
			approval: get('approval').checked,
			multiShare: get('multi-share').checked,
			expiry: get('expiry').value,
		};
	}
	function updateForm() {
		const mt = current.meeting;
		const owner = current.isOwner;
		const policy = mt?.policy;
		const ongoing = !!mt?.meetingId;
		const canEdit = owner && !ongoing && !!policy;
		const form = policyFromForm();
		const dirty = canEdit && Object.entries(form).some(([k, v]) => Reflect.get(policy, k) !== v);
		get('policy').hidden = !canEdit;
		kind.disabled = !canEdit;
		mode.disabled = !canEdit || !!mt?.directOnly;
		mode.closest('label').hidden = form.chatOnly;
		get('policy-options').hidden = form.chatOnly;
		get('allow-share').closest('label').hidden = get('multi-share').closest('label').hidden =
			form.voiceOnly;
		get('policy-save').hidden = !dirty;
		get('policy').classList.toggle('has-changes', Boolean(dirty));
		if (dirty && canEdit) get('policy').open = true;
		get('configure').disabled = !dirty || !current.connected;
		const here = mt && (owner || mt.admitted.includes(current.selfId));
		const waiting = awaitingApproval(current);
		const direct = current.mode === 'direct';
		const needCode = owner && !direct && !mt?.authorized;
		const supported = current.voiceOnly ? current.voiceSupported : current.supported;
		const full = ongoing && mt.participants.length >= current.limit;
		const canRequest = !here && !waiting && policy?.approval && !policy.chatOnly && !mt.locked;
		const locked = !owner && !!mt?.locked;
		const ready =
			here &&
			!locked &&
			!policy.chatOnly &&
			!dirty &&
			(ongoing || owner || direct || mt.authorized) &&
			current.mode &&
			!full;
		const context = !mt
			? 'connecting'
			: policy.chatOnly
				? 'chatOnly'
				: full
					? 'full'
					: locked
						? 'locked'
						: waiting
							? 'awaitingApproval'
							: !owner && !ongoing && !direct && !mt?.authorized
								? 'waitHost'
								: !here && !canRequest
									? 'connecting'
									: '';
		const summary = context
			? tr(context)
			: dirty
				? ''
				: [
						tr(current.voiceOnly ? 'voiceMeeting' : 'videoMeeting'),
						current.mode && tr(current.mode),
						current.limit && mt.participants.length + '/' + current.limit,
					]
						.filter(Boolean)
						.join(' · ');
		setText(get('policy-summary'), summary);
		get('request').hidden = !canRequest;
		get('request').disabled = !current.connected;
		get('join-footer').hidden = get('ready').hidden = !ready || !supported;
		get('view-only').hidden = current.voiceOnly || current.displayCaptureSupported;
		if (get('ready').hidden) {
			closeDialogs();
			clearInputs();
		}
		get('ready').classList.toggle('audio-ready', current.voiceOnly);
		const available = current.mode && (direct || current.available[current.mode]);
		setText(
			get('info'),
			!ready
				? ''
				: !supported
					? tr('unsupported')
					: !available
						? tr('unavailable')
						: mt?.directOnly && direct
							? tr('directOnly')
							: tr(current.mode + 'Info')
		);
		if (ready && available && direct && get('listen').checked && !mt?.directOnly) {
			setText(get('info'), get('info').textContent + ' ' + tr('listenerRoute'));
		}
		get('code').hidden = !ready || !needCode;
		code.disabled = get('code').hidden;
		if (code.disabled) code.value = '';
		get('warning').hidden = !direct || !available;
		get('measure-label').hidden = direct || !available || !current.available.probes;
		get('standby-label').hidden =
			get('measure-label').hidden || current.mode !== 'sfu' || !get('measure').checked;
		const netAdv = get('network-advanced');
		if (netAdv) netAdv.hidden = get('measure-label').hidden && get('standby-label').hidden;
		get('video').closest('label').hidden = current.voiceOnly;
		get('preblur').closest('label').hidden = current.voiceOnly || !current.blurSupported;
		get('start-muted').disabled = get('listen').checked;
		devices.paintInputs();
		join.disabled =
			!ready ||
			!supported ||
			!available ||
			!current.connected ||
			current.busy ||
			(direct && !consent.checked) ||
			(needCode && !code.value.trim());
		const joinHint = get('join-hint');
		if (joinHint) {
			const zh = getCurrentLanguage() === 'zh';
			let reason = '';
			if (ready && supported && available && !current.busy) {
				if (!current.connected)
					reason = zh ? '等待连接中继后即可发起。' : 'Waiting for relay connection.';
				else if (direct && !consent.checked)
					reason = zh
						? '请先勾选上方同意公开公网 IP 的选项。'
						: 'Check the public IP consent box above to continue.';
				else if (needCode && !code.value.trim())
					reason = zh
						? '请先填写上方站长提供的会议创建密码。'
						: 'Enter the meeting creation password above to continue.';
			}
			setText(joinHint, reason);
			joinHint.hidden = !reason;
		}
		setText(join, tr(full ? 'full' : ongoing ? 'join' : 'start'));
	}

	for (const control of get('policy').querySelectorAll('select,input')) {
		control.onchange = () => {
			clearInputs();
			updateForm();
		};
	}
	consent.onchange = code.oninput = get('measure').onchange = updateForm;
	get('listen').onchange = () => {
		devices.render(current);
		updateForm();
	};
	onclick('configure', () => {
		if (!current.isOwner || current.meeting?.meetingId) return;
		actions.control('configure', { policy: policyFromForm() });
	});
	onclick('request', () => actions.control('request'));
	join.onclick = () => {
		if (join.disabled) return;
		const options = {
			mode: current.mode,
			measure: !get('measure-label').hidden && get('measure').checked,
			standby: !get('standby-label').hidden && get('standby').checked,
			voiceOnly: current.voiceOnly,
			directConsent: current.mode === 'direct' && consent.checked,
			listenOnly: get('listen').checked,
			muted: get('start-muted').checked || get('listen').checked,
			video: !current.voiceOnly && get('video').checked,
			...devices.audioOptions(),
			...devices.videoOptions(),
			accessCode: !code.disabled && current.isOwner ? code.value.trim() : '',
			micId: get('mic-id').value,
			cameraId: get('camera-id').value,
			blur: !current.voiceOnly && current.blurSupported && get('preblur').checked,
		};
		clearInputs();
		updateForm();
		actions.join(options);
	};

	function renderSetup() {
		const mt = current.meeting;
		const policy = mt?.policy;
		const { relay, sfu } = current.available;
		const key = JSON.stringify([
			current.roomId,
			current.isOwner,
			policy,
			mt?.meetingId,
			mt?.authorized,
			mt?.directOnly,
			mt?.locked,
			mt?.admitted.includes(current.selfId),
			current.mode,
			current.voiceOnly,
			relay,
			sfu,
		]);
		if (setupKey !== key) {
			setupKey = key;
			// A new meeting ID invalidates consent, not the local preview or mic check.
			consent.checked = false;
			code.value = '';
			if (policy?.muted || current.invitation?.muted) get('start-muted').checked = true;
			if (current.voiceOnly) get('video').checked = get('preblur').checked = false;
			for (const item of mode.options) {
				item.hidden =
					!['auto', 'direct'].includes(item.value) &&
					!current.available[item.value] &&
					policy?.connection !== item.value;
			}
			mode.value = mt?.directOnly
				? 'direct'
				: current.isOwner
					? policy?.connection || 'auto'
					: current.mode || 'auto';
			kind.value = policy?.chatOnly ? 'chat' : current.voiceOnly ? 'voice' : 'standard';
			get('default-muted').checked = !!policy?.muted;
			get('allow-share').checked = !!policy?.allowShare;
			get('approval').checked = !!policy?.approval;
			get('multi-share').checked = !!policy?.multiShare;
			get('expiry').value = policy?.expiry || 'off';
		}
		updateForm();
	}

	function chooseLayout(value) {
		if (!active()) return;
		layout = value;
		if (value !== 'speaker' && current.pinned) actions.pin(null);
		// Presentation overlays the previous camera layout. Keep the same
		// subscriptions as that layout so ending a share never restores a
		// gallery with only the speaker's camera still subscribed.
		const cameraLayout = value === 'present' ? layoutBeforeShare : value;
		if (current.mode === 'sfu' && !current.voiceOnly && current.focus !== (cameraLayout !== 'grid'))
			actions.focus();
		renderLayout();
	}
	function renderLayout() {
		const presenter = current.participants.find((p) => p.screen)?.id;
		if (presenter !== previousPresenter) {
			if (presenter) {
				if (!previousPresenter) layoutBeforeShare = layout;
				layout = 'present';
			} else if (layout === 'present') layout = layoutBeforeShare || 'grid';
			previousPresenter = presenter;
		}
		if (current.pinned && current.pinned !== previousPin) layout = 'speaker';
		previousPin = current.pinned;
		const pair = current.participants.length === 2 && !current.voiceOnly;
		const effective =
			layout === 'auto' ? (pair ? 'duo' : current.focus ? 'speaker' : 'grid') : layout;
		get('immersive').hidden = !pair;
		control('immersive', effective === 'duo', 'duo');
		control('focus', effective === 'grid', 'grid');
		control('speaker', effective === 'speaker', 'speaker');
		control('present', effective === 'present', 'present');
		get('present').hidden = !presenter;
		gallery.render(current, effective);
	}
	function setQuiet(value) {
		quiet = value;
		panel.classList.toggle('call-quiet', quiet);
		control('zen', quiet, quiet ? 'exitQuiet' : 'quiet');
		if (quiet && side) setSide('');
	}
	onclick('zen', () => setQuiet(!quiet));
	onclick('immersive', () => chooseLayout('auto'));
	onclick('focus', () => chooseLayout('grid'));
	onclick('speaker', () => chooseLayout('speaker'));
	onclick('present', () => chooseLayout('present'));

	function openSettings() {
		showDialog('devices');
		devices.enumerate();
	}
	get('devices-dialog').addEventListener('close', devices.stopChecks);
	onclick('setup-devices', openSettings);
	onclick('devices', openSettings);
	onclick('leave', () => actions.leave());
	onclick('mute', () => actions.mute());
	onclick('mute-accept', () => actions.respondMute(true));
	onclick('mute-ignore', () => actions.respondMute(false));
	onclick('camera', () => actions.camera());
	onclick('blur', async () => {
		if (current.blur && current.video) {
			const ok = await confirmDialog({
				title: tr('blur'),
				message:
					getCurrentLanguage() === 'zh'
						? '关闭虚化后，参会者将看到真实背景。继续吗？'
						: 'Show your unblurred background to participants?',
			});
			if (!ok) return;
		}
		actions.blur();
	});
	get('quality').onchange = () => actions.quality(get('quality').value);
	onclick('save-data', () => {
		if (current.qualityMode === 'low') actions.quality(priorQuality);
		else {
			priorQuality = current.qualityMode || 'auto';
			actions.quality('low');
		}
	});
	onclick('hand', () => actions.hand());
	onclick('react', () => showDialog('reaction'));
	get('reactions').onclick = (event) => {
		const option = event.target.closest('button');
		if (!option) return;
		get('reaction-dialog').close();
		actions.react(option.textContent);
	};
	onclick('board', () => actions.board());
	onclick('captions', () => {
		if (current.captions) actions.captions(get('lang').value);
		else showDialog('caption');
	});
	onclick('caption-start', () => {
		get('caption-dialog').close();
		actions.captions(get('lang').value);
	});

	// Every new source requires an explicit decision about sound and redaction.
	function sharingOptions() {
		get('share-audio').checked = false;
		get('share-mask').checked = !!current.mask;
		showDialog('sharing');
	}
	onclick('share', () =>
		current.screen || current.pendingStart === 'screen' ? actions.share() : sharingOptions()
	);
	onclick('stop-share', () => actions.share());
	onclick('share-options', sharingOptions);
	onclick('replace', sharingOptions);
	onclick('share-source', async () => {
		const audio = get('share-audio').checked;
		const mask = get('share-mask').checked;
		if (current.mask && !mask) {
			const ok = await confirmDialog({
				title: tr('shareSource'),
				message:
					getCurrentLanguage() === 'zh'
						? '新来源将不带遮罩。确认分享吗？'
						: 'Share the new source without redaction?',
			});
			if (!ok) return;
		}
		get('share-audio').checked = false;
		get('sharing-dialog').close();
		actions.share({ audio, mask, preset: get('preset').value, replace: !!current.screen });
	});

	get('secure').setAttribute('role', 'button');
	get('secure').tabIndex = 0;
	get('secure').onclick = showPrivacy;
	get('secure').onkeydown = (e) => {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			showPrivacy();
		}
	};
	get('privacy').onclick = () => {
		get('devices-dialog').close();
		showPrivacy();
	};
	get('invite').onclick = () => {
		get('devices-dialog').close();
		actions.invite();
	};
	document.addEventListener('keydown', privacyHotkey, true);
	onclick('pause', () => actions.sharePause());
	document.addEventListener('keydown', (event) => {
		if (event.defaultPrevented || event.repeat || document.querySelector('dialog[open]')) return;
		if (event.key === 'Escape') {
			if (quiet) setQuiet(false);
			else if (side) setSide('');
			else if (!body.hidden) {
				expand(false);
				toggle.focus();
			}
			return;
		}
		if (
			!active() ||
			!event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.target.closest('input,textarea,select,[contenteditable]')
		)
			return;
		const id = shortcutFor(event.code);
		if (!id || get(id).hidden || get(id).disabled) return;
		event.preventDefault();
		get(id).click();
	});

	function updateClock() {
		const elapsed = Math.floor(Math.max(0, Date.now() - (current?.startedAt || Date.now())) / 1000);
		const parts = [Math.floor(elapsed / 60) % 60, elapsed % 60];
		if (elapsed >= 3600) parts.unshift(Math.floor(elapsed / 3600));
		setText(get('time'), parts.map((n) => String(n).padStart(2, '0')).join(':'));
	}

	function renderActive() {
		const mt = current.meeting;
		const busy = current.busy || current.reconnecting;
		const audioOnly = current.voiceOnly;
		const cancelMic = current.pendingStart === 'mic';
		const cancelCamera = current.pendingStart === 'camera';
		const cancelScreen = current.pendingStart === 'screen';
		const viewOnly = !current.displayCaptureSupported;
		get('watch-only').hidden = audioOnly || !viewOnly;
		const blocked =
			!current.screen &&
			((!current.isOwner && !mt?.policy.allowShare) ||
				((mt?.presenters?.length || 0) >= (mt?.policy.multiShare ? 2 : 1) &&
					!mt?.presenters?.includes(current.selfId)));
		control(
			'mute',
			current.muted,
			cancelMic
				? 'cancelMic'
				: current.listenOnly
					? 'enableMic'
					: current.muted
						? 'unmute'
						: 'mute',
			// Only listen-only participants need a new capture to enable the mic.
			(busy && current.listenOnly && !cancelMic) || (current.reconnecting && current.muted)
		);
		control(
			'camera',
			current.video,
			cancelCamera ? 'cancelCamera' : current.video ? 'cameraOff' : 'camera',
			busy && !current.video && !cancelCamera
		);
		control('save-data', current.qualityMode === 'low', 'saveData', busy);
		const mic = current.suspended || !current.inputLive ? 'micPaused' : 'micOn';
		const camera = current.suspended ? 'cameraPaused' : 'camOn';
		for (const [id, key] of [
			['mute', cancelMic ? 'cancel' : current.listenOnly ? 'listener' : current.muted ? 'micOff' : mic],
			['camera', cancelCamera ? 'cancel' : current.video ? camera : 'camOff'],
		]) {
			const button = get(id);
			setText(button.querySelector('span'), tr(key));
			label(button, tr(key) + ' · ' + button.title);
		}
		setText(
			get('captions').querySelector('span'),
			tr(current.captions ? 'stopCaptions' : 'captions')
		);
		control('zen', quiet, quiet ? 'exitQuiet' : 'quiet');
		control(
			'share',
			current.screen,
			cancelScreen
				? 'cancelShare'
				: current.screen
					? 'shareOff'
					: viewOnly
						? 'viewOnly'
						: blocked
							? 'shareLocked'
							: 'share',
			!cancelScreen && (((busy || viewOnly) && !current.screen) || blocked)
		);
		control(
			'pause',
			current.screenPaused,
			current.screenPaused ? 'resume' : 'pause',
			busy && current.screenPaused
		);
		setText(get('pause').querySelector('span'), tr(current.screenPaused ? 'resume' : 'pause'));
		get('share-options').disabled = get('share-source').disabled = !!(viewOnly || busy || blocked);
		get('replace').disabled = viewOnly || !!busy;
		get('share-bar').hidden = !current.screen;
		setText(get('share-state'), tr(current.screenPaused || current.suspended ? 'paused' : 'screen'));
		control('hand', current.hand, current.hand ? 'lower' : 'hand');
		setText(get('hand').querySelector('span'), tr(current.hand ? 'lower' : 'hand'));
		control('blur', current.blur, 'blur', busy || current.hasBackground);
		control('board', current.board, 'board');
		control('captions', current.captions, current.captions ? 'stopCaptions' : 'captions');
		get('captions').hidden = !current.captionSupported || current.listenOnly;
		get('camera').hidden = get('share').hidden = get('share-options').hidden = audioOnly;
		get('quality').value = current.qualityMode || 'auto';
		get('mute-request').hidden = !current.muteRequested;
		setText(get('transcript'), current.captionText || '');
		updateClock();
		renderLayout();
	}

	function render(state) {
		const changed = current?.roomId !== state.roomId;
		const transition = changed || current?.phase !== state.phase;
		current = state;
		const idle = state.phase === 'idle';
		const mt = state.meeting;
		const pending = state.isOwner ? mt?.waiting.length || 0 : 0;
		const live = active();
		const count = mt?.participants.length || 0;
		if (transition) {
			preview.reset();
			closeDialogs();
			clearInterval(timer);
			notify();
			clearInputs(changed);
			if (changed || idle) devices.reset();
			previousPresenter = previousPin = null;
			layout = layoutBeforeShare = 'auto';
			priorQuality = 'auto';
			get('policy').open = false;
			setQuiet(false);
			setupKey = null;
			if (live) {
				timer = setInterval(() => {
					updateClock();
					// With zero inbound RTP the quality monitor has no samples to render.
					current?.renderHealth?.(panel);
				}, 1000);
			} else {
				if (document.fullscreenElement && container.contains(document.fullscreenElement))
					document.exitFullscreen().catch(() => {});
				gallery.render(state, 'grid');
				get('share-audio').checked = false;
				get('preset').value = 'text';
				setText(get('transcript'), '');
			}
			expand(live || (idle && Boolean(state.error)));
		}
		if (!state.connected && idle && !body.hidden) expand(false);
		panel.hidden = !state.roomId || (!!mt?.policy.chatOnly && !state.isOwner);
		panel.dataset.phase = state.phase;
		panel.dataset.voice = String(!!state.voiceOnly);
		toggle.disabled = !state.connected || state.phase === 'joining';
		get('setup').hidden = !idle;
		if (!idle) get('join-footer').hidden = get('watch-only').hidden = true;
		get('stage').hidden =
			get('heading').hidden =
			get('controls').hidden =
			get('layout').hidden =
				!live;
		get('active-settings').hidden = !live;
		get('bottom').hidden = idle;
		get('full').hidden = !live || !container.requestFullscreen;
		get('people').hidden = !live && !pending && !mt?.meetingId && !mt?.locked;
		get('requests').hidden = !pending;
		setText(get('requests'), String(pending));
		setText(get('count'), String(count));
		label(get('people'), tr('people') + ' ' + count + (pending ? ' ' + pending + ' ' + tr('pendingRequests') : ''));
		get('reconnect').hidden = !state.reconnecting;
		if (idle && !pending && !mt?.meetingId && side === 'people') setSide('');
		setText(get('room'), state.roomName || '');
		setText(
			get('summary'),
			tr(summaryKey(state))
				.replace('{count}', live ? state.participants.length : count)
				.replace('{limit}', state.limit)
		);
		labelToggle();
		setText(get('error'), state.error || '');
		const leaveLabel = tr(live ? 'leave' : 'cancel');
		label(get('leave'), leaveLabel);
		setText(get('leave').querySelector('span'), leaveLabel);
		devices.render(state);
		if (live && state.video && !hadCamera) devices.enumerate();
		hadCamera = live && state.video;
		if (idle) {
			renderSetup();
			if (reloaded && state.connected && mt?.meetingId && performance.now() < 60000) {
				reloaded = false;
				get('start-muted').checked = true;
				get('video').checked = false;
				expand(true);
				notify(
					getCurrentLanguage() === 'zh'
						? '已重新进入房间，请确认后恢复通话。'
						: 'Room reconnected. Confirm to rejoin the call.'
				);
			}
			if (
				state.connected &&
				state.invitation &&
				state.invitation.kind !== 'chat' &&
				!preflight.has(state.invitation)
			) {
				preflight.add(state.invitation);
				expand(true);
			}
		}
		if (live) {
			renderActive();
			syncPreview();
		} else get('mute-request').hidden = get('share-bar').hidden = true;
		members.render(state, side);
		tools.render(state);
		updatePrivacy(state);
		state.renderHealth?.(panel);
		if (state.securityNotice && state.securityNotice !== lastNotice) {
			lastNotice = state.securityNotice;
			if (Date.now() - lastNotice.at < 3500) notify(lastNotice.message);
		}
	}

	function localizePanel() {
		localize(panel);
		labelResizer();
		label(get('layout'), tr('chooseLayout'));
		setText(get('hand').querySelector('span'), tr('hand'));
		label(panel, tr('room'));
		label(chatClose, tr('close'));
		label(get('controls'), tr('controls'));
		labelToggle();
		get('lang').value = getCurrentLanguage() === 'zh' ? 'zh-CN' : 'en-US';
		if (current) {
			render(current);
			members.render(current, side, true);
		}
	}
	window.addEventListener('languageChange', localizePanel);
	localizePanel();
	return { render };
}
