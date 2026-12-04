/**
 * Last successful public GitHub read, used when the API is unreachable at build time.
 * Live builds replace it. Counts stay at whatever GitHub returned, including zero.
 */
export const githubCache = {
	fetchedAt: '2026-12-04T09:37:59Z',
	stars: 0,
	forks: 0,
	release: {
		tag: 'v0.3.0',
		name: 'AgentGauge v0.3.0',
		publishedAt: '2026-11-28T14:42:36Z',
		htmlUrl: 'https://github.com/SOUMITRO-SAHA/AgentGauge/releases/tag/v0.3.0',
		assets: [
			'AgentGauge-0.3.0-Apple-Silicon-arm64.dmg',
			'AgentGauge-0.3.0-Apple-Silicon-arm64.dmg.sha256',
			'AgentGauge-0.3.0-Intel-x86_64.dmg',
			'AgentGauge-0.3.0-Intel-x86_64.dmg.sha256',
			'AgentGauge-0.3.0-universal.dmg',
			'AgentGauge-0.3.0-universal.dmg.sha256',
			'AgentGauge-universal.dmg',
			'AgentGauge.app.tar.gz',
			'AgentGauge.app.tar.gz.sha256',
			'AgentGauge.app.tar.gz.sig',
			'latest-macos.json',
			'latest.json',
		],
	},
} as const;
