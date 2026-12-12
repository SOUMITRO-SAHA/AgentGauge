//! The background stats refresh: keep stored history current without the
//! Stats screen asking.
//!
//! One tick fetches every provider's account reading and local scan through
//! the same read-only paths the screen uses, and writes each through to the
//! stats store — so history accumulates while the app sits open, and a cold
//! start renders from storage instead of from the slowest provider. For
//! Z.AI, whose endpoint refuses spans over 31 days, the tick also walks the
//! backfill cursor backwards in 30-day chunks until the retention floor.
//!
//! Nothing here sends: every fetch is a read. The loop's drivers live in the
//! composition root — a GUI thread when no external service owns polling,
//! the headless service loop otherwise — so exactly one process ticks.

#[cfg(test)]
use std::sync::Arc;

use crate::shared::clock;
#[cfg(test)]
use crate::shared::database::Database;
use crate::shared::domain::{AccountUsage, LocalUsage, ProviderKind};
use crate::shared::error::Error;
use crate::shared::stats_store::{ReadingInput, StatsStore, RETENTION_DAYS};

/// How often a tick runs. History granularity is a day, so hourly freshness
/// is plenty and keeps provider reads rare.
pub const REFRESH_INTERVAL_SECS: u64 = 3_600;

/// Backfill chunks one tick may walk. A first run over two years is about
/// twenty-five 30-day chunks; capping per tick spreads that over the first
/// few hours instead of bursting a month of requests at sign-in.
const MAX_BACKFILL_CHUNKS_PER_TICK: usize = 6;

const DAY_MS: i64 = 86_400_000;

/// One refresh round over `kinds`: fresh reads written through, then the
/// Z.AI backfill walk advanced by at most
/// [`MAX_BACKFILL_CHUNKS_PER_TICK`] chunks.
///
/// Fetches are injected closures — the composition root wires the provider
/// registry, tests wire fakes — so the recording and walking logic is proven
/// without a network or a live account. Every failure is logged and skipped:
/// one provider being down never blocks the others, and a failed chunk is
/// simply retried next tick, cursor unmoved.
pub fn tick<F, G, L>(
    stats: &StatsStore,
    kinds: &[ProviderKind],
    now_ms: i64,
    fetch_account: F,
    fetch_ranged: G,
    fetch_local: L,
) where
    F: Fn(ProviderKind) -> Result<AccountUsage, Error>,
    G: Fn(ProviderKind, i64, i64) -> Result<AccountUsage, Error>,
    L: Fn(ProviderKind) -> Option<LocalUsage>,
{
    for kind in kinds {
        record_fresh(stats, *kind, now_ms, &fetch_account, &fetch_local);
    }
    if kinds.contains(&ProviderKind::Zai) {
        backfill_zai(stats, now_ms, &fetch_ranged);
    }
}

/// Writes one provider's fresh readings through, exactly as the Stats screen's
/// own reads do — including a local reading embedded in the account answer,
/// stamped with that answer's fetch time rather than this tick's.
fn record_fresh<F, L>(
    stats: &StatsStore,
    kind: ProviderKind,
    now_ms: i64,
    fetch_account: &F,
    fetch_local: &L,
) where
    F: Fn(ProviderKind) -> Result<AccountUsage, Error>,
    L: Fn(ProviderKind) -> Option<LocalUsage>,
{
    match fetch_account(kind) {
        Ok(usage) => {
            if let Err(error) = stats.record_account_usage(kind, &usage) {
                log::warn!(
                    "stats refresh could not store account usage for {}: {}",
                    kind.as_str(),
                    error.message
                );
            }
            if let Some(local) = usage.local.as_ref() {
                let _ = store_local(stats, kind, local, usage.fetched_at);
            }
        }
        Err(error) => {
            log::warn!(
                "stats refresh account read failed for {}: {}",
                kind.as_str(),
                error.message
            );
        }
    }

    if let Some(local) = fetch_local(kind) {
        let _ = store_local(stats, kind, &local, now_ms);
    }
}

