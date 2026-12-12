//! Real document thread, HTTP client, parser, JS runtime, CSS and native
//! mount batches. The mobile harness validates actual native presentation.
use super::*;
use crate::resources::tests::server;
use domport_core::layout::ImageSize;
use server::Server;

const DOC: DocumentId = DocumentId {
    surface: 107,
    generation: 11,
};
const URL: &str = "https://fixture.test/article";
const REQUEST: RequestId = 73;
const VIEW: Viewport = Viewport {
    width: 360.,
    height: 640.,
    scale: 2.,
};
const OBSERVE: &str = r#"<!doctype html><script nonce=ok>
  const log = globalThis.log = [document.readyState]
  const mark = globalThis.mark = x=>log.push(x)
  document.addEventListener('readystatechange',()=>mark(document.readyState))
  document.addEventListener('DOMContentLoaded',()=>mark('DCL'))
  addEventListener('load',e=>mark(e.target===document?'load':'wrong-target'))
  addEventListener('pageshow',e=>mark('show:'+e.persisted))
  addEventListener('pagehide',e=>mark('hide:'+e.persisted))
</script>"#;
const PIXEL: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x20\0\0\0\x10";

struct Fixture {
    page: Page,
    time: u64,
    _images: ImageBackend,
}
impl Fixture {
    fn new(url: &str) -> PortResult<Self> {
        Self::with_headers(url, vec![])
    }
    fn with_headers(url: &str, mut headers: Headers) -> PortResult<Self> {
        headers.push(("Content-Type".into(), "text/html;charset=utf-8".into()));
        let policy = DocumentPolicy::web(DOC, url, "shared")?;
        let client = Rc::new(Client::new(policy.clone(), url, headers.clone())?);
        let images = ImageBackend::new(|bytes| {
            if bytes == PIXEL {
                ImageSize::checked(32, 16)
            } else {
                Err(PortError::Invalid)
            }
        });
        let host = Host {
            viewport: VIEW,
            generations: Rc::new(Cell::new(DOC.generation)),
            text: None,
            images: Some(&images),
            native_scroll: false,
        };
        let page = Page::new(policy, client, url, headers, REQUEST, host)?;
        Ok(Self {
            page,
            time: 40_000_000_000,
            _images: images,
        })
    }
    fn feed(&mut self, source: &str, eof: bool) -> PortResult<()> {
        let input = ResponsePart::Bytes(source.as_bytes().to_vec());
        assert_eq!(self.page.receive(DOC, REQUEST, &input)?, source.len());
        if eof {
            self.page.receive(DOC, REQUEST, &ResponsePart::End)?;
        }
        self.drain()
    }
    fn drain(&mut self) -> PortResult<()> {
        for _ in 0..256 {
            self.time += 1_000;
            if !self.page.pump(self.time)? {
                return Ok(());
            }
        }
        panic!("non-quiescent task loop: {:?}", self.page.trace)
    }
    fn render(&mut self) -> PortResult<Option<MountBatch>> {
        self.page.render(self.time)
    }
    fn commit(&mut self) -> PortResult<MountBatch> {
        let batch = self.render()?.expect("presentation batch");
        self.page.ack(batch.generation, batch.revision, true)?;
        Ok(batch)
    }
    fn log(&self) -> PortResult<Vec<String>> {
        self.page.vm()?.eval("log.slice()")
    }
}
fn click(batch: &MountBatch, id: NodeId) -> Tap {
    Tap {
        surface_id: batch.surface_id,
        generation: batch.generation,
        revision: batch.revision,
        view_id: id,
        x: 3.,
        y: 2.,
        monotonic_ns: 77,
    }
}
fn view(batch: &MountBatch, text: &str) -> NodeId {
    batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { id, initial, .. } if initial.text.as_deref() == Some(text) => {
                Some(*id)
            }
            _ => None,
        })
        .unwrap_or_else(|| panic!("no view for {text:?} in {batch:?}"))
}

