import { expect, it } from 'vitest';
import { liveSummary } from '../../client/js/call-insights.js';

const participant = (rtt, bitrate, uplink) => ({ quality: { rtt, bitrate, uplink } });

it.each(['direct', 'relay'])(
	'adds independent %s upload rates while diagnosing the worst path',
	(mode) => {
		const participants = [participant(250, 66, 65), participant(80, 77, 71)];
		const summary = liveSummary({ mode, participants }, false);
		expect(summary).toContain('RTT 250 ms');
		expect(summary).toContain('Download 143 kbps');
		expect(summary).toContain('Upload 136 kbps');
	}
);

it('counts the shared SFU publisher once across multiple subscribers', () => {
	const participants = [participant(14, 80, 180), participant(44, 60, 180)];
	expect(liveSummary({ mode: 'sfu', participants }, false)).toContain(
		'Download 140 kbps · Upload 180 kbps'
	);
});
