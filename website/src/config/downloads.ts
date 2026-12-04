export const DOWNLOADS_BASE_URL =
	'https://github.com/SOUMITRO-SAHA/AgentGauge/releases/latest/download';

export const UNIVERSAL_DMG = 'AgentGauge-universal.dmg';

export function downloadsAreAvailable(setting: string | undefined): boolean {
	return setting === 'true';
}

/**
 * Show macOS download actions when the site flag is on, or when a verified
 * release snapshot actually lists the stable universal DMG.
 */
export function macDownloadsVisible(
	setting: string | undefined,
	assets: readonly string[] | undefined,
): boolean {
	return downloadsAreAvailable(setting) || (assets?.includes(UNIVERSAL_DMG) ?? false);
}
