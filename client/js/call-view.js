import '../css/calls.css';
import { t } from './util.i18n.js';
import { callProfile } from './call-media.js';

const icons = {
	wave: 'M3 10v4m4-8v12m5-15v18m5-15v12m4-8v4',
	mic: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v3',
	camera:
		'M5 5h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM16 10l5-3v10l-5-3',
	share:
		'M6 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2M12 21V9m-4 4 4-4 4 4',
	focus: 'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M9 11a3 3 0 1 1 6 0 3 3 0 0 1-6 0M7 18q5-5 10 0',
	leave: 'M2 13c2-7 18-7 20 0v3l-5 1-1-4a15 15 0 0 0-8 0l-1 4-5-1z',
	expand: 'M7 10l5 5 5-5',
	fullscreen: 'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
};

function icon(path) {
	return `<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor"
		stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
		<path d="${path}"/></svg>`;
}

function label(button, text) {
	button.title = text;
	button.setAttribute('aria-label', text);
}

function setText(element, value) {
	if (element.textContent !== value) element.textContent = value;
}

function createTile() {
	const tile = document.createElement('div');
	tile.className = 'call-tile';
	tile.innerHTML = `
		<audio autoplay></audio>
		<video playsinline autoplay muted disablepictureinpicture></video>
		<button type="button" class="call-fullscreen">${icon(icons.fullscreen)}</button>
		<span class="call-initial" aria-hidden="true"></span>
		<div class="call-caption"><bdi class="call-name"></bdi><span class="call-state"></span></div>`;
	const video = tile.querySelector('video');
	const audio = tile.querySelector('audio');
	const fullscreen = tile.querySelector('.call-fullscreen');
	video.disableRemotePlayback = audio.disableRemotePlayback = true;
	fullscreen.onclick = () => video.requestFullscreen?.().catch(() => {});
	return {
		tile,
		video,
		audio,
		fullscreen,
		name: tile.querySelector('.call-name'),
		initial: tile.querySelector('.call-initial'),
		status: tile.querySelector('.call-state'),
	};
}

// Keep the audio element alive when camera tracks change or the grid is collapsed.
function createGallery(grid, resume) {
	const tiles = new Map();
	const blocked = new Set();
	function updatePlayback(el, denied) {
		if (denied) blocked.add(el);
		else blocked.delete(el);
		resume.hidden = blocked.size === 0;
	}

	async function play(el) {
		const source = el.srcObject;
		try {
			await el.play();
			if (source === el.srcObject) updatePlayback(el, false);
		} catch (error) {
			if (source === el.srcObject && error.name === 'NotAllowedError') updatePlayback(el, true);
		}
	}
	resume.onclick = () => blocked.forEach(play);

	function attach(el, track) {
		if (el.srcObject?.getTracks()[0] === track) return;
		updatePlayback(el, false);
		el.srcObject = track ? new MediaStream([track]) : null;
		if (track) play(el);
	}

	return function renderGallery(participants) {
		for (const [id, entry] of tiles) {
			if (participants.some((p) => p.id === id)) continue;
			attach(entry.video);
			attach(entry.audio);
			entry.tile.remove();
			tiles.delete(id);
		}
		for (const p of participants) {
			if (!tiles.has(p.id)) {
				const entry = createTile();
				tiles.set(p.id, entry);
				grid.append(entry.tile);
			}
			const { tile, video, audio, name, initial, status, fullscreen } = tiles.get(p.id);
			const picture = p.video ? p.stream?.getVideoTracks()[0] : undefined;
			attach(audio, p.local ? undefined : p.stream?.getAudioTracks()[0]);
			attach(video, picture);
			video.hidden = !picture;
			fullscreen.hidden = !picture || !video.requestFullscreen;
			label(fullscreen, t('call.fullscreen'));
			tile.dataset.local = String(p.local);
			tile.dataset.connected = String(p.connected);
			tile.classList.toggle('is-video', Boolean(picture));
			tile.classList.toggle('is-screen', Boolean(p.screen && picture));
			tile.classList.toggle('is-speaking', p.speaking && !p.muted);
			setText(name, p.local ? t('call.me') : p.name);
			setText(initial, Array.from(name.textContent)[0] || '?');
			const info = [];
			if (p.failed) info.push(t('call.routeFailed'));
			else if (!p.connected && !p.local) info.push(t('status.connecting'));
			else if (p.muted) info.push(t('call.muted'));
			else if (p.speaking) info.push(t('call.speaking'));
			if (p.screen && picture) info.push(t('call.screen'));
			setText(status, info.join(' · '));
		}
	};
}

