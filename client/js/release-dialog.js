import { MEDIA_DIGEST } from '../../shared/media-release.js';
import { getCurrentLanguage } from './util.i18n.js';
import { knownBuild, verifyRelease } from './release-proof.js';
import '../css/private-dialog.css';
import '../css/release.css';

let lastVerification = null;
export function buildStatus() {
	return lastVerification;
}
function publishStatus(state, latest) {
	lastVerification = { state, latest, time: Date.now() };
	window.dispatchEvent(new Event('veilroom:build-check'));
}

const build = typeof __VEILROOM_BUILD__ === 'undefined' ? null : __VEILROOM_BUILD__;
const t = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const label = () => t('核验版本', 'Verify build');

async function pageMatches(html, entry) {
	if (entry) {
		const matches = async (selector, expected) => {
			const nodes = document.querySelectorAll(selector);
			if (nodes.length !== 1) return false;
			const bytes = new TextEncoder().encode(nodes[0].textContent);
			const digest = await crypto.subtle.digest('SHA-256', bytes);
			return btoa(String.fromCharCode(...new Uint8Array(digest))) === expected;
		};
		if (
			!(await matches('script[type="module"]:not([src])', entry.script)) ||
			!(await matches('style#veilroom-styles', entry.style))
		)
			return false;
	}

	const template = document.createElement('template');
	template.innerHTML = html;
	const references = (root) =>
		Array.from(
			root.querySelectorAll('script,link[rel="stylesheet"],link[rel="modulepreload"]'),
			(node) => [
				node.tagName,
				(node.getAttribute('src') || node.getAttribute('href') || '').replace(
					/^(\.\/assets\/index-[\w-]+\.(?:js|css))\?retry=[1-3]$/,
					'$1'
				),
				node.getAttribute('integrity'),
				node.getAttribute('type'),
				node.textContent,
			]
		);
	return JSON.stringify(references(document)) === JSON.stringify(references(template.content));
}

