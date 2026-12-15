// 10 ms mono frames at 48 kHz. Bound the queue and discard late frames:
// never play delayed pre-mute samples or substitute unfiltered input.
const length = 480;
const delay = 3;
class NoiseProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		if (sampleRate !== 48000) throw new Error('RNNoise requires 48 kHz');
		this.free = Array.from({ length: delay + 1 }, () => new Float32Array(length));
		this.pending = new Map();
		this.sequence = 0;
		this.reset();
		this.port.onmessage = ({ data, ports }) => {
			if (data === 'init') {
				this.worker = ports[0];
				this.worker.onmessageerror = () => this.port.postMessage('failed');
				this.worker.onmessage = ({ data }) => {
					if (typeof data === 'string') return this.port.postMessage(data);
					if (data.sequence <= this.sequence - delay) this.free.push(data.samples);
					else this.pending.set(data.sequence, data.samples);
				};
			} else if (data === 'reset') this.reset();
			else if (data === 'close') {
				this.closed = true;
				this.worker?.close();
				this.port.close();
			}
		};
	}
	reset() {
		this.sequence += delay;
		for (const samples of this.pending.values()) this.free.push(samples);
		this.pending.clear();
		this.worker?.postMessage('reset');
		this.index = 0;
		this.waiting = true;
		this.missing = 0;
		this.input = this.input || this.free.pop();
		if (this.output) this.free.push(this.output);
		this.output = null;
	}
	advance() {
		if (this.input) {
			const data = { sequence: this.sequence, samples: this.input };
			this.worker.postMessage(data, [this.input.buffer]);
		}
		if (this.output) this.free.push(this.output);
		const next = ++this.sequence - delay;
		this.output = this.pending.get(next);
		this.pending.delete(next);
		this.input = this.free.pop();
		this.index = 0;
		if (this.output) this.missing = 0;
		else if (++this.missing === 100) this.port.postMessage('failed');
	}
	process(inputs, outputs) {
		if (this.closed) return false;
		const source = inputs[0]?.[0];
		const dest = outputs[0]?.[0];
		if (!dest || !this.worker) return true;
		for (let i = 0; i < dest.length; i++) {
			// Graph startup and unmute can prepend arbitrary digital silence.
			// Start the model on a full frame, never a zero-padded onset.
			if (this.waiting) {
				if (!source?.[i]) {
					dest[i] = 0;
					continue;
				}
				this.waiting = false;
			}
			dest[i] = this.output?.[this.index] ?? 0;
			if (this.input) this.input[this.index] = source?.[i] ?? 0;
			if (++this.index === length) this.advance();
		}
		return true;
	}
}
registerProcessor('nc-rnnoise', NoiseProcessor);
