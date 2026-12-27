import { afterEach, describe, expect, it, vi } from 'vitest';
import { alertDialog, bindBackdropClose, confirmDialog } from '../../client/js/util.dialog.js';
import { showInvitations } from '../../client/js/invitations.js';
import { createCallView } from '../../client/js/call-view.js';
import { addMsg, renderChatArea, setupMessageCopy, updateChatInputStyle } from '../../client/js/chat.js';
import * as room from '../../client/js/room.js';

afterEach(() => {
	document.querySelectorAll('dialog').forEach((d) => {
		d.close?.();
		d.remove();
	});
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

describe('custom accessible dialogs', () => {
	it('resolves confirmDialog true on confirm and false on cancel or Escape', async () => {
		const accepted = confirmDialog({
			title: 'Clear chat',
			message: 'Clear all messages?',
			confirmLabel: 'Clear',
			danger: true,
		});
		const dialog = document.querySelector('dialog.confirm-dialog');
		expect(dialog).toBeTruthy();
		expect(dialog.querySelector('.primary.danger').textContent).toBe('Clear');
		dialog.querySelector('.primary.danger').click();
		await expect(accepted).resolves.toBe(true);
		expect(dialog.isConnected).toBe(false);

		const cancelled = confirmDialog({ title: 'Leave', message: 'Leave call?' });
		const second = document.querySelector('dialog.confirm-dialog');
		second.dispatchEvent(new Event('cancel', { cancelable: true }));
		await expect(cancelled).resolves.toBe(false);
		expect(second.isConnected).toBe(false);
	});

	it('resolves alertDialog on OK click and closes on outside backdrop click', async () => {
		const first = alertDialog({ title: 'Notice', message: 'Done' });
		const dialog = document.querySelector('dialog.confirm-dialog');
		dialog.querySelector('.primary').click();
		await expect(first).resolves.toBeUndefined();

		const manual = document.createElement('dialog');
		manual.getBoundingClientRect = () => ({ left: 100, right: 300, top: 100, bottom: 300 });
		const onClose = vi.fn();
		bindBackdropClose(manual, onClose);
		document.body.append(manual);
		// Click inside dialog box must not close.
		manual.dispatchEvent(new MouseEvent('click', { clientX: 150, clientY: 150 }));
		expect(onClose).not.toHaveBeenCalled();
		// Click outside dialog box on backdrop closes.
		manual.dispatchEvent(new MouseEvent('click', { clientX: 20, clientY: 20 }));
		expect(onClose).toHaveBeenCalledOnce();
	});
});

describe('invitation and meeting UX enhancements', () => {
	it('hides the single-option expiry selector for guest invitations', () => {
		const room = {
			roomName: 'GuestLab',
			password: 'secret',
			call: { state: () => ({ isOwner: false, meeting: null }) },
		};
		showInvitations(room);
		const dialog = document.querySelector('.invite-sheet[open]');
		expect(dialog.querySelector('select[name=ttl]').parentElement.hidden).toBe(true);
	});

	it('explains why Start Call is disabled until direct IP consent is checked and exposes roster invite', () => {
		vi.stubGlobal('Option', function (label, value) {
			return Object.assign(document.createElement('option'), { textContent: label, value });
		});
		document.body.innerHTML = `<main id="chat-container">
			<header id="main-header"></header>
			<div id="chat-area"></div>
			<aside id="rightbar"><div id="member-list"></div></aside>
		</main>`;
		const invite = vi.fn();
		const view = createCallView({ visible() {}, invite });
		view.render({
			roomId: 'r1',
			roomName: 'Lobby',
			connected: true,
			phase: 'idle',
			mode: 'direct',
			supported: true,
			voiceSupported: true,
			isOwner: true,
			selfId: 'me',
			limit: 4,
			available: { relay: false, sfu: false, probes: 0, ready: true },
			meeting: {
				owner: 'me',
				participants: [],
				admitted: ['me'],
				waiting: [],
				policy: {
					connection: 'direct',
					voiceOnly: false,
					chatOnly: false,
					muted: false,
					allowShare: true,
					approval: false,
					multiShare: false,
					expiry: 'off',
				},
			},
			users: [{ id: 'me', name: 'Me' }],
			participants: [],
		});
		const joinBtn = document.getElementById('call-join');
		const hint = document.getElementById('call-join-hint');
		const consent = document.getElementById('call-consent');
		expect(joinBtn.disabled).toBe(true);
		expect(hint.hidden).toBe(false);
		expect(hint.textContent.length).toBeGreaterThan(0);

		consent.checked = true;
		consent.dispatchEvent(new Event('change'));
		expect(joinBtn.disabled).toBe(false);
		expect(hint.hidden).toBe(true);

		expect(document.getElementById('call-network-advanced').hidden).toBe(true);
		document.getElementById('call-roster-invite').click();
		expect(invite).toHaveBeenCalledOnce();
	});

	it('shows the empty-room invite card only while alone with no user messages and ignores bubble dblclick copy', () => {
		const writeText = vi.fn(async () => {});
		const origClipboard = navigator.clipboard;
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText },
			configurable: true,
		});
		window.config = { wsAddress: 'ws://localhost', debug: false };
		window.NodeCrypt = class {
			constructor() {
				this.destruct = vi.fn();
				this.disconnect = vi.fn();
				this.connect = vi.fn(() => true);
			}
			setCredentials() {
				return true;
			}
		};
		document.body.innerHTML = `
			<div id="room-list"></div>
			<div id="sidebar-username"></div>
			<div id="chat-area"></div>
			<div class="chat-input-area">
				<div class="input-message-input"></div>
				<span class="input-field-placeholder"></span>
			</div>
		`;
		try {
			room.joinRoom('Solo', 'empty-room', 'pw');
			renderChatArea();
			expect(document.getElementById('chat-empty-invite')).toBeTruthy();

			// Sending a message removes the empty-room invite card.
			addMsg('hello world', false, 'text');
			expect(document.getElementById('chat-empty-invite')).toBeNull();

			// Double-clicking a bubble must NOT overwrite clipboard; clicking the copy button DOES.
			setupMessageCopy();
			const bubble = document.querySelector('#chat-area .bubble.me');
			bubble.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
			expect(writeText).not.toHaveBeenCalled();

			bubble.querySelector('.bubble-copy-btn').click();
			expect(writeText).toHaveBeenCalledWith('hello world');

			// Clearing messages while alone restores the invite card; a peer joining hides it again.
			const rd = room.roomsData[room.activeRoomIndex];
			rd.messages.length = 0;
			renderChatArea();
			expect(document.getElementById('chat-empty-invite')).toBeTruthy();

			rd.myId = 'self';
			rd.userList.push({ clientId: 'peer-1', userName: 'Bob' });
			updateChatInputStyle();
			expect(document.getElementById('chat-empty-invite')).toBeNull();
		} finally {
			while (room.roomsData.length) room.exitRoom(true);
			Object.defineProperty(navigator, 'clipboard', {
				value: origClipboard,
				configurable: true,
			});
			delete window.NodeCrypt;
		}
	});
});