export function bindVerification(button) {
	const refresh = () => {
		button.textContent = label();
	};
	refresh();
	button.addEventListener('click', openVerification);
	if (button.id === 'verify-build') window.addEventListener('languageChange', refresh);
}
function openVerification() {
	const view = document.createElement('dialog');
	view.className = 'private-dialog build-dialog';
	view.setAttribute('aria-labelledby', 'build-heading');
	view.innerHTML = `<header><h2 id="build-heading">${label()}</h2><button class="dismiss" type="button" aria-label="${t('关闭', 'Close')}">×</button></header>
 <div class="build-identity" dir="ltr"><strong></strong><code></code></div>
 <p class="build-consent"></p>
 <button type="button" class="primary"></button>
 <div class="build-result" role="status" aria-live="polite"></div>
 <div id="media-build-result" role="status"></div>
 <div class="build-links"></div>
 <details><summary>${t('这能证明什么？', 'What does this prove?')}</summary>
 <p>${t('核验会重新下载本站的聊天与会议前端文件，并与 GitHub Actions 为该提交发布的 SHA-256 摘要比对。还会核对本页的启动脚本和样式内容。', 'The check downloads fresh copies of the chat and meeting client, compares them to the SHA-256 record published by GitHub Actions for this commit and checks the startup script and styles in this page.')}</p>
 <p>${t('媒体核验比对自建入口和 SFU 启动时报告的运行源码与依赖清单摘要。它不覆盖云端媒体、系统配置、安装包实际内容或内存状态，无法排除服务端伪报。', 'Media checks compare startup reports from self-hosted gateways and SFUs with the source and dependency manifest digest. They cannot verify cloud providers, host configuration, installed dependencies, in-memory behavior or an operator’s honesty.')}</p>
 <p>${t('页面本身也可能被修改。结果无法证明内存中的全部代码、服务端行为或对方设备安全。重要会议请从独立设备打开可信仓库，按 README 复核，并与对方核对身份验证码。', 'This page could itself be altered. The check cannot attest all running code, the server or other devices. For sensitive meetings, verify independently from the trusted repository using the README and compare safety numbers with peers.')}</p>
 </details>`;
	const find = (selector) => view.querySelector(selector);
	const action = find('.primary'),
		status = find('.build-result'),
		links = find('.build-links');
	const valid = knownBuild(build);
	find('strong').textContent = valid
		? build.repository + ' · v' + build.version
		: t('来源未知', 'Unknown source');
	find('code').textContent = valid
		? build.commit
		: t('构建未提供可核验的提交。', 'No verifiable commit was provided.');
	const link = (text, url) => {
		const a = document.createElement('a');
		a.href = url;
		a.rel = 'noopener noreferrer';
		a.target = '_blank';
		a.textContent = text;
		links.append(a);
		return a;
	};
	action.hidden = !valid;
	if (valid) {
		const base = 'https://github.com/' + build.repository;
		link(t('查看该提交', 'View commit'), base + '/commit/' + build.commit);
		link(
			t('独立复核指南', 'Independent verification'),
			base + '/blob/' + build.commit + '/' + t('README.md', 'README_EN.md') + '#verify-build'
		);
		const official = build.repository === 'Banezzz/VeilRoom';
		find('.build-consent').textContent =
			(official ? '' : t('这是第三方仓库。', 'Third-party repository. ')) +
			t(
				'核验会下载约 13 MB 前端文件并访问 GitHub。GitHub 可见你的 IP、本站域名和公开提交号。不会发送房间地址、密码或聊天内容。',
				'This downloads about 13 MB of client files and contacts GitHub. GitHub sees your IP, site origin and public commit ID. No room URL, password or chat content is sent.'
			);
		action.textContent = t('与 GitHub 比对', 'Compare with GitHub');
		status.textContent = t('尚未核验', 'Not yet checked');
	}
	let controller;
	function showResult(result) {
		publishStatus(result.state, result.latest);
		status.replaceChildren();
		const messages = {
			unknown: t('来源未知，无法核验。', 'Unknown build.'),
			offline: t(
				'无法连接 GitHub 或请求受限，未完成核验。',
				'GitHub unavailable or rate-limited. Check incomplete.'
			),
			unpublished: t(
				'未找到此提交的 GitHub 构建记录。可能仍在构建，请稍后重试。',
				'No matching GitHub build record yet. CI may still be running.'
			),
			invalid: t('构建清单无效，无法确认版本。', 'Invalid build manifest. Version unconfirmed.'),
			changed: t(
				'站点版本正在切换或页面已过期，核验未通过。请稍后重试。若持续出现，请结束通话后重新打开页面。',
				'Deployment changed or this tab is out of date. Verification incomplete. Retry later or reopen after the call.'
			),
			mismatch: t(
				'内容不一致。请暂停分享敏感信息，核对版本后重试。',
				'Mismatch. Pause sensitive sharing and review the version before retrying.'
			),
			unavailable: t(
				'无法读取完整文件，未完成核验。',
				'Files could not be read. Check incomplete.'
			),
			match: t('前端文件一致', 'Client files match'),
		};
		const heading = document.createElement('strong');
		heading.textContent = Reflect.get(messages, result.state);
		status.dataset.state = result.state;
		status.append(heading);
		if (result.file) status.append(document.createElement('br'), result.file);
		if (result.state === 'match') {
			const latest =
				result.latest === true
					? t('是当前 main 版本', 'Current main')
					: result.latest === false
						? t('与当前 main 不同', 'Different from main')
						: t('未确认 main 最新版本', 'Latest main unknown');
			status.append(
				document.createElement('br'),
				result.total +
					t(' 个文件 · ', ' files · ') +
					latest +
					' · ' +
					new Date().toLocaleTimeString()
			);
		}
		if (result.expected) {
			const code = document.createElement('code');
			code.textContent = 'GitHub SHA-256 · ' + result.expected;
			status.append(code);
			link(t('构建记录', 'Build run'), result.run).className = 'build-run';
		}
	}
	action.onclick = async () => {
		if (action.disabled) return;
		controller = new AbortController();
		const info = find('#media-build-result');
		info.textContent = t('正在核验自建媒体程序…', 'Checking media services…');
		const media = fetch('/api/calls/release', {
			mode: 'same-origin',
			cache: 'no-store',
			redirect: 'error',
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]),
		})
			.then((r) => (r.ok ? r.json() : null))
			.then((r) => {
				if (
					!r ||
					!Number.isInteger(r.total) ||
					!Number.isInteger(r.matching) ||
					r.digest !== MEDIA_DIGEST
				)
					throw Error();
				if (!r.total) {
					info.textContent = t('本站未配置自建媒体。', 'No self-hosted media configured.');
					return;
				}
				info.textContent =
					t('自建媒体程序摘要匹配 ', 'Media digests matched ') +
					r.matching +
					'/' +
					r.total +
					(r.configured > r.total
						? t(
								'（抽样，节点总数 ' + r.configured + '）',
								' (sample of ' + r.configured + ' nodes)'
							)
						: '');
				if (r.matching !== r.total)
					info.textContent += t(' · 有节点离线或版本不同', ' · unavailable or different build');
				const code = document.createElement('code');
				code.textContent = 'SHA-256 · ' + MEDIA_DIGEST;
				info.append(code);
			})
			.catch(() => {
				info.textContent = t('未能核验自建媒体程序', 'Media verification unavailable');
			});

		publishStatus('checking');
		const timer = setTimeout(() => controller.abort(), 90000);
		action.disabled = true;
		links.querySelector('.build-run')?.remove();
		status.dataset.state = 'checking';
		status.textContent = t('正在读取 GitHub 构建记录…', 'Reading GitHub build record…');
		try {
			const result = await verifyRelease(
				build,
				location.origin,
				controller.signal,
				(done, total) => {
					status.textContent = t('核验文件 ', 'Checking files ') + done + ' / ' + total;
				},
				pageMatches
			);
			await media;
			if (view.open) showResult(controller.signal.aborted ? { state: 'unavailable' } : result);
		} catch {
			showResult({ state: 'unavailable' });
		} finally {
			clearTimeout(timer);
			action.disabled = false;
			action.textContent = t('重新核验', 'Check again');
		}
	};
	find('.dismiss').onclick = () => view.close();
	view.onclose = () => {
		controller?.abort();
		if (lastVerification?.state === 'checking') publishStatus('interrupted');
		view.remove();
	};
	document.body.append(view);
	view.showModal();
}
