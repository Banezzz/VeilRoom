// Dedicated local RNNoise worker. The page sends the model once. Only the
// AudioWorklet can send frames over this port. Termination frees the WASM heap.
class Filter {
	constructor(module) {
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
	}
	filter(samples) {
		for (let i = 0; i < samples.length; i++)
			this.input[i] = Math.min(32767, Math.max(-32768, samples[i] * 32768));
		this.api.rnnoise_process_frame(this.state, this.output.byteOffset, this.input.byteOffset);
		for (let i = 0; i < samples.length; i++) samples[i] = this.output[i] / 32768;
	}
}

self.onmessage = async ({ data, ports: [port] }) => {
	try {
		const filter = new Filter(await WebAssembly.compile(data));
		port.onmessage = ({ data }) => {
			if (data === 'reset') return filter.reset();
			filter.filter(data.samples);
			port.postMessage(data, [data.samples.buffer]);
		};
		port.postMessage('ready');
	} catch {
		port.postMessage('failed');
	}
};
