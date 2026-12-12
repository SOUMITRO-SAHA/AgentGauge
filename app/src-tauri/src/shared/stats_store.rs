//! Persisted usage statistics: one row per (provider, lens, UTC day).
//!
//! Why this exists: a cold start had nothing to show. Every figure on the Stats
//! tab came straight off a network read, so opening the app meant skeletons
//! until the slowest provider answered, and a provider that was down meant no
//! history at all. Storing each day's totals makes the database the thing the
//! screen renders from first, with the network a later correction.
//!
//! The shape is deliberately narrow. One row per provider, per *lens*, per UTC
//! day — nothing per fetch, nothing per session, no JSON blobs. A refresh that
//! re-reports a day therefore **corrects** that row instead of appending a
//! duplicate, which is what keeps the table bounded however often the app polls:
//! a year of hourly polling stores the same rows as a year of daily polling.
//!
//! The lens is part of the key, not a column to be filtered later, because the
//! two lenses are different quantities that must never be summed. `Account` is
//! what the provider's own API reports; `Local` is what the app derived from the
//! user's harness files. Codex publishes both at once, so a key without the lens
//! would silently double its token counts.
//!
//! Filtering lives here rather than in the renderer. Every read takes an
//! inclusive `[from, to]` day range and answers both the sparse series and the
//! aggregates the cards need, so a "90 days" view costs what a "today" view
//! costs no matter how much history is stored, and the renderer never receives a
//! row outside the range it asked for.
//!
//! Cost is never stored. Dollars are recomputed at read time from the tokens
//! here and the current price list, so a price-list correction reaches history
//! instead of being frozen into a row that can never be right twice.

use std::collections::BTreeMap;
use std::sync::Arc;

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::shared::clock;
use crate::shared::database::Database;
use crate::shared::domain::{AccountUsage, LocalUsage, ProviderKind};
use crate::shared::error::Error;

/// How many days of history is kept. A range older than this has been pruned,
/// so the UI must report its coverage rather than promise an empty decade.
pub const RETENTION_DAYS: i64 = 730;

/// Which lens a stored row came from.
///
/// Stored as the bare lowercase word so the value is readable in any SQL client,
/// and pinned by a `CHECK` so an unknown lens cannot be written at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StatsSource {
    /// What the provider's own API reported.
    Account,
    /// What the app derived from the user's own harness files.
    Local,
}

impl StatsSource {
    pub fn as_str(self) -> &'static str {
        match self {
            StatsSource::Account => "account",
            StatsSource::Local => "local",
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(value: &str) -> Option<Self> {
        match value {
            "account" => Some(StatsSource::Account),
            "local" => Some(StatsSource::Local),
            _ => None,
        }
    }
}

/// One provider-reported day for one lens.
///
/// Every counter but `tokens` is optional because providers genuinely differ:
/// Codex's account read counts no per-day requests and Kimi publishes no cache
/// split at all. `None` means "the provider did not report this" and must never
/// render as zero.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct DayStat {
    pub day: String,
    pub tokens: u64,
    pub requests: Option<u64>,
    pub prompt_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

/// One model's share of one day.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ModelDayStat {
    pub day: String,
    pub model_id: String,
    pub tokens: u64,
    pub requests: Option<u64>,
}

/// One day's session count, for the harness-session series.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SessionDayStat {
    pub day: String,
    pub sessions: u64,
}

/// Everything one refresh learned about a provider and lens.
///
/// Taken as a whole so a refresh is one transaction: a reader never sees a day
/// series from one fetch beside a coverage stamp from another.
#[derive(Debug, Clone)]
pub struct ReadingInput {
    pub provider: ProviderKind,
    pub source: StatsSource,
    /// Epoch ms of the fetch that produced this reading.
    pub fetched_at: i64,
    pub days: Vec<DayStat>,
    pub model_days: Vec<ModelDayStat>,
    pub session_days: Vec<SessionDayStat>,
    /// The prompt/cache figures a provider published for its **whole window**,
    /// kept beside the daily rows rather than inside one. They are a property of
    /// the window, not of any day, and the fallback when no day carries a split.
    pub window_prompt_tokens: Option<u64>,
    pub window_cached_tokens: Option<u64>,
    pub window_hit_rate: Option<f64>,
    /// The headline figure a provider reports for its whole window or lifetime.
    /// Never summed with the daily rows: Codex's is a lifetime figure beside a
    /// 43-day series.
    pub headline_tokens: Option<u64>,
    pub headline_requests: Option<u64>,
    /// How many days the provider's own window covers, when it reports one.
    pub window_days: Option<u64>,
}

impl ReadingInput {
    /// A reading with no figures yet — every provider, lens and day is required,
    /// so there is no honest default for them.
    pub fn new(provider: ProviderKind, source: StatsSource, fetched_at: i64) -> Self {
        Self {
            provider,
            source,
            fetched_at,
            days: Vec::new(),
            model_days: Vec::new(),
            session_days: Vec::new(),
            window_prompt_tokens: None,
            window_cached_tokens: None,
            window_hit_rate: None,
            headline_tokens: None,
            headline_requests: None,
            window_days: None,
        }
    }

    /// The stored form of one provider account reading.
    ///
    /// A bucket the provider left unreported (`tokens: None`) and a bucket dated
    /// with something that is not a day key store nothing: writing either would
    /// present an absence as a zero, or a row the schema must refuse and take
    /// the whole reading down with it. The cache split is a whole-window figure,
    /// so it lands in the window fields, never inside one day.
    pub fn from_account_usage(provider: ProviderKind, usage: &AccountUsage) -> Self {
        let mut input = Self::new(provider, StatsSource::Account, usage.fetched_at);
        input.days = usage
            .daily_usage_buckets
            .iter()
            .filter_map(|bucket| {
                let tokens = bucket.tokens?;
                if clock::day_start_ms(&bucket.start_date).is_some() {
                    Some(DayStat {
                        day: bucket.start_date.clone(),
                        tokens,
                        ..DayStat::default()
                    })
                } else {
                    None
                }
            })
            .collect();
        input.model_days = usage
            .model_daily_usage
            .iter()
            .filter(|model_day| clock::day_start_ms(&model_day.day).is_some())
            .map(|model_day| ModelDayStat {
                day: model_day.day.clone(),
                model_id: model_day.model_id.clone(),
                tokens: model_day.tokens,
                requests: None,
            })
            .collect();
        if let Some(cache) = &usage.cache_stats {
            input.window_prompt_tokens = Some(cache.prompt_tokens);
            input.window_cached_tokens = Some(cache.cached_prompt_tokens);
            input.window_hit_rate = cache.hit_rate;
        }
        input.headline_tokens = usage.summary.total_tokens;
        input.headline_requests = usage.summary.total_requests;
        input.window_days = usage.window_days;
        input
    }

    /// The stored form of one local harness reading.
    ///
    /// The local record carries no prompt/cache split per day, so those stay
    /// unreported rather than being estimated from a total that has none.
    pub fn from_local_usage(provider: ProviderKind, usage: &LocalUsage, fetched_at: i64) -> Self {
        let mut input = Self::new(provider, StatsSource::Local, fetched_at);
        input.days = usage
            .days
            .iter()
            .filter(|day| clock::day_start_ms(&day.day).is_some())
            .map(|day| DayStat {
                day: day.day.clone(),
                tokens: day.tokens,
                ..DayStat::default()
            })
            .collect();
        input.model_days = usage
            .model_days
            .iter()
            .filter(|model_day| clock::day_start_ms(&model_day.day).is_some())
            .map(|model_day| ModelDayStat {
                day: model_day.day.clone(),
                model_id: model_day.id.clone(),
                tokens: model_day.tokens,
                requests: None,
            })
            .collect();
        input.session_days = usage
            .session_days
            .iter()
            .filter(|session_day| clock::day_start_ms(&session_day.day).is_some())
            .map(|session_day| SessionDayStat {
                day: session_day.day.clone(),
                sessions: session_day.sessions,
            })
            .collect();
        input
    }

