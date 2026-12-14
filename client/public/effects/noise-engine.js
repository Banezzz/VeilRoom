// Only the isolated loader may compile WebAssembly. No microphone data ever
// passes through the loader or a network request.
const response = await fetch('/effects/rnnoise.wasm', {
	mode: 'same-origin',
	credentials: 'omit',
	redirect: 'error',
});
if (!response.ok) throw new Error('RNNoise unavailable');
const module = await WebAssembly.compile(await response.arrayBuffer());
self.postMessage(module);
