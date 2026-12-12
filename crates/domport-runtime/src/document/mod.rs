//! Each replacement is staged in its own VM. Failure closes the candidate
//! and leaves the current document and its outstanding ACK intact.
use crate::{
    contract::*,
    loader::HtmlLoader,
    policy::{DocumentPolicy, Resource},
    vm::Vm,
};
use domport_core::{dom::Document, layout::ImageBackend, text::NativeTextBackend};
use std::{
    panic::{AssertUnwindSafe, catch_unwind},
    rc::Rc,
};

struct Active {
    policy: DocumentPolicy,
    vm: Rc<Vm<Document>>,
    loader: Option<HtmlLoader>,
    dispose: Vec<Box<dyn FnOnce()>>,
    #[cfg(feature = "framework-fixtures")]
    fixture: Option<crate::web_integration::Session>,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.vm.mark_revoked();
        self.policy.retire_with_owner();
        // A host cleanup failure must neither revive an old realm nor
        // prevent other registrations releasing their persistent JS values.
        for dispose in self.dispose.drain(..).rev() {
            let _ = catch_unwind(AssertUnwindSafe(dispose));
        }
        if let Some(loader) = self.loader.as_mut() {
            loader.cancel(self.vm.identity());
        }
        self.vm.revoke();
    }
}

pub struct Surface {
    id: SurfaceId,
    viewport: Viewport,
    last_generation: Generation,
    next_request: RequestId,
    current: Option<Active>,
    text: Option<NativeTextBackend>,
    images: Option<ImageBackend>,
    clipping: bool,
}

impl Surface {
    pub fn new(id: SurfaceId, viewport: Viewport) -> PortResult<Self> {
        if id == 0 || !viewport.valid() {
            return Err(PortError::Invalid);
        }
        Ok(Self {
            id,
            viewport,
            last_generation: 0,
            next_request: 1,
            current: None,
            text: None,
            images: None,
            clipping: false,
        })
    }
    pub fn id(&self) -> SurfaceId {
        self.id
    }
    pub fn viewport(&self) -> Viewport {
        self.viewport
    }
    /// Request IDs belong to the surface, independently of which navigation commits.
    pub fn request_id(&mut self) -> PortResult<RequestId> {
        let id = self.next_request;
        self.next_request = id.checked_add(1).ok_or(PortError::Quota)?;
        Ok(id)
    }
    pub fn generation(&self) -> Option<Generation> {
        self.current.as_ref().map(|d| d.vm.identity().generation)
    }
    pub fn policy(&self) -> PortResult<DocumentPolicy> {
        let policy = &self.current.as_ref().ok_or(PortError::Closed)?.policy;
        policy.require_live()?;
        Ok(policy.clone())
    }
    pub fn vm(&self) -> PortResult<Rc<Vm<Document>>> {
        self.current
            .as_ref()
            .map(|d| d.vm.clone())
            .ok_or(PortError::Closed)
    }
    pub fn on_dispose(&mut self, callback: impl FnOnce() + 'static) -> PortResult<()> {
        self.current
            .as_mut()
            .ok_or(PortError::Closed)?
            .dispose
            .push(Box::new(callback));
        Ok(())
    }
    pub fn set_text_backend(&mut self, backend: Option<NativeTextBackend>) -> PortResult<()> {
        if let Some(current) = &self.current {
            current
                .vm
                .with_document(|doc| doc.set_text_backend(backend.as_ref()))?;
        }
        self.text = backend;
        Ok(())
    }
    pub fn set_image_backend(&mut self, backend: ImageBackend) -> PortResult<()> {
        if self.images.is_some() || self.current.is_some() {
            return Err(PortError::Busy);
        }
        self.images = Some(backend);
        Ok(())
    }
    pub fn layout_enabled(&self) -> bool {
        self.images.is_some()
    }
    pub fn enable_clipping(&mut self) -> PortResult<()> {
        if !self.layout_enabled() {
            return Err(PortError::Invalid);
        }
        if self.clipping || self.last_generation != 0 {
            return Err(PortError::Busy);
        }
        self.clipping = true;
        Ok(())
    }
    pub fn clipping_enabled(&self) -> bool {
        self.clipping
    }
    pub fn resize(&mut self, viewport: Viewport) -> PortResult<()> {
        if !viewport.valid() {
            return Err(PortError::Invalid);
        }
        if let Some(active) = &self.current {
            active.vm.with_document(|d| d.resize(viewport))?;
        }
        self.viewport = viewport;
        Ok(())
    }
    fn stage(
        &mut self,
        create: fn(DocumentId, Viewport) -> PortResult<Document>,
        admit: impl FnOnce(DocumentId) -> PortResult<DocumentPolicy>,
        prepare: impl FnOnce(&mut Active) -> PortResult<()>,
    ) -> PortResult<Generation> {
        // Never recycle the ID of an unsuccessful candidate. Pending tasks
        // from its initial script may already refer to it.
        let generation = self
            .last_generation
            .checked_add(1)
            .ok_or(PortError::Quota)?;
        self.last_generation = generation;
        let mut document = create(
            DocumentId {
                surface: self.id,
                generation,
            },
            self.viewport,
        )?;
        if let Some(text) = &self.text {
            document.set_text_backend(Some(text))?;
        }
        if let Some(images) = &self.images {
            document.set_image_backend(Some(images))?;
        }
        let policy = admit(document.identity())?;
        let vm = Rc::new(Vm::with_budget(
            document,
            Default::default(),
            policy.budget().clone(),
        )?);
        policy.attach(&vm)?;
        let mut candidate = Active {
            policy,
            vm,
            loader: None,
            dispose: Vec::new(),
            #[cfg(feature = "framework-fixtures")]
            fixture: None,
        };
        prepare(&mut candidate)?;
        candidate.policy.require_live()?;
        self.current = Some(candidate);
        Ok(generation)
    }
    /// Admit a fresh native-selected realm before any JS or provider can run.
    /// Failed preparation revokes the candidate and preserves the live realm.
    pub fn replace_with_policy(
        &mut self,
        admit: impl FnOnce(DocumentId) -> PortResult<DocumentPolicy>,
        prepare: impl FnOnce(&Rc<Vm<Document>>, &DocumentPolicy) -> PortResult<()>,
    ) -> PortResult<Generation> {
        self.stage(Document::new, admit, |candidate| {
            prepare(&candidate.vm, &candidate.policy)
        })
    }

