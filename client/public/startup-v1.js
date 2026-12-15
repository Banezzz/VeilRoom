// Keep this bootstrap independent of the release. Only retry the two SRI-pinned
// entries in this document. Never reload a room, persist state or relax integrity.
(() => {
	const retry = (event) => {
		const node = event.target;
		if (!node.integrity || node.parentNode !== document.head) return;
		const script = node.tagName === 'SCRIPT' && node.type === 'module';
		if (!script && !(node.tagName === 'LINK' && node.rel === 'stylesheet')) return;
		const attribute = script ? 'src' : 'href';
		const match = /^(\.\/assets\/index-[\w-]+\.(?:js|css))(?:\?retry=([1-3]))?$/.exec(
			node.getAttribute(attribute)
		);
		if (!match) return;
		const attempt = Number(match[2] || 0);
		if (attempt >= 3) return;
		setTimeout(() => {
			if (!node.isConnected || !document.body?.hasAttribute('data-starting')) return;
			const replacement = document.createElement(node.tagName);
			replacement.crossOrigin = 'anonymous';
			replacement.integrity = node.integrity;
			if (script) replacement.type = 'module';
			else replacement.rel = 'stylesheet';
			replacement.setAttribute(attribute, match[1] + '?retry=' + (attempt + 1));
			node.replaceWith(replacement);
		}, [350, 1300, 3600][attempt]);
	};
	document.addEventListener('error', retry, true);
	document.addEventListener(
		'veilroom-ready',
		() => document.removeEventListener('error', retry, true),
		{
			once: true,
		}
	);
})();
