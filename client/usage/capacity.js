// Decimal GB per hour per kbps. Count outgoing copies to receivers, not
// publications, code-signaling traffic, or a sender's own preview.
const GB_PER_KBPS_HOUR = 3600 / 8 / 1e6;
export const scenarios = ['audio', 'presenter', 'gallery', 'speaker', 'screen', 'dual', 'combined'];
export const groupSizes = [2, 3, 4, 6, 8, 10, 12, 16];

export function meetingRate(transport, people, scenario, rates) {
	if (
		!['direct', 'relay', 'sfu'].includes(transport) ||
		!scenarios.includes(scenario) ||
		!Number.isInteger(people) ||
		people < 2
	)
		return null;
	const sfu = transport === 'sfu';
	const limit = sfu ? 16 : scenario === 'audio' ? 12 : 4;
	if (people > limit) return null;
	if (transport === 'direct') return 0;
	const others = people - 1;
	const pairs = people * others;
	let cameras = 0;
	if (scenario === 'presenter') cameras = others;
	if (scenario === 'gallery' || scenario === 'combined') cameras = pairs;
	// Speaker view limits remote subscriptions at the SFU. Hiding tiles in a
	// pairwise layout does not in itself remove their network traffic.
	if (scenario === 'speaker') cameras = sfu ? people : pairs;
	const screens = scenario === 'dual' ? 2 : ['screen', 'combined'].includes(scenario) ? 1 : 0;
	const kbps = pairs * rates.voice + cameras * rates.camera + screens * others * rates.screen;
	return kbps * GB_PER_KBPS_HOUR * (1 + rates.overhead / 100);
}

// Screen shares and camera layouts both require a video-capable seat.
export function cloudLimitGB(data, scenario) {
	const total = data.mode === 'hybrid' ? Math.min(900, data.stopGB) : data.stopGB;
	return scenario === 'audio' ? total : Math.min(total, data.videoStopGB ?? total);
}

export function estimate(data, transport, people, scenario, rates, sessions, minutes) {
	const rate = meetingRate(transport, people, scenario, rates);
	if (rate === null) return null;
	const account = (data.account.turnBytes + data.account.sfuBytes) / 1e9;
	const site = (data.site.turnBytes + data.site.sfuBytes) / 1e9;
	const paused = data.blocked || (scenario !== 'audio' && data.videoBlocked);
	const safe = paused ? 0 : Math.max(0, cloudLimitGB(data, scenario) - account);
	const free = Math.max(0, data.includedGB - account);
	const additional = (rate * sessions * minutes) / 60;
	return {
		rate,
		safe,
		free,
		additional,
		safeHours: rate === 0 ? Infinity : safe / rate,
		freeHours: rate === 0 ? Infinity : free / rate,
		complete: rate === 0 ? Infinity : Math.floor((safe * 60) / (rate * minutes)),
		siteAfter: site + additional,
		accountAfter: account + additional,
		exceeds: rate > 0 && (additional > safe || safe === 0),
	};
}
