// Use the bundled, content-addressed catalog only when the picker is opened.
// The picker needs a small read API. Keep skin tone and favorites in memory.
import { digest } from './release-proof.js';

export function emojiCatalog({ source, sha256 }) {
	const counts = new Map();
	let tone = 0;
	const rows = [];
	const byCode = new Map();
	const words = (value) =>
		value
			.toLowerCase()
			.split(/[\s_]+/)
			.filter(Boolean);
	const tokens = new Map();
	let loading;
	async function load() {
		const response = await fetch(source, {
			mode: 'same-origin',
			credentials: 'omit',
			redirect: 'error',
			cache: 'no-store',
			referrerPolicy: 'no-referrer',
		});
		if (!response.ok) throw Error('Emoji data unavailable');
		const bytes = await response.arrayBuffer();
		if ((await digest(bytes)) !== sha256) throw Error('Emoji data mismatch');
		for (const { emoji, skins, ...fields } of JSON.parse(new TextDecoder().decode(bytes))) {
			const entry = {
				...fields,
				unicode: emoji,
				skins: skins?.map(({ emoji, ...skin }) => ({ ...skin, unicode: emoji })),
			};
			const { annotation, tags = [], shortcodes = [], emoticon } = fields;
			tokens.set(entry, words([annotation, ...tags, ...shortcodes, emoticon, emoji].join(' ')));
			byCode.set(emoji, entry);
			rows.push(entry);
		}
		rows.sort((a, b) => a.order - b.order);
	}
	return {
		locale: 'en',
		dataSource: source,
		ready() {
			return (loading ??= load().catch((error) => {
				this.failed = true;
				throw error;
			}));
		},
		getEmojiByGroup: (group) => rows.filter((entry) => entry.group === group),
		getEmojiByUnicodeOrName: (code) => byCode.get(code),
		getEmojiBySearchQuery(query) {
			const terms = words(query);
			return rows.filter((entry) =>
				terms.every((term) => tokens.get(entry).some((word) => word.startsWith(term)))
			);
		},
		getPreferredSkinTone: () => tone,
		setPreferredSkinTone(value) {
			tone = value;
		},
		incrementFavoriteEmojiCount(code) {
			counts.set(code, (counts.get(code) || 0) + 1);
		},
		getTopFavoriteEmoji(n) {
			return [...counts.keys()]
				.sort((a, b) => counts.get(b) - counts.get(a))
				.slice(0, n)
				.map((code) => byCode.get(code));
		},
		async close() {
			counts.clear();
		},
	};
}
