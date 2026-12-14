export const canBlur = () =>
	Boolean(
		globalThis.Worker &&
		globalThis.createImageBitmap &&
		globalThis.OffscreenCanvas &&
		globalThis.HTMLCanvasElement?.prototype.captureStream
	);

export function blurredCamera(track, signal, onFailure) {
	return new Promise((resolve, reject) => {
		const video = document.createElement('video');
		video.autoplay = true;
		video.playsInline = true;
		video.muted = true;
		const canvas = document.createElement('canvas');
		const ctx = canvas.getContext('2d');
		const worker = new Worker('/effects/blur-engine.js', { type: 'module' });
		let output, timer;
		let closed = false;
		const deadline = setTimeout(fail, 30000);
		function close() {
			if (closed) return;
			closed = true;
			clearTimeout(deadline);
			clearTimeout(timer);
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
			else reject(new Error('blur'));
		}
		async function step() {
			if (closed) return;
			try {
				if (video.readyState < 2) {
					timer = setTimeout(step, 60);
					return;
				}
				const frame = await createImageBitmap(video);
				if (closed) frame.close();
				else worker.postMessage(frame, [frame]);
			} catch {
				fail();
			}
		}
		signal.addEventListener('abort', abort, { once: true });
		if (signal.aborted) return abort();
		worker.onerror = fail;
		worker.onmessage = ({ data }) => {
			if (closed) return;
			if (data === 'error') return fail();
			if (data === 'ready') return step();
			if (canvas.width !== data.width || canvas.height !== data.height) {
				canvas.width = data.width;
				canvas.height = data.height;
			}
			ctx.drawImage(data, 0, 0);
			data.close();
			if (!output) {
				output = canvas.captureStream(15).getVideoTracks()[0];
				clearTimeout(deadline);
				resolve({ track: output, close });
			}
			timer = setTimeout(step, 55);
		};
		video.srcObject = new MediaStream([track]);
		video.play().catch(fail);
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