    /// Trusted host initializer. A script needs no extension or native grants.
    pub fn replace_with(
        &mut self,
        source: impl FnOnce(&Rc<Vm<Document>>) -> PortResult<()>,
    ) -> PortResult<Generation> {
        self.stage(Document::new, DocumentPolicy::local, |candidate| {
            source(&candidate.vm)
        })
    }
    pub fn load_script(&mut self, source: &str, url: &str) -> PortResult<Generation> {
        let filename = if url.is_empty() { "document.js" } else { url };
        if filename.contains('\0') {
            return Err(PortError::Invalid);
        }
        self.stage(Document::new, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, source.len() as u64)?;
            candidate.vm.eval_at(source, filename)
        })
    }
    pub fn load_html(&mut self, bytes: &[u8], url: &str) -> PortResult<Generation> {
        self.stage(Document::empty, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, bytes.len() as u64)?;
            let mut loader = HtmlLoader::new(candidate.vm.clone(), url, None)?;
            loader.load_local(bytes)?;
            candidate.loader = Some(loader);
            Ok(())
        })
    }
    #[cfg(feature = "framework-fixtures")]
    pub fn load_framework_fixture(&mut self, input: &[u8]) -> PortResult<Generation> {
        self.stage(Document::empty, DocumentPolicy::local, |candidate| {
            let _bytes = candidate
                .policy
                .budget()
                .reserve(Resource::ResponseBytes, input.len() as u64)?;
            let (loader, fixture) = crate::web_integration::Session::stage(&candidate.vm, input)?;
            candidate.loader = Some(loader);
            candidate.fixture = Some(fixture);
            Ok(())
        })
    }

    #[cfg(feature = "framework-fixtures")]
    pub fn inspect_framework_fixture(
        &mut self,
        generation: Generation,
        text: &str,
    ) -> PortResult<Vec<u8>> {
        let active = self.current.as_mut().ok_or(PortError::Closed)?;
        if active.vm.identity().generation != generation {
            return Err(PortError::Stale);
        }
        let fixture = active.fixture.as_mut().ok_or(PortError::Denied)?;
        if !text.is_empty() {
            fixture.release_entry(&active.vm, text)?;
        }
        fixture.snapshot(&active.vm)
    }

    pub fn click(&self, tap: Tap) -> PortResult<bool> {
        let vm = self.vm()?;
        let accepted = vm.click(tap)?;
        #[cfg(feature = "framework-fixtures")]
        if let Some(fixture) = self.current.as_ref().and_then(|a| a.fixture.as_ref()) {
            fixture.advance(&vm)?;
        }
        Ok(accepted)
    }
    pub fn flush(&self) -> PortResult<Option<MountBatch>> {
        let Some(active) = &self.current else {
            return Ok(None);
        };
        active.vm.with_document(DocumentPort::flush)
    }
    pub fn ack(&self, generation: Generation, revision: Revision, applied: bool) -> PortResult<()> {
        self.vm()?
            .with_document(|doc| doc.ack(generation, revision, applied))
    }
}
