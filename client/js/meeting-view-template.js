import { expiryOptions } from './meeting-policy.js';
import { button, check, icon } from './meeting-view-ui.js';
import { deviceSettings, previewWindow } from './meeting-view-devices.js';
import { presentation } from './meeting-view-gallery.js';

const option = (value, key = value) =>
	`<option value="${value}" data-call-label="${key}"></option>`;
const dialog = (id, title, html) => `
	<dialog id="call-${id}" aria-labelledby="call-${id}-title">
		<div class="call-dialog-title">
			<strong id="call-${id}-title" data-call-label="${title}"></strong>
			<button type="button" data-close data-tip="close">${icon('close')}</button>
		</div>
		${html}
	</dialog>`;

const setup = `
	<div id="call-setup">
		<div id="call-policy">
			<strong data-call-label="roomPolicy"></strong>
			<div class="call-options">
				<label class="call-field">
					<span data-call-label="kind"></span>
					<select id="call-kind">
						${option('standard', 'videoMeeting')}${option('voice', 'voiceMeeting')}${option('chat', 'chatOnly')}
					</select>
				</label>
				<label class="call-field">
					<span data-call-label="mode"></span>
					<select id="call-mode">${['auto', 'relay', 'sfu', 'direct'].map((k) => option(k)).join('')}</select>
				</label>
			</div>
			<label class="call-field"><span data-call-label="expiry"></span><select id="call-expiry">${expiryOptions()}</select></label>
			<small data-call-label="expiryHint"></small>
			<div id="call-policy-options" class="call-actions">
				${check('default-muted', 'defaultMute')}${check('allow-share', 'sharing')}${check('approval', 'approval')}${check('multi-share', 'multiShare')}
			</div>
			<div class="call-actions" id="call-policy-save">
				<small data-call-label="unsaved"></small>
				${button('configure', null, 'save', true)}
			</div>
		</div>
		<div class="call-admission">
			<div>
				<strong id="call-policy-summary"></strong>
				<p id="call-info"></p>
			</div>
			${button('request', null, 'request', true)}
		</div>
		<div id="call-ready">
			${previewWindow}
			<div class="call-ready-options">
				<label class="call-field" id="call-code">
					<span data-call-label="access"></span>
					<input type="password" id="call-access" autocomplete="off" spellcheck="false" aria-describedby="call-hint">
					<small id="call-hint" data-call-label="hint"></small>
				</label>
				<label class="call-check" id="call-warning">
					<input type="checkbox" id="call-consent" autocomplete="off">
					<span data-call-label="consent"></span>
				</label>
				${check('listen', 'listen')}
				${check('start-muted', 'mutedStart')}
				<div class="call-actions">${check('video', 'video')}${check('preblur', 'blur')}</div>
				<div class="call-actions call-start">
					${button('setup-devices', 'gear', 'devices', true)}
					<button type="button" id="call-join" disabled></button>
				</div>
			</div>
		</div>
		<small class="call-security">${icon('shield')} <span data-call-label="encryption"></span></small>
	</div>`;

const toolbar = `
	<div id="call-bottom">
		<div id="call-share-bar" class="call-actions" hidden>
			<strong id="call-share-state"></strong>
			${button('pause', null, 'pause', true)}
			${button('replace', null, 'move', true)}
			${button('stop-share', null, 'shareOff', true)}
		</div>
		<div class="call-toolbar" role="group">
			<div id="call-controls">
				${button('mute', 'mic', 'mute')}
				${button('camera', 'camera', 'camera')}
				<div class="call-split">
					${button('share', 'share', 'share')}
					${button('share-options', 'expand', 'shareOptions')}
				</div>
				${button('hand', 'hand', 'hand')}
				${button('react', 'smile', 'reactions')}
				${button('captions', 'cc', 'captions')}
				${button('board', 'board', 'board')}
				<button type="button" id="call-chat" data-tip="chat">${icon('chat')}<span id="call-unread" hidden></span></button>
				${button('devices', 'gear', 'devices')}
			</div>
			${button('leave', 'leave', 'leave', true)}
		</div>
	</div>`;

