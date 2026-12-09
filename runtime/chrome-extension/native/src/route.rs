// SPDX-License-Identifier: AGPL-3.0-only
//! One program, one Chrome host name (com.cenker.latex_local). Chrome does not say which host name started a process, so the
//! operation decides: the first frame of a connection names the part of the helper it is for, and that connection stays with
//! that part until it ends (each connectNative is its own process). A TeX connection can therefore never open a LAN listener,
//! an agent socket or a sandboxed kernel, and the other way round.
//!   agent_serve        tab with agent access on         agent/host.rs   (the MCP side is `latex-local-host mcp`)
//!   research_*         device-local research, Jupyter    research/
//!   addresses open admit drop connect close send        LAN room relay and participant socket     lan.rs
//!   everything else    TeX compile, TeX choice, github_*  main.rs, tex.rs, github.rs
use serde_json::Value;
use std::io::{self, Cursor, Read};

enum Part { Tex, Lan, Research, Agent }
fn part(op: &str) -> Part {
    match op {
        "agent_serve" => Part::Agent,
        "addresses" | "open" | "admit" | "drop" | "connect" | "close" | "send" => Part::Lan,
        _ if op.starts_with("research_") => Part::Research,
        _ => Part::Tex,
    }
}

const FIRST_FRAME_MAX: usize = 4 << 20; // the largest request any part accepts (research); each part applies its own limit again

pub fn connection() {
    let mut input = io::stdin().lock();
    let mut header = [0u8; 4];
    match input.read_exact(&mut header) { Ok(()) => (), Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return, Err(_) => { eprintln!("Input closed"); std::process::exit(1); } }
    let length = u32::from_ne_bytes(header) as usize;
    if length == 0 || length > FIRST_FRAME_MAX { eprintln!("Invalid frame length"); std::process::exit(1); }
    let mut frame = header.to_vec(); frame.resize(4 + length, 0);
    if input.read_exact(&mut frame[4..]).is_err() { eprintln!("Incomplete frame"); std::process::exit(1); }
    // A frame that is not JSON goes to the TeX part, which refuses it as it always did.
    let selected = serde_json::from_slice::<Value>(&frame[4..]).ok().and_then(|value| value["op"].as_str().map(part)).unwrap_or(Part::Tex);
    let fail = |message: &str| { eprintln!("{message}"); std::process::exit(1) };
    match selected {
        Part::Agent => { drop(input); if let Err(error) = crate::agent::serve_host() { fail(&format!("LaTeX Local agent helper: {error}")); } }, // the first frame only chose the part
        Part::Lan => if crate::lan::serve(Cursor::new(frame).chain(input)).is_err() { fail("LAN sharing helper disconnected") },
        Part::Research => { crate::research::serve(Cursor::new(frame).chain(input)); std::process::exit(0); },
        Part::Tex => if crate::serve(Cursor::new(frame).chain(input)).is_err() { fail("Local TeX helper disconnected") },
    }
}

#[cfg(test)] mod tests {
    use super::*;
    #[test] fn every_operation_reaches_exactly_one_part() {
        for op in ["status", "select", "choose", "begin", "chunk", "cancel", "compile", "github_status", "github_sync", "", "unknown"] { assert!(matches!(part(op), Part::Tex), "{op}"); }
        for op in ["addresses", "open", "admit", "drop", "connect", "close", "send"] { assert!(matches!(part(op), Part::Lan), "{op}"); }
        for op in ["research_status", "research_select", "research_kernel", "research_feature", "research_consent", "research_start", "research_run", "research_interrupt", "research_restart", "research_script", "research_cancel-script", "research_shutdown"] { assert!(matches!(part(op), Part::Research), "{op}"); }
        assert!(matches!(part("agent_serve"), Part::Agent));
        assert!(matches!(part("status"), Part::Tex) && matches!(part("research_status"), Part::Research), "the former status/select collision is gone");
    }
}