    /// Whether this reading carries any figure at all.
    ///
    /// Recording an empty one would stamp a fetch time and a coverage promise
    /// over stored history it never touched.
    pub fn has_figures(&self) -> bool {
        !self.days.is_empty()
            || !self.model_days.is_empty()
            || !self.session_days.is_empty()
            || self.headline_tokens.is_some()
            || self.headline_requests.is_some()
            || self.window_prompt_tokens.is_some()
            || self.window_cached_tokens.is_some()
    }
}

/// What is actually stored for a provider and lens.
///
/// `PartialEq` but not `Eq`: `window_hit_rate` is a vendor-published fraction, so
/// two coverages can differ in the last bit and still mean the same thing. Not
/// `Default` either — a coverage belongs to a provider and lens, and defaulting
/// those would attribute stored history to whichever provider sorts first.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub provider: ProviderKind,
    pub source: StatsSource,
    pub last_fetched_at: Option<i64>,
    /// The oldest and newest stored day, so the UI can say what a range can be
    /// filled from instead of implying every requested day exists.
    pub first_day: Option<String>,
    pub last_day: Option<String>,
    /// The oldest day not yet stored, for a provider that caps a single request's
    /// window and must be walked backwards in chunks.
    pub backfill_cursor: Option<String>,
    pub headline_tokens: Option<u64>,
    pub headline_requests: Option<u64>,
    pub window_days: Option<u64>,
    pub window_prompt_tokens: Option<u64>,
    pub window_cached_tokens: Option<u64>,
    pub window_hit_rate: Option<f64>,
}

impl Coverage {
    /// Nothing stored for this provider and lens yet — which is a real answer
    /// the UI can show, not a failure to read.
    pub fn empty(provider: ProviderKind, source: StatsSource) -> Self {
        Self {
            provider,
            source,
            last_fetched_at: None,
            first_day: None,
            last_day: None,
            backfill_cursor: None,
            headline_tokens: None,
            headline_requests: None,
            window_days: None,
            window_prompt_tokens: None,
            window_cached_tokens: None,
            window_hit_rate: None,
        }
    }
}

/// One row of the stored daily series.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayRow {
    pub day: String,
    pub tokens: u64,
    pub requests: Option<u64>,
    pub prompt_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub sessions: Option<u64>,
}

/// One row of the per-model daily series.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDayRow {
    pub day: String,
    pub model_id: String,
    pub tokens: u64,
    pub requests: Option<u64>,
}

/// A model's total across the queried range, summed by the database.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelTotal {
    pub model_id: String,
    pub tokens: u64,
    pub requests: Option<u64>,
}

/// Range totals, aggregated in SQL rather than by the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeTotals {
    pub tokens: u64,
    pub requests: Option<u64>,
    pub sessions: Option<u64>,
    pub peak_daily_tokens: Option<u64>,
    /// Prompt and cached totals across the range, for the cache card.
    pub prompt_tokens: Option<u64>,
    pub cached_tokens: Option<u64>,
}

/// Everything one range needs, answered in a single round trip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RangeReport {
    pub provider: ProviderKind,
    pub source: StatsSource,
    pub from: String,
    pub to: String,
    pub totals: RangeTotals,
    pub days: Vec<DayRow>,
    pub model_days: Vec<ModelDayRow>,
    pub models: Vec<ModelTotal>,
    pub coverage: Coverage,
}

/// The stored usage statistics, over the shared database.
pub struct StatsStore {
    database: Arc<Database>,
}

impl StatsStore {
    pub fn new(database: Arc<Database>) -> Self {
        Self { database }
    }

    /// Stores one provider reading, atomically, and prunes past retention.
    pub fn record(&self, input: ReadingInput) -> Result<Coverage, Error> {
        let conn = self.database.lock();
        let txn = conn
            .unchecked_transaction()
            .map_err(|err| storage_error("Could not store usage stats", err))?;

        for day in &input.days {
            upsert_day(&txn, input.provider, input.source, day)?;
        }
        for model_day in &input.model_days {
            upsert_model_day(&txn, input.provider, input.source, model_day)?;
        }
        for session_day in &input.session_days {
            upsert_session_day(&txn, input.provider, input.source, session_day)?;
        }
        // Prune before recording coverage, not after: coverage is read back from
        // the rows themselves, so recording it first would stamp a `first_day`
        // for a day this very write is about to delete.
        let floor = retention_floor(input.fetched_at);
        prune(&txn, &floor)?;
        refresh_coverage_bounds(&txn)?;
        record_coverage(&txn, &input)?;

        txn.commit()
            .map_err(|err| storage_error("Could not store usage stats", err))?;
        read_coverage(&conn, input.provider, input.source)
    }

    /// Deletes every stored day, model row, session row and coverage stamp.
    ///
    /// The user's deletion control for the local history this store keeps:
    /// live readings are untouched, and history simply rebuilds from future
    /// fetches. One transaction, so a reader never sees a half-cleared store.
    pub fn clear(&self) -> Result<(), Error> {
        let conn = self.database.lock();
        let txn = conn
            .unchecked_transaction()
            .map_err(|err| storage_error("Could not clear stored usage stats", err))?;
        for table in [
            "stats_day",
            "stats_model_day",
            "stats_session_day",
            "stats_coverage",
        ] {
            txn.execute(&format!("DELETE FROM {table}"), [])
                .map_err(|err| storage_error("Could not clear stored usage stats", err))?;
        }
        txn.commit()
            .map_err(|err| storage_error("Could not clear stored usage stats", err))
    }

    /// Stores one provider account reading, or nothing when it reported no
    /// figures at all.
    ///
    /// The write-through every successful account read passes through, so the
    /// stored history is exactly what the Stats screen was shown, corrected in
    /// place by the next read rather than appended to.
    pub fn record_account_usage(
        &self,
        provider: ProviderKind,
        usage: &AccountUsage,
    ) -> Result<Option<Coverage>, Error> {
        let input = ReadingInput::from_account_usage(provider, usage);
        if input.has_figures() {
            self.record(input).map(Some)
        } else {
            Ok(None)
        }
    }

    /// Stores one local harness reading under the local lens, or nothing when
    /// the scan found no figures at all.
    pub fn record_local_usage(
        &self,
        provider: ProviderKind,
        usage: &LocalUsage,
        fetched_at: i64,
    ) -> Result<Option<Coverage>, Error> {
        let input = ReadingInput::from_local_usage(provider, usage, fetched_at);
        if input.has_figures() {
            self.record(input).map(Some)
        } else {
            Ok(None)
        }
    }

