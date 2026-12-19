import { buildProof } from './scripts/build-proof.mjs';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import {
	defineConfig
} from 'vite';
// The workers, worklets and model files reference one another. Address the
// complete set by content so a running call never imports a newer processor.
const effects = new Map([
	['rnnoise.wasm', '@sapphi-red/web-noise-suppressor/dist/rnnoise.wasm'],
	['vision.js', '@mediapipe/tasks-vision/vision_bundle.mjs'],
	['engine.js', '@mediapipe/tasks-vision/wasm/vision_wasm_module_internal.js'],
	['engine.wasm', '@mediapipe/tasks-vision/wasm/vision_wasm_module_internal.wasm'],
].map(([name, file]) => [name, readFileSync(new URL('./node_modules/' + file, import.meta.url))]));
const digest = createHash('sha256');
function include(name, bytes) {
	digest.update(JSON.stringify([name, bytes.length])).update(bytes);
}
const sourceDir = new URL('./client/public/effects/', import.meta.url);
for (const name of readdirSync(sourceDir).sort()) include(name, readFileSync(new URL(name, sourceDir)));
for (const [name, bytes] of effects) include(name, bytes);
const group = digest.digest('hex').slice(0, 32);
const emojiDir = new URL('./node_modules/emoji-picker-element-data/', import.meta.url);
const emoji = readFileSync(new URL('en/emojibase/data.json', emojiDir));
const emojiHash = createHash('sha256').update(emoji).digest('hex');
const emojiFile = 'assets/emoji-' + emojiHash.slice(0, 32) + '.json';

export default defineConfig(({ mode }) => ({
	// Root directory
	// 根目录
	root: 'client',
	// Base URL
	// 基础 URL
	base: './',
	// Plugins
	// 插件
	define: {
		__VEILROOM_EMOJI__: JSON.stringify({ source: '/' + emojiFile, sha256: emojiHash })
	},
	plugins: [buildProof(mode, group), {
		name: 'local-emoji',
		configureServer(server) {
			server.middlewares.use('/' + emojiFile, (_, res) => {
				res.setHeader('Content-Type', 'application/json');
				res.end(emoji);
			});
		},
		generateBundle() {
			this.emitFile({ type: 'asset', fileName: emojiFile, source: emoji });
			this.emitFile({
				type: 'asset',
				fileName: 'assets/emoji-LICENSE.txt',
				source: readFileSync(new URL('LICENSE', emojiDir))
			});
		}
	}, {
		name: 'bundled-resources',
		apply: 'build',
		generateBundle() {
			this.emitFile({
				type: 'asset',
				fileName: 'LICENSE.txt',
				source: readFileSync(new URL('./LICENSE', import.meta.url))
			});
			for (const [name, source] of effects)
				this.emitFile({ type: 'asset', fileName: 'effects/' + name, source });
		}
	}],
	// Build options
	// 构建选项
	build: {
		// Each page ships one integrity-checked JS entry without a release-specific import graph.
		modulePreload: false,
		// Output directory
		// 输出目录
		outDir: '../dist',
		// Empty output directory
		// 清空输出目录
		emptyOutDir: true,
		// Minify
		// 压缩
		minify: 'terser',
		// Terser options
		// Terser 选项
		terserOptions: {
			compress: {
				// Drop console statements
				// 删除 console 语句
				drop_console: false,
				// Drop debugger statements
				// 删除 debugger 语句
				drop_debugger: false
			}
		},
		// Rollup options
		// Rollup 选项
		rollupOptions: {			// Input file
			// 输入文件
			input: mode === 'standalone'
				? 'client/index.html'
				: { index: 'client/index.html', usage: 'client/usage/index.html' },
		},
		// Sourcemap
		// Sourcemap
		sourcemap: false,
		// CSS code split
		// CSS 代码分割
		cssCodeSplit: true,
		// Chunk size warning limit
		// 代码块大小警告限制
		chunkSizeWarningLimit: 1000,
	},
	// Resolve options
	// 解析选项
	resolve: {
		// Alias
		// 别名
		alias: {
			buffer: 'buffer',
		},
	},
	// Server options
	// 服务器选项
	server: {
		// HMR
		// 热模块替换
		hmr: true,
		// Open browser
		// 打开浏览器
		open: true,
	},
	// Optimize dependencies
	// 优化依赖
	optimizeDeps: {
		// Include
		// 包含
		include: ['buffer', '@noble/post-quantum', '@noble/curves', '@noble/ciphers', '@noble/hashes', '@dicebear/core', '@dicebear/micah'],
	},
}));