#[test]
fn open_stream_commits_the_first_body_and_signals_before_async_and_eof() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(OBSERVE, false)?;
    assert!(f.render()?.is_none());
    f.feed(r#"<script async src="/hold.js"></script><body><button id=early>early</button>
        <script>
        if(document.readyState==='loading' && document.getElementById('early') && !document.getElementById('late')) {
            const ack=new Image(); ack.src='ack.png';document.body.appendChild(ack);mark('early')
        }
        </script>"#,false)?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/ack.png") && s.requested("/hold.js"))
    })?;
    let first = f.commit()?;
    let early = view(&first, "early");
    assert!(!f.page.stream.stats().source_ended);
    assert_eq!(f.log()?, ["loading", "early"]);
    server.send("/ack.png", 200, "Content-Type: image/png\r\n", PIXEL);
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.realm.client.pending() == 1)
    })?;
    let second = f.commit()?;
    assert!(
        second
            .ops
            .iter()
            .all(|op| !matches!(op, MountOp::Create { .. }))
    );
    assert!(
        second
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Update{patch,..} if patch.image.is_some()))
    );
    assert!(!f.page.stream.stats().source_ended);
    f.feed("<p id=late>late</p>", true)?;
    assert_eq!(f.log()?, ["loading", "early", "interactive", "DCL"]);
    let third = f.commit()?;
    assert!(
        !third
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Create{id,..} if *id==early))
    );
    server.send(
        "/hold.js",
        200,
        "Content-Type: text/javascript\r\n",
        b"mark('async')",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert_eq!(
        f.log()?,
        [
            "loading",
            "early",
            "interactive",
            "DCL",
            "async",
            "complete",
            "load",
            "show:false"
        ]
    );
    assert!(f.page.vm()?.eval::<bool>(r#"
      performance.getEntriesByType('resource').map(x=>x.name.split('/').pop()).join()==='ack.png,hold.js' &&
      performance.getEntriesByType('resource')[0].responseEnd < performance.getEntriesByType('resource')[1].responseEnd
    "#)?);
    println!(
        "Early native batch acknowledged before EOF and held async. Real image GET and incremental update observed."
    );
    Ok(())
}

#[test]
fn stylesheet_blocks_first_commit_without_postponing_dom_content_loaded_directly() -> PortResult<()>
{
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(
        &format!("{OBSERVE}<link rel=stylesheet href=delay.css><body><button>waiting</button>"),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/delay.css"))
    })?;
    assert_eq!(f.log()?, ["loading", "interactive", "DCL"]);
    for _ in 0..4 {
        assert!(f.render()?.is_none());
    }
    server.send(
        "/delay.css",
        200,
        "Content-Type: text/css\r\n",
        b"button{width:123px;background-color:#24714c}",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let batch = f.commit()?;
    assert_eq!(batch.revision, 1);
    let id = view(&batch, "waiting");
    assert!(batch.ops.iter().any(|op|matches!(op,MountOp::Create{id:target,initial,..}
      if *target==id && initial.frame.unwrap().width==123. && initial.background==Some(0x24714cff))));
    assert!(f.page.vm()?.eval::<bool>(
        "document.querySelector('link').sheet.ownerNode===document.querySelector('link')"
    )?);
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "DCL",
            "complete",
            "load",
            "show:false"
        ]
    );
    Ok(())
}

#[test]
fn failed_images_release_load_and_lazy_images_do_not_block_it() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><img id=bad src=missing.png><img id=lazy src=later.png loading=lazy>
        <script>document.getElementById('bad').onerror=()=>mark('failed')</script>"#
        ),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/missing.png"))
    })?;
    assert!(!f.page.complete());
    assert_eq!(f.page.graph.borrow().pending().lazy, 1);
    server.send(
        "/missing.png",
        404,
        "Content-Type: text/plain\r\n",
        b"missing",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "DCL",
            "failed",
            "complete",
            "load",
            "show:false"
        ]
    );
    assert_eq!(server.requests.len(), 1);
    Ok(())
}

