// SPDX-License-Identifier: AGPL-3.0-only
//! Native-messaging host for one tab: forwards each agent request to the tab and its answer back.
//! To the tab:   {ev:"ready"} | {ev:"error",error} | {ev:"call",id,client,agent,tool,args} | {ev:"cancel",id}
//! From the tab: {id,result} | {id,error}
use crate::{mcp, socket::{self, MAX_REQUEST, MAX_RESPONSE}};
use serde_json::{json, Value};
use std::{collections::HashMap, io::{self, Read, Write}, os::unix::net::UnixStream, sync::{atomic::{AtomicU64, AtomicUsize, Ordering}, mpsc::{self, RecvTimeoutError, Sender}, Arc, Mutex},
    thread, time::{Duration, Instant}};

const MAX_CONNECTIONS: usize = 8;
const REQUEST_WITHIN: Duration = Duration::from_secs(5);
const ANSWER_WITHIN: Duration = Duration::from_secs(240); // a compile

type Waiting = Arc<Mutex<HashMap<u64, Sender<Value>>>>;

fn send(value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "Invalid message")?;
    if bytes.len() > 900_000 { return Err("Message too large".into()); }
    let mut out = io::stdout().lock();
    out.write_all(&(bytes.len() as u32).to_ne_bytes()).and_then(|_| out.write_all(&bytes)).and_then(|_| out.flush()).map_err(|_| "The tab closed".into())
}

fn name(value: &Value, limit: usize) -> Option<&str> { value.as_str().filter(|text| latex_core::policy::agent::plain(text, limit)) }

/// A request's checked parts; the tab checks the arguments themselves.
fn request(line: &[u8]) -> Result<Value, String> {
    let value: Value = serde_json::from_slice(line).map_err(|_| "Invalid request")?;
    let client = name(&value["client"], 32).filter(|client| client.len() == 32 && client.bytes().all(|b| b.is_ascii_hexdigit())).ok_or("Invalid request")?;
    let agent = name(&value["agent"], 80).ok_or("Invalid request")?;
    let tool = name(&value["tool"], 40).filter(|tool| mcp::known(tool)).ok_or("Unknown tool")?;
    if !value["args"].is_object() { return Err("Invalid request".into()); }
    latex_core::policy::agent::validate(tool, &value["args"])?; // this process applies the policy itself: the tab is not trusted to have done it
    Ok(json!({"ev": "call", "client": client, "agent": agent, "tool": tool, "args": value["args"]}))
}

fn handle(stream: &mut UnixStream, waiting: &Waiting, id: u64, user: u32) -> Result<Value, String> {
    if !socket::peer_is(stream, user) { return Err("Refused".into()); }
    let mut call = request(&socket::read_line(stream, MAX_REQUEST, REQUEST_WITHIN)?)?;
    call["id"] = json!(id);
    let (answer, answers) = mpsc::channel();
    waiting.lock().map_err(|_| "The tab closed")?.insert(id, answer);
    let outcome = send(&call).and_then(|_| {
        let end = Instant::now() + ANSWER_WITHIN;
        loop { // an agent that gives up closes its connection: stop the tab's work too
            match answers.recv_timeout(Duration::from_millis(250)) {
                Ok(value) => return Ok(value),
                Err(RecvTimeoutError::Disconnected) => return Err("The tab closed".into()),
                Err(RecvTimeoutError::Timeout) if Instant::now() >= end => { let _ = send(&json!({"ev": "cancel", "id": id})); return Err("The tab took too long".into()); }
                Err(RecvTimeoutError::Timeout) => if gone(stream) { let _ = send(&json!({"ev": "cancel", "id": id})); return Err("Canceled".into()); },
            }
        }
    });
    if let Ok(mut waiting) = waiting.lock() { waiting.remove(&id); }
    outcome
}

fn gone(stream: &mut UnixStream) -> bool {
    if stream.set_nonblocking(true).is_err() { return true; }
    let state = stream.read(&mut [0u8; 1]);
    let _ = stream.set_nonblocking(false);
    !matches!(state, Err(error) if error.kind() == io::ErrorKind::WouldBlock) // one line per connection: more bytes are a protocol error
}

pub fn serve() -> Result<(), String> {
    let bound = match socket::bind() {
        Ok(bound) => bound,
        Err(error) => { let _ = send(&json!({"ev": "error", "error": error})); return Err(error); }
    };
    let waiting: Waiting = Arc::default();
    let listener = bound.listener.try_clone().map_err(|_| "Agent connection unavailable")?;
    let accepted = Arc::clone(&waiting);
    thread::spawn(move || {
        let (next, open) = (AtomicU64::new(1), Arc::new(AtomicUsize::new(0)));
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { thread::sleep(Duration::from_millis(50)); continue };
            let _ = stream.set_write_timeout(Some(REQUEST_WITHIN));
            if open.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                open.fetch_sub(1, Ordering::SeqCst);
                let _ = stream.write_all(b"{\"error\":\"Too many requests at once\"}\n"); continue;
            }
            let (id, waiting, open) = (next.fetch_add(1, Ordering::Relaxed), Arc::clone(&accepted), Arc::clone(&open));
            thread::spawn(move || {
                let reply = match handle(&mut stream, &waiting, id, socket::me()) { Ok(value) => value, Err(error) => json!({"error": error}) };
                let mut line = reply.to_string();
                if line.len() > MAX_RESPONSE { line = json!({"error": "The answer is too large; ask for a smaller part"}).to_string(); }
                line.push('\n');
                let _ = stream.write_all(line.as_bytes());
                open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    send(&json!({"ev": "ready"}))?;
    let mut input = io::stdin().lock();
    loop {
        let mut header = [0; 4];
        match input.read_exact(&mut header) { Ok(()) => (), Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()), Err(_) => return Err("Input closed".into()) }
        let length = u32::from_ne_bytes(header) as usize;
        if length == 0 || length > MAX_RESPONSE + 64 * 1024 { return Err("Invalid frame length".into()); }
        let mut bytes = vec![0; length];
        input.read_exact(&mut bytes).map_err(|_| "Incomplete frame")?;
        let value: Value = serde_json::from_slice(&bytes).map_err(|_| "Invalid message")?;
        let id = value["id"].as_u64().ok_or("Invalid answer")?;
        let reply = match value.get("error").and_then(Value::as_str) { Some(error) => json!({"error": error}), None => json!({"result": value["result"]}) };
        if let Some(answer) = waiting.lock().map_err(|_| "Input closed")?.remove(&id) { let _ = answer.send(reply); } // late answers are dropped
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_peer_with_the_wrong_user_id_gets_no_answer_and_reaches_no_tab() {
        let (mut ours, _theirs) = UnixStream::pair().unwrap();
        let waiting: Waiting = Arc::default();
        assert_eq!(handle(&mut ours, &waiting, 1, socket::me() + 1).unwrap_err(), "Refused");
        assert!(waiting.lock().unwrap().is_empty());
    }
}
