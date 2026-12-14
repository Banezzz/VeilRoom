import { button, tr, setText } from './meeting-view-ui.js';

import { getCurrentLanguage } from './util.i18n.js';
import { blurredCamera, validBackground } from './local-effects.js';
import { canDenoise, createLocalAudio } from './local-audio.js';

const tt = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const labels = new Map([
	['noise', ['本地 AI 降噪', 'On-device AI noise reduction']],
	[
		'muted-detection',
		[
			'静音时仍允许麦克风在本机检测讲话并提醒（不发送声音）',
			'Keep the microphone active locally for muted-speech reminders. No muted audio is sent.',
		],
	],
	['blur-level', ['背景虚化强度', 'Blur strength']],
	['light', ['轻度', 'Light']],
	['strong', ['强虚化', 'Strong']],
	['autoframe', ['自动取景', 'Auto framing']],
	['background', ['本地虚拟背景', 'Local background image']],
	['choose', ['选择图片', 'Choose image']],
	['clear', ['移除图片', 'Remove image']],
	[
		'privacy',
		[
			'仅限 JPG、PNG 或 WebP，最大 6 MB。原图留在本机，合成后的视频会发给参会者。',
			'JPG, PNG or WebP, up to 6 MB. The file stays local. The composite video is sent to participants.',
		],
	],
	['loaded', ['已选本地图片', 'Local image selected']],
	[
		'clean',
		['移除虚拟背景并恢复真实背景？', 'Remove your virtual background and show the original scene?'],
	],
]);
function displayLabel(key) {
	const [zh, en] = labels.get(key);
	return tt(zh, en);
}
const effects = `
	<div id="call-audio-effects">
		<label class="call-check"><input id="call-noise" type="checkbox" autocomplete="off"><span data-effect="noise"></span></label>
		<label class="call-check"><input id="call-muted-detection" type="checkbox" autocomplete="off"><span data-effect="muted-detection"></span></label>
	</div>
	<div id="call-video-effects" class="call-options">
		<label class="call-field"><span data-effect="blur-level"></span>
			<select id="call-blur-level">
				<option value="light" data-effect="light"></option>
				<option value="strong" selected data-effect="strong"></option>
			</select>
		</label>
		<label class="call-check"><input id="call-autoframe" type="checkbox" autocomplete="off"><span data-effect="autoframe"></span></label>
	</div>
	<div id="call-image-effects">
		<div class="call-actions">
			<input id="call-background" type="file" accept="image/jpeg,image/png,image/webp" hidden>
			<button id="call-bg-choose" type="button" data-effect="choose"></button>
			<button id="call-bg-clear" type="button" data-effect="clear" hidden></button>
			<span data-effect="loaded" id="call-bg-selected" hidden></span>
		</div>
		<small data-effect="privacy"></small>
	</div>`;

const deviceField = (id, title) =>
	`<label class="call-field"><span data-call-label="${title}"></span><select id="call-${id}"></select></label>`;

export const deviceSettings = `
	<p id="call-local-test" data-call-label="previewTip"></p>
	<div class="call-options">
		${deviceField('mic-id', 'microphone')}
		${deviceField('camera-id', 'cameraDevice')}
		${deviceField('speaker-id', 'output')}
	</div>
	<div class="call-actions">
		${button('test-mic', 'mic', 'testMic', true)}
		<meter id="call-volume" min="0" max="1" value="0" aria-label="Microphone" hidden></meter>
		${button('test-speaker', 'speaker', 'testSpeaker', true)}
		${button('switch-camera', 'camera', 'facing', true)}
		${button('test-net', 'wifi', 'network', true)}
	</div>
	${effects}
	<div id="call-device-message" role="status"></div>`;

export const previewWindow = `<div id="call-preview">
	<video id="call-preview-video" autoplay playsinline muted hidden></video>
	<span data-call-label="previewOff"></span>
</div>`;

