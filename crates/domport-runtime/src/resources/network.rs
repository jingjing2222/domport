//! One document-thread adapter for the graph and the W11 client. Never pass
//! a VM into the client poll or execute author code while this graph is held.
use super::*;
use crate::network::{Client, Options as NetworkOptions};

pub enum Dispatch {
    Started {
        id: RequestId,
        url: String,
        destination: String,
        speculative: bool,
    },
    Cancelled(RequestId),
}
impl Resources {
    fn check_client(&self, client: &Client) -> PortResult<()> {
        if let Some(expected) = &self.client {
            let owner = expected.upgrade().ok_or(PortError::Stale)?;
            if !std::ptr::eq(owner.as_ref(), client) {
                return Err(PortError::Denied);
            }
        }
        Ok(())
    }

    pub fn submit_to(
        &mut self,
        client: &Client,
        mut observe: impl FnMut(Dispatch),
    ) -> PortResult<bool> {
        self.check_client(client)?;
        let mut progress = false;
        for _ in 0..64 {
            let Some(cmd) = self.next_command() else {
                break;
            };
            progress = true;
            match cmd {
                Command::Start {
                    job,
                    resource,
                    options,
                } => {
                    let url = resource.request.url.clone();
                    let destination = resource.destination.clone();
                    let speculative = resource.speculative;
                    let id = client.start_with(
                        *resource,
                        NetworkOptions {
                            nonce: options.nonce,
                            referrer_policy: options.referrer_policy,
                            cache: options.cache,
                            parser_inserted: options.parser_inserted,
                            duplicate_attributes: options.duplicate_attributes,
                            ..Default::default()
                        },
                    );
                    if let Ok(id) = id {
                        observe(Dispatch::Started {
                            id,
                            url,
                            destination,
                            speculative,
                        })
                    }
                    self.started(job, id)?;
                }
                Command::Cancel(id) => {
                    client.cancel(id);
                    observe(Dispatch::Cancelled(id))
                }
            }
        }
        Ok(progress)
    }
    pub fn receive_from(
        &mut self,
        client: &Client,
        mut observe: impl FnMut(RequestId, &ResponsePart),
    ) -> PortResult<bool> {
        self.check()?;
        self.check_client(client)?;
        let mut progress = false;
        for _ in 0..64 {
            let Some(delivery) = client.poll_resource()? else {
                break;
            };
            progress = true;
            if !self.fetches.accepts(delivery.id) {
                continue;
            }
            observe(delivery.id, &delivery.part);
            self.fetches
                .deliver(self.document(), delivery.id, delivery.part, delivery.frame)?;
        }
        Ok(progress)
    }
}
