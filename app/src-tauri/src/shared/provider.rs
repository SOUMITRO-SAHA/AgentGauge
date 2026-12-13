//! The provider contract.
//!
//! Defined here, in `shared/`, rather than in `modules/providers/` so that
//! `automation` and `widget` depend on the *trait* and never on a sibling
//! module's internals. Adding a provider must not require editing either.

use crate::shared::domain::{
    AccountUsage, KickoffModelInfo, LocalUsage, ProviderKind, UsageSnapshot,
};
use crate::shared::error::Error;

pub use agentgauge_core::dto::{PingOutcome, ProviderStatus};

/// A read-only capability: read usage, optionally send a minimal prompt.
///
/// Implementations must be cheap to call and must never mutate an account
/// except through [`Provider::send_ping`], which the caller must have
/// explicitly enabled.
pub trait Provider: Send + Sync {
    /// Which provider this is.
    fn kind(&self) -> ProviderKind;

    /// Probes for the executable. Must not start a long-lived process.
    fn status(&self) -> ProviderStatus;

    /// Reads current usage. Implementations return an
    /// `Unavailable` snapshot rather than an `Err` for "no data yet", so the
    /// UI renders a state instead of a failure.
    fn read_usage(&self) -> Result<UsageSnapshot, Error>;

    /// Reads account-wide token activity after the user explicitly opts in.
    fn read_account_usage(&self) -> Result<AccountUsage, Error>;

    /// Reads token activity from local harness logs, when the provider has them.
    fn read_local_usage(&self) -> Option<LocalUsage> {
        None
    }

    /// Reads the account's plan tier, when the provider reports one.
    ///
    /// Separate from `read_usage` because the plan is not a usage value and not
    /// every account has one (an API-key account does not).
    fn account(&self) -> Result<Option<crate::shared::domain::PlanKind>, Error>;

    /// Sends a minimal prompt and reports whether the account accepted it.
    ///
    /// This consumes quota; it exists for an explicitly enabled automation, not
    /// as a side effect of reading.
    fn send_ping(&self, prompt: &str) -> Result<PingOutcome, Error>;

    /// Sends the scheduled kickoff prompt with an explicit model.
    ///
    /// Like [`Provider::send_ping`] this spends quota: only the kickoff
    /// scheduler — behind the user's explicit per-subscription opt-in — may
    /// call it on a timer.
    fn kickoff_models(&self) -> Result<Vec<KickoffModelInfo>, Error>;

    fn send_kickoff(&self, prompt: &str, model: &str, effort: &str) -> Result<PingOutcome, Error>;
}