    /// Reads one inclusive day range, filtered and aggregated by the database.
    pub fn range(
        &self,
        provider: ProviderKind,
        source: StatsSource,
        from: &str,
        to: &str,
    ) -> Result<RangeReport, Error> {
        // One deferred transaction for the whole report: the headless
        // service is another process on the same file, and without a
        // snapshot its commits could land between these SELECTs and tear
        // one report across two generations of rows.
        let mut conn = self.database.lock();
        let txn = conn
            .transaction()
            .map_err(|err| storage_error("Could not read usage stats", err))?;
        let key = rusqlite::params![provider.as_str(), source.as_str(), from, to,];

        let mut days = query_rows(
            &txn,
            "SELECT day, tokens, requests, prompt_tokens, cached_tokens, output_tokens
             FROM stats_day
             WHERE provider = ?1 AND source = ?2 AND day >= ?3 AND day <= ?4
             ORDER BY day",
            key,
            |row| {
                Ok(DayRow {
                    day: row.get(0)?,
                    tokens: read_u64(row, 1)?,
                    requests: read_opt_u64(row, 2)?,
                    prompt_tokens: read_opt_u64(row, 3)?,
                    cached_tokens: read_opt_u64(row, 4)?,
                    output_tokens: read_opt_u64(row, 5)?,
                    sessions: None,
                })
            },
        )?;

        let sessions = query_rows(
            &txn,
            "SELECT day, sessions FROM stats_session_day
             WHERE provider = ?1 AND source = ?2 AND day >= ?3 AND day <= ?4",
            key,
            |row| Ok((row.get::<_, String>(0)?, read_u64(row, 1)?)),
        )?;
        let sessions: BTreeMap<String, u64> = sessions.into_iter().collect();
        for day in &mut days {
            day.sessions = sessions.get(&day.day).copied();
        }

        let model_days = query_rows(
            &txn,
            "SELECT day, model_id, tokens, requests
             FROM stats_model_day
             WHERE provider = ?1 AND source = ?2 AND day >= ?3 AND day <= ?4
             ORDER BY day, model_id",
            key,
            |row| {
                Ok(ModelDayRow {
                    day: row.get(0)?,
                    model_id: row.get(1)?,
                    tokens: read_u64(row, 2)?,
                    requests: read_opt_u64(row, 3)?,
                })
            },
        )?;

        // Grouped here from the rows already fetched: a SQL SUM over the
        // range can overflow SQLite integers on individually-valid rows,
        // and the all-or-none requests rule reads the same either way.
        let mut grouped: BTreeMap<String, (u64, Option<u64>)> = BTreeMap::new();
        for row in &model_days {
            let entry = grouped.entry(row.model_id.clone()).or_insert((0, Some(0)));
            entry.0 = entry.0.saturating_add(row.tokens);
            entry.1 = match (entry.1, row.requests) {
                (Some(sum), Some(requests)) => Some(sum.saturating_add(requests)),
                _ => None,
            };
        }
        let mut models: Vec<ModelTotal> = grouped
            .into_iter()
            .map(|(model_id, (tokens, requests))| ModelTotal {
                model_id,
                tokens,
                requests,
            })
            .collect();
        models.sort_by(|left, right| {
            right
                .tokens
                .cmp(&left.tokens)
                .then_with(|| left.model_id.cmp(&right.model_id))
        });

        let totals = aggregate(&days, &sessions);
        let coverage = read_coverage(&txn, provider, source)?;
        txn.commit()
            .map_err(|err| storage_error("Could not read usage stats", err))?;

        Ok(RangeReport {
            provider,
            source,
            from: from.to_string(),
            to: to.to_string(),
            totals,
            days,
            model_days,
            models,
            coverage,
        })
    }

    /// What is stored, without reading a range.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn coverage(&self, provider: ProviderKind, source: StatsSource) -> Result<Coverage, Error> {
        read_coverage(&self.database.lock(), provider, source)
    }

    /// Moves the backfill walk to `cursor` without touching any stored day.
    ///
    /// A chunk that reported no days leaves no rows for `record` to re-derive
    /// the cursor from, so the walk advances explicitly instead of re-asking
    /// for the same empty span on every tick. `None` marks the walk complete
    /// (stored as the done sentinel, which later records preserve — a `None`
    /// column would be re-derived from the oldest day and resurrect the
    /// walk). The move is monotonic: concurrent writers and later advances
    /// can only push the cursor further back, never forward. Every other
    /// coverage field is left exactly as the last real reading recorded it.
    pub fn advance_backfill_cursor(
        &self,
        provider: ProviderKind,
        source: StatsSource,
        cursor: Option<String>,
        fetched_at: i64,
    ) -> Result<Coverage, Error> {
        let conn = self.database.lock();
        let floor = retention_floor(fetched_at);
        let existing: Option<String> = conn
            .query_row(
                "SELECT backfill_cursor FROM stats_coverage WHERE provider = ?1 AND source = ?2",
                rusqlite::params![provider.as_str(), source.as_str()],
                |row| row.get(0),
            )
            .optional()
            .map_err(|err| storage_error("Could not move the stats backfill cursor", err))?
            .flatten();
        let candidate = match cursor {
            Some(day) => day.max(floor.clone()),
            None => String::new(),
        };
        let merged = merge_cursor(existing, Some(candidate), &floor, true);
        conn.execute(
            "INSERT INTO stats_coverage (provider, source, last_fetched_at, backfill_cursor)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(provider, source) DO UPDATE SET
                 backfill_cursor = excluded.backfill_cursor,
                 last_fetched_at = excluded.last_fetched_at",
            rusqlite::params![provider.as_str(), source.as_str(), fetched_at, merged,],
        )
        .map_err(|err| storage_error("Could not move the stats backfill cursor", err))?;
        read_coverage(&conn, provider, source)
    }
}

/// How two cursor claims combine: the walk only ever moves backwards.
///
/// The empty string is the done sentinel — a completed walk stays completed
/// across fresh records, where a plain `None` would be re-derived from the
/// oldest stored day and resurrect it. A real cursor that time has left
/// below the retention floor clamps up to the floor instead of stranding
/// the walk on days a prune has already deleted.
fn merge_cursor(
    existing: Option<String>,
    derived: Option<String>,
    floor: &str,
    has_days: bool,
) -> Option<String> {
    if existing.as_deref() == Some("") {
        return Some(String::new());
    }
    let existing = existing.map(|day| day.max(floor.to_string()));
    match (existing, derived) {
        (Some(existing), Some(derived)) => Some(existing.min(derived)),
        (Some(existing), None) => {
            if has_days {
                None
            } else {
                Some(existing)
            }
        }
        (None, derived) => derived,
    }
}

fn storage_error(context: &str, error: rusqlite::Error) -> Error {
    Error::storage(format!("{context}: {error}"))
}

fn query_rows<T>(
    conn: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, Error> {
    let mut statement = conn
        .prepare(sql)
        .map_err(|err| storage_error("Could not read usage stats", err))?;
    let rows = statement
        .query_map(params, map)
        .map_err(|err| storage_error("Could not read usage stats", err))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| storage_error("Could not read usage stats", err))?;
    Ok(rows)
}

fn read_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value = row.get::<_, i64>(index)?;
    Ok(u64::try_from(value).unwrap_or(0))
}

fn read_opt_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<u64>> {
    Ok(row
        .get::<_, Option<i64>>(index)?
        .and_then(|value| u64::try_from(value).ok()))
}

/// A counter as the database stores it, or a refusal when it cannot be one.
///
/// Counters are `u64` in Rust and `INTEGER` in SQLite; an unchecked cast
/// would wrap past `i64::MAX` into a negative that reads back as a fabricated
/// zero. Refusing the whole reading keeps that from ever being stored.
fn checked_i64(value: u64) -> Result<i64, Error> {
    i64::try_from(value)
        .map_err(|_| Error::storage("A stored usage figure exceeds the database range."))
}

fn checked_opt_i64(value: Option<u64>) -> Result<Option<i64>, Error> {
    value.map(checked_i64).transpose()
}

