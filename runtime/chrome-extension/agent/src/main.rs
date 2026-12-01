// SPDX-License-Identifier: AGPL-3.0-only
//! AG-01. One binary, three uses:
//!   latex-local-agent chrome-extension://<id>/   native-messaging host, started by Chrome for one tab with agent access on
//!   latex-local-agent mcp                        MCP server on stdio, started by the AI agent
//!   latex-local-agent remove-vscode <mcp.json>   uninstall: takes only our entry out of VS Code's MCP file
//! The host and the MCP server meet on a Unix socket: one connection per tool call, one JSON line each way.
//! Nothing here reads, stores or logs project text; the tab decides and answers every call.
mod host;
mod jsonc;
mod mcp;
mod socket;

pub const ORIGIN: &str = "chrome-extension://oekjjadnainlmdbgbdjokegaikafafke/";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        Some(ORIGIN) => host::serve(),
        Some("mcp") if args.len() == 1 => mcp::serve(),
        Some("remove-vscode") if args.len() == 2 => jsonc::remove_entry(std::path::Path::new(&args[1])),
        _ => Err("Unrecognized use".into()),
    };
    if let Err(error) = result { eprintln!("LaTeX Local agent helper: {error}"); std::process::exit(1); }
}
