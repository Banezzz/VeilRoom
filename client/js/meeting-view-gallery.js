import { diagnosis } from './call-insights.js';
import { tileGestures } from './meeting-view-gestures.js';
import { createInk } from './meeting-tools-ink.js';
import { getCurrentLanguage } from './util.i18n.js';
import { bindBackdropClose } from './util.dialog.js';
import '../css/meeting-tools.css';
import { icon, label, setText, tr } from './meeting-view-ui.js';

function participantLabel(p) {
	if (!p.local) return p.name;
	return p.generatedName ? tr('me') + ' · ' + p.name : tr('me');
}

// Hiding a fullscreen element does not exit the browser's top layer.
// Keep the meeting itself fullscreen if the user expanded the whole stage.
function exitHiddenSource(target, video) {
	if (!target.hidden) return;
	if (document.fullscreenElement === target) document.exitFullscreen().catch(() => {});
	else if (video.webkitDisplayingFullscreen) {
		try {
			video.webkitExitFullscreen?.();
		} catch {
			// Native playback may have already ended during track teardown.
		}
	}
}

function showSource(target, video, visible) {
	if (target.hidden === !visible) return;
	target.hidden = !visible;
	exitHiddenSource(target, video);
}

function makeTile() {
	const tile = document.createElement('article');
	tile.className = 'call-tile';
	tile.innerHTML = `
		<audio autoplay></audio>
		<video playsinline autoplay muted disablepictureinpicture></video>
		<div class="call-tile-actions">
			<button type="button" class="call-drag" hidden>${icon('drag')}</button>
			<button type="button" class="call-fit-camera" hidden>${icon('fit')}</button>
			<button type="button" class="call-pin">${icon('pin')}</button>
			<button type="button" class="call-fullscreen">${icon('fullscreen')}</button>
		</div>
		<span class="call-initial" aria-hidden="true"></span>
		<span class="call-raised" hidden>✋</span>
		<span class="call-reaction" aria-live="polite"></span>
		<div class="call-caption">
			<button type="button" class="call-connection">${icon('wifi')}</button>
			<span class="call-levels" aria-hidden="true">${icon('wave')}</span>
			<span class="call-mic-off" role="img" hidden>${icon('mic')}</span>
			<bdi class="call-name"></bdi>
			<span class="call-state"></span>
		</div>`;
	const video = tile.querySelector('video');
	const audio = tile.querySelector('audio');
	const fullscreen = tile.querySelector('.call-fullscreen');
	const drag = tile.querySelector('.call-drag');
	const fit = tile.querySelector('.call-fit-camera');
	fit.onclick = () => {
		const fill = tile.classList.toggle('fill-camera');
		fit.setAttribute('aria-pressed', String(fill));
		label(fit, tr(fill ? 'contain' : 'fillCamera'));
	};
	video.ondblclick = (e) => {
		if (!fit.hidden && !e.sourceCapabilities?.firesTouchEvents) fit.click();
	};
	video.disableRemotePlayback = audio.disableRemotePlayback = true;
	video.onfullscreenchange = () => exitHiddenSource(video, video);
	fullscreen.onclick = () => {
		if (video.requestFullscreen) video.requestFullscreen().catch(() => {});
		else video.webkitEnterFullscreen?.();
	};
	return {
		tile,
		video,
		audio,
		fullscreen,
		fit,
		drag,
		pin: tile.querySelector('.call-pin'),
		name: tile.querySelector('.call-name'),
		initial: tile.querySelector('.call-initial'),
		status: tile.querySelector('.call-state'),
		hand: tile.querySelector('.call-raised'),
		micOff: tile.querySelector('.call-mic-off'),
		reaction: tile.querySelector('.call-reaction'),
		quality: tile.querySelector('.call-connection'),
	};
}