export function createCallView(actions) {
	const panel = document.createElement('section');
	panel.id = 'call-panel';
	panel.hidden = true;
	// Only static markup and local icons. No peer-supplied data enters HTML.
	panel.innerHTML = `
		<div class="call-bar">
			<button type="button" id="call-toggle" aria-controls="call-body" aria-expanded="false">
				${icon(icons.wave)}<span id="call-summary" role="status"></span>${icon(icons.expand)}
			</button>
			<div id="call-controls">
				<button type="button" id="call-mute">${icon(icons.mic)}</button>
				<button type="button" id="call-camera">${icon(icons.camera)}</button>
				<button type="button" id="call-share">${icon(icons.share)}</button>
				<button type="button" id="call-focus">${icon(icons.focus)}</button>
			</div>
			<button type="button" id="call-leave">${icon(icons.leave)}<span></span></button>
		</div>
		<div id="call-error" role="alert"></div>
		<button type="button" id="call-play" hidden></button>
		<div id="call-body" hidden>
			<div id="call-setup">
				<div class="call-options">
					<label class="call-field">
						<span data-i18n="call.kind"></span>
						<select id="call-kind">
							<option value="standard"></option>
							<option value="voice"></option>
						</select>
					</label>
					<label class="call-field">
						<span data-i18n="call.mode"></span>
						<select id="call-mode">
							<option value="relay" data-i18n="call.relay"></option>
							<option value="sfu" data-i18n="call.sfu"></option>
							<option value="direct" data-i18n="call.direct"></option>
						</select>
					</label>
				</div>
				<div id="call-info"></div>
				<label class="call-check" id="call-warning">
					<input type="checkbox" id="call-consent" autocomplete="off">
					<span data-i18n="call.consent"></span>
				</label>
				<label class="call-field" id="call-code">
					<span data-i18n="call.access"></span>
					<input type="password" id="call-access" autocomplete="off" spellcheck="false"
						aria-describedby="call-hint">
					<small id="call-hint" data-i18n="call.hint"></small>
				</label>
				<div class="call-start">
					<label class="call-check">
						<input type="checkbox" id="call-video" autocomplete="off">
						<span data-i18n="call.video"></span>
					</label>
					<button type="button" id="call-join"></button>
				</div>
			</div>
			<div id="call-grid"></div>
		</div>`;
	document.getElementById('main-header').after(panel);
	const get = (id) => panel.querySelector('#call-' + id);
	const toggle = get('toggle');
	const body = get('body');
	const mode = get('mode');
	const kind = get('kind');
	const consent = get('consent');
	const code = get('access');
	const camera = get('video');
	const join = get('join');
	const leave = get('leave');
	const gallery = createGallery(get('grid'), get('play'));
	let current;
	let setupKey;

	function clearInputs() {
		consent.checked = false;
		code.value = '';
		camera.checked = false;
	}

	function expand(open) {
		toggle.setAttribute('aria-expanded', String(open));
		body.hidden = !open;
		if (!open) clearInputs();
	}

	function updateForm() {
		const direct = mode.value === 'direct';
		const voiceOnly = kind.value === 'voice';
		const supported = voiceOnly ? current.voiceSupported : current.supported;
		const available = supported && (direct || Boolean(current.available[mode.value]));
		const full = Boolean(current.mode && current.inviteCount >= current.limit);
		for (const option of kind.options) {
			const audio = option.value === 'voice';
			const profile = callProfile(audio ? 'voice-' + mode.value : mode.value);
			setText(option, t(audio ? 'call.voice' : 'call.standard').replace('{limit}', profile.limit));
		}
		camera.closest('label').hidden = voiceOnly;
		get('warning').hidden = !direct || !available;
		get('code').hidden = direct || !available;

		setText(
			get('info'),
			!supported
				? t('call.unsupported')
				: available
					? t('call.encryption') + ' ' + t('call.' + mode.value + 'Info')
					: t('call.unavailable')
		);
		setText(join, full ? t('call.full') : current.mode ? t('call.join') : t('call.start'));
		join.disabled =
			full ||
			!available ||
			!current.connected ||
			current.busy ||
			(direct ? !consent.checked : !code.value.trim());
	}

	mode.onchange = kind.onchange = () => {
		clearInputs();
		updateForm();
	};
	consent.onchange = code.oninput = updateForm;
	join.onclick = () => {
		const direct = mode.value === 'direct';
		const options = {
			mode: mode.value,
			voiceOnly: kind.value === 'voice',
			accessCode: direct ? '' : code.value,
			directConsent: direct && consent.checked,
			video: camera.checked,
		};
		clearInputs();
		updateForm();
		actions.join(options);
	};
	toggle.onclick = () => {
		expand(body.hidden);
		if (current.phase === 'idle') updateForm();
	};
	panel.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && !body.hidden) {
			expand(false);
			toggle.focus();
		}
	});
	window.addEventListener('pagehide', clearInputs);
	get('mute').onclick = () => actions.mute();
	get('camera').onclick = () => actions.camera();
	get('share').onclick = () => actions.share();
	get('focus').onclick = () => actions.focus();
	leave.onclick = () => actions.leave();

	function control(id, pressed, key, disabled) {
		const button = get(id);
		button.setAttribute('aria-pressed', String(pressed));
		button.disabled = disabled;
		label(button, t('call.' + key));
	}

	function render(state) {
		const active = state.phase === 'active';
		const idle = state.phase === 'idle';
		if (!current || current.roomId !== state.roomId || !state.connected) expand(active);
		else if (current.phase !== state.phase) expand(active || (idle && Boolean(state.error)));
		current = state;
		panel.hidden = !state.roomId;
		panel.dataset.phase = state.phase;
		panel.dataset.voice = String(state.voiceOnly);
		toggle.disabled = !state.connected || state.phase === 'joining';
		get('setup').hidden = !idle;
		get('grid').hidden = !active;
		get('controls').hidden = !active;
		leave.hidden = idle;
		const summary = active
			? state.participants.length < 2
				? 'waiting'
				: 'active'
			: !idle
				? 'joining'
				: state.mode
					? 'invited'
					: 'room';
		setText(
			get('summary'),
			t('call.' + (state.voiceOnly && active ? 'voiceActive' : summary))
				.replace('{count}', active ? state.participants.length : state.inviteCount)
				.replace('{limit}', state.limit)
		);
		setText(get('error'), state.error || '');
		const leaveLabel = t(active ? 'call.leave' : 'call.cancel');
		label(leave, leaveLabel);
		setText(leave.querySelector('span'), leaveLabel);

		if (idle) {
			const { relay, sfu } = state.available;
			const key = JSON.stringify([state.roomId, state.mode, state.voiceOnly, relay, sfu]);
			if (setupKey !== key) {
				setupKey = key;
				clearInputs();
				kind.disabled = mode.disabled = Boolean(state.mode);
				kind.value =
					state.voiceOnly || (!state.mode && !state.supported && state.voiceSupported)
						? 'voice'
						: 'standard';
				for (const option of mode.options) {
					option.hidden =
						option.value !== 'direct' &&
						!state.available[option.value] &&
						option.value !== state.mode;
				}
				mode.value = state.mode || (relay ? 'relay' : sfu ? 'sfu' : 'direct');
			}
			updateForm();
		} else setupKey = null;
		if (active) {
			control('mute', state.muted, state.muted ? 'unmute' : 'mute', false);
			control(
				'camera',
				state.video && !state.screen,
				state.video && !state.screen ? 'cameraOff' : 'camera',
				state.busy || state.screen
			);
			control('share', state.screen, state.screen ? 'shareOff' : 'share', state.busy);
			control('focus', state.focus, state.focus ? 'focusOff' : 'focus', state.busy);
			get('camera').hidden = state.voiceOnly;
			get('focus').hidden = state.voiceOnly || state.mode !== 'sfu';
			get('share').hidden = state.voiceOnly || !navigator.mediaDevices?.getDisplayMedia;
		}
		gallery(active ? state.participants : []);
	}

	function localize() {
		panel.setAttribute('aria-label', t('call.room'));
		setText(get('play'), t('call.play'));
		for (const element of panel.querySelectorAll('[data-i18n]')) {
			setText(element, t(element.dataset.i18n));
		}
		if (current) render(current);
	}
	window.addEventListener('languageChange', localize);
	localize();
	return { render };
}
