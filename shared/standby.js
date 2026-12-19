// Private SFU admission estimates, shared by the scheduler and operator panel.
// Large rooms keep extra repair capacity before taking a second reserve.
export function standbySeats(report, secondLarge = false) {
	const fraction = secondLarge ? 0.6 : 0.75;
	if (
		!report?.verified ||
		!report.current?.measured ||
		!report.ok ||
		report.maintenance ||
		!report.sfu ||
		report.exhausted ||
		report.originExhausted ||
		report.state !== 'active' ||
		report.originState === 'off' ||
		report.originState === 'drain' ||
		!(report.load < (secondLarge ? 0.55 : 0.7))
	)
		return 0;
	const count = Math.floor(
		Math.min(
			(report.maxSessions * fraction - report.sessions) / 2,
			(report.capacity * fraction - report.mbps) / 3
		)
	);
	return Number.isFinite(count) ? Math.max(0, count) : 0;
}
