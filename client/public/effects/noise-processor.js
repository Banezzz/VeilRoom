// RNNoise processes mono 16-bit PCM at 48 kHz, 480 samples per frame.
// One-frame pipeline; never assume a fixed AudioWorklet render quantum.
class NoiseProcessor extends AudioWorkletProcessor {
	constructor({ processorOptions: { module } }) {
		super();
		if (sampleRate !== 48000) throw new Error('RNNoise requires 48 kHz');
		const env = {
			emscripten_memcpy_big: (dest, src, len) => {
				new Uint8Array(this.api.memory.buffer).copyWithin(dest, src, src + len);
				return dest;
			},
			emscripten_resize_heap: () => 0,
			__assert_fail: () => {
				throw new Error('RNNoise assertion failed');
			},
		};
		this.api = new WebAssembly.Instance(module, { env }).exports;
		this.api.__wasm_call_ctors();
		const length = this.api.rnnoise_get_frame_size();
		if (length !== 480) throw new Error('RNNoise incompatible frame length');
		this.input = this.allocate(length);
		this.output = this.allocate(length);
		this.reset();
		this.port.onmessage = ({ data }) => {
			if (this.closed) return;
			if (data === 'close') {
				this.closed = true;
				this.api.rnnoise_destroy(this.state);
				for (const frame of [this.input, this.output]) {
					frame.fill(0);
					this.api.free(frame.byteOffset);
				}
				this.port.close();
			} else if (data === 'reset') this.reset();
		};
		this.port.postMessage('ready');
	}
	allocate(length) {
		const offset = this.api.malloc(length * 4);
		if (!offset) throw new Error('RNNoise buffer unavailable');
		return new Float32Array(this.api.memory.buffer, offset, length);
	}
	reset() {
		if (this.state) this.api.rnnoise_destroy(this.state);
		this.state = this.api.rnnoise_create(0);
		if (!this.state) throw new Error('RNNoise model unavailable');
		this.input.fill(0);
		this.output.fill(0);
		this.index = 0;
	}
	process(inputs, outputs) {
		if (this.closed) return false;
		const source = inputs[0]?.[0];
		const dest = outputs[0]?.[0];
		if (!dest) return true;
		for (let i = 0; i < dest.length; i++) {
			dest[i] = this.output[this.index] / 32768;
			this.input[this.index++] = Math.min(32767, Math.max(-32768, (source?.[i] ?? 0) * 32768));
			if (this.index === this.input.length) {
				this.api.rnnoise_process_frame(this.state, this.output.byteOffset, this.input.byteOffset);
				this.index = 0;
			}
		}
		return true;
	}
}
registerProcessor('nc-rnnoise', NoiseProcessor);