fn upsert_day(
    txn: &Connection,
    provider: ProviderKind,
    source: StatsSource,
    day: &DayStat,
) -> Result<(), Error> {
    let tokens = checked_i64(day.tokens)?;
    let requests = checked_opt_i64(day.requests)?;
    let prompt_tokens = checked_opt_i64(day.prompt_tokens)?;
    let cached_tokens = checked_opt_i64(day.cached_tokens)?;
    let output_tokens = checked_opt_i64(day.output_tokens)?;
    txn.execute(
        "INSERT INTO stats_day
             (provider, source, day, tokens, requests, prompt_tokens, cached_tokens, output_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(provider, source, day) DO UPDATE SET
             tokens = excluded.tokens,
             requests = COALESCE(excluded.requests, requests),
             prompt_tokens = COALESCE(excluded.prompt_tokens, prompt_tokens),
             cached_tokens = COALESCE(excluded.cached_tokens, cached_tokens),
             output_tokens = COALESCE(excluded.output_tokens, output_tokens)",
        rusqlite::params![
            provider.as_str(),
            source.as_str(),
            day.day,
            tokens,
            requests,
            prompt_tokens,
            cached_tokens,
            output_tokens,
        ],
    )
    .map_err(|err| storage_error("Could not store usage stats", err))?;
    Ok(())
}

fn upsert_model_day(
    txn: &Connection,
    provider: ProviderKind,
    source: StatsSource,
    day: &ModelDayStat,
) -> Result<(), Error> {
    let tokens = checked_i64(day.tokens)?;
    let requests = checked_opt_i64(day.requests)?;
    txn.execute(
        "INSERT INTO stats_model_day (provider, source, day, model_id, tokens, requests)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(provider, source, day, model_id) DO UPDATE SET
             tokens = excluded.tokens,
             requests = COALESCE(excluded.requests, requests)",
        rusqlite::params![
            provider.as_str(),
            source.as_str(),
            day.day,
            day.model_id,
            tokens,
            requests,
        ],
    )
    .map_err(|err| storage_error("Could not store usage stats", err))?;
    Ok(())
}

fn upsert_session_day(
    txn: &Connection,
    provider: ProviderKind,
    source: StatsSource,
    day: &SessionDayStat,
) -> Result<(), Error> {
    let sessions = checked_i64(day.sessions)?;
    txn.execute(
        "INSERT INTO stats_session_day (provider, source, day, sessions)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(provider, source, day) DO UPDATE SET sessions = excluded.sessions",
        rusqlite::params![provider.as_str(), source.as_str(), day.day, sessions,],
    )
    .map_err(|err| storage_error("Could not store usage stats", err))?;
    Ok(())
}

/// Records what this reading learned, and returns the coverage it leaves behind.
///
/// `first_day` and `last_day` are re-read from the rows themselves rather than
/// accumulated from what arrived, so coverage cannot drift away from the data
/// even if a fetch is partial or out of order.
/// The oldest and newest day stored for one provider and lens, across every
/// series — a lens holding only sessions or only model rows still has bounds.
fn coverage_bounds(
    conn: &Connection,
    provider: &str,
    source: &str,
) -> Result<(Option<String>, Option<String>), Error> {
    conn.query_row(
        "SELECT MIN(day), MAX(day) FROM (
             SELECT day FROM stats_day WHERE provider = ?1 AND source = ?2
             UNION ALL SELECT day FROM stats_session_day WHERE provider = ?1 AND source = ?2
             UNION ALL SELECT day FROM stats_model_day WHERE provider = ?1 AND source = ?2
         )",
        rusqlite::params![provider, source],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(|err| storage_error("Could not read usage stats", err))
}

/// Recomputes every lens's bounds after a prune, in the same transaction.
///
/// Pruning is global, coverage rows are per-lens: without this, a lens whose
/// provider is down keeps pointing at days the prune just deleted.
fn refresh_coverage_bounds(txn: &Connection) -> Result<(), Error> {
    let lenses: Vec<(String, String)> = {
        let mut statement = txn
            .prepare("SELECT provider, source FROM stats_coverage")
            .map_err(|err| storage_error("Could not store usage stats", err))?;
        let rows = statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|err| storage_error("Could not store usage stats", err))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|err| storage_error("Could not store usage stats", err))?
    };
    for (provider, source) in &lenses {
        let (first_day, last_day) = coverage_bounds(txn, provider, source)?;
        txn.execute(
            "UPDATE stats_coverage SET first_day = ?3, last_day = ?4
             WHERE provider = ?1 AND source = ?2",
            rusqlite::params![provider, source, first_day, last_day],
        )
        .map_err(|err| storage_error("Could not store usage stats", err))?;
    }
    Ok(())
}

fn record_coverage(txn: &Connection, input: &ReadingInput) -> Result<Coverage, Error> {
    let provider = input.provider.as_str();
    let source = input.source.as_str();
    let (first_day, last_day) = coverage_bounds(txn, provider, source)?;

    // One day before the oldest stored day is the next thing worth fetching.
    // Clamped at the retention floor so the cursor can never ask for a day that
    // a prune would immediately delete.
    let floor = retention_floor(input.fetched_at);
    let derived_cursor = first_day.as_deref().and_then(|day| {
        let parsed = parse_day_ms(day)?;
        let next = clock::utc_day(parsed - 86_400_000);
        (next >= floor).then_some(next)
    });
    // The cursor only ever moves backwards. An explicitly advanced cursor
    // (past an empty span that stored no rows) must survive later fresh
    // records, whose derived cursor would otherwise reset the walk to the
    // first stored day and re-ask for the same empty chunks every tick.
    let existing_cursor: Option<String> = txn
        .query_row(
            "SELECT backfill_cursor FROM stats_coverage WHERE provider = ?1 AND source = ?2",
            rusqlite::params![provider, source],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| storage_error("Could not store usage stats", err))?
        .flatten();
    let backfill_cursor =
        merge_cursor(existing_cursor, derived_cursor, &floor, first_day.is_some());

    txn.execute(
        "INSERT INTO stats_coverage
             (provider, source, last_fetched_at, first_day, last_day, backfill_cursor,
              headline_tokens, headline_requests, window_days,
              window_prompt_tokens, window_cached_tokens, window_hit_rate)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT(provider, source) DO UPDATE SET
             last_fetched_at = excluded.last_fetched_at,
             first_day = excluded.first_day,
             last_day = excluded.last_day,
             backfill_cursor = excluded.backfill_cursor,
             headline_tokens = COALESCE(excluded.headline_tokens, headline_tokens),
             headline_requests = COALESCE(excluded.headline_requests, headline_requests),
             window_days = COALESCE(excluded.window_days, window_days),
             window_prompt_tokens = CASE WHEN excluded.window_prompt_tokens IS NOT NULL
                 THEN excluded.window_prompt_tokens ELSE window_prompt_tokens END,
             window_cached_tokens = CASE WHEN excluded.window_prompt_tokens IS NOT NULL
                 THEN excluded.window_cached_tokens ELSE window_cached_tokens END,
             window_hit_rate = CASE WHEN excluded.window_prompt_tokens IS NOT NULL
                 THEN excluded.window_hit_rate ELSE window_hit_rate END",
        rusqlite::params![
            provider,
            source,
            input.fetched_at,
            first_day,
            last_day,
            backfill_cursor,
            checked_opt_i64(input.headline_tokens)?,
            checked_opt_i64(input.headline_requests)?,
            checked_opt_i64(input.window_days)?,
            checked_opt_i64(input.window_prompt_tokens)?,
            checked_opt_i64(input.window_cached_tokens)?,
            input.window_hit_rate,
        ],
    )
    .map_err(|err| storage_error("Could not store usage stats", err))?;

    Ok(Coverage {
        provider: input.provider,
        source: input.source,
        last_fetched_at: Some(input.fetched_at),
        first_day,
        last_day,
        backfill_cursor,
        headline_tokens: input.headline_tokens,
        headline_requests: input.headline_requests,
        window_days: input.window_days,
        window_prompt_tokens: input.window_prompt_tokens,
        window_cached_tokens: input.window_cached_tokens,
        window_hit_rate: input.window_hit_rate,
    })
}

/// The oldest day still inside the retention window.
fn retention_floor(now_ms: i64) -> String {
    clock::utc_day_offset(now_ms, RETENTION_DAYS)
}

/// Epoch ms for a `YYYY-MM-DD` day, or none when the value is not a real
/// calendar day this build accepts.
fn parse_day_ms(day: &str) -> Option<i64> {
    clock::day_start_ms(day)
}

/// Drops every row older than `floor`, for every provider and lens.
///
/// Pruning by day rather than by provider means one statement covers every
/// series, and the retained rows stay a contiguous tail of the primary key.
fn prune(txn: &Connection, floor: &str) -> Result<(), Error> {
    txn.execute("DELETE FROM stats_day WHERE day < ?1", [floor])
        .map_err(|err| storage_error("Could not prune usage stats", err))?;
    txn.execute("DELETE FROM stats_model_day WHERE day < ?1", [floor])
        .map_err(|err| storage_error("Could not prune usage stats", err))?;
    txn.execute("DELETE FROM stats_session_day WHERE day < ?1", [floor])
        .map_err(|err| storage_error("Could not prune usage stats", err))?;
    Ok(())
}