export const presentation = `
	<div id="call-presentation" class="call-presentation" hidden>
		<div id="call-sources" role="group" hidden></div>
		<div id="call-content">
			<video autoplay playsinline muted disablepictureinpicture></video>
			<audio autoplay></audio>
		</div>
		<div id="call-presentation-tools">
			<span id="call-presenter"></span>
			<button type="button" id="call-zoom-out" data-tip="zoomOut">−</button>
			<button type="button" id="call-fit" data-tip="fit">100%</button>
			<button type="button" id="call-zoom-in" data-tip="zoomIn">+</button>
			<button type="button" id="call-fullscreen" data-tip="fullscreen">${icon('fullscreen')}</button>
		</div>
	</div>`;

function qualityText(q) {
	if (!q) return '';
	const parts = [tr(q.quality)];
	const zh = getCurrentLanguage() === 'zh';
	parts.push(diagnosis(q, zh));
	if (q.layer === 'preview') parts.push(zh ? '低带宽画面' : 'Preview layer');
	if (q.width && q.height) parts.push((zh ? '摄像头 ' : 'Camera ') + q.width + ' × ' + q.height);
	if (q.fps) parts.push(Math.round(q.fps) + ' fps');
	if (q.screenWidth && q.screenHeight)
		parts.push((zh ? '共享 ' : 'Screen ') + q.screenWidth + ' × ' + q.screenHeight);
	if (q.screenFps) parts.push(Math.round(q.screenFps) + ' fps');
	for (const [name, value, unit] of [
		['latency', q.rtt, ' ms'],
		['jitter', q.jitter, ' ms'],
		['loss', q.loss, '%'],
		['bitrate', q.bitrate, ' kbps'],
	]) {
		if (Number.isFinite(value)) parts.push(tr(name) + ' ' + Number(value.toFixed(1)) + unit);
	}
	if (Number.isFinite(q.uplink))
		parts.push((zh ? '上传 ' : 'Upload ') + Math.round(q.uplink) + ' kbps');
	return parts.join(' · ');
}

