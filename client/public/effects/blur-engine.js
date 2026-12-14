import { ImageSegmenter } from './vision.js';

// Camera frames never leave this dedicated worker except as a composited bitmap.
const base = new URL('.', self.location.href);
const segmenter = await ImageSegmenter.createFromOptions(
	{
		wasmLoaderPath: new URL('engine.js', base).href,
		wasmBinaryPath: new URL('engine.wasm', base).href,
	},
	{
		baseOptions: { modelAssetPath: new URL('selfie.tflite', base).href, delegate: 'CPU' },
		runningMode: 'VIDEO',
		outputConfidenceMasks: true,
		outputCategoryMask: false,
	}
);
const alpha = new OffscreenCanvas(256, 144);
const output = new OffscreenCanvas(640, 360);
self.onmessage = ({ data: frame }) => {
	try {
		segmenter.segmentForVideo(frame, performance.now(), (result) => {
			const mask = result.confidenceMasks[0];
			if (alpha.width !== mask.width || alpha.height !== mask.height) {
				alpha.width = mask.width;
				alpha.height = mask.height;
			}
			const values = mask.getAsFloat32Array();
			const ctx = alpha.getContext('2d');
			const matte = ctx.createImageData(alpha.width, alpha.height);
			for (let i = 0; i < values.length; i++)
				matte.data[4 * i + 3] = Math.min(255, Math.max(0, (values[i] - 0.45) * 850));
			ctx.putImageData(matte, 0, 0);
			const w = frame.width,
				h = frame.height;
			if (output.width !== w || output.height !== h) {
				output.width = w;
				output.height = h;
			}
			const draw = output.getContext('2d');
			if (!('filter' in draw)) throw new Error('Canvas filters unavailable');
			draw.globalCompositeOperation = 'copy';
			draw.filter = 'none';
			draw.drawImage(alpha, 0, 0, w, h);
			draw.globalCompositeOperation = 'source-in';
			draw.drawImage(frame, 0, 0, w, h);
			draw.globalCompositeOperation = 'destination-over';
			draw.filter = 'blur(14px)';
			draw.drawImage(frame, -28, -28, w + 56, h + 56);
			const image = output.transferToImageBitmap();
			self.postMessage(image, [image]);
		});
	} catch {
		self.postMessage('error');
	} finally {
		frame.close();
	}
};
self.postMessage('ready');
