// One independent AES-GCM key per publisher, track and membership epoch.
// Keep only the Opus TOC or VP8 packetizer header clear and authenticate it.
// The sender must never reuse a key after resetting its frame counter.
export function makeFrameCipher(tag, secret, encrypt) {
	const bytes = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
	if (bytes.length !== 32) throw new Error('Invalid media key');
	const key = crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [
		encrypt ? 'encrypt' : 'decrypt',
	]);
	bytes.fill(0);
	const context = new TextEncoder().encode(tag);
	let sequence = 0;
	return async (frame) => {
		// WebRTC encoded transforms deliver ordered frames. The caller serializes
		// writes even when the underlying Web Crypto operation is asynchronous.
		const data = new Uint8Array(frame.data);
		const clear = frame.type === 'key' ? 10 : frame.type === 'delta' ? 3 : 1;
		if (data.length < clear + (encrypt ? 0 : 20)) return false;
		const counter = encrypt ? ++sequence : new DataView(frame.data).getUint32(clear);
		if (counter > 0xffffffff) throw new Error('Media key exhausted');
		if (!encrypt && counter <= sequence) return false;
		const iv = new Uint8Array(12);
		new DataView(iv.buffer).setUint32(8, counter);
		const additionalData = new Uint8Array(context.length + clear);
		additionalData.set(context);
		additionalData.set(data.subarray(0, clear), context.length);
		const params = { name: 'AES-GCM', iv, additionalData };
		let result;
		if (encrypt) {
			result = await crypto.subtle.encrypt(params, await key, data.subarray(clear));
		} else {
			try {
				result = await crypto.subtle.decrypt(params, await key, data.subarray(clear + 4));
			} catch (error) {
				if (error.name === 'OperationError') return false;
				throw error;
			}
			sequence = counter;
		}
		const offset = clear + (encrypt ? 4 : 0);
		const out = new Uint8Array(offset + result.byteLength);
		out.set(data.subarray(0, clear));
		if (encrypt) out.set(iv.subarray(8), clear);
		out.set(new Uint8Array(result), offset);
		frame.data = out.buffer;
		return true;
	};
}