fn store_local(
    stats: &StatsStore,
    kind: ProviderKind,
    local: &LocalUsage,
    fetched_at: i64,
) -> Result<(), Error> {
    stats
        .record_local_usage(kind, local, fetched_at)
        .map(|_| ())
        .inspect_err(|error| {
            log::warn!(
                "stats refresh could not store local usage for {}: {}",
                kind.as_str(),
                error.message
            );
        })
}

/// Walks Z.AI's backfill cursor backwards in 30-day chunks.
///
/// The cursor is the store's own bookkeeping: every recorded chunk moves the
/// oldest stored day back, and recording re-derives the cursor from it. A
/// chunk over a span with no activity stores nothing, so the walk advances
/// the cursor explicitly rather than re-asking for the same empty span every
/// tick. Chunk readings are recorded without their headline and window
/// figures — those describe the provider's trailing window, which the fresh
/// read owns, and an older chunk must never overwrite them.
fn backfill_zai<G>(stats: &StatsStore, now_ms: i64, fetch_ranged: &G)
where
    G: Fn(ProviderKind, i64, i64) -> Result<AccountUsage, Error>,
{
    use crate::shared::stats_store::StatsSource;

    let floor = clock::utc_day(now_ms - RETENTION_DAYS * DAY_MS);
    for _ in 0..MAX_BACKFILL_CHUNKS_PER_TICK {
        let coverage = match stats.coverage(ProviderKind::Zai, StatsSource::Account) {
            Ok(coverage) => coverage,
            Err(error) => {
                log::warn!("stats refresh could not read coverage: {}", error.message);
                return;
            }
        };
        let Some(cursor) = coverage.backfill_cursor else {
            return;
        };
        if cursor.is_empty() || cursor < floor {
            return;
        }
        let Some(end_start) = clock::day_start_ms(&cursor) else {
            return;
        };
        let start_ms = end_start - (30 - 1) * DAY_MS;
        let end_ms = end_start + DAY_MS - 1;

        let usage = match fetch_ranged(ProviderKind::Zai, start_ms, end_ms) {
            Ok(usage) => usage,
            Err(error) => {
                log::warn!(
                    "stats refresh backfill chunk failed at {cursor}: {}",
                    error.message
                );
                return;
            }
        };

        let mut input = ReadingInput::from_account_usage(ProviderKind::Zai, &usage);
        input.headline_tokens = None;
        input.headline_requests = None;
        input.window_days = None;
        input.window_prompt_tokens = None;
        input.window_cached_tokens = None;
        input.window_hit_rate = None;

        if input.has_figures() {
            if let Err(error) = stats.record(input) {
                log::warn!(
                    "stats refresh could not store a backfill chunk at {cursor}: {}",
                    error.message
                );
                return;
            }
            // A chunk that only overlapped the frontier (its oldest new day
            // still inside this chunk's span) leaves the cursor short of the
            // chunk start; without this the same chunk repeats every tick.
            let start_day = clock::utc_day(start_ms);
            let after = match stats.coverage(ProviderKind::Zai, StatsSource::Account) {
                Ok(coverage) => coverage,
                Err(error) => {
                    log::warn!("stats refresh could not read coverage: {}", error.message);
                    return;
                }
            };
            if after
                .backfill_cursor
                .as_deref()
                .is_some_and(|position| position >= start_day.as_str())
            {
                let next = clock::utc_day(start_ms - DAY_MS);
                let next_cursor = (next >= floor).then_some(next);
                if let Err(error) = stats.advance_backfill_cursor(
                    ProviderKind::Zai,
                    StatsSource::Account,
                    next_cursor,
                    now_ms,
                ) {
                    log::warn!(
                        "stats refresh could not advance the backfill cursor: {}",
                        error.message
                    );
                    return;
                }
            }
        } else {
            let next = clock::utc_day(start_ms - DAY_MS);
            let next_cursor = (next >= floor).then_some(next);
            if let Err(error) = stats.advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                next_cursor,
                now_ms,
            ) {
                log::warn!(
                    "stats refresh could not advance the backfill cursor: {}",
                    error.message
                );
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::domain::{AccountUsageSummary, DailyUsageBucket, LocalDayUsage};
    use crate::shared::stats_store::StatsSource;
    use std::sync::Mutex;

    /// 2026-10-13T00:00:00Z: a UTC midnight, so day arithmetic lands on keys.
    const NOW: i64 = 1_791_849_600_000;

    fn store() -> StatsStore {
        StatsStore::new(Arc::new(
            Database::open_in_memory().expect("an in-memory database"),
        ))
    }

    fn account_usage(days: &[(&str, u64)]) -> AccountUsage {
        AccountUsage {
            fetched_at: NOW,
            summary: AccountUsageSummary::default(),
            daily_usage_buckets: days
                .iter()
                .map(|(day, tokens)| DailyUsageBucket {
                    start_date: day.to_string(),
                    tokens: Some(*tokens),
                })
                .collect(),
            models: Vec::new(),
            model_daily_usage: Vec::new(),
            cache_stats: None,
            local: None,
            window_days: None,
        }
    }

    fn local_usage(days: &[(&str, u64)]) -> LocalUsage {
        LocalUsage {
            models: Vec::new(),
            model_days: Vec::new(),
            projects: Vec::new(),
            days: days
                .iter()
                .map(|(day, tokens)| LocalDayUsage {
                    day: day.to_string(),
                    tokens: *tokens,
                })
                .collect(),
            session_days: Vec::new(),
            median_tokens_per_session: None,
            compactions: None,
            cost_usd: 0.0,
            unpriced_tokens: 0,
            sessions: 0,
            files_scanned: 0,
            files_unreadable: 0,
            files_compressed: 0,
            first_day: None,
            last_day: None,
        }
    }

    fn ranged_never() -> impl Fn(ProviderKind, i64, i64) -> Result<AccountUsage, Error> {
        |_, _, _| Ok(account_usage(&[]))
    }

    #[test]
    fn fresh_reads_are_recorded_for_both_lenses() {
        let stats = store();
        let usage = {
            let mut usage = account_usage(&[("2026-10-12", 100)]);
            usage.local = Some(local_usage(&[("2026-10-12", 77)]));
            usage
        };

        tick(
            &stats,
            &[ProviderKind::Zai],
            NOW,
            |_| Ok(usage.clone()),
            ranged_never(),
            |_| None,
        );

        let account = stats
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-13",
            )
            .expect("reads account");
        assert_eq!(account.days.len(), 1);
        assert_eq!(account.days[0].tokens, 100);

        let local = stats
            .range(
                ProviderKind::Zai,
                StatsSource::Local,
                "2026-10-01",
                "2026-10-13",
            )
            .expect("reads local");
        assert_eq!(local.days.len(), 1);
        assert_eq!(local.days[0].tokens, 77);
    }

    #[test]
    fn a_local_fetch_is_recorded_under_the_local_lens() {
        let stats = store();

        tick(
            &stats,
            &[ProviderKind::Codex],
            NOW,
            |_| Ok(account_usage(&[])),
            ranged_never(),
            |_| Some(local_usage(&[("2026-10-12", 55)])),
        );

        let local = stats
            .range(
                ProviderKind::Codex,
                StatsSource::Local,
                "2026-10-01",
                "2026-10-13",
            )
            .expect("reads local");
        assert_eq!(local.days.len(), 1);
        assert_eq!(local.days[0].tokens, 55);
    }

    #[test]
    fn one_providers_failure_never_blocks_another() {
        let stats = store();

        tick(
            &stats,
            &[ProviderKind::Zai, ProviderKind::Codex],
            NOW,
            |kind| match kind {
                ProviderKind::Codex => Ok(account_usage(&[("2026-10-12", 9)])),
                _ => Err(Error::provider_error("down")),
            },
            ranged_never(),
            |_| None,
        );

        let codex = stats
            .range(
                ProviderKind::Codex,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-13",
            )
            .expect("reads codex");
        assert_eq!(codex.days.len(), 1);
        assert_eq!(codex.days[0].tokens, 9);
    }

    fn seed_backfill_frontier(stats: &StatsStore) -> String {
        let seed_day = clock::utc_day(NOW - 40 * DAY_MS);
        stats
            .record(ReadingInput {
                days: vec![crate::shared::stats_store::DayStat {
                    day: seed_day.clone(),
                    tokens: 5,
                    ..Default::default()
                }],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("seeds");
        seed_day
    }

    #[test]
    fn backfill_walks_backwards_in_chunks_until_the_floor() {
        let stats = store();
        let seed_day = seed_backfill_frontier(&stats);
        let floor = clock::utc_day(NOW - RETENTION_DAYS * DAY_MS);
        let calls: Arc<Mutex<Vec<(i64, i64)>>> = Arc::new(Mutex::new(Vec::new()));

        for _ in 0..200 {
            let before = calls.lock().expect("lock").len();
            let ranged_calls = Arc::clone(&calls);
            tick(
                &stats,
                &[ProviderKind::Zai],
                NOW,
                |_| Ok(account_usage(&[])),
                move |_, from_ms, to_ms| {
                    ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                    let mut usage = account_usage(&[]);
                    usage.daily_usage_buckets.push(DailyUsageBucket {
                        start_date: clock::utc_day(from_ms),
                        tokens: Some(5),
                    });
                    Ok(usage)
                },
                |_| None,
            );
            if calls.lock().expect("lock").len() == before {
                break;
            }
        }

        let calls = calls.lock().expect("lock");
        assert!(!calls.is_empty(), "the walk must ask for older windows");
        assert!(
            calls.len() <= 30,
            "two years in 30-day chunks is at most ~25 asks, got {}",
            calls.len()
        );
        for (from_ms, to_ms) in calls.iter() {
            assert!(
                to_ms - from_ms <= 30 * DAY_MS,
                "every chunk stays inside the vendor span limit"
            );
        }
        for pair in calls.windows(2) {
            assert!(
                pair[1].1 < pair[0].1,
                "each chunk ends before the previous one begins"
            );
        }

        let coverage = stats
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert!(
            matches!(coverage.backfill_cursor.as_deref(), None | Some("")),
            "the walk is done (data reached the floor, or the sentinel marks it): {:?}",
            coverage.backfill_cursor
        );
        let first = coverage.first_day.expect("frontier stored");
        assert!(first.as_str() >= floor.as_str(), "nothing older is kept");
        assert!(
            first.as_str() < seed_day.as_str(),
            "history reached back past the seed day"
        );
    }

    #[test]
    fn backfill_progress_survives_the_next_ticks_fresh_record() {
        let stats = store();
        let seed_day = seed_backfill_frontier(&stats);
        let calls: Arc<Mutex<Vec<(i64, i64)>>> = Arc::new(Mutex::new(Vec::new()));

        for _ in 0..2 {
            let ranged_calls = Arc::clone(&calls);
            tick(
                &stats,
                &[ProviderKind::Zai],
                NOW,
                |_| {
                    let mut usage = account_usage(&[]);
                    usage.daily_usage_buckets.push(DailyUsageBucket {
                        start_date: clock::utc_day(NOW - DAY_MS),
                        tokens: Some(9),
                    });
                    Ok(usage)
                },
                move |_, from_ms, to_ms| {
                    ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                    Ok(account_usage(&[]))
                },
                |_| None,
            );
        }

        let calls = calls.lock().expect("lock");
        assert_eq!(
            calls.len(),
            MAX_BACKFILL_CHUNKS_PER_TICK * 2,
            "each tick walks its chunk cap past the empty span"
        );
        assert_eq!(
            calls[MAX_BACKFILL_CHUNKS_PER_TICK].1,
            calls[0].1 - 6 * 30 * DAY_MS,
            "the second tick continues where the first stopped, got {}",
            calls[MAX_BACKFILL_CHUNKS_PER_TICK].1 - calls[0].1
        );
        let _ = seed_day;
    }

    #[test]
    fn a_chunk_that_only_overlap_the_frontier_still_advances_the_walk() {
        let stats = store();
        let seed_day = seed_backfill_frontier(&stats);
        let calls: Arc<Mutex<Vec<(i64, i64)>>> = Arc::new(Mutex::new(Vec::new()));
        let ranged_calls = Arc::clone(&calls);

        tick(
            &stats,
            &[ProviderKind::Zai],
            NOW,
            |_| Ok(account_usage(&[])),
            move |_, from_ms, to_ms| {
                ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                let mut usage = account_usage(&[]);
                usage.daily_usage_buckets.push(DailyUsageBucket {
                    start_date: clock::utc_day(to_ms),
                    tokens: Some(5),
                });
                Ok(usage)
            },
            |_| None,
        );

        assert_eq!(
            calls.lock().expect("lock").len(),
            MAX_BACKFILL_CHUNKS_PER_TICK
        );
        let coverage = stats
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        let expected_cursor = clock::utc_day(
            clock::day_start_ms(&seed_day).expect("a real day")
                - DAY_MS
                - MAX_BACKFILL_CHUNKS_PER_TICK as i64 * 30 * DAY_MS,
        );
        assert_eq!(
            coverage.backfill_cursor.as_deref(),
            Some(expected_cursor.as_str()),
            "each chunk advanced a full span despite moving the frontier a day"
        );
    }

    #[test]
    fn a_completed_walk_is_not_rewalked_on_later_ticks() {
        let stats = store();
        seed_backfill_frontier(&stats);
        let calls: Arc<Mutex<Vec<(i64, i64)>>> = Arc::new(Mutex::new(Vec::new()));

        let mut completed = false;
        for _ in 0..20 {
            let before = calls.lock().expect("lock").len();
            let ranged_calls = Arc::clone(&calls);
            tick(
                &stats,
                &[ProviderKind::Zai],
                NOW,
                |_| {
                    let mut usage = account_usage(&[]);
                    usage.daily_usage_buckets.push(DailyUsageBucket {
                        start_date: clock::utc_day(NOW - DAY_MS),
                        tokens: Some(9),
                    });
                    Ok(usage)
                },
                move |_, from_ms, to_ms| {
                    ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                    Ok(account_usage(&[]))
                },
                |_| None,
            );
            if calls.lock().expect("lock").len() == before {
                completed = true;
                break;
            }
        }
        assert!(completed, "the walk must reach the floor and stop asking");

        let settled = calls.lock().expect("lock").len();
        for _ in 0..3 {
            let ranged_calls = Arc::clone(&calls);
            tick(
                &stats,
                &[ProviderKind::Zai],
                NOW,
                |_| {
                    let mut usage = account_usage(&[]);
                    usage.daily_usage_buckets.push(DailyUsageBucket {
                        start_date: clock::utc_day(NOW - DAY_MS),
                        tokens: Some(9),
                    });
                    Ok(usage)
                },
                move |_, from_ms, to_ms| {
                    ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                    Ok(account_usage(&[]))
                },
                |_| None,
            );
        }
        assert_eq!(
            calls.lock().expect("lock").len(),
            settled,
            "later ticks must not re-walk a completed backfill"
        );
    }

    #[test]
    fn empty_chunks_advance_the_cursor_without_storing_rows() {
        let stats = store();
        let seed_day = seed_backfill_frontier(&stats);
        let calls: Arc<Mutex<Vec<(i64, i64)>>> = Arc::new(Mutex::new(Vec::new()));
        let ranged_calls = Arc::clone(&calls);

        tick(
            &stats,
            &[ProviderKind::Zai],
            NOW,
            |_| Ok(account_usage(&[])),
            move |_, from_ms, to_ms| {
                ranged_calls.lock().expect("lock").push((from_ms, to_ms));
                Ok(account_usage(&[]))
            },
            |_| None,
        );

        assert_eq!(
            calls.lock().expect("lock").len(),
            MAX_BACKFILL_CHUNKS_PER_TICK,
            "one tick walks at most the chunk cap"
        );
        let coverage = stats
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(
            coverage.first_day.as_deref(),
            Some(seed_day.as_str()),
            "empty chunks store nothing"
        );
        let expected_cursor = clock::utc_day(
            clock::day_start_ms(&seed_day).expect("a real day")
                - DAY_MS
                - MAX_BACKFILL_CHUNKS_PER_TICK as i64 * 30 * DAY_MS,
        );
        assert_eq!(
            coverage.backfill_cursor.as_deref(),
            Some(expected_cursor.as_str())
        );
    }
}
