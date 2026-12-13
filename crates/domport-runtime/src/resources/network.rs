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
        let identity = client.identity();
        if let Some(expected) = &self.connection {
            if !expected.ptr_eq(&identity) {
                return Err(if expected.strong_count() == 0 {
                    PortError::Stale
                } else {
                    PortError::Denied
                });
            }
        } else {
            client.check_policy(self.policy())?;
            self.connection = Some(identity);
        }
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
        self.bind_client(client)?;
        let mut progress = false;
        for _ in 0..64 {
            let Some((id, part)) = client.poll_resource(|id| self.fetches.accepts(id))? else {
                break;
            };
            progress = true;
            observe(id, &part);
            self.receive(self.document(), id, part)?;
        }
        Ok(progress)
    }
}
