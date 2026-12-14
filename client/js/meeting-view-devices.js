import { button, tr, setText } from './meeting-view-ui.js';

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
		videoRequest = null;
		stop(preview.srcObject);
		preview.srcObject = null;
		preview.hidden = true;
	}
	async function previewCamera() {
		stopPreview();
		if (!get('video').checked || state?.phase !== 'idle' || state.voiceOnly) return;
		const ticket = {};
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
			preview.srcObject = stream;
			preview.hidden = false;
			stream.getVideoTracks()[0].onended = () => {
				if (ticket !== videoRequest) return;
				get('video').checked = false;
				stopPreview();
			};
			enumerate();
		} catch {
			if (ticket !== videoRequest) return;
			get('video').checked = false;
			stopPreview();
			if (get('devices-dialog').open) setText(message, tr('deviceError'));
			else notify(tr('deviceError'));
		}
	}

	function stopTest() {
		if (test) {
			stop(test.stream);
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
		const probe = {};
		test = probe;
		setText(message, '');
		setText(get('test-mic').querySelector('span'), tr('stopTest'));
		try {
			const ctx = audioContext();
			probe.context = ctx;
			ctx.resume().catch(() => {});
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: mic.value ? { deviceId: { exact: mic.value } } : true,
				video: false,
			});
			if (test !== probe) return stop(stream);
			probe.stream = stream;
			const node = ctx.createAnalyser();
			node.fftSize = 512;
			ctx.createMediaStreamSource(stream).connect(node);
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
	return { render, enumerate, reset, clear, stopChecks };
}
