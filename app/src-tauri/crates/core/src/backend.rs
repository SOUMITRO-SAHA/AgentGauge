//! The backend seam between the terminal client and the app crate.
//!
//! The client crate speaks only this trait; the app crate implements it by
//! running `commands::handle` against its stores, so a capability exists
//! exactly once. A failure returns the typed error: the client branches on
//! `kind`, never on message text.

use crate::error::Error;
use crate::protocol::{AppRequest, AppResponse};

/// Runs protocol capabilities against the shared application state.
pub trait Backend: Send + Sync {
    /// Runs one request and answers its response, or the typed failure.
    fn call(&self, request: &AppRequest) -> Result<AppResponse, Error>;
}
