//! Cross-module primitives consumed by two or more modules.
//!
//! This tier holds values and contracts only: domain types, the error taxonomy,
//! the provider trait, the durable database, the clock, and the file logger.
//! It never imports from `modules/`, and it holds no capability of its own.

pub mod app_support;
pub mod bundle;
pub mod clock;
pub mod database;
pub use agentgauge_core::domain;
pub use agentgauge_core::error;
pub mod executable;
pub mod file_lock;
pub mod logging;
pub mod platform;
pub use agentgauge_core::protocol;
pub mod provider;
