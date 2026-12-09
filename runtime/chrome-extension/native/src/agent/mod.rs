// SPDX-License-Identifier: AGPL-3.0-only
//! AG-01. The agent half of latex-local-host:
//!   op "agent_serve" (route.rs)             native-messaging host for one tab with agent access on
//!   latex-local-host mcp                    MCP server on stdio, started by the AI agent
//!   latex-local-host remove-vscode <mcp.json>   uninstall: takes only our entry out of VS Code's MCP file
//! The host and the MCP server meet on a Unix socket: one connection per tool call, one JSON line each way.
//! Nothing here reads, stores or logs project text; the tab decides and answers every call.
mod host;
mod jsonc;
mod mcp;
mod socket;

/// This half used to be its own program built with panic = "abort": a panic anywhere ends the whole process, never one thread.
fn abort_on_panic() {
    let report = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| { report(info); std::process::abort(); }));
}
pub fn serve_host() -> Result<(), String> { abort_on_panic(); host::serve() }
pub fn serve_mcp() -> Result<(), String> { abort_on_panic(); mcp::serve() }
pub use jsonc::remove_entry;