fn read_coverage(
    conn: &Connection,
    provider: ProviderKind,
    source: StatsSource,
) -> Result<Coverage, Error> {
    conn.query_row(
        "SELECT last_fetched_at, first_day, last_day, backfill_cursor,
                headline_tokens, headline_requests, window_days,
                window_prompt_tokens, window_cached_tokens, window_hit_rate
         FROM stats_coverage WHERE provider = ?1 AND source = ?2",
        rusqlite::params![provider.as_str(), source.as_str()],
        |row| {
            Ok(Coverage {
                provider,
                source,
                last_fetched_at: row.get(0)?,
                first_day: row.get(1)?,
                last_day: row.get(2)?,
                backfill_cursor: row.get(3)?,
                headline_tokens: read_opt_u64(row, 4)?,
                headline_requests: read_opt_u64(row, 5)?,
                window_days: read_opt_u64(row, 6)?,
                window_prompt_tokens: read_opt_u64(row, 7)?,
                window_cached_tokens: read_opt_u64(row, 8)?,
                window_hit_rate: row.get(9)?,
            })
        },
    )
    .optional()
    .map_err(|err| storage_error("Could not read usage stats", err))
    .map(|coverage| coverage.unwrap_or_else(|| Coverage::empty(provider, source)))
}

/// Totals for a range, from the rows already fetched.
///
/// The rows are in range by construction, so this sums the range and nothing
/// else. A counter is `Some` only when **every** stored day reported it:
/// summing a partly-reported column would present unreported days as zero usage,
/// which is the one answer a usage figure must never give. An empty range
/// reports `None` for the same reason — no rows is not the same as no usage.
fn aggregate(days: &[DayRow], sessions: &BTreeMap<String, u64>) -> RangeTotals {
    if days.is_empty() && sessions.is_empty() {
        return RangeTotals::default();
    }
    // Sessions are totalled over their own day universe — token days plus
    // session-only days — under the same all-or-none rule: a session count
    // over days that partly reported is unreported, not a partial sum. A
    // session-only lens (Antigravity) therefore still totals its sessions
    // while its token counters stay unreported.
    let session_days: std::collections::BTreeSet<&str> = days
        .iter()
        .map(|day| day.day.as_str())
        .chain(sessions.keys().map(String::as_str))
        .collect();
    let sessions_total = if session_days.iter().all(|day| sessions.contains_key(*day)) {
        Some(
            sessions
                .values()
                .fold(0u64, |sum, count| sum.saturating_add(*count)),
        )
    } else {
        None
    };
    RangeTotals {
        tokens: days
            .iter()
            .fold(0u64, |sum, day| sum.saturating_add(day.tokens)),
        requests: sum_reported(days.iter().map(|day| day.requests)),
        sessions: sessions_total,
        peak_daily_tokens: days.iter().map(|day| day.tokens).max(),
        prompt_tokens: sum_reported(days.iter().map(|day| day.prompt_tokens)),
        cached_tokens: sum_reported(days.iter().map(|day| day.cached_tokens)),
    }
}

