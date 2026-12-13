/**
 * Parses an environment-configured timeout budget in milliseconds.
 *
 * Returns `fallbackMs` whenever `raw` is unset, empty, non-numeric, or not
 * strictly positive so an empty env var never collapses a timeout to `0` or
 * `NaN`.
 */
export function parsePositiveTimeout(raw: string | undefined, fallbackMs: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallbackMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}
