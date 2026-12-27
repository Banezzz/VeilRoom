import { liveSummary } from './call-insights.js';
import { button, label, tr, setText } from './meeting-view-ui.js';

import { getCurrentLanguage } from './util.i18n.js';
import { confirmDialog } from './util.dialog.js';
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
		<div class="call-blur-controls">
			<label class="call-field"><span data-effect="blur-level"></span>
				<select id="call-blur-level">
					<option value="light" data-effect="light"></option>
					<option value="strong" selected data-effect="strong"></option>
				</select>
			</label>
			${button('blur', null, 'blur', true)}
		</div>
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
	<output class="call-mic-result" id="call-mic-result" role="status"></output>
	${effects}
	<div id="call-device-message" role="status"></div>`;

export const previewWindow = `<div id="call-preview">
	<video id="call-preview-video" autoplay playsinline muted hidden></video>
	<span class="call-device-icon">${button('enable-preview', 'camera', 'previewCamera', true)}</span>
	<small data-call-label="localOnly"></small>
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
	const quickVolume = get('quick-volume');
	const quickResult = get('test-result');
	const video = get('video');
	const muted = get('start-muted');
	function showResult(value) {
		setText(message, value);
		setText(quickResult, value);
	}
	function paintInputs() {
		const quiet = get('listen').checked || muted.checked;
		if (state?.phase === 'idle' && !video.checked) get('switch-camera').hidden = true;
		muted.closest('label').classList.toggle('is-off', quiet);
		video.closest('label').classList.toggle('is-off', !video.checked);
		setText(muted.parentElement.querySelector('span'), tr(quiet ? 'micOff' : 'micJoin'));
		setText(video.parentElement.querySelector('span'), tr(video.checked ? 'camOn' : 'camOff'));
		muted.setAttribute('aria-label', tr('mutedStart'));
		video.setAttribute('aria-label', tr('cameraDevice'));
		quickVolume.setAttribute('aria-label', tr('microphone'));
	}
	muted.onchange = paintInputs;
	get('enable-preview').onclick = () => video.click();
	const inputs = new Map([
		['audioinput', { select: mic, name: 'microphone' }],
		['videoinput', { select: camera, name: 'cameraDevice' }],
		['audiooutput', { select: speaker, name: 'output' }],
	]);
	const sinkSupported = typeof HTMLMediaElement.prototype.setSinkId === 'function';
	const tones = new Set();
	let state;
	let test, micResult;
	let videoRequest;
	let cameraFacing = '';
	// iOS may expose one device even though both lens directions are available.
	const canFace =
		(navigator.maxTouchPoints > 0 || window.matchMedia('(pointer: coarse)').matches) &&
		!!navigator.mediaDevices?.getSupportedConstraints?.().facingMode;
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
		if (get('devices-dialog').open) showResult(value);
		else notify(value);
	}
	function audioOptions() {
		return { noise: noise.checked, mutedDetection: detect.checked };
	}
	function videoOptions() {
		return {
			autoFrame: frame.checked,
			background,
			blurLevel: level.value,
			cameraFacing: videoRequest?.facing ?? cameraFacing,
		};
	}
	function paintSettings() {
		preblur.disabled = Boolean(background);
		level.disabled = Boolean(background || state?.busy || state?.reconnecting);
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
	get('bg-clear').onclick = async () => {
		if (state?.video && !state.blur) {
			const confirmed = await confirmDialog({
				title: displayLabel('clear'),
				message: displayLabel('clean'),
			});
			if (!confirmed) return;
		}
		background = null;
		changeVideo();
	};
	function settingsUI(next, active, listener, voiceOnly) {
		translateEffects();
		get('audio-effects').hidden = listener;
		get('blur').hidden = !active || voiceOnly || !next?.blurSupported;
		noise.closest('label').hidden = !canDenoise();
		detect.closest('label').hidden = !(window.AudioContext || window.webkitAudioContext);
		get('video-effects').hidden = get('image-effects').hidden = voiceOnly || !next?.blurSupported;
		if (active) {
			if (!next.busy) {
				// A rejected replacement keeps its original track. The picker must
				// show that committed selection, not the failed request.
				for (const [input, id] of [
					[mic, next.micId],
					[camera, next.cameraId],
				]) {
					if (input.value !== id)
						input.value = Array.from(input.options).some((o) => o.value === id) ? id : '';
				}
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
		for (const el of [
			mic,
			camera,
			file,
			frame,
			noise,
			detect,
			get('bg-clear'),
			get('bg-choose'),
		])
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
			else if (kind === 'audiooutput' && selected && state?.phase === 'active') {
				setOutput('').then((ok) =>
					showResult(
						ok
							? tt('原输出已断开，已切换到系统设备。', 'Output disconnected. Using system audio.')
							: tr('speakerError')
					)
				);
			}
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
				if (ticket === enumeration) showResult(tr('deviceError'));
			});
	}
	options([]);
	let hotplug;
	navigator.mediaDevices?.addEventListener?.('devicechange', () => {
		clearTimeout(hotplug);
		hotplug = setTimeout(async () => {
			if (state?.phase !== 'active' && get('body').hidden) return;
			const room = state?.roomId;
			try {
				const list = await navigator.mediaDevices.enumerateDevices();
				if (room !== state?.roomId) return;
				options(list);
				if (state?.phase === 'active') await actions.hotplug(list);
			} catch {
				showResult(tr('deviceError'));
			}
		}, 550);
	});

	const stop = (stream) => stream?.getTracks().forEach((track) => track.stop());
	function stopPreview() {
		const pending = videoRequest;
		videoRequest = null;
		pending?.abort.abort();
		stop(pending?.stream);
		preview.srcObject = null;
		preview.hidden = true;
		get('enable-preview').hidden = false;
		paintInputs();
	}
	function previewFailure(ticket, error) {
		if (ticket !== videoRequest) return;
		get('video').checked = false;
		stopPreview();
		hint(error);
	}
	async function previewCamera(facing = cameraFacing) {
		stopPreview();
		if (!get('video').checked || state?.phase !== 'idle' || state.voiceOnly) return;
		// Keep a requested lens provisional until it provides a usable preview.
		// A failed flip must not lock the retry button to an unavailable camera.
		const ticket = { abort: new AbortController(), facing };
		videoRequest = ticket;
		showResult('');
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				video: {
					width: { ideal: 640 },
					height: { ideal: 360 },
					deviceId: !facing && camera.value ? { exact: camera.value } : undefined,
					facingMode: facing ? { exact: facing } : undefined,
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
			cameraFacing = facing;
			if (facing) camera.value = '';
			preview.hidden = false;
			get('enable-preview').hidden = true;
			enumerate();
		} catch {
			previewFailure(ticket, tr('deviceError'));
		}
	}

	function micStatus(key) {
		if (micResult === key) return;
		micResult = key;
		for (const node of [get('quick-mic-result'), get('mic-result')]) {
			if (key) node.dataset.callLabel = key;
			else delete node.dataset.callLabel;
			setText(node, key ? tr(key) : '');
		}
	}
	function micButton(action) {
		for (const [id, initial] of [
			['quick-mic', 'quickMic'],
			['test-mic', 'testMic'],
		]) {
			const key = action || initial;
			const button = get(id);
			const span = button.querySelector('span');
			button.dataset.tip = span.dataset.callLabel = key;
			label(button, tr(key));
			setText(span, tr(key));
		}
	}
	// Keep native meter semantics but paint the bar ourselves. This also avoids
	// platform-specific meter repaint delays in mobile Safari.
	const levels = [quickVolume, volume].map((meter) => {
		const rail = document.createElement('span');
		rail.className = 'mic-rail';
		rail.hidden = true;
		meter.before(rail);
		rail.append(meter);
		return { rail, meter };
	});
	function paintLevel(value, hidden = false) {
		for (const { rail, meter } of levels) {
			meter.hidden = rail.hidden = hidden;
			meter.value = value;
			rail.style.setProperty('--mic-level', String(value));
		}
	}
	function stopTest(result) {
		const probe = test;
		test = null;
		if (probe) {
			clearInterval(probe.timer);
			clearTimeout(probe.end);
			probe.abort.abort();
			probe.source?.disconnect();
			stop(probe.stream);
			if (probe.context?.state !== 'closed') probe.context?.close().catch(() => {});
		}
		paintLevel(0, true);
		micStatus(result);
		micButton(
			result === 'micFilterError'
				? 'micRetryUnfiltered'
				: result && result !== 'micHeard'
					? 'retryMic'
					: ''
		);
	}
	const audioContext = (options) => new (window.AudioContext || window.webkitAudioContext)(options);
	async function testMic() {
		if (test) return stopTest(test.result?.(true) || '');
		if (get('listen').checked || state?.phase !== 'idle') return;
		// Only this explicitly labelled retry may opt out of a failed filter.
		if (micResult === 'micFilterError') noise.checked = false;
		const probe = { abort: new AbortController() };
		test = probe;
		micButton('stopTest');
		micStatus('micStarting');
		const fail = () => {
			if (test === probe) stopTest('micInterrupted');
		};
		try {
			// Unlock in the click, then check again after the iOS permission sheet closes.
			const filtered = noise.checked;
			const ctx = audioContext(filtered ? { sampleRate: 48000 } : undefined);
			probe.context = ctx;
			ctx.resume().catch(() => {});
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					noiseSuppression: !filtered,
					...(mic.value ? { deviceId: { exact: mic.value } } : {}),
				},
				video: false,
			});
			if (test !== probe) return stop(stream);
			probe.stream = stream;
			const raw = stream.getAudioTracks()[0];
			if (!raw || raw.readyState !== 'live') return fail();
			const signal = probe.abort.signal;
			raw.addEventListener('ended', fail, { signal });
			micStatus('micPreparing');
			let blockedAt, started, node, samples, lastState, lastSound;
			let lastClock = ctx.currentTime,
				advancedAt = performance.now();
			let restarting = false,
				attempted = false;
			const recent = (now) => lastSound !== undefined && now - lastSound < 2500;
			probe.result = (manual) => {
				const now = performance.now();
				if (blockedAt !== undefined || (node && now - advancedAt > 900)) return 'micInterrupted';
				if (recent(now)) return 'micHeard';
				if (lastSound !== undefined) return 'micFaded';
				return manual ? '' : 'micSilent';
			};
			// WebKit can report running while its audio clock has stopped. Try one
			// bounded restart of this local graph, never a second capture request.
			const restartClock = async () => {
				restarting = attempted = true;
				try {
					await ctx.suspend();
					if (test === probe) await ctx.resume();
				} catch {
					fail();
				} finally {
					restarting = false;
				}
			};
			const measure = () => {
				if (test !== probe) return;
				const now = performance.now();
				if (ctx.state === 'closed' || raw.readyState !== 'live') return fail();
				const paused = ctx.state !== 'running';
				if (paused && !restarting && lastState !== ctx.state) ctx.resume().catch(() => {});
				lastState = ctx.state;
				const clock = ctx.currentTime;
				if (clock > lastClock) {
					advancedAt = now;
					lastClock = clock;
				}
				const stalled = now - advancedAt > 900;
				if (paused || raw.muted || stalled || restarting) {
					lastSound = undefined;
					paintLevel(0, !node);
					if (blockedAt === undefined) {
						blockedAt = now;
						micStatus('micRecovering');
					}
					if (now - blockedAt >= 2500) return fail();
					if (stalled && !paused && !raw.muted && !attempted) void restartClock();
					return;
				}
				if (blockedAt !== undefined) {
					blockedAt = undefined;
					started = now;
				}
				if (!node) return;
				node.getFloatTimeDomainData(samples);
				let power = 0;
				for (const sample of samples) power += sample * sample;
				const rms = Math.sqrt(power / samples.length);
				paintLevel(Math.max(0, Math.min(1, 1 + Math.log10(Math.max(rms, 1e-4)) / 4)));
				if (rms >= 0.0002) lastSound = now;
				const quietFor = now - (lastSound ?? started);
				if (quietFor >= 8000) return stopTest(probe.result(false));
				if (recent(now)) micStatus('micHeard');
				else if (lastSound !== undefined) micStatus('micFading');
				else micStatus(quietFor >= 3000 ? 'micQuiet' : 'micListen');
			};
			probe.timer = setInterval(measure, 80);
			measure();
			if (test !== probe) return;
			let source = stream;
			if (filtered) {
				let device;
				try {
					device = await createLocalAudio(raw, {
						signal,
						muted: false,
						noise: true,
						mutedDetection: false,
						preflightContext: ctx,
						onNotice: hint,
						onFailure: fail,
					});
				} catch {
					if (test === probe) stopTest('micFilterError');
					return;
				}
				if (test !== probe) return;
				source = new MediaStream([device.track]);
			}
			node = ctx.createAnalyser();
			node.fftSize = 2048;
			probe.source = ctx.createMediaStreamSource(source);
			probe.source.connect(node);
			samples = new Float32Array(node.fftSize);
			paintLevel(0);
			started = performance.now();
			measure();
			if (test !== probe) return;
			probe.end = setTimeout(() => {
				if (test === probe) stopTest(probe.result(false));
			}, 15000);
			enumerate();
		} catch (error) {
			if (test !== probe) return;
			stopTest(error?.name === 'NotAllowedError' ? 'micDenied' : 'micUnavailable');
		}
	}

	async function testSpeaker() {
		showResult('');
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
			if (!finish || tones.has(finish)) showResult(tr('speakerError'));
			finish?.();
		}
	}

	async function checkLatency() {
		network?.abort();
		const check = new AbortController();
		network = check;
		showResult(tr('checking'));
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
				showResult(tr('latency') + ' · ' + Math.round(performance.now() - started) + ' ms');
		} catch {
			if (network === check) showResult(tr('networkError'));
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
		cameraFacing = '';
		stopChecks();
		stopPreview();
		background = null;
		file.value = '';
		noise.checked = detect.checked = frame.checked = false;
		level.value = 'strong';
		paintSettings();
		previousNotice = null;
		showResult('');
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
		setText(get('live-summary'), active ? liveSummary(next, getCurrentLanguage() === 'zh') : '');
		const voiceOnly = next?.voiceOnly;
		const listener = active ? next.listenOnly : get('listen').checked;
		settingsUI(next, active, listener, voiceOnly);
		if (!active) paintInputs();
		get('quick-mic').hidden = listener;
		const canSwitch = !voiceOnly && (canFace || camera.options.length >= 3);
		get('flip').hidden = !active || !next.video || !canSwitch;
		get('flip').disabled = get('switch-camera').disabled = !!next?.busy || !!next?.reconnecting;
		show('local-test', !active);
		show('test-mic', !active && !listener);
		show('mic-id', !listener);
		show('camera-id', !voiceOnly);
		show('speaker-id', sinkSupported);
		show('switch-camera', canSwitch && (active ? next.video : video.checked));
		show('preview', !voiceOnly);
		if (listener && (test || micResult)) stopTest();
		if (voiceOnly && videoRequest) stopPreview();
	}
	mic.onchange = () => {
		stopTest();
		if (state?.phase === 'active') actions.device('audio', mic.value);
	};
	camera.onchange = () => {
		cameraFacing = '';
		if (state?.phase === 'active') actions.device('video', camera.value);
		else previewCamera();
	};
	speaker.onchange = async () => {
		if (!(await setOutput(speaker.value))) {
			speaker.value = '';
			showResult(tr('speakerError'));
		}
	};
	get('test-net').onclick = get('quick-net').onclick = checkLatency;
	get('video').onchange = () => previewCamera();
	get('test-mic').onclick = get('quick-mic').onclick = testMic;
	get('test-speaker').onclick = get('quick-speaker').onclick = testSpeaker;
	get('switch-camera').onclick = get('flip').onclick = () => {
		if (state?.voiceOnly) return;
		if (canFace) {
			const active = state?.phase === 'active';
			const facing = active
				? state.cameraFacing
				: videoRequest?.stream?.getVideoTracks()[0]?.getSettings?.().facingMode ||
					videoRequest?.facing ||
					cameraFacing;
			const target = facing === 'environment' ? 'user' : 'environment';
			if (active) {
				camera.value = '';
				actions.device('facing', target);
			} else if (video.checked) previewCamera(target);
			return;
		}
		if (camera.options.length < 3) return;
		const stream =
			state.phase === 'active'
				? state.participants.find((p) => p.local)?.stream
				: videoRequest?.stream;
		const id = stream?.getVideoTracks()[0]?.getSettings?.().deviceId || camera.value;
		const options = Array.from(camera.options).slice(1);
		const selected = options.findIndex((option) => option.value === id);
		// Prefer a rear camera on phones with multiple lenses. On unknown
		// hardware cycle the available devices instead of assuming their order.
		const rear = /back|rear|environment|后置|背面/i;
		const front = /front|user|前置|正面/i;
		const match = options.at(selected)?.label || '';
		const target = rear.test(match) ? front : front.test(match) ? rear : null;
		camera.value =
			(target && options.find((o) => o.value !== id && target.test(o.label)))?.value ||
			options.at(((selected < 0 ? 0 : selected) + 1) % options.length).value;
		camera.onchange();
	};
	return { render, enumerate, reset, clear, stopChecks, audioOptions, videoOptions, paintInputs };
}
