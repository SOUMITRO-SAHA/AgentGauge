import { githubCache } from './github-cache';

const REPO = 'SOUMITRO-SAHA/AgentGauge';
const API = 'https://api.github.com';

export interface GithubRelease {
	tag: string;
	name: string;
	publishedAt: string;
	htmlUrl: string;
	assets: string[];
}

export interface GithubSnapshot {
	fetchedAt: string;
	stars: number | null;
	forks: number | null;
	release: GithubRelease | null;
	source: 'live' | 'cache';
}

interface RepoPayload {
	stargazers_count?: unknown;
	forks_count?: unknown;
}

interface ReleasePayload {
	tag_name?: unknown;
	name?: unknown;
	published_at?: unknown;
	html_url?: unknown;
	prerelease?: unknown;
	draft?: unknown;
	assets?: unknown;
}

let pending: Promise<GithubSnapshot> | null = null;

/**
 * Public repository stats and the latest stable release.
 * A failed or malformed response falls back to the committed snapshot.
 */
export function loadGithubSnapshot(): Promise<GithubSnapshot> {
	if (import.meta.env.PUBLIC_AGENTGAUGE_GITHUB_OFFLINE === '1') {
		return Promise.resolve(cachedSnapshot());
	}
	pending ??= fetchSnapshot();
	return pending;
}

export function parseGithubPayload(
	repo: RepoPayload,
	release: ReleasePayload,
	fetchedAt: string,
): GithubSnapshot | null {
	if (!isCount(repo.stargazers_count) || !isCount(repo.forks_count)) return null;
	const parsedRelease = parseRelease(release);
	if (!parsedRelease) return null;
	return {
		fetchedAt,
		stars: repo.stargazers_count,
		forks: repo.forks_count,
		release: parsedRelease,
		source: 'live',
	};
}

export function releaseAssetUrl(tag: string, asset: string): string {
	return `https://github.com/${REPO}/releases/download/${tag}/${asset}`;
}

export function formatUtcDate(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return new Intl.DateTimeFormat('en-GB', {
		day: 'numeric',
		month: 'short',
		year: 'numeric',
		timeZone: 'UTC',
	}).format(date);
}

export function cachedSnapshot(): GithubSnapshot {
	return {
		fetchedAt: githubCache.fetchedAt,
		stars: githubCache.stars,
		forks: githubCache.forks,
		release: {
			tag: githubCache.release.tag,
			name: githubCache.release.name,
			publishedAt: githubCache.release.publishedAt,
			htmlUrl: githubCache.release.htmlUrl,
			assets: [...githubCache.release.assets],
		},
		source: 'cache',
	};
}

function parseRelease(release: ReleasePayload): GithubRelease | null {
	if (release.draft === true || release.prerelease === true) return null;
	if (typeof release.tag_name !== 'string' || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) return null;
	if (typeof release.published_at !== 'string' || Number.isNaN(Date.parse(release.published_at))) return null;
	if (
		typeof release.html_url !== 'string' ||
		!release.html_url.startsWith(`https://github.com/${REPO}/releases/tag/`)
	) {
		return null;
	}
	if (!Array.isArray(release.assets)) return null;
	const assets = release.assets.flatMap((asset) => {
		if (typeof asset !== 'object' || asset === null || !('name' in asset)) return [];
		const name = asset.name;
		return typeof name === 'string' && name.length > 0 ? [name] : [];
	});
	const name = typeof release.name === 'string' && release.name.length > 0 ? release.name : release.tag_name;
	return {
		tag: release.tag_name,
		name,
		publishedAt: release.published_at,
		htmlUrl: release.html_url,
		assets,
	};
}

function isCount(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

async function fetchSnapshot(): Promise<GithubSnapshot> {
	try {
		const headers = {
			Accept: 'application/vnd.github+json',
			'User-Agent': 'AgentGauge-website',
		};
		const [repoResponse, releaseResponse] = await Promise.all([
			fetch(`${API}/repos/${REPO}`, { headers, signal: AbortSignal.timeout(5000) }),
			fetch(`${API}/repos/${REPO}/releases/latest`, { headers, signal: AbortSignal.timeout(5000) }),
		]);
		if (!repoResponse.ok || !releaseResponse.ok) return cachedSnapshot();
		const parsed = parseGithubPayload(
			(await repoResponse.json()) as RepoPayload,
			(await releaseResponse.json()) as ReleasePayload,
			new Date().toISOString(),
		);
		return parsed ?? cachedSnapshot();
	} catch {
		return cachedSnapshot();
	}
}
