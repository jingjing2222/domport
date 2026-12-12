use super::*;
use crate::resources::Dispatch;
use std::{collections::HashMap, time::Instant};
use url::Url;

struct Record {
    url: String,
    initiator: &'static str,
    start: f64,
    head: f64,
    decoded: u64,
    local: bool,
    details: bool,
}
pub(super) struct Requests {
    born: Instant,
    pending: HashMap<RequestId, Record>,
}
impl Default for Requests {
    fn default() -> Self {
        Self {
            born: Instant::now(),
            pending: HashMap::new(),
        }
    }
}
impl Requests {
    fn now(&self) -> f64 {
        self.born.elapsed().as_secs_f64() * 1000.
    }
    pub fn submit(&mut self, realm: &Realm, graph: &mut Resources) -> PortResult<bool> {
        graph.submit_to(&realm.client, |event| match event {
            Dispatch::Started {
                id,
                url,
                destination,
                speculative,
            } => {
                let timing = Record {
                    url,
                    initiator: match destination.as_str() {
                        _ if speculative => "link",
                        "script" | "module" => "script",
                        "style" => "link",
                        "font" => "css",
                        "iframe" => "iframe",
                        "image" => "img",
                        _ => "other",
                    },
                    start: self.now(),
                    head: 0.,
                    decoded: 0,
                    local: false,
                    details: false,
                };
                self.pending.insert(id, timing);
            }
            Dispatch::Cancelled(id) => {
                self.pending.remove(&id);
            }
        })
    }
    pub fn receive(
        &mut self,
        realm: &Realm,
        graph: &SharedResources,
        vm: &Vm<Document>,
    ) -> PortResult<bool> {
        let mut finished = Vec::new();
        let progress = graph.borrow_mut().receive_from(&realm.client, |id, part| {
            let Some(record) = self.pending.get_mut(&id) else {
                return;
            };
            let mut publish = None;
            match part {
                ResponsePart::Head {
                    headers, final_url, ..
                } => {
                    record.head = self.born.elapsed().as_secs_f64() * 1000.;
                    record.local = realm.client.locally_served(id);
                    let origin = realm.policy.principal().origin.as_str();
                    record.details = (origin != "null"
                        && [&record.url, final_url].iter().all(|raw| {
                            Url::parse(raw)
                                .is_ok_and(|url| url.origin().ascii_serialization() == origin)
                        }))
                        || headers.iter().any(|(k, v)| {
                            k.eq_ignore_ascii_case("timing-allow-origin")
                                && v.split(',')
                                    .any(|v| matches!(v.trim(), "*") || v.trim() == origin)
                        });
                }
                ResponsePart::Bytes(data) => record.decoded += data.len() as u64,
                ResponsePart::End | ResponsePart::Failed(_) => publish = self.pending.remove(&id),
                ResponsePart::Cancelled => {
                    self.pending.remove(&id);
                }
            }
            if let Some(record) = publish {
                finished.push((record, self.now()))
            }
        })?;
        for (r, end) in finished {
            vm.turn(|ctx| {
                web::call::<()>(
                    ctx,
                    "resourceTime",
                    (
                        r.url,
                        r.initiator,
                        r.start,
                        r.head,
                        end,
                        r.decoded,
                        r.details.then_some(r.local),
                    ),
                )
            })?;
        }
        Ok(progress)
    }
}
