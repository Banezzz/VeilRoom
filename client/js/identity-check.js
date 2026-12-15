import '../css/trust.css';
import { getCurrentLanguage } from './util.i18n.js';

const text = (zh, en) => (getCurrentLanguage() === 'zh' ? zh : en);
const verified = new WeakMap();
function activeCode(room, id) {
	const client = room?.chat;
	return client?.isPeerSecured?.(id) ? client.getPeerSafetyNumber?.(id) : null;
}
export function verifiedPeer(room, id) {
	const code = activeCode(room, id);
	return !!code && verified.get(room)?.get(id) === code;
}
export function identitySummary(room) {
	const peers = (room.userList || []).filter((user) => user.clientId !== room.chat?.clientId);
	const checks = verified.get(room);
	if (checks)
		for (const id of checks.keys()) {
			if (!peers.some((user) => user.clientId === id) || !verifiedPeer(room, id)) checks.delete(id);
		}
	return {
		total: peers.length,
		matched: peers.filter((user) => verifiedPeer(room, user.clientId)).length,
	};
}
export function addCodeCheck(modal, room, id, code) {
	if (!code || activeCode(room, id) !== code) return;
	const section = document.createElement('section');
	section.className = 'peer-match';
	section.innerHTML = `<details><summary>${text('二维码与身份核对', 'QR and identity check')}</summary>
 <p>${text('请对方扫描此码核对，或通过独立渠道取得对方的安全码并粘贴到下方。只在本次连接中标记。', 'Let your peer scan this code, or paste their safety number from an independent channel. The check lasts for this connection only.')}</p>
 <canvas hidden></canvas>
 <form><input autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="64" aria-label="${text('对方的安全码', 'Peer safety number')}" placeholder="${text('对方的 8 组安全码', 'All 8 groups from your peer')}">
 <button type="submit">${text('核对', 'Check')}</button></form></details>
 <p role="status"></p>`;
	const msg = section.querySelector('[role=status]');
	const checked = text('本次连接的安全码已核对', 'Safety number matched for this session');
	const canvas = section.querySelector('canvas');
	if (verifiedPeer(room, id)) msg.textContent = checked;
	section.querySelector('details').ontoggle = async (e) => {
		if (!e.target.open || !canvas.hidden || activeCode(room, id) !== code) return;
		try {
			const QR = await import('qrcode');
			if (!modal.isConnected || activeCode(room, id) !== code) return;
			await QR.default.toCanvas(canvas, code, { width: 164, margin: 4, errorCorrectionLevel: 'M' });
			canvas.hidden = false;
		} catch {
			msg.textContent = text(
				'二维码不可用，请手动核对。',
				'QR unavailable. Compare the code manually.'
			);
		}
	};
	section.querySelector('form').onsubmit = (e) => {
		e.preventDefault();
		const field = section.querySelector('input');
		const value = field.value.replace(/\s+/g, '').toUpperCase();
		field.value = '';
		const same = activeCode(room, id) === code;
		if (same && /^[A-F0-9]{32}$/.test(value) && value === code.replace(/\s+/g, '').toUpperCase()) {
			if (!verified.has(room)) verified.set(room, new Map());
			verified.get(room).set(id, code);
			msg.textContent = checked;
		} else {
			verified.get(room)?.delete(id);
			msg.textContent = same
				? text(
						'不匹配，请先停止分享并与对方重新核对。',
						'Mismatch. Stop sharing and recheck with your peer.'
					)
				: text('连接已变化，请重新打开验证。', 'Connection changed. Reopen verification.');
		}
		msg.classList.toggle('warning', !verifiedPeer(room, id));
		window.dispatchEvent(new Event('veilroom:identity'));
	};
	modal.querySelector('.safety-number-card').append(section);
}
