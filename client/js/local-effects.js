const effectsBase = typeof __VEILROOM_EFFECTS__ === 'string' ? __VEILROOM_EFFECTS__ : '/effects/';

// Even with CPU inference, MediaPipe needs a WebGL context for its graph.
// Probe once per page, release immediately and never query renderer details.
let segmentation;
function canSegment() {
	if (segmentation !== undefined) return segmentation;
	try {
		const canvas = new OffscreenCanvas(1, 1);
		const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
		segmentation = !!gl;
		gl?.getExtension('WEBGL_lose_context')?.loseContext();
	} catch {
		segmentation = false;
	}
	return segmentation;
}

export const canBlur = () =>
	Boolean(
		globalThis.Worker &&
		globalThis.createImageBitmap &&
		globalThis.OffscreenCanvas &&
		globalThis.HTMLCanvasElement?.prototype.captureStream &&
		canSegment()
	);

export function validBackground(file) {
	return (
		file instanceof File &&
		['image/jpeg', 'image/png', 'image/webp'].includes(file.type) &&
		file.size > 0 &&
		file.size <= 6 * 1024 * 1024
	);
}

// A raw input may be shared with the preview or a new effect pipeline.
// Its owner is responsible for stopping it, including after an error.
export function blurredCamera(track, signal, onFailure, options = { blur: true }) {
	return new Promise((resolve, reject) => {
		const video = document.createElement('video');
		video.autoplay = true;
		video.playsInline = true;
		video.muted = true;
		const canvas = document.createElement('canvas');
		const ctx = canvas.getContext('2d');
		const worker = new Worker(effectsBase + 'blur-engine.js', { type: 'module' });
		let output, timer, watchdog, started;
		let processing = 30;
		let closed = false;
		const deadline = setTimeout(fail, 30000);
		function close() {
			if (closed) return;
			closed = true;
			clearTimeout(deadline);
			clearTimeout(timer);
			clearTimeout(watchdog);
			signal.removeEventListener('abort', abort);
			worker.terminate();
			video.pause();
			video.srcObject = null;
			output?.stop();
			canvas.width = 0;
		}
		function abort() {
			close();
			reject(new Error('cancelled'));
		}
		function fail() {
			if (closed) return;
			close();
			if (output) onFailure();
			else reject(new Error('camera-effect'));
		}
		async function step() {
			if (closed) return;
			try {
				if (track.readyState === 'ended') return fail();
				if (video.readyState < 2) {
					timer = setTimeout(step, 60);
					return;
				}
				started = performance.now();
				watchdog = setTimeout(fail, 8000);
				// Downsample large inputs before transferring them. Processing is
				// single-flight, so a slower CPU can never build up a frame backlog.
				const max = processing > 110 ? 480 : 960;
				const scale = Math.min(1, max / Math.max(video.videoWidth, video.videoHeight));
				const frame = await createImageBitmap(video, {
					resizeWidth: Math.max(2, Math.round((video.videoWidth * scale) / 2) * 2),
					resizeHeight: Math.max(2, Math.round((video.videoHeight * scale) / 2) * 2),
				});
				if (closed) frame.close();
				else worker.postMessage(frame, [frame]);
			} catch {
				fail();
			}
		}
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) return abort();
		worker.onerror = worker.onmessageerror = fail;
		worker.onmessage = ({ data }) => {
			if (closed) return;
			if (data === 'error') return fail();
			if (data === 'loaded') return configure().catch(fail);
			if (data === 'ready') return step();
			clearTimeout(watchdog);
			try {
				if (canvas.width !== data.width || canvas.height !== data.height) {
					canvas.width = data.width;
					canvas.height = data.height;
				}
				ctx.drawImage(data, 0, 0);
				data.close();
				if (!output) {
					output = canvas.captureStream(15).getVideoTracks()[0];
					if (!output) throw new Error('Camera output unavailable');
					output.onended = fail;
					clearTimeout(deadline);
					resolve({
						track: output,
						close,
						setLevel(value) {
							if (!closed) worker.postMessage({ type: 'level', value });
						},
					});
				}
				processing = processing * 0.8 + (performance.now() - started) * 0.2;
				const interval = processing > 90 ? 170 : processing > 50 ? 105 : 67;
				timer = setTimeout(step, Math.max(20, interval - processing));
			} catch {
				fail();
			}
		};
		async function configure() {
			let background = null;
			if (options.background) {
				if (!validBackground(options.background)) throw new Error('Unsupported image');
				background = await createImageBitmap(options.background, { resizeWidth: 1280 });
				if (background.height > 4096) {
					background.close();
					throw new Error('Unsupported aspect ratio');
				}
			}
			if (closed) {
				background?.close();
				return;
			}
			worker.postMessage(
				{
					type: 'configure',
					blur: !!options.blur,
					blurLevel: options.blurLevel,
					autoFrame: !!options.autoFrame,
					background,
				},
				background ? [background] : []
			);
			video.srcObject = new MediaStream([track]);
			await video.play();
		}
	});
}

function recognizer() {
	const C = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
	return C && 'processLocally' in C.prototype && typeof C.available === 'function' ? C : null;
}
export const canCaption = () => !!recognizer();

// Never call recognition on a browser that might use the network for transcription.
export async function startCaptions(track, lang, signal, send, ended) {
	const C = recognizer();
	const options = { langs: [lang], processLocally: true };
	if (!C || !track?.enabled || track.readyState !== 'live') throw new Error('captions');
	let status = await C.available(options);
	if (signal.aborted || track.readyState !== 'live' || !track.enabled) return;
	if (status === 'downloadable' && typeof C.install === 'function') {
		const en = document.documentElement.lang?.startsWith('en');
		if (
			window.confirm(
				en
					? 'Install the browser’s offline speech pack for this language?'
					: '安装浏览器的本地语音包以识别此语言？'
			)
		) {
			if (await C.install(options)) status = await C.available(options);
		}
	}
	if (status !== 'available') throw new Error('pack');
	if (signal.aborted || track.readyState !== 'live' || !track.enabled) return;
	const speech = new C();
	speech.processLocally = true;
	if (speech.processLocally !== true) throw new Error('captions');
	speech.lang = lang;
	speech.continuous = true;
	speech.interimResults = false;
	let stopped = false;
	function close() {
		if (stopped) return;
		stopped = true;
		signal.removeEventListener('abort', close);
		speech.onend = speech.onerror = speech.onresult = null;
		speech.abort();
	}
	speech.onresult = (e) => {
		if (signal.aborted || !track.enabled || track.readyState !== 'live') return;
		for (let i = e.resultIndex; i < e.results.length; i++) {
			const result = e.results.item(i);
			if (result.isFinal) send(result.item(0).transcript.trim().slice(0, 320));
		}
	};
	speech.onerror = speech.onend = () => {
		close();
		ended();
	};
	signal.addEventListener('abort', close, { once: true });
	try {
		speech.start(track);
	} catch (e) {
		close();
		throw e;
	}
	return close;
}
