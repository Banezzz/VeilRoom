// Analyse locally; never send levels through the chat relay.
export function speakerMeter() {
	let context;
	const sources = new Map();
	try {
		const Context = window.AudioContext || window.webkitAudioContext;
		context = new Context();
		context.resume().catch(() => {});
	} catch {
		// Web Audio is optional for playback.
	}
	function forget(id) {
		const source = sources.get(id);
		source?.input.disconnect();
		source?.analyser.disconnect();
		sources.delete(id);
	}
	function sample(id, stream) {
		const track = stream?.getAudioTracks()[0];
		if (!context || !track || track.readyState !== 'live' || !track.enabled) return false;
		try {
			if (sources.get(id)?.track !== track) {
				forget(id);
				const input = context.createMediaStreamSource(new MediaStream([track]));
				const analyser = context.createAnalyser();
				analyser.fftSize = 512;
				input.connect(analyser);
				sources.set(id, { input, track, analyser, data: new Float32Array(analyser.fftSize) });
			}
			const { analyser, data } = sources.get(id);
			analyser.getFloatTimeDomainData(data);
			return data.some((value) => Math.abs(value) > 0.035);
		} catch {
			return false;
		}
	}
	return {
		sample,
		forget,
		close() {
			for (const id of sources.keys()) forget(id);
			context?.close().catch(() => {});
		},
	};
}
