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
    // A policy can belong to more than one client, each starting at ID 1.
    // Check the policy before binding, then the immutable queue identity,
    // including when draining cancellation commands after revocation.
    pub(super) fn bind_client(&mut self, client: &Client) -> PortResult<()> {
        if let Some(expected) = &self.connection {
            return expected.check(client);
        }
        client.check_policy(self.policy())?;
        self.connection = Some(client.queue());
        Ok(())
    }

    pub fn submit_to(
        &mut self,
        client: &Client,
        mut observe: impl FnMut(Dispatch),
    ) -> PortResult<bool> {
        self.bind_client(client)?;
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
                    let started = client.start_resource(
                        *resource,
                        NetworkOptions {
                            nonce: options.nonce,
                            referrer_policy: options.referrer_policy,
                            cache: options.cache,
                            parser_inserted: options.parser_inserted,
                            duplicate_attributes: options.duplicate_attributes,
                            ..Default::default()
                        },
                        self.fetches.take_initiator(job),
                    );
                    let id = started.map(|(id, variant)| {
                        self.fetches.bind_variant(job, variant);
                        observe(Dispatch::Started {
                            id,
                            url,
                            destination,
                            speculative,
                        });
                        id
                    });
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
        self.receive_timed(client, |id, part, _| observe(id, part))
    }
    pub(crate) fn receive_timed(
        &mut self,
        client: &Client,
        mut observe: impl FnMut(RequestId, &ResponsePart, std::time::Instant),
    ) -> PortResult<bool> {
        self.check()?;
        self.bind_client(client)?;
        let mut progress = false;
        for _ in 0..64 {
            let Some(delivery) = client.poll_resource(|id| self.fetches.accepts(id))? else {
                break;
            };
            progress = true;
            observe(delivery.id, &delivery.part, delivery.received);
            self.fetches
                .deliver(self.document(), delivery.id, delivery.part, delivery.frame)?;
        }
        Ok(progress)
    }
}