// A single element per audio source keeps speech uninterrupted across layout changes.
export function createGallery(get, actions, onNetwork) {
	const grid = get('grid');
	const clearGestures = tileGestures(grid, (id, step) => {
		if (layout === 'present') return;
		const peers = activeState?.participants.filter((p) => !p.local) || [];
		if (peers.length < 2) return;
		const from = peers.findIndex((p) => p.id === id);
		actions.pin(peers.at((Math.max(0, from) + step + peers.length) % peers.length).id);
	});
	const resume = get('play');
	resume.hidden = true;
	const tiles = new Map();
	const network = document.createElement('dialog');
	network.id = 'call-peer-details';
	network.innerHTML =
		'<div class="call-dialog-title"><bdi></bdi><button type="button">×</button></div><p></p><label><span></span><input type="range" min="0" max="100" step="1"><output></output></label>';
	get('panel').append(network);
	const slider = network.querySelector('input');
	const outputValue = network.querySelector('output');
	const dismiss = network.querySelector('button');
	dismiss.onclick = () => network.close();
	bindBackdropClose(network);
	let inspected;
	function peerDetails(id, name, audio, details) {
		if (inspected !== id) return;
		const zh = getCurrentLanguage() === 'zh';
		setText(network.querySelector('bdi'), name);
		setText(network.querySelector('p'), details);
		const caption = zh ? '本机播放音量' : 'Local playback volume';
		network.setAttribute('aria-label', name + ' · ' + caption);
		setText(network.querySelector('span'), caption);
		label(dismiss, tr('close'));
		slider.value = Math.round(audio.volume * 100);
		setText(outputValue, slider.value + '%');
		slider.oninput = () => {
			audio.volume = Number(slider.value) / 100;
			if (Math.abs(audio.volume * 100 - Number(slider.value)) > 0.5) {
				slider.value = Math.round(audio.volume * 100);
				onNetwork(
					zh ? '当前设备请使用系统音量控制。' : 'Use the system volume controls on this device.'
				);
			}
			setText(outputValue, slider.value + '%');
		};
	}
	network.onclose = () => {
		inspected = null;
		slider.oninput = null;
		network.querySelector('bdi').textContent = network.querySelector('p').textContent = '';
		network.removeAttribute('aria-label');
	};
	const blocked = new Set();
	const share = get('presentation');
	const content = get('content');
	const sharedVideo = content.querySelector('video');
	const sharedAudio = content.querySelector('audio');
	sharedVideo.disableRemotePlayback = sharedAudio.disableRemotePlayback = true;
	share.onfullscreenchange = () => exitHiddenSource(share, sharedVideo);
	let output = '';
	let zoom = 1;
	let primary;
	let lastSwitch = 0;
	let presenter;
	let activeState;
	const sources = get('sources');
	const ink = createInk(get, sharedVideo);
	let drag;
	sharedVideo.addEventListener('dblclick', () => get('fullscreen').click());
	sharedVideo.onpointerdown = (e) => {
		if (zoom === 1 || e.button !== 0 || e.pointerType === 'touch') return;
		sharedVideo.setPointerCapture(e.pointerId);
		drag = { x: e.clientX + content.scrollLeft, y: e.clientY + content.scrollTop };
	};
	sharedVideo.onpointermove = (e) => {
		if (!drag || !sharedVideo.hasPointerCapture(e.pointerId)) return;
		content.scrollLeft = drag.x - e.clientX;
		content.scrollTop = drag.y - e.clientY;
	};
	sharedVideo.onlostpointercapture = () => {
		drag = null;
	};
	function renderSources(sharing) {
		sources.hidden = sharing.length < 2;
		sources.setAttribute(
			'aria-label',
			getCurrentLanguage() === 'zh' ? '选择共享画面' : 'Select presentation'
		);
		while (sources.childElementCount > sharing.length) sources.lastElementChild.remove();
		sharing.forEach((p, i) => {
			let button = sources.children.item(i);
			if (!button) {
				button = document.createElement('button');
				button.type = 'button';
				sources.append(button);
			}
			setText(button, i + 1 + ' · ' + participantLabel(p));
			button.setAttribute('aria-pressed', String(p.id === presenter));
			button.onclick = () => {
				if (presenter === p.id || !activeState) return;
				activeState.collab?.selectScreen(p.id);
				zoomTo(1);
				presenter = p.id;
				render(activeState, 'present');
			};
		});
	}
	let galleryCount;
	let layout;
	let observer;

	function zoomTo(factor) {
		zoom = Math.min(4, Math.max(1, factor));
		get('zoom-in').disabled = zoom === 4;
		get('zoom-out').disabled = zoom === 1;
		get('fit').textContent = Math.round(zoom * 100) + '%';
		sharedVideo.style.width = sharedVideo.style.height = zoom * 100 + '%';
		sharedVideo.style.cursor = zoom > 1 ? 'grab' : 'zoom-in';
		if (zoom === 1) content.scrollTop = content.scrollLeft = 0;
	}
	get('zoom-in').onclick = () => zoomTo(zoom + 0.5);
	get('zoom-out').onclick = () => zoomTo(zoom - 0.5);
	get('fit').onclick = () => zoomTo(1);
	get('fullscreen').hidden = !share.requestFullscreen && !sharedVideo.webkitEnterFullscreen;
	get('fullscreen').onclick = () => {
		if (document.fullscreenElement === share) return document.exitFullscreen().catch(() => {});
		if (share.requestFullscreen) return share.requestFullscreen().catch(() => {});
		sharedVideo.webkitEnterFullscreen?.();
	};
	function updatePlayback(el, denied) {
		if (denied) blocked.add(el);
		else blocked.delete(el);
		resume.hidden = blocked.size === 0;
	}
	async function play(el) {
		const source = el.srcObject;
		try {
			if (el.tagName === 'AUDIO' && el.setSinkId && el.sinkId !== output) {
				await el.setSinkId(output);
				if (source !== el.srcObject) return;
			}
			await el.play();
			if (source === el.srcObject) updatePlayback(el, false);
		} catch (error) {
			if (source === el.srcObject && error.name !== 'AbortError') updatePlayback(el, true);
		}
	}
	resume.onclick = () => blocked.forEach(play);
	function attach(el, track) {
		if (el.srcObject?.getTracks()[0] === track) return;
		updatePlayback(el, false);
		// A successful play() can still be interrupted later by the browser.
		// Ignore queued events from a previous source after switching or leaving.
		el.onpause = track
			? () => {
					if (el.paused && track.readyState === 'live') updatePlayback(el, true);
				}
			: null;
		el.onplaying = track ? () => !el.paused && updatePlayback(el, false) : null;
		el.srcObject = track ? new MediaStream([track]) : null;
		if (track) play(el);
	}
	async function setOutput(id) {
		if (!sharedAudio.setSinkId) return !id;
		const outputs = [sharedAudio, ...Array.from(tiles.values(), (entry) => entry.audio)];
		try {
			await Promise.all(outputs.map((el) => el.setSinkId(id)));
			output = id;
			blocked.forEach(play);
			return true;
		} catch {
			await Promise.allSettled(outputs.map((el) => el.setSinkId(output)));
			return false;
		}
	}

	function resize() {
		if (layout === 'speaker') grid.style.setProperty('--speaker-height', grid.clientHeight + 'px');
		if (layout !== 'grid' || !galleryCount) return;
		const width = grid.clientWidth;
		const height = grid.clientHeight;
		if (!width || !height) return;
		const voice = get('panel').dataset.voice === 'true';
		const ratio = voice ? 1.4 : 1.65;
		let best = -1;
		let columns = 1;
		for (let n = 1; n <= galleryCount; n++) {
			const rows = Math.ceil(galleryCount / n);
			const w = (width - (n - 1) * 10) / n;
			const h = (height - (rows - 1) * 10) / rows;
			const score = Math.min(w / ratio, h) * (1 - (n * rows - galleryCount) / galleryCount / 4);
			if (score > best && (n === 1 || w >= 105)) {
				best = score;
				columns = n;
			}
		}
		grid.style.setProperty('--columns', String(columns));
		grid.style.setProperty('--rows', String(Math.ceil(galleryCount / columns)));
	}
	if (window.ResizeObserver) {
		observer = new ResizeObserver(resize);
		observer.observe(grid);
	} else window.addEventListener('resize', resize);

	function render(state, requested) {
		const participants = state.phase === 'active' ? state.participants : [];
		activeState = state;
		if (!participants.length) clearGestures();
		const sharing = participants.filter((p) => p.screen);
		const next = sharing.find((p) => p.id === presenter) || sharing[0];
		const showScreen = next && requested === 'present';
		if (next?.id !== presenter) zoomTo(1);
		presenter = next?.id;
		showSource(share, sharedVideo, showScreen);
		renderSources(sharing);
		ink.render(state, showScreen ? next : null);
		attach(sharedVideo, showScreen ? next.screenStream?.getVideoTracks()[0] : undefined);
		attach(sharedAudio, next && !next.local ? next.screenStream?.getAudioTracks()[0] : undefined);
		setText(
			get('presenter'),
			next ? participantLabel(next) + ' · ' + tr(next.sharePaused ? 'paused' : 'screen') : ''
		);
		const mode =
			requested === 'duo' && participants.length === 2
				? 'duo'
				: showScreen
					? 'present'
					: requested === 'speaker' && participants.length > 1
						? 'speaker'
						: 'grid';
		const previous = layout;
		layout = mode;
		get('stage').dataset.layout = layout;
		const selected = participants.find((p) => p.id === state.pinned);
		const current = participants.find((p) => p.id === primary);
		const activeSpeaker = participants.find((p) => !p.local && p.speaking && !p.muted);
		const shown =
			(mode === 'duo' && participants.find((p) => !p.local)) ||
			selected ||
			(state.focus && participants.find((p) => !p.local && p.video)) ||
			(Date.now() - lastSwitch > 2500 && activeSpeaker) ||
			current ||
			participants.find((p) => !p.local && p.video) ||
			participants.find((p) => !p.local) ||
			participants[0];
		if (primary !== shown?.id) {
			primary = shown?.id;
			lastSwitch = Date.now();
		}
		for (const [id, entry] of tiles) {
			if (participants.some((p) => p.id === id)) continue;
			if (inspected === id) network.close();
			attach(entry.video);
			attach(entry.audio);
			entry.tile.remove();
			tiles.delete(id);
		}
		for (const p of participants) {
			if (!tiles.has(p.id)) {
				const entry = makeTile();
				tiles.set(p.id, entry);
				grid.append(entry.tile);
				entry.tile.style.setProperty(
					'--hue',
					String(Array.from(p.id).reduce((n, c) => (n * 31 + c.charCodeAt(0) * 137) % 360, 0))
				);
			}
			const {
				tile,
				video,
				audio,
				name,
				initial,
				status,
				fullscreen,
				fit,
				drag,
				pin,
				hand,
				micOff,
				reaction,
				quality,
			} = tiles.get(p.id);
			const picture = p.video ? p.stream?.getVideoTracks()[0] : undefined;
			attach(audio, p.local ? undefined : p.stream?.getAudioTracks()[0]);
			attach(video, picture);
			showSource(video, video, picture);
			fullscreen.hidden = !picture || !(video.requestFullscreen || video.webkitEnterFullscreen);
			label(fullscreen, tr('fullscreen'));
			pin.setAttribute('aria-pressed', String(p.id === state.pinned));
			label(pin, tr(p.id === state.pinned ? 'unpin' : 'pin'));
			const floating = mode === 'duo' && p.local;
			drag.hidden = !floating;
			label(drag, tr('drag'));
			fit.hidden = !picture || floating;
			label(fit, tr(tile.classList.contains('fill-camera') ? 'contain' : 'fillCamera'));
			if (floating) fullscreen.hidden = true;
			pin.hidden = participants.length === 1 || showScreen || floating;
			pin.onclick = () => actions.pin(p.id === state.pinned ? null : p.id);
			tile.dataset.local = String(p.local);
			tile.dataset.peer = p.id;
			tile.dataset.connected = String(p.connected);
			tile.classList.toggle('is-video', Boolean(picture));
			tile.classList.toggle('is-speaking', p.speaking && !p.muted);
			tile.classList.toggle('is-primary', layout === 'speaker' && p.id === primary);
			setText(name, participantLabel(p));
			setText(initial, Array.from(name.textContent)[0] || '?');
			micOff.hidden = !p.muted && !p.listenOnly;
			label(micOff, tr(p.listenOnly ? 'listener' : 'muted'));
			hand.hidden = !p.hand;
			setText(reaction, p.reaction || '');
			const info = [];
			if (p.id === state.meeting?.owner) info.push(tr('host'));
			if (p.failed) info.push(tr('routeFailed'));
			else if (!p.connected && !p.local) info.push(tr('connecting'));
			else if (p.listenOnly) info.push(tr('listener'));
			else if (p.muted) info.push(tr('muted'));
			else if (p.speaking) info.push(tr('speaking'));
			if (p.screen) info.push(tr(p.sharePaused ? 'paused' : 'screen'));
			setText(status, info.join(' · '));
			const details = qualityText(p.quality);
			quality.hidden = !details;
			if (details) {
				quality.dataset.quality = p.quality.quality;
				label(quality, details);
				peerDetails(p.id, name.textContent, audio, details);
				quality.onclick = () => {
					inspected = p.id;
					peerDetails(p.id, name.textContent, audio, details);
					network.showModal();
				};
			}
		}
		if (galleryCount !== participants.length || previous !== layout) {
			galleryCount = participants.length;
			resize();
		}
	}
	return { render, setOutput };
}