// Camera previews, microphone checks and speaker tests never join a PeerConnection.
// Dispose of late grants too: browser permission dialogs cannot be aborted.
export function createDevices(get, actions, setOutput, notify) {
	const mic = get('mic-id');
	const camera = get('camera-id');
	const speaker = get('speaker-id');
	const preview = get('preview-video');
	const volume = get('volume');
	const message = get('device-message');
	const inputs = new Map([
		['audioinput', { select: mic, name: 'microphone' }],
		['videoinput', { select: camera, name: 'cameraDevice' }],
		['audiooutput', { select: speaker, name: 'output' }],
	]);
	const sinkSupported = typeof HTMLMediaElement.prototype.setSinkId === 'function';
	const tones = new Set();
	let state;
	let test;
	let videoRequest;
	let network;
	let enumeration = 0;
	const noise = get('noise');
	const detect = get('muted-detection');
	const level = get('blur-level');
	const preblur = get('preblur');
	const frame = get('autoframe');
	const file = get('background');
	let background = null,
		previousNotice,
		language;
	function translateEffects() {
		if (language === getCurrentLanguage()) return;
		language = getCurrentLanguage();
		for (const node of get('devices-dialog').querySelectorAll('[data-effect]'))
			setText(node, displayLabel(node.dataset.effect));
	}
	function hint(value) {
		if (get('devices-dialog').open) setText(message, value);
		else notify(value);
	}
	function audioOptions() {
		return { noise: noise.checked, mutedDetection: detect.checked };
	}
	function videoOptions() {
		return { autoFrame: frame.checked, background, blurLevel: level.value };
	}
	function paintSettings() {
		preblur.disabled = Boolean(background);
		get('bg-clear').hidden = get('bg-selected').hidden = !background;
	}
	function changeVideo() {
		paintSettings();
		if (state?.phase === 'active') actions.videoSettings(videoOptions());
		else if (get('video').checked) previewCamera();
	}
	function changeAudio() {
		stopTest();
		if (state?.phase === 'active') actions.audioSettings(audioOptions());
	}
	noise.onchange = detect.onchange = changeAudio;
	level.onchange = frame.onchange = preblur.onchange = changeVideo;
	get('bg-choose').onclick = () => file.click();
	file.onchange = () => {
		const selected = file.files?.[0];
		file.value = '';
		if (!selected) return;
		if (!validBackground(selected))
			return hint(
				tt(
					'请选择不超过 6 MB 的 JPG、PNG 或 WebP 图片。',
					'Choose a JPG, PNG or WebP file up to 6 MB.'
				)
			);
		background = selected;
		changeVideo();
	};
	get('bg-clear').onclick = () => {
		if (state?.video && !state.blur && !window.confirm(displayLabel('clean'))) return;
		background = null;
		changeVideo();
	};
	function settingsUI(next, active, listener, voiceOnly) {
		translateEffects();
		get('audio-effects').hidden = listener;
		noise.closest('label').hidden = !canDenoise();
		detect.closest('label').hidden = !(window.AudioContext || window.webkitAudioContext);
		get('video-effects').hidden = get('image-effects').hidden = voiceOnly || !next?.blurSupported;
		if (active) {
			if (!next.busy) {
				noise.checked = !!next.noise;
				detect.checked = !!next.mutedDetection;
				frame.checked = !!next.autoFrame;
				level.value = next.blurLevel || 'strong';
				background = next.background || null;
			}
			if (next.deviceNotice && next.deviceNotice !== previousNotice) {
				hint(next.deviceNotice.message);
				previousNotice = next.deviceNotice;
			}
		}
		for (const el of [file, frame, level, noise, detect, get('bg-clear'), get('bg-choose')])
			el.disabled = !!next?.busy || !!next?.reconnecting;
		paintSettings();
	}

	function show(id, visible) {
		const el = get(id);
		(el.closest('label') || el).hidden = !visible;
	}
	function options(devices) {
		for (const [kind, { select, name }] of inputs) {
			const selected = select.value;
			const list = devices.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== 'default');
			select.replaceChildren(new Option(tr('system'), ''));
			for (const [i, d] of list.entries())
				select.add(new Option(d.label || tr(name) + ' ' + (i + 1), d.deviceId));
			if (list.some((d) => selected === d.deviceId)) select.value = selected;
		}
		render(state);
	}
	function enumerate() {
		const ticket = ++enumeration;
		navigator.mediaDevices
			?.enumerateDevices?.()
			.then((list) => {
				if (ticket === enumeration) options(list);
			})
			.catch(() => {
				if (ticket === enumeration) setText(message, tr('deviceError'));
			});
	}
	options([]);
	navigator.mediaDevices?.addEventListener?.('devicechange', () => {
		if (state?.phase === 'active' || !get('body').hidden) enumerate();
	});

	const stop = (stream) => stream?.getTracks().forEach((track) => track.stop());
	function stopPreview() {
		const pending = videoRequest;
		videoRequest = null;
		pending?.abort.abort();
		stop(pending?.stream);
		preview.srcObject = null;
		preview.hidden = true;
	}
	function previewFailure(ticket, error) {
		if (ticket !== videoRequest) return;
		get('video').checked = false;
		stopPreview();
		hint(error);
	}
	async function previewCamera() {
		stopPreview();
		if (!get('video').checked || state?.phase !== 'idle' || state.voiceOnly) return;
		const ticket = { abort: new AbortController() };
		videoRequest = ticket;
		setText(message, '');
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				video: {
					width: { ideal: 640 },
					height: { ideal: 360 },
					deviceId: camera.value ? { exact: camera.value } : undefined,
				},
				audio: false,
			});
			if (ticket !== videoRequest) return stop(stream);
			ticket.stream = stream;
			const raw = stream.getVideoTracks()[0];
			raw.onended = () => previewFailure(ticket, tr('deviceError'));
			const options = { ...videoOptions(), blur: preblur.checked };
			if (options.background || options.blur || options.autoFrame) {
				const fail = () =>
					previewFailure(
						ticket,
						tt('效果加载失败，摄像头预览已关闭。', 'Effect unavailable. Camera preview stopped.')
					);
				const effect = await blurredCamera(raw, ticket.abort.signal, fail, options).catch(fail);
				if (!effect || videoRequest !== ticket) return;
				preview.srcObject = new MediaStream([effect.track]);
			} else preview.srcObject = stream;
			preview.hidden = false;
			enumerate();
		} catch {
			previewFailure(ticket, tr('deviceError'));
		}
	}

	function stopTest() {
		if (test) {
			test.abort.abort();
			if (!test.device) stop(test.stream);
			test.context?.close().catch(() => {});
			clearInterval(test.timer);
			clearTimeout(test.end);
			test = null;
		}
		volume.hidden = true;
		volume.value = 0;
		setText(get('test-mic').querySelector('span'), tr('testMic'));
	}
	const audioContext = () => new (window.AudioContext || window.webkitAudioContext)();
	async function testMic() {
		if (test) return stopTest();
		if (get('listen').checked || state?.phase !== 'idle') return;
		const probe = { abort: new AbortController() };
		test = probe;
		setText(message, '');
		setText(get('test-mic').querySelector('span'), tr('stopTest'));
		try {
			const ctx = audioContext();
			probe.context = ctx;
			ctx.resume().catch(() => {});
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					noiseSuppression: !noise.checked,
					...(mic.value ? { deviceId: { exact: mic.value } } : {}),
				},
				video: false,
			});
			if (test !== probe) return stop(stream);
			probe.stream = stream;
			const fail = () => {
				if (test !== probe) return;
				stopTest();
				hint(tr('deviceError'));
			};
			probe.device = await createLocalAudio(stream.getAudioTracks()[0], {
				signal: probe.abort.signal,
				muted: false,
				noise: noise.checked,
				mutedDetection: false,
				onNotice: hint,
				onFailure: fail,
			});
			if (test !== probe) return;
			const node = ctx.createAnalyser();
			node.fftSize = 512;
			ctx.createMediaStreamSource(new MediaStream([probe.device.track])).connect(node);
			const data = new Float32Array(node.fftSize);
			volume.hidden = false;
			probe.timer = setInterval(() => {
				node.getFloatTimeDomainData(data);
				const power = data.reduce((sum, v) => sum + v * v, 0);
				volume.value = Math.min(1, Math.sqrt(power / data.length) * 7);
			}, 80);
			probe.end = setTimeout(stopTest, 15000);
			stream.getAudioTracks()[0].onended = () => {
				if (test === probe) stopTest();
			};
			enumerate();
		} catch {
			if (test !== probe) return;
			stopTest();
			setText(message, tr('deviceError'));
		}
	}

	async function testSpeaker() {
		setText(message, '');
		let finish;
		try {
			const ctx = audioContext();
			const tone = ctx.createOscillator();
			const gain = ctx.createGain();
			const audio = new Audio();
			const output = ctx.createMediaStreamDestination();
			finish = () => {
				if (!tones.delete(finish)) return;
				audio.pause();
				audio.srcObject = null;
				stop(output.stream);
				ctx.close().catch(() => {});
			};
			tones.add(finish);
			tone.connect(gain).connect(output);
			audio.srcObject = output.stream;
			if (speaker.value && sinkSupported) await audio.setSinkId(speaker.value);
			if (!tones.has(finish)) return;
			const start = ctx.currentTime;
			gain.gain.setValueAtTime(0, start);
			gain.gain.linearRampToValueAtTime(0.12, start + 0.06);
			gain.gain.linearRampToValueAtTime(0, start + 0.6);
			tone.frequency.value = 440;
			tone.frequency.setValueAtTime(660, start + 0.25);
			tone.start();
			tone.stop(start + 0.7);
			tone.onended = finish;
			setTimeout(finish, 2000);
			await audio.play();
		} catch {
			if (!finish || tones.has(finish)) setText(message, tr('speakerError'));
			finish?.();
		}
	}

	async function checkLatency() {
		network?.abort();
		const check = new AbortController();
		network = check;
		const started = performance.now();
		const timeout = setTimeout(() => check.abort(), 5000);
		try {
			const result = await fetch('/api/health', {
				signal: check.signal,
				cache: 'no-store',
				credentials: 'omit',
				redirect: 'error',
				mode: 'same-origin',
				referrerPolicy: 'no-referrer',
			});
			if (!result.ok) throw new Error('Unavailable');
			if (network === check)
				setText(message, tr('latency') + ' · ' + Math.round(performance.now() - started) + ' ms');
		} catch {
			if (network === check) setText(message, tr('networkError'));
		} finally {
			clearTimeout(timeout);
		}
	}
	function stopChecks() {
		network?.abort();
		network = null;
		stopTest();
		for (const finish of tones) finish();
	}
	function clear() {
		stopChecks();
		stopPreview();
		background = null;
		file.value = '';
		noise.checked = detect.checked = frame.checked = false;
		level.value = 'strong';
		paintSettings();
		previousNotice = null;
		setText(message, '');
	}
	function reset() {
		clear();
		enumeration++;
		options([]);
		setOutput('');
	}
	function render(next) {
		state = next;
		const active = next?.phase === 'active';
		const voiceOnly = next?.voiceOnly;
		const listener = active ? next.listenOnly : get('listen').checked;
		settingsUI(next, active, listener, voiceOnly);
		show('local-test', !active);
		show('test-mic', !active && !listener);
		show('mic-id', !listener);
		show('camera-id', !voiceOnly);
		show('speaker-id', sinkSupported);
		show('switch-camera', !voiceOnly && camera.options.length >= 3);
		show('preview', !voiceOnly);
		if (listener && test) stopTest();
		if (voiceOnly && videoRequest) stopPreview();
	}
	mic.onchange = () => {
		stopTest();
		if (state?.phase === 'active') actions.device('audio', mic.value);
	};
	camera.onchange = () => {
		if (state?.phase === 'active') actions.device('video', camera.value);
		else previewCamera();
	};
	speaker.onchange = async () => {
		if (!(await setOutput(speaker.value))) {
			speaker.value = '';
			setText(message, tr('speakerError'));
		}
	};
	get('test-net').onclick = checkLatency;
	get('video').onchange = previewCamera;
	get('test-mic').onclick = testMic;
	get('test-speaker').onclick = testSpeaker;
	get('switch-camera').onclick = () => {
		camera.selectedIndex = (camera.selectedIndex % (camera.options.length - 1)) + 1;
		camera.onchange();
	};
	return { render, enumerate, reset, clear, stopChecks, audioOptions, videoOptions };
}
