import { expect, it } from 'bun:test';

import { formatUtcDate, parseGithubPayload, releaseAssetUrl } from './github';

const repo = { stargazers_count: 0, forks_count: 0 };
const release = {
	tag_name: 'v0.3.0',
	name: 'AgentGauge v0.3.0',
	published_at: '2026-11-28T14:42:36Z',
	html_url: 'https://github.com/SOUMITRO-SAHA/AgentGauge/releases/tag/v0.3.0',
	draft: false,
	prerelease: false,
	assets: [{ name: 'AgentGauge-universal.dmg' }],
};

it('keeps a zero star count instead of dropping the snapshot', () => {
	const snapshot = parseGithubPayload(repo, release, '2026-12-04T00:00:00Z');
	expect(snapshot?.stars).toBe(0);
	expect(snapshot?.forks).toBe(0);
	expect(snapshot?.release?.tag).toBe('v0.3.0');
});

it('rejects drafts, prereleases, and malformed counts', () => {
	expect(parseGithubPayload(repo, { ...release, prerelease: true }, '2026-12-04T00:00:00Z')).toBeNull();
	expect(parseGithubPayload({ stargazers_count: -1, forks_count: 0 }, release, '2026-12-04T00:00:00Z')).toBeNull();
	expect(parseGithubPayload(repo, { ...release, tag_name: 'nightly' }, '2026-12-04T00:00:00Z')).toBeNull();
});

it('builds asset URLs from the tag and filename', () => {
	expect(releaseAssetUrl('v0.3.0', 'AgentGauge-universal.dmg')).toBe(
		'https://github.com/SOUMITRO-SAHA/AgentGauge/releases/download/v0.3.0/AgentGauge-universal.dmg',
	);
});

it('formats release dates in UTC', () => {
	expect(formatUtcDate('2026-11-28T14:42:36Z')).toBe('28 Nov 2026');
});
