//! The shared wire contract: domain types, the request/response protocol,
//! and the DTOs those envelopes carry.
//!
//! This crate is the seam that lets the desktop app and the terminal
//! client share one capability implementation without depending on each
//! other. It holds values and contracts only — no stores, no subprocesses,
//! no Tauri — so it (and the client crate built on it) tests standalone.
//!
//! `missing_docs` is allowed crate-wide because the DTO fields mirror the
//! wire protocol field-for-field; their meaning is documented at the
//! owning modules in the app crate and in `protocol`'s variant docs, and
//! restating it here per field would only drift.
#![forbid(unsafe_code)]
#![allow(missing_docs)]

pub mod backend;
pub mod domain;
pub mod dto;
pub mod error;
pub mod protocol;

pub use backend::Backend;
