import { ImageSegmenter } from './vision.js';

// The worker only returns composited frames. All sources and masks stay in memory.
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
let settings;
const crop = { x: 0.5, y: 0.5, size: 1 };
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Smoothly follow the union of detected people. A small dead zone prevents
// breathing and minor changes to mask edges from moving the crop.
function framePeople(bounds) {
	const { left, right, top, bottom, count } = bounds;
	const found = count > 0.008 * alpha.width * alpha.height;
	const width = (right - left) / alpha.width,
		height = (bottom - top) / alpha.height;
	const target = found ? clamp(Math.max(width * 1.24, height * 1.1), 0.56, 1) : 1;
	const half = target / 2;
	const x = found ? clamp((right + left) / (2 * alpha.width), half, 1 - half) : 0.5;
	const y = found ? clamp((bottom + top) / (2 * alpha.height) - 0.03, half, 1 - half) : 0.5;
	const follow = (value, next) =>
		Math.abs(next - value) < 0.012 ? value : value + clamp((next - value) * 0.12, -0.022, 0.022);
	crop.size = follow(crop.size, target);
	crop.x = clamp(follow(crop.x, x), crop.size / 2, 1 - crop.size / 2);
	crop.y = clamp(follow(crop.y, y), crop.size / 2, 1 - crop.size / 2);
}

// WebKit can echo a blur() filter string while drawing an unfiltered bitmap.
// Perform three box passes on each axis at quarter resolution instead. Each
// pass transposes its output so both axes can use the same sliding window.
const backdrop = new OffscreenCanvas(1, 1);
const pixels = backdrop.getContext('2d', { willReadFrequently: true });
let scratch;
function blurRows(source, target, width, height, radius) {
	const size = radius * 2 + 1;
	for (let y = 0; y < height; y++) {
		const row = y * width;
		for (let channel = 0; channel < 3; channel++) {
			const start = row * 4 + channel;
			let sum = 0;
			for (let i = -radius; i <= radius; i++) sum += source[start + 4 * clamp(i, 0, width - 1)];
			for (let x = 0; x < width; x++) {
				target[(x * height + y) * 4 + channel] = sum / size;
				sum +=
					source[start + 4 * Math.min(width - 1, x + radius + 1)] -
					source[start + 4 * Math.max(0, x - radius)];
			}
		}
	}
}

function blurBackground(frame) {
	const w = Math.max(1, Math.round(frame.width / 4));
	const h = Math.max(1, Math.round(frame.height / 4));
	if (backdrop.width !== w || backdrop.height !== h) {
		backdrop.width = w;
		backdrop.height = h;
	}
	pixels.drawImage(frame, 0, 0, w, h);
	const image = pixels.getImageData(0, 0, w, h);
	if (scratch?.length !== image.data.length) scratch = new Uint8ClampedArray(image.data.length);
	const radius = settings.blurLevel === 'light' ? 2 : 5;
	for (let i = 0; i < 3; i++) {
		blurRows(image.data, scratch, w, h, radius);
		blurRows(scratch, image.data, h, w, radius);
	}
	pixels.putImageData(image, 0, 0);
	return backdrop;
}

function drawFrame(frame, result) {
	const mask = result.confidenceMasks[0];
	if (alpha.width !== mask.width || alpha.height !== mask.height) {
		alpha.width = mask.width;
		alpha.height = mask.height;
	}
	const values = mask.getAsFloat32Array();
	const ctx = alpha.getContext('2d');
	const matte = ctx.createImageData(alpha.width, alpha.height);
	const bounds = { left: alpha.width, right: 0, top: alpha.height, bottom: 0, count: 0 };
	for (let i = 0; i < values.length; i++) {
		const confidence = values[i];
		matte.data[4 * i + 3] = clamp((confidence - 0.47) * 850, 0, 255);
		if (settings.autoFrame && confidence > 0.6) {
			const x = i % alpha.width,
				y = Math.floor(i / alpha.width);
			bounds.left = Math.min(bounds.left, x);
			bounds.right = Math.max(bounds.right, x);
			bounds.top = Math.min(bounds.top, y);
			bounds.bottom = Math.max(bounds.bottom, y);
			bounds.count++;
		}
	}
	ctx.putImageData(matte, 0, 0);
	if (settings.autoFrame) framePeople(bounds);
	const w = frame.width,
		h = frame.height;
	if (output.width !== w || output.height !== h) {
		output.width = w;
		output.height = h;
	}
	const draw = output.getContext('2d');
	const sx = crop.x - crop.size / 2,
		sy = crop.y - crop.size / 2;
	function place(source) {
		draw.drawImage(
			source,
			sx * source.width,
			sy * source.height,
			crop.size * source.width,
			crop.size * source.height,
			0,
			0,
			w,
			h
		);
	}
	draw.globalCompositeOperation = 'copy';
	if (settings.blur || settings.background) {
		place(alpha);
		draw.globalCompositeOperation = 'source-in';
		place(frame);
		draw.globalCompositeOperation = 'destination-over';
		if (settings.background) {
			const bg = settings.background;
			const scale = Math.max(w / bg.width, h / bg.height);
			draw.drawImage(
				bg,
				(w - bg.width * scale) / 2,
				(h - bg.height * scale) / 2,
				bg.width * scale,
				bg.height * scale
			);
		} else {
			place(blurBackground(frame));
		}
	} else if (settings.autoFrame) place(frame);
	else throw new Error('Missing camera effect');
	const image = output.transferToImageBitmap();
	self.postMessage(image, [image]);
}

self.onmessage = ({ data }) => {
	if (data?.type === 'configure') {
		settings = data;
		self.postMessage('ready');
		return;
	}
	if (data?.type === 'level') {
		settings.blurLevel = data.value;
		return;
	}
	try {
		segmenter.segmentForVideo(data, performance.now(), (result) => drawFrame(data, result));
	} catch {
		self.postMessage('error');
	} finally {
		data.close();
	}
};

// Top-level WASM initialization is asynchronous. Request settings only once
// the message handler is installed.
self.postMessage('loaded');
