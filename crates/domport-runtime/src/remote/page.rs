//! One URL navigation owns a single lifecycle engine. Navigation uses an
//! increasing presentation generation while the document retains its private
//! identity and event targets across back-forward cache restores.
use super::*;
use crate::lifecycle;

pub struct Page {
    inner: lifecycle::Page,
    presentation: Generation,
}
impl std::ops::Deref for Page {
    type Target = lifecycle::Page;
    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}
impl Page {
    pub fn new(
        policy: DocumentPolicy,
        client: Rc<Client>,
        url: &str,
        headers: Headers,
        request: RequestId,
        host: Host<'_>,
    ) -> PortResult<Self> {
        let native = lifecycle::Host {
            viewport: host.viewport,
            text: host.text,
            images: host.images,
            generations: host.generations,
            native_scroll: host.native_scroll,
        };
        let mut inner = lifecycle::Page::new_with_scripting(
            policy,
            client,
            url,
            headers,
            request,
            native,
            host.scripting,
        )?;
        if let Some(handlers) = host.assets {
            inner.set_asset_handler(handlers.install, handlers.release)?;
        }
        Ok(Self {
            presentation: inner.identity().generation,
            inner,
        })
    }
    pub fn presentation(&self) -> Generation {
        self.presentation
    }
    pub fn receive(&mut self, part: &ResponsePart) -> PortResult<usize> {
        self.inner
            .receive(self.inner.identity(), self.inner.request(), part)
    }
    pub fn pump(&mut self, now: u64) -> PortResult<bool> {
        let original = self.inner.identity();
        let progress = self.inner.pump(now)?;
        if self.inner.identity() != original {
            self.presentation = self.inner.identity().generation;
        }
        Ok(progress)
    }
    pub fn hide(&mut self, now: u64) {
        let _ = self.inner.hide(false, now);
    }
    pub(super) fn abort_loading(&mut self) -> PortResult<()> {
        self.inner.abort_loading()
    }
    pub(super) fn freeze(&mut self, now: u64) -> PortResult<()> {
        self.inner.hide(true, now)
    }
    pub(super) fn restore(
        &mut self,
        now: u64,
        generation: Generation,
        viewport: Viewport,
    ) -> PortResult<()> {
        if generation <= self.presentation {
            return Err(PortError::Stale);
        }
        self.inner.restore(now)?;
        self.inner.vm()?.resume_presentation(generation)?;
        self.presentation = generation;
        self.inner.resize(viewport)
    }
    pub fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        self.inner.resize(viewport)
    }
    pub fn click(&mut self, mut event: Tap) -> PortResult<bool> {
        if event.generation != self.presentation {
            return Err(PortError::Stale);
        }
        event.generation = self.inner.identity().generation;
        self.inner.click(event)
    }
    pub fn render(&mut self, now: u64) -> PortResult<Option<MountBatch>> {
        let mut batch = self.inner.render(now)?;
        if let Some(b) = batch.as_mut() {
            b.generation = self.presentation
        }
        Ok(batch)
    }
    pub fn ack(
        &mut self,
        generation: Generation,
        revision: Revision,
        applied: bool,
    ) -> PortResult<()> {
        if generation != self.presentation {
            return Err(PortError::Stale);
        }
        self.inner
            .ack(self.inner.identity().generation, revision, applied)
    }
    pub fn take_trace(&mut self) -> Vec<lifecycle::Trace> {
        self.inner.take_trace()
    }
    pub fn take_resource_trace(&mut self) -> Vec<crate::resources::Trace> {
        self.inner.take_resource_trace()
    }
}

#[cfg(test)]
#[path = "../../../../tests/lifecycle/reactivation.rs"]
mod reactivation;
