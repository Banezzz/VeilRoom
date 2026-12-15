import { getCurrentLanguage } from './util.i18n.js';

const text = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const Context = () => globalThis.AudioContext || globalThis.webkitAudioContext;
const effectsBase = typeof __VEILROOM_EFFECTS__ === 'string' ? __VEILROOM_EFFECTS__ : '/effects/';

export const canDenoise = () =>
	Boolean(
		globalThis.isSecureContext &&
		Context() &&
		globalThis.AudioWorkletNode &&
		globalThis.Worker &&
		globalThis.WebAssembly
	);

// Analyze a small rolling window locally. A reminder needs sustained activity,
// not just a single transient peak. Never send these measurements to peers.
export function microphoneHealth(notice) {
	let silence = 0;
	let activity = 0;
	let reminded = false;
	let cooldown = 0;
	return (rms, muted, detect, at) => {
		const quiet = !muted && rms < 0.0002;
		if (quiet && !silence) silence = at;
		if (!quiet) {
			silence = 0;
			reminded = false;
		}
		if (!reminded && silence && at - silence >= 12000) {
			notice(
				text(
					'未检测到麦克风输入，请检查设备和系统静音。',
					'No microphone input detected. Check the device and system mute.'
				)
			);
			reminded = true;
		}
		activity = muted && detect && rms > 0.018 ? activity + 1 : 0;
		if (activity >= 3 && at >= cooldown) {
			notice(
				text(
					'你已静音。检测到本地声音，如需发言请取消静音。',
					'You are muted. Sound detected locally. Unmute to speak.'
				)
			);
			cooldown = at + 10000;
			activity = 0;
		}
	};
}

async function loadNoiseModel(signal) {
	const response = await fetch(effectsBase + 'rnnoise.wasm', {
		mode: 'same-origin',
		credentials: 'omit',
		redirect: 'error',
		signal,
	});
	if (!response.ok) throw new Error('noise');
	return response.arrayBuffer();
}

// The processor never sees the opted-in muted-speech detector's private branch.
// Muting gates BOTH the processor input and the transmitted track.
export async function createLocalAudio(
	raw,
	{ signal, muted, noise, mutedDetection, onNotice, onFailure, preflightContext }
) {
	let context, monitor, timer, processor, engine, input, detector, destination;
	let outgoing = raw;
	let closed = false;
	let sending = raw;
	let rejectStartup;
	let ready = false;
	const events = new AbortController();
	const local = microphoneHealth(onNotice);
	function close() {
		if (closed) return;
		closed = true;
		rejectStartup?.(new Error('cancelled'));
		signal.removeEventListener('abort', close);
		events.abort();
		clearInterval(timer);
		processor?.port.postMessage('close');
		processor?.port.close();
		engine?.terminate();
		input?.disconnect();
		detector?.disconnect();
		monitor?.disconnect();
		processor?.disconnect();
		for (const track of new Set([raw, sending, outgoing])) track.stop();
		context?.close().catch(() => {});
	}
	function failure() {
		if (closed) return;
		close();
		if (ready) onFailure();
	}
	function setMuted(value) {
		if (closed) return;
		muted = Boolean(value);
		if (muted) {
			outgoing.enabled = false;
			sending.enabled = false;
			raw.enabled = !!mutedDetection;
			processor?.port.postMessage('reset');
		} else {
			processor?.port.postMessage('reset');
			raw.enabled = sending.enabled = outgoing.enabled = true;
		}
	}
	signal.addEventListener('abort', close, { once: true });
	try {
		if (signal.aborted) throw new Error('cancelled');
		if (mutedDetection && !Context()) throw new Error('Audio monitoring unavailable');
		if (mutedDetection) sending = raw.clone();
		outgoing = sending;
		setMuted(muted);
		const Audio = Context();
		if (noise && !canDenoise()) throw new Error('noise');
		if (Audio) {
			context = preflightContext ?? (noise ? new Audio({ sampleRate: 48000 }) : new Audio());
			monitor = context.createAnalyser();
			monitor.fftSize = 2048;
			const data = new Float32Array(monitor.fftSize);
			detector = context.createMediaStreamSource(new MediaStream([raw]));
			detector.connect(monitor);
			const resumed = context.resume().catch(() => {});
			if (noise) {
				if (context.sampleRate !== 48000) throw new Error('noise');
				const startup = async () => {
					const [model] = await Promise.all([
						loadNoiseModel(events.signal),
						context.audioWorklet.addModule(effectsBase + 'noise-processor.js', { credentials: 'omit' }),
						resumed,
					]);
					if (closed || context.state !== 'running') throw new Error('noise');
					// Keep WASM in the dedicated worker. Passing a compiled module
					// through the page or worklet is blocked in Firefox and WebKit.
					engine = new Worker(effectsBase + 'noise-engine.js', { type: 'module' });
					processor = new AudioWorkletNode(context, 'nc-rnnoise', {
						channelCount: 1,
						channelCountMode: 'explicit',
						outputChannelCount: [1],
					});
					await new Promise((resolve, reject) => {
						const fail = () => {
							reject(new Error('noise'));
							failure();
						};
						engine.onerror = engine.onmessageerror = processor.onprocessorerror = fail;
						processor.port.onmessage = ({ data }) => {
							if (data === 'ready') resolve();
							else fail();
						};
						const { port1, port2 } = new MessageChannel();
						processor.port.postMessage('init', [port1]);
						engine.postMessage(model, [model, port2]);
					});
				};
				let timeout;
				try {
					await Promise.race([
						startup(),
						new Promise((_, reject) => {
							rejectStartup = reject;
							timeout = setTimeout(() => reject(new Error('noise')), 16000);
						}),
					]);
				} finally {
					clearTimeout(timeout);
					rejectStartup = null;
				}
				if (closed) throw new Error('cancelled');
				destination = context.createMediaStreamDestination();
				outgoing = destination.stream.getAudioTracks()[0];
				outgoing.enabled = !muted;
				input = context.createMediaStreamSource(new MediaStream([sending]));
				input.connect(processor).connect(destination);
			}
			timer = setInterval(() => {
				if (context.state !== 'running' || (muted && !mutedDetection)) return;
				monitor.getFloatTimeDomainData(data);
				let power = 0;
				for (const v of data) power += v * v;
				local(Math.sqrt(power / data.length), muted, mutedDetection, performance.now());
			}, 180);
		}
		raw.addEventListener?.('ended', failure, { signal: events.signal });
		raw.addEventListener?.(
			'mute',
			() => {
				if (!closed && !muted)
					onNotice(
						text('麦克风输入中断，请检查设备。', 'Microphone input interrupted. Check your device.')
					);
			},
			{ signal: events.signal }
		);
		if (closed || raw.readyState === 'ended') throw new Error('cancelled');
		ready = true;
		return {
			track: outgoing,
			close,
			setMuted,
			noise: !!noise,
			get mutedDetection() {
				return !!mutedDetection;
			},
			disableDetection() {
				mutedDetection = false;
				if (muted) raw.enabled = false;
			},
		};
	} catch (e) {
		close();
		throw e;
	}
}