#[test]
fn persisted_restore_reuses_vm_dom_ack_and_timer_without_reinitializing() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><button>same</button><script>
        globalThis.saved=document.querySelector('button')
        saved.onclick=()=>mark('tapped')
        setTimeout(()=>mark('timer'),20)
        mark('init')</script>"#
        ),
        true,
    )?;
    let first = f.render()?.unwrap();
    assert_eq!(f.page.hide(true, f.time), Err(PortError::Busy));
    f.page.ack(DOC.generation, first.revision, true)?;
    let retained = f.page.vm()?;
    f.page.hide(true, f.time)?;
    f.time += 4_000_000_000;
    assert_eq!(f.page.pump(f.time), Err(PortError::Stale));
    assert_eq!(
        f.page.click(click(&first, view(&first, "same"))),
        Err(PortError::Stale)
    );
    assert!(matches!(f.page.render(f.time), Err(PortError::Stale)));
    assert!(retained.eval::<bool>("document.hidden && document.visibilityState==='hidden'")?);
    f.page.restore(f.time)?;
    assert_eq!(f.page.restore(f.time), Err(PortError::Stale));
    assert!(Rc::ptr_eq(&retained, &f.page.vm()?));
    assert!(retained.eval::<bool>("!document.hidden&&saved===document.querySelector('button')")?);
    f.drain()?;
    assert!(f.render()?.is_none());
    f.page.click(click(&first, view(&first, "same")))?;
    f.time += 21_000_000;
    f.drain()?;
    assert_eq!(
        f.log()?,
        [
            "loading",
            "init",
            "interactive",
            "DCL",
            "complete",
            "load",
            "show:false",
            "hide:true",
            "show:true",
            "tapped",
            "timer"
        ]
    );
    f.page.hide(false, f.time)?;
    assert_eq!(
        retained.execute("throw Error('stale')"),
        Err(PortError::Closed)
    );
    Ok(())
}

#[test]
fn replacement_from_a_timer_after_load_invalidates_old_input_and_ack() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(&format!("{OBSERVE}<body><button>before</button>"), true)?;
    let old = f.page.vm()?;
    let previous = f.render()?.unwrap();
    old.execute("setTimeout(()=>{document.open();document.write('<body><button>after</button>');document.close()},0)")?;
    f.drain()?;
    assert_eq!(f.page.identity().generation, DOC.generation + 1);
    assert_eq!(old.execute("globalThis.bad=true"), Err(PortError::Closed));
    assert_eq!(
        f.page.receive(DOC, REQUEST, &ResponsePart::End),
        Err(PortError::Stale)
    );
    assert_eq!(
        f.page.ack(DOC.generation, previous.revision, true),
        Err(PortError::Stale)
    );
    assert_eq!(
        f.page.click(click(&previous, view(&previous, "before"))),
        Err(PortError::Stale)
    );
    let batch = f.commit()?;
    view(&batch, "after");
    assert!(f.page.complete());
    Ok(())
}

#[test]
fn child_document_origin_visibility_message_and_native_identity_are_scoped() -> PortResult<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let data=STANDARD.encode(r#"<!doctype html><button id=b>child</button><script>
        const button=document.getElementById('b')
        button.onclick=()=>parent.postMessage({label:'tap'},'*')
        const payload={label:document.readyState,seen:!!button,later:!!document.getElementById('later')}
        payload.self=payload; parent.postMessage(payload,'*');parent.postMessage('wrong','https://other.test')
        </script><div id=later></div>"#);
    let mut f = Fixture::new(URL)?;
    f.feed(&format!(r#"{OBSERVE}<body><script>
        addEventListener('message',e=>mark([e.origin,e.source===frames[0],e.data.label,e.data.seen,e.data.later,e.data.self===e.data].join('|')))
        </script><button>parent</button><iframe id=frame style="display:block;width:220px;height:80px" src="data:text/html;base64,{data}"></iframe>"#),true)?;
    assert!(f.page.complete());
    let log = f.log()?;
    assert!(
        log.iter().any(|s| s == "null|true|loading|true|false|true"),
        "{log:?}"
    );
    assert_eq!(log.iter().filter(|s| s.starts_with("null")).count(), 1);
    let batch = f.commit()?;
    let parent = view(&batch, "parent");
    let child = view(&batch, "child");
    assert_ne!(parent, child);
    assert!(child > u32::MAX as u64);
    let tap = click(&batch, child);
    f.page.click(tap)?;
    f.drain()?;
    assert_eq!(f.log()?.last().unwrap(), "null|true|tap|||false");
    let old = f.page.children.values().next().unwrap().page.vm()?;
    f.page
        .vm()?
        .execute("document.getElementById('frame').srcdoc='<button>new child</button>'")?;
    f.drain()?;
    assert_eq!(old.execute("throw Error('stale')"), Err(PortError::Closed));
    assert_eq!(f.page.click(tap), Err(PortError::Stale));
    let changed = f.commit()?;
    assert_ne!(view(&changed, "new child"), child);
    assert!(
        changed
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Destroy{id} if *id==child))
    );
    assert!(
        !changed
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Create{id,..} if *id==parent))
    );
    assert_eq!(
        f.page.ack(DOC.generation, batch.revision, true),
        Err(PortError::Stale)
    );
    assert_eq!(f.page.click(tap), Err(PortError::Stale));
    Ok(())
}