/// Sums a column that must be fully reported to mean anything.
fn sum_reported(values: impl Iterator<Item = Option<u64>>) -> Option<u64> {
    values
        .into_iter()
        .reduce(|left, right| match (left, right) {
            (Some(left), Some(right)) => Some(left.saturating_add(right)),
            _ => None,
        })
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_lens_a_rust_value_names_is_the_lens_the_database_accepts() {
        for source in [StatsSource::Account, StatsSource::Local] {
            assert_eq!(StatsSource::from_str(source.as_str()), Some(source));
        }
        assert_eq!(StatsSource::from_str("rollouts"), None);

        let store = store();
        let rejected = store.database.lock().execute(
            "INSERT INTO stats_day (provider, source, day, tokens) VALUES ('zai', 'rollouts', '2026-10-12', 1)",
            [],
        );
        assert!(
            rejected.is_err(),
            "the CHECK and the Rust mapping must not disagree about a lens"
        );
    }

    /// 2026-10-13T00:00:00Z: a UTC midnight, so a day offset lands on a day
    /// boundary rather than a time inside one.
    const NOW: i64 = 1_791_849_600_000;

    fn store() -> StatsStore {
        StatsStore::new(Arc::new(
            Database::open_in_memory().expect("an in-memory database"),
        ))
    }

    fn day(day: &str, tokens: u64) -> DayStat {
        DayStat {
            day: day.to_string(),
            tokens,
            ..DayStat::default()
        }
    }

    fn reading(provider: ProviderKind, days: &[(&str, u64)]) -> ReadingInput {
        ReadingInput {
            days: days
                .iter()
                .map(|(name, tokens)| day(name, *tokens))
                .collect(),
            ..ReadingInput::new(provider, StatsSource::Account, NOW)
        }
    }

    fn count(store: &StatsStore, sql: &str) -> i64 {
        store
            .database
            .lock()
            .query_row(sql, [], |row| row.get(0))
            .expect("counts")
    }

    #[test]
    fn a_refresh_corrects_its_day_instead_of_appending_one() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 250)]))
            .expect("stores again");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-13",
            )
            .expect("reads");
        assert_eq!(
            report.days.len(),
            1,
            "one day is one row however often it is reported"
        );
        assert_eq!(report.days[0].tokens, 250, "the later reading wins");
        assert_eq!(
            count(&store, "SELECT COUNT(*) FROM stats_day"),
            1,
            "the table cannot grow with the poll count"
        );
    }

    #[test]
    fn a_year_of_hourly_polling_stores_what_a_year_of_daily_polling_does() {
        let store = store();
        for hour in 0..(365 * 24) {
            store
                .record(ReadingInput {
                    days: vec![day(&clock::utc_day(NOW - hour * 3_600_000), hour as u64)],
                    ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
                })
                .expect("stores");
        }
        assert_eq!(
            count(&store, "SELECT COUNT(*) FROM stats_day"),
            366,
            "8760 refreshes collapse onto one row per day, partial current day included"
        );
    }

    #[test]
    fn a_range_returns_only_the_days_it_asks_for() {
        let store = store();
        store
            .record(reading(
                ProviderKind::Zai,
                &[
                    ("2026-10-09", 10),
                    ("2026-10-10", 20),
                    ("2026-10-11", 30),
                    ("2026-10-12", 40),
                ],
            ))
            .expect("stores");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-10",
                "2026-10-11",
            )
            .expect("reads");
        let days: Vec<&str> = report.days.iter().map(|day| day.day.as_str()).collect();
        assert_eq!(days, ["2026-10-10", "2026-10-11"]);
        assert_eq!(report.totals.tokens, 50);
        assert_eq!(report.totals.peak_daily_tokens, Some(30));
    }

    #[test]
    fn an_empty_range_reports_no_usage_rather_than_zero() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 40)]))
            .expect("stores");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-01-01",
                "2026-01-31",
            )
            .expect("reads");
        assert!(report.days.is_empty());
        assert_eq!(report.totals.tokens, 0, "nothing stored in range");
        assert_eq!(
            report.totals.requests, None,
            "no rows is not the same as no usage"
        );
        assert_eq!(report.totals.peak_daily_tokens, None);
    }

    #[test]
    fn a_partly_reported_counter_stays_unreported() {
        let store = store();
        let mut input = reading(ProviderKind::Zai, &[("2026-10-11", 20), ("2026-10-12", 30)]);
        input.days[0].requests = Some(7);
        input.days[1].requests = None;
        store.record(input).expect("stores");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-11",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(report.days[0].requests, Some(7));
        assert_eq!(report.days[1].requests, None);
        assert_eq!(
            report.totals.requests, None,
            "one unreported day must not read as zero calls"
        );
    }

    #[test]
    fn the_two_lenses_are_stored_apart_and_never_summed() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-12", 1_000)],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Account, NOW)
            })
            .expect("stores the account read");
        store
            .record(ReadingInput {
                days: vec![day("2026-10-12", 1_000)],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Local, NOW)
            })
            .expect("stores the local scan");

        assert_eq!(
            count(
                &store,
                "SELECT COUNT(*) FROM stats_day WHERE provider = 'codex'"
            ),
            2,
            "the lens is part of the key, so neither read overwrites the other"
        );
        let account = store
            .range(
                ProviderKind::Codex,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(
            account.totals.tokens, 1_000,
            "Codex's two lenses never add to 2,000"
        );
    }

    #[test]
    fn model_totals_are_grouped_by_the_database_inside_the_range() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-11", 90), day("2026-10-12", 110)],
                model_days: vec![
                    ModelDayStat {
                        day: "2026-10-11".into(),
                        model_id: "glm-5.3".into(),
                        tokens: 40,
                        requests: None,
                    },
                    ModelDayStat {
                        day: "2026-10-11".into(),
                        model_id: "glm-5.3-flash".into(),
                        tokens: 50,
                        requests: None,
                    },
                    ModelDayStat {
                        day: "2026-10-12".into(),
                        model_id: "glm-5.3".into(),
                        tokens: 110,
                        requests: None,
                    },
                ],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-11",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(
            report
                .models
                .iter()
                .map(|model| (model.model_id.as_str(), model.tokens))
                .collect::<Vec<_>>(),
            [("glm-5.3", 150), ("glm-5.3-flash", 50)],
            "SQL groups and ranks, so the renderer never sums a full series"
        );
        assert_eq!(report.model_days.len(), 3);

        let one_day = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(
            one_day.models.len(),
            1,
            "the earlier day's models fall outside the range"
        );
        assert_eq!(one_day.models[0].tokens, 110);
    }

    #[test]
    fn a_session_count_is_stored_where_no_token_count_describes_it() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-12", 500)],
                session_days: vec![SessionDayStat {
                    day: "2026-10-12".into(),
                    sessions: 12,
                }],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Local, NOW)
            })
            .expect("stores");

        let report = store
            .range(
                ProviderKind::Codex,
                StatsSource::Local,
                "2026-10-12",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(report.days[0].sessions, Some(12));
        assert_eq!(report.totals.sessions, Some(12));
    }

    #[test]
    fn coverage_reports_what_is_actually_stored() {
        let store = store();
        store
            .record(reading(
                ProviderKind::Zai,
                &[("2026-10-11", 10), ("2026-10-12", 20)],
            ))
            .expect("stores");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(coverage.first_day.as_deref(), Some("2026-10-11"));
        assert_eq!(coverage.last_day.as_deref(), Some("2026-10-12"));
        assert_eq!(coverage.last_fetched_at, Some(NOW));
    }

    #[test]
    fn coverage_for_a_provider_nothing_is_stored_for_is_empty_not_an_error() {
        let store = store();
        let coverage = store
            .coverage(ProviderKind::Kimi, StatsSource::Local)
            .expect("reads");
        assert_eq!(coverage.last_fetched_at, None);
        assert_eq!(coverage.first_day, None);
    }

    #[test]
    fn the_backfill_cursor_walks_backwards_and_stops_at_the_retention_floor() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 20)]))
            .expect("stores");
        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(
            coverage.backfill_cursor.as_deref(),
            Some("2026-10-11"),
            "the next chunk starts the day before the oldest stored one"
        );

        // The floor day itself is retainable (prune drops only older days),
        // so the walk stops one step later than the floor: at the floor.
        let floor = clock::utc_day_offset(NOW, RETENTION_DAYS);
        let old = clock::utc_day_offset(NOW, RETENTION_DAYS - 1);
        store
            .record(reading(ProviderKind::Zai, &[(old.as_str(), 5)]))
            .expect("stores");
        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(coverage.backfill_cursor.as_deref(), Some(floor.as_str()));

        store
            .record(reading(ProviderKind::Zai, &[(floor.as_str(), 5)]))
            .expect("stores the floor day");
        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(
            coverage.backfill_cursor, None,
            "at the floor there is nothing older worth asking for"
        );
    }

    #[test]
    fn a_headline_figure_survives_a_later_read_that_reports_none() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-12", 1_000)],
                headline_tokens: Some(2_947_664_271),
                headline_requests: Some(10_419),
                window_days: None,
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Account, NOW)
            })
            .expect("stores");
        let returned = store
            .record(reading(ProviderKind::Codex, &[("2026-10-13", 2_000)]))
            .expect("stores again");
        assert_eq!(
            returned.headline_tokens,
            Some(2_947_664_271),
            "the returned coverage is the stored coverage, merged"
        );

        let coverage = store
            .coverage(ProviderKind::Codex, StatsSource::Account)
            .expect("reads");
        assert_eq!(
            coverage.headline_tokens,
            Some(2_947_664_271),
            "a lifetime total is not cleared by a day that omitted it"
        );
        let report = store
            .range(
                ProviderKind::Codex,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-13",
            )
            .expect("reads");
        assert_eq!(
            report.totals.tokens, 3_000,
            "the range sum is its own figure, never the lifetime one"
        );
    }

    #[test]
    fn a_window_cache_split_is_kept_beside_the_days_not_inside_one() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-12", 500)],
                window_prompt_tokens: Some(3_672_219_740),
                window_cached_tokens: Some(3_578_491_328),
                window_hit_rate: Some(0.9747),
                window_days: Some(30),
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(coverage.window_hit_rate, Some(0.9747));
        assert_eq!(coverage.window_days, Some(30));

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(
            report.totals.prompt_tokens, None,
            "one day without a split does not inherit the window's"
        );
    }

    #[test]
    fn rows_older_than_the_retention_window_are_pruned() {
        let store = store();
        let inside = clock::utc_day_offset(NOW, RETENTION_DAYS - 1);
        let outside = clock::utc_day_offset(NOW, RETENTION_DAYS + 1);
        store
            .record(reading(
                ProviderKind::Zai,
                &[(inside.as_str(), 5), (outside.as_str(), 7)],
            ))
            .expect("stores");

        assert_eq!(count(&store, "SELECT COUNT(*) FROM stats_day"), 1);
        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads");
        assert_eq!(coverage.first_day.as_deref(), Some(inside.as_str()));
    }

    #[test]
    fn pruning_takes_the_model_rows_with_the_days_they_belong_to() {
        let store = store();
        let outside = clock::utc_day_offset(NOW, RETENTION_DAYS + 1);
        store
            .record(ReadingInput {
                days: vec![day(&outside, 7)],
                model_days: vec![ModelDayStat {
                    day: outside.clone(),
                    model_id: "glm-5.3".into(),
                    tokens: 7,
                    requests: None,
                }],
                session_days: vec![SessionDayStat {
                    day: outside.clone(),
                    sessions: 1,
                }],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores");

        assert_eq!(count(&store, "SELECT COUNT(*) FROM stats_day"), 0);
        assert_eq!(
            count(&store, "SELECT COUNT(*) FROM stats_model_day"),
            0,
            "a model row cannot outlive the day it describes"
        );
        assert_eq!(count(&store, "SELECT COUNT(*) FROM stats_session_day"), 0);
    }

    #[test]
    fn the_schema_refuses_a_day_that_is_not_a_day() {
        let store = store();
        let error = store.record(ReadingInput {
            days: vec![day("12/10/2026", 10)],
            ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
        });
        assert!(error.is_err(), "a malformed day key must not be stored");
    }

    #[test]
    fn the_schema_refuses_a_cache_read_larger_than_the_prompt_it_came_from() {
        let store = store();
        let mut stat = day("2026-10-12", 100);
        stat.prompt_tokens = Some(50);
        stat.cached_tokens = Some(51);
        let error = store.record(ReadingInput {
            days: vec![stat],
            ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
        });
        assert!(
            error.is_err(),
            "the contradiction is refused rather than stored and re-read"
        );
    }

    #[test]
    fn the_schema_refuses_negative_tokens() {
        let store = store();
        let error = store.record(ReadingInput {
            days: vec![DayStat {
                day: "2026-10-12".into(),
                tokens: (-1_i64) as u64,
                ..DayStat::default()
            }],
            ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
        });
        assert!(error.is_err());
    }

    #[test]
    fn a_refused_write_leaves_the_stored_days_untouched() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        let _ = store.record(ReadingInput {
            days: vec![day("2026-10-12", 999), day("not-a-day", 1)],
            ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
        });

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-12",
            )
            .expect("reads");
        assert_eq!(
            report.days[0].tokens, 100,
            "the whole reading is one transaction, so the good row never landed"
        );
    }

    #[test]
    fn a_day_key_round_trips_through_epoch_millis() {
        for day in [
            "1970-01-01",
            "2026-02-28",
            "2026-03-01",
            "2026-12-31",
            "2100-01-01",
        ] {
            let ms = parse_day_ms(day).expect("parses");
            assert_eq!(clock::utc_day(ms), day, "{day} survives the round trip");
        }
        assert_eq!(parse_day_ms("2026-10-12T00:00:00Z"), None);
        assert_eq!(parse_day_ms(""), None);
    }

    fn account_usage() -> AccountUsage {
        use crate::shared::domain::{
            AccountUsageSummary, CacheStats, DailyUsageBucket, ModelDayUsage,
        };
        AccountUsage {
            fetched_at: NOW,
            summary: AccountUsageSummary {
                total_tokens: Some(9_000),
                total_requests: Some(42),
                ..AccountUsageSummary::default()
            },
            daily_usage_buckets: vec![
                DailyUsageBucket {
                    start_date: "2026-10-12".to_string(),
                    tokens: Some(100),
                },
                DailyUsageBucket {
                    start_date: "2026-10-13".to_string(),
                    tokens: Some(250),
                },
                DailyUsageBucket {
                    start_date: "2026-10-14".to_string(),
                    tokens: None,
                },
                DailyUsageBucket {
                    start_date: "not-a-day".to_string(),
                    tokens: Some(9),
                },
                DailyUsageBucket {
                    start_date: "2026-02-30".to_string(),
                    tokens: Some(9),
                },
            ],
            models: Vec::new(),
            model_daily_usage: vec![ModelDayUsage {
                day: "2026-10-12".to_string(),
                model_id: "glm-5".to_string(),
                display_name: "GLM-5".to_string(),
                tokens: 60,
            }],
            cache_stats: Some(CacheStats {
                hit_rate: Some(0.4),
                prompt_tokens: 1_000,
                cached_prompt_tokens: 400,
            }),
            local: None,
            window_days: Some(30),
        }
    }

    fn local_usage() -> LocalUsage {
        use crate::shared::domain::{LocalDayUsage, LocalModelDayUsage, LocalSessionDayUsage};
        LocalUsage {
            models: Vec::new(),
            model_days: vec![LocalModelDayUsage {
                day: "2026-10-12".to_string(),
                id: "gpt-5".to_string(),
                display_name: "GPT-5".to_string(),
                tokens: 70,
                cost_usd: None,
            }],
            projects: Vec::new(),
            days: vec![LocalDayUsage {
                day: "2026-10-12".to_string(),
                tokens: 77,
            }],
            session_days: vec![LocalSessionDayUsage {
                day: "2026-10-12".to_string(),
                sessions: 3,
            }],
            median_tokens_per_session: None,
            compactions: None,
            cost_usd: 0.0,
            unpriced_tokens: 0,
            sessions: 3,
            files_scanned: 1,
            files_unreadable: 0,
            files_compressed: 0,
            first_day: Some("2026-10-12".to_string()),
            last_day: Some("2026-10-12".to_string()),
        }
    }

    #[test]
    fn an_account_reading_is_stored_as_the_account_lens() {
        let store = store();
        let coverage = store
            .record_account_usage(ProviderKind::Zai, &account_usage())
            .expect("stores")
            .expect("a reading with figures is stored");
        assert_eq!(coverage.headline_tokens, Some(9_000));
        assert_eq!(coverage.headline_requests, Some(42));
        assert_eq!(coverage.window_days, Some(30));
        assert_eq!(coverage.window_prompt_tokens, Some(1_000));
        assert_eq!(coverage.window_cached_tokens, Some(400));
        assert_eq!(coverage.last_fetched_at, Some(NOW));

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(
            report.days.len(),
            2,
            "a bucket the provider did not report and a date that is not a day store nothing"
        );
        assert_eq!(report.days[0].tokens, 100);
        assert_eq!(report.days[1].tokens, 250);
        assert_eq!(report.model_days.len(), 1);
        assert_eq!(report.model_days[0].tokens, 60);

        let february = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-02-01",
                "2026-02-28",
            )
            .expect("reads february");
        assert!(
            february.days.is_empty(),
            "a bucket dated a day that does not exist stores nothing"
        );
    }

    #[test]
    fn a_corrected_account_re_read_rewrites_its_day() {
        let store = store();
        store
            .record_account_usage(ProviderKind::Zai, &account_usage())
            .expect("stores");
        let mut corrected = account_usage();
        corrected.daily_usage_buckets[1].tokens = Some(300);
        store
            .record_account_usage(ProviderKind::Zai, &corrected)
            .expect("stores the correction");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(
            report.days.len(),
            2,
            "the correction is still one row per day"
        );
        assert_eq!(report.days[1].tokens, 300, "the later reading wins");
    }

    #[test]
    fn a_local_reading_is_stored_as_the_local_lens_apart_from_the_account() {
        let store = store();
        store
            .record_local_usage(ProviderKind::Codex, &local_usage(), NOW)
            .expect("stores")
            .expect("a reading with figures is stored");

        let local = store
            .range(
                ProviderKind::Codex,
                StatsSource::Local,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(local.days.len(), 1);
        assert_eq!(local.days[0].tokens, 77);
        assert_eq!(local.days[0].sessions, Some(3));
        assert_eq!(local.model_days.len(), 1);
        assert_eq!(local.model_days[0].tokens, 70);

        let account = store
            .range(
                ProviderKind::Codex,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert!(
            account.days.is_empty(),
            "the local lens never leaks into the account lens"
        );
    }

    #[test]
    fn a_reading_with_no_figures_stores_nothing() {
        use crate::shared::domain::AccountUsageSummary;
        let store = store();
        let empty = AccountUsage {
            fetched_at: NOW,
            summary: AccountUsageSummary::default(),
            daily_usage_buckets: Vec::new(),
            models: Vec::new(),
            model_daily_usage: Vec::new(),
            cache_stats: None,
            local: None,
            window_days: None,
        };
        let stored = store
            .record_account_usage(ProviderKind::Kimi, &empty)
            .expect("an empty reading is not an error");
        assert_eq!(stored, None, "nothing reported means nothing recorded");
        assert_eq!(
            store
                .coverage(ProviderKind::Kimi, StatsSource::Account)
                .expect("reads coverage"),
            Coverage::empty(ProviderKind::Kimi, StatsSource::Account),
            "an empty reading stamps no coverage"
        );
    }

    #[test]
    fn advancing_the_cursor_moves_only_the_cursor() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        let before = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(before.backfill_cursor.as_deref(), Some("2026-10-11"));

        let advanced = store
            .advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                Some("2026-09-11".into()),
                NOW,
            )
            .expect("advances");
        assert_eq!(advanced.backfill_cursor.as_deref(), Some("2026-09-11"));
        assert_eq!(advanced.first_day, before.first_day);
        assert_eq!(advanced.last_day, before.last_day);

        let cleared = store
            .advance_backfill_cursor(ProviderKind::Zai, StatsSource::Account, None, NOW)
            .expect("completes");
        assert_eq!(
            cleared.backfill_cursor.as_deref(),
            Some(""),
            "completion is a sentinel a later record cannot resurrect from"
        );
    }

    #[test]
    fn a_completed_walk_stays_completed_across_fresh_records() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        store
            .advance_backfill_cursor(ProviderKind::Zai, StatsSource::Account, None, NOW)
            .expect("completes the walk");

        store
            .record(reading(ProviderKind::Zai, &[("2026-10-13", 120)]))
            .expect("fresh record stores");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(
            coverage.backfill_cursor.as_deref(),
            Some(""),
            "a completed walk must not resurrect on the next fresh record"
        );
    }

    #[test]
    fn a_cursor_below_the_floor_clamps_up_instead_of_stranding_the_walk() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        let advanced = store
            .advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                Some("2020-01-01".into()),
                NOW,
            )
            .expect("advances");
        assert_eq!(
            advanced.backfill_cursor.as_deref(),
            Some(clock::utc_day_offset(NOW, RETENTION_DAYS).as_str()),
            "below the retention floor the cursor resumes at the floor"
        );
    }

    #[test]
    fn advancing_the_cursor_never_moves_it_backwards() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        store
            .advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                Some("2026-09-01".into()),
                NOW,
            )
            .expect("advances");
        let again = store
            .advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                Some("2026-10-01".into()),
                NOW,
            )
            .expect("advances again");
        assert_eq!(again.backfill_cursor.as_deref(), Some("2026-09-01"));
    }

    #[test]
    fn a_fresh_record_never_moves_the_backfill_cursor_backwards() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores");
        store
            .advance_backfill_cursor(
                ProviderKind::Zai,
                StatsSource::Account,
                Some("2026-04-12".into()),
                NOW,
            )
            .expect("advances past an empty span");

        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 120)]))
            .expect("fresh record stores");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(
            coverage.backfill_cursor.as_deref(),
            Some("2026-04-12"),
            "a fresh record must not undo empty-span progress"
        );
    }

    #[test]
    fn session_only_days_are_visible_in_totals_and_coverage() {
        let store = store();
        store
            .record(ReadingInput {
                session_days: vec![
                    SessionDayStat {
                        day: "2026-10-12".into(),
                        sessions: 3,
                    },
                    SessionDayStat {
                        day: "2026-10-13".into(),
                        sessions: 4,
                    },
                ],
                ..ReadingInput::new(ProviderKind::Antigravity, StatsSource::Local, NOW)
            })
            .expect("stores sessions");

        let report = store
            .range(
                ProviderKind::Antigravity,
                StatsSource::Local,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(report.totals.sessions, Some(7));
        assert_eq!(report.coverage.first_day.as_deref(), Some("2026-10-12"));
        assert_eq!(report.coverage.last_day.as_deref(), Some("2026-10-13"));
    }

    #[test]
    fn model_only_days_bound_the_coverage() {
        let store = store();
        store
            .record(ReadingInput {
                model_days: vec![ModelDayStat {
                    day: "2026-10-11".into(),
                    model_id: "glm-5".into(),
                    tokens: 50,
                    requests: None,
                }],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores model rows");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(coverage.first_day.as_deref(), Some("2026-10-11"));
    }

    #[test]
    fn pruning_another_providers_days_refreshes_its_coverage() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![day("2026-10-01", 10)],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores zai");
        let later = NOW + 800 * 86_400_000;
        store
            .record(ReadingInput {
                days: vec![DayStat {
                    day: clock::utc_day(later),
                    tokens: 5,
                    ..Default::default()
                }],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Account, later)
            })
            .expect("stores codex far later, pruning zai");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads zai coverage");
        assert_eq!(
            coverage.first_day, None,
            "coverage must not point at a pruned day"
        );
    }

    #[test]
    fn a_cache_reading_without_a_rate_clears_the_stale_one() {
        let store = store();
        let cache = |prompt: u64, cached: u64, rate: Option<f64>| ReadingInput {
            days: vec![day("2026-10-12", 1)],
            window_prompt_tokens: Some(prompt),
            window_cached_tokens: Some(cached),
            window_hit_rate: rate,
            ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
        };
        store.record(cache(1_000, 400, Some(0.4))).expect("stores");
        store
            .record(cache(2_000, 1_000, None))
            .expect("stores again");

        let coverage = store
            .coverage(ProviderKind::Zai, StatsSource::Account)
            .expect("reads coverage");
        assert_eq!(coverage.window_prompt_tokens, Some(2_000));
        assert_eq!(
            coverage.window_hit_rate, None,
            "the rate must describe the counts beside it"
        );
    }

    #[test]
    fn a_partly_reported_model_request_count_stays_unreported_in_totals() {
        let store = store();
        let model_day = |day_name: &str, requests: Option<u64>| ModelDayStat {
            day: day_name.into(),
            model_id: "glm-5".into(),
            tokens: 50,
            requests,
        };
        store
            .record(ReadingInput {
                model_days: vec![
                    model_day("2026-10-11", Some(10)),
                    model_day("2026-10-12", None),
                ],
                ..ReadingInput::new(ProviderKind::Zai, StatsSource::Account, NOW)
            })
            .expect("stores");

        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(report.models.len(), 1);
        assert_eq!(
            report.models[0].requests, None,
            "summing reported days as the total would invent the rest"
        );
    }

    #[test]
    fn a_later_reading_reporting_no_split_preserves_the_stored_one() {
        let store = store();
        store
            .record(ReadingInput {
                days: vec![DayStat {
                    day: "2026-10-12".into(),
                    tokens: 100,
                    prompt_tokens: Some(80),
                    cached_tokens: Some(30),
                    ..Default::default()
                }],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Account, NOW)
            })
            .expect("stores with split");
        store
            .record(reading(ProviderKind::Codex, &[("2026-10-12", 120)]))
            .expect("stores correction without split");

        let report = store
            .range(
                ProviderKind::Codex,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads");
        assert_eq!(report.days[0].tokens, 120);
        assert_eq!(report.days[0].prompt_tokens, Some(80));
        assert_eq!(report.days[0].cached_tokens, Some(30));
    }

    #[test]
    fn clearing_the_store_removes_every_lens_and_starts_fresh() {
        let store = store();
        store
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 100)]))
            .expect("stores account");
        store
            .record(ReadingInput {
                session_days: vec![SessionDayStat {
                    day: "2026-10-12".into(),
                    sessions: 3,
                }],
                ..ReadingInput::new(ProviderKind::Codex, StatsSource::Local, NOW)
            })
            .expect("stores local sessions");

        store.clear().expect("clears");

        let account = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads account");
        assert!(account.days.is_empty());
        assert_eq!(
            account.coverage,
            Coverage::empty(ProviderKind::Zai, StatsSource::Account)
        );
        let local = store
            .coverage(ProviderKind::Codex, StatsSource::Local)
            .expect("reads local coverage");
        assert_eq!(local.first_day, None);

        store
            .record(reading(ProviderKind::Zai, &[("2026-10-13", 40)]))
            .expect("stores again after clearing");
        let report = store
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-01",
                "2026-10-31",
            )
            .expect("reads again");
        assert_eq!(report.days.len(), 1);
    }

    #[test]
    fn two_databases_over_one_file_serialize_instead_of_failing() {
        // The windowed app and the headless background service share this file.
        let dir = std::env::temp_dir().join(format!("agentgauge-stats-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("a scratch directory");
        let path = dir.join("agentgauge.db");
        let _ = std::fs::remove_file(&path);

        let first = StatsStore::new(Arc::new(Database::open(&path).expect("opens")));
        let second = StatsStore::new(Arc::new(
            Database::open(&path).expect("opens a second handle"),
        ));
        first
            .record(reading(ProviderKind::Zai, &[("2026-10-12", 10)]))
            .expect("the first writer stores");
        second
            .record(reading(ProviderKind::Zai, &[("2026-10-13", 20)]))
            .expect("the second writer waits its turn rather than failing");

        let report = first
            .range(
                ProviderKind::Zai,
                StatsSource::Account,
                "2026-10-12",
                "2026-10-13",
            )
            .expect("reads");
        assert_eq!(report.days.len(), 2, "both handles wrote the one file");
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }
}
