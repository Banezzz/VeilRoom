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
		<details id="call-policy">
			<summary>${icon('gear')} <span data-call-label="roomPolicy"></span>${icon('expand')}</summary>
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
		</details>
		<div class="call-admission">
			<div>
				<strong id="call-policy-summary"></strong>
				<p id="call-info"></p>
			</div>
			${button('request', null, 'request', true)}
		</div>
		<div id="call-ready">
			<div class="call-checks">
				${previewWindow}
				<div id="call-probes">
					${button('quick-mic', 'mic', 'quickMic', true)}
					${button('quick-speaker', 'speaker', 'quickSpeaker', true)}
					${button('quick-net', 'wifi', 'quickNetwork', true)}
				</div>
				<meter id="call-quick-volume" min="0" max="1" value="0" aria-label="Microphone" hidden></meter>
				<output class="call-mic-result" id="call-quick-mic-result" role="status"></output>
				<output id="call-test-result" role="status"></output>
			</div>
			<div class="call-ready-options">
				<label class="call-field" id="call-code">
					<span data-call-label="access"></span>
					<input type="password" id="call-access" autocomplete="off" spellcheck="false" aria-describedby="call-hint">
					<small id="call-hint" data-call-label="hint"></small>
				</label>
				<details id="call-network-advanced">
					<summary><span data-call-label="networkAdvanced"></span>${icon('expand')}</summary>
					<label class="call-check" id="call-measure-label"><input type="checkbox" id="call-measure" checked autocomplete="off"><span data-call-label="measure"></span></label>
					<label class="call-check" id="call-standby-label"><input type="checkbox" id="call-standby" checked autocomplete="off"><span data-call-label="standby"></span></label>
				</details>
				<strong class="call-preflight-title" data-call-label="test"></strong>
				<div class="call-input-switches">
					<label class="call-check"><input type="checkbox" id="call-start-muted" autocomplete="off">${icon('mic')}<span></span></label>
					<label class="call-check"><input type="checkbox" id="call-video" autocomplete="off">${icon('camera')}<span></span></label>
				</div>
				${check('listen', 'listen')}
				${check('preblur', 'blur')}
				<small id="call-view-only" data-call-label="viewOnly" hidden></small>
			</div>
		</div>
		<small class="call-security">${icon('shield')} <span data-call-label="encryption"></span></small>
	</div>
	<div id="call-join-footer" hidden>
		<label class="call-check" id="call-warning">
			<input type="checkbox" id="call-consent" autocomplete="off">
			<span data-call-label="consent"></span>
		</label>
		<small id="call-join-hint" role="status" hidden></small>
		<div class="call-actions call-start">
			${button('setup-devices', 'gear', 'devices', true)}
			<button type="button" id="call-join" disabled></button>
		</div>
	</div>`;

const toolbar = `
	<div id="call-bottom">
		<small id="call-watch-only" data-call-label="viewOnly" hidden></small>
		<div id="call-share-bar" class="call-actions" hidden>
			<strong id="call-share-state"></strong>
			<div id="call-delivery"></div>
			${button('pause', null, 'pause', true)}
			${button('replace', null, 'move', true)}
			${button('stop-share', null, 'shareOff', true)}
		</div>
		<div class="call-toolbar" role="group">
			<div id="call-controls">
				${button('mute', 'mic', 'mute', true)}
				${button('camera', 'camera', 'camera', true)}
				${button('flip', 'switch', 'facing')}
				<div class="call-split">
					${button('share', 'share', 'share')}
					${button('share-options', 'expand', 'shareOptions')}
				</div>
				<div id="call-social">
					${button('hand', 'hand', 'hand', true)}
					${button('react', 'smile', 'reactions', true)}
				</div>
				<button type="button" id="call-chat" data-tip="chat">${icon('chat')}<span id="call-unread" hidden></span></button>
				${button('devices', 'gear', 'devices')}
			</div>
			${button('leave', 'leave', 'leave', true)}
		</div>
	</div>`;

const settings = `
	${deviceSettings}
	<div id="call-active-settings">
 <p id="call-live-summary" class="call-live-summary"></p>
		<div class="call-options">
			<label class="call-field">
				<span data-call-label="quality"></span>
				<select id="call-quality">
					${option('auto')}${option('low')}${option('standard', 'standardQuality')}${option('high')}
				</select>
			</label>
		</div>
		<div class="call-actions">${button('privacy', 'shield', 'privacyCenter', true)}${button('invite', null, 'invitePeople', true)}</div>
	</div>`;
const shareOptions = `
	<label class="call-field">
		<span data-call-label="preset"></span>
		<select id="call-preset">${option('text')}${option('slides')}${option('motion')}</select>
	</label>
	${check('share-audio', 'tabAudio')}
	${check('share-mask', 'mask')}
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
				${icon('wave')}<span id="call-summary" role="status"></span>
				<span id="call-back" data-call-label="backToChat" hidden></span>${icon('expand')}
			</button>
			<div id="call-heading">
				<bdi id="call-room"></bdi>
				<span id="call-secure" data-tip="security">${icon('shield')}<span>PQ</span></span>
				<time id="call-time"></time>
			</div>
			<span id="call-reconnect" hidden data-call-label="reconnecting"></span>
			<div id="call-layout">
				${button('immersive', 'duo', 'duo')}
				${button('focus', 'grid', 'grid')}
				${button('speaker', 'focus', 'speaker')}
				${button('present', 'share', 'present')}
				${button('zen', 'quiet', 'quiet')}
			</div>
			${button('full', 'fullscreen', 'fullscreenMeeting')}
			<button type="button" id="call-people" data-tip="people">${icon('people')}<span id="call-count"></span><span id="call-requests" hidden></span></button>
		</div>
		<div id="call-extra" class="call-options" hidden>
			${button('captions', 'cc', 'captions', true)}
			${button('board', 'board', 'board', true)}
			${button('save-data', 'wifi', 'saveData', true)}
			<small data-call-label="dataHint"></small>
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
