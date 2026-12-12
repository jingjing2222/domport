//! Compiled only into physical measurement and rehearsal binaries.
//! Capture timestamps at the boundaries, serialize them after the timed work.
use serde_json::{Value, json};
use std::{sync::Mutex, time::Instant};

struct Event {
    at: Instant,
    kind: &'static str,
    generation: u64,
    value: u64,
    evidence: Option<String>,
}
static TRACE: Mutex<Option<(Instant, Vec<Event>)>> = Mutex::new(None);
pub fn begin(epoch: Instant) {
    *TRACE.lock().unwrap() = Some((epoch, Vec::with_capacity(64)))
}
pub fn record(kind: &'static str, generation: u64, value: u64, evidence: Option<&str>) {
    if let Some((_, events)) = TRACE.lock().unwrap().as_mut() {
        if events.len() >= 256 {
            return;
        }
        events.push(Event {
            at: Instant::now(),
            kind,
            generation,
            value,
            evidence: evidence.map(str::to_owned),
        })
    }
}
pub fn end() -> Vec<Value> {
    let Some((epoch, events)) = TRACE.lock().unwrap().take() else {
        return Vec::new();
    };
    events
        .into_iter()
        .map(|ev| {
            json!({
                "at":ev.at.duration_since(epoch).as_nanos().to_string(),"kind":ev.kind,
                "generation":ev.generation,"value":ev.value.to_string(),"evidence":ev.evidence
            })
        })
        .collect()
}