const settings = `
	${deviceSettings}
	<div id="call-active-settings">
		<div class="call-options">
			<label class="call-field">
				<span data-call-label="quality"></span>
				<select id="call-quality">
					${option('auto')}${option('low')}${option('standard', 'standardQuality')}${option('high')}
				</select>
			</label>
			${button('blur', null, 'blur', true)}
		</div>
		<small class="call-shortcuts"><span data-call-label="shortcut"></span>
			<kbd>Alt + A</kbd> <span data-call-label="microphone"></span>
			<kbd>Alt + V</kbd> <span data-call-label="cameraDevice"></span>
			<kbd>Alt + S</kbd> <span data-call-label="share"></span>
			<kbd>Alt + H</kbd> <span data-call-label="hand"></span>
			<kbd>Alt + C</kbd> <span data-call-label="chat"></span>
		</small>
	</div>`;
const shareOptions = `
	<label class="call-field">
		<span data-call-label="preset"></span>
		<select id="call-preset">${option('text')}${option('slides')}${option('motion')}</select>
	</label>
	${check('share-audio', 'tabAudio')}
	<p data-call-label="shareHint"></p>
	${button('share-source', 'share', 'shareSource', true)}`;
const captions = `
	<p data-call-label="captionNotice"></p>
	<label class="call-field">
		<span data-call-label="captionLang"></span>
		<select id="call-lang">
			<option value="zh-CN">简体中文</option>
			<option value="en-US">English</option>
			<option value="ja-JP">日本語</option>
			<option value="ko-KR">한국어</option>
		</select>
	</label>
	${button('caption-start', 'cc', 'startCaptions', true)}`;

// All member-supplied names, status and captions are assigned as plain text by render().
export function panelTemplate() {
	return `
		<div class="call-bar">
			<button type="button" id="call-toggle" aria-controls="call-body" aria-expanded="false">
				${icon('wave')}<span id="call-summary" role="status"></span>${icon('expand')}
			</button>
			<button type="button" id="call-mini" data-tip="meeting">
				<video playsinline muted autoplay disablepictureinpicture hidden></video><span></span><bdi></bdi>
			</button>
			<div id="call-heading">
				<bdi id="call-room"></bdi>
				<span id="call-secure" data-tip="security">${icon('shield')}<span>PQ</span></span>
				<time id="call-time"></time>
			</div>
			<span id="call-reconnect" hidden data-call-label="reconnecting"></span>
			<div id="call-layout">
				${button('focus', 'grid', 'grid')}
				${button('speaker', 'focus', 'speaker')}
				${button('present', 'share', 'present')}
			</div>
			${button('full', 'fullscreen', 'fullscreenMeeting')}
			<button type="button" id="call-people" data-tip="people">${icon('people')}<span id="call-count"></span><span id="call-requests" hidden></span></button>
		</div>
		<div id="call-error" role="alert"></div>
		<div id="call-notice" role="status"></div>
		<div id="call-mute-request" class="call-actions" hidden>
			<span data-call-label="muteRequested"></span>
			${button('mute-accept', null, 'mute', true)}${button('mute-ignore', null, 'ignore', true)}
		</div>
		${button('play', null, 'play', true)}
		<div id="call-body" hidden>
			${setup}
			<div id="call-stage">
				${presentation}
				<div id="call-grid"></div>
			</div>
		</div>
		<p id="call-transcript" role="status"></p>
		${toolbar}
		${dialog('devices-dialog', 'devices', settings)}
		${dialog('sharing-dialog', 'shareOptions', shareOptions)}
		${dialog('caption-dialog', 'captions', captions)}
		${dialog('reaction-dialog', 'reactions', `<div id="call-reactions">${['👍', '👏', '❤️', '😂', '🎉', '🤔'].map((emoji) => `<button type="button">${emoji}</button>`).join('')}</div>`)}
	`;
}
