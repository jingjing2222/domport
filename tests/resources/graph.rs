//! Protocol tests explicitly hold transport responses at the P00 boundary.
//! The parser, live DOM, CSS engine, JavaScript VM and image slots are real.
use super::*;
use crate::{loader::HtmlLoader, vm::Vm};
use domport_core::layout::{ImageBackend, ImageSize};
use std::rc::Rc;
#[path = "live.rs"]
mod live;
#[path = "server.rs"]
pub(crate) mod server;

const DOC: DocumentId = DocumentId {
    surface: 101,
    generation: 7,
};
const URL: &str = "https://example.test/story/index.html";
const VIEW: Viewport = Viewport {
    width: 360.,
    height: 720.,
    scale: 2.,
};

struct Page {
    vm: Rc<Vm<Document>>,
    graph: Resources,
    next: RequestId,
    _loader: HtmlLoader,
    _images: ImageBackend,
}

impl Page {
    fn new(markup: &str) -> PortResult<Self> {
        Self::at(URL, markup)
    }
    fn at(url: &str, markup: &str) -> PortResult<Self> {
        let mut doc = Document::empty(DOC, VIEW)?;
        // Isolate the W04 inspect callback. Production supplies this function
        // from the device. Reject truncated input and invalid dimensions.
        let images = ImageBackend::new(|bytes| {
            if !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") || bytes.len() < 24 {
                return Err(PortError::Invalid);
            }
            ImageSize::checked(
                u32::from_be_bytes(bytes[16..20].try_into().unwrap()),
                u32::from_be_bytes(bytes[20..24].try_into().unwrap()),
            )
        });
        doc.set_image_backend(Some(&images))?;
        let policy = DocumentPolicy::web(DOC, url, "tests")?;
        let vm = Rc::new(Vm::with_budget(
            doc,
            Default::default(),
            policy.budget().clone(),
        )?);
        let mut graph = Resources::new(policy, url)?;
        graph.bind(&vm)?;
        let mut loader = HtmlLoader::new(vm.clone(), url, Some("UTF-8"))?;
        loader.load_local(format!("<!doctype html>{markup}").as_bytes())?;
        vm.with_document(|doc| graph.update(doc, Discovery::Parser))?;
        Ok(Self {
            vm,
            graph,
            next: 1_000,
            _loader: loader,
            _images: images,
        })
    }
    fn update(&mut self) -> PortResult<()> {
        self.vm
            .with_document(|doc| self.graph.update(doc, Discovery::Dynamic))
    }
    fn element(&self, name: &str) -> PortResult<NodeId> {
        self.vm
            .with_document(|d| d.get_element_by_id(name)?.ok_or(PortError::NotFound))
    }
    fn expect(&mut self, target: &str, dest: &str) -> PortResult<(RequestId, Resource)> {
        let Some(Command::Start { job, resource, .. }) = self.graph.next_command() else {
            panic!("expected {target}")
        };
        assert_eq!(
            resource.request.url,
            Url::parse(URL).unwrap().join(target).unwrap().as_str()
        );
        assert_eq!(resource.request.document, DOC);
        assert_eq!(resource.destination, dest);
        self.next += 1;
        self.graph.started(job, Ok(self.next))?;
        Ok((self.next, *resource))
    }
    fn reply(
        &mut self,
        id: RequestId,
        url: &str,
        status: u16,
        mime: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        let final_url = Url::parse(URL).unwrap().join(url).unwrap().to_string();
        self.graph.receive(
            DOC,
            id,
            ResponsePart::Head {
                status,
                final_url,
                headers: vec![("content-type".into(), mime.into())],
            },
        )?;
        for chunk in bytes.chunks(7) {
            self.graph
                .receive(DOC, id, ResponsePart::Bytes(chunk.to_vec()))?
        }
        self.graph.receive(DOC, id, ResponsePart::End)
    }
    fn css(&mut self, id: RequestId, url: &str, rules: &str) -> PortResult<()> {
        self.reply(id, url, 200, "text/css; charset=utf-8", rules.as_bytes())?;
        self.update()
    }
    fn width(&self) -> PortResult<f32> {
        self.vm
            .eval("document.getElementById('box').getBoundingClientRect().width")
    }
    fn resize(&mut self, width: f32) -> PortResult<()> {
        self.vm
            .with_document(|doc| doc.resize(Viewport { width, ..VIEW }))?;
        self.update()
    }
    fn png(&mut self, id: RequestId, url: &str, width: u32, height: u32) -> PortResult<()> {
        let mut data = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        data.extend(width.to_be_bytes());
        data.extend(height.to_be_bytes());
        self.reply(id, url, 200, "image/png", &data)?;
        self.update()
    }
}

#[test]
fn reverse_responses_and_nested_redirected_imports_preserve_source_order() -> PortResult<()> {
    let mut p = Page::new(
        r#"<link rel=stylesheet href=first.css><link rel=stylesheet href=second.css>
        <link rel=stylesheet href=print.css media=print><body><div id=box>x</div>"#,
    )?;
    let barrier = p.graph.script_barrier();
    assert_eq!(
        p.graph.pending(),
        Pending {
            script: 2,
            render: 2,
            load: 3,
            ..Default::default()
        }
    );
    let (first, _) = p.expect("first.css", "style")?;
    let (second, _) = p.expect("second.css", "style")?;
    let (print, _) = p.expect("print.css", "style")?;
    p.css(second, "second.css", "#box{width:123px}")?;
    assert!(p.graph.blocked(&barrier));
    assert_eq!(p.width()?, 123.);
    p.css(
        first,
        "/cdn/css/a.css",
        r#"@import "../vendor/b.css"; #box {width:1px}"#,
    )?;
    let (nested, _) = p.expect("/cdn/vendor/b.css", "style")?;
    p.css(
        nested,
        "/redirect/b.css",
        r#"@import url(c.css);@import "paper.css" print;"#,
    )?;
    let (last, _) = p.expect("/redirect/c.css", "style")?;
    assert!(p.graph.next_command().is_none());
    p.css(
        last,
        "/redirect/c.css",
        r#"@import "/cdn/css/a.css"; #box{height:47px}"#,
    )?;
    assert!(p.graph.next_command().is_none());
    assert!(!p.graph.blocked(&barrier));
    assert_eq!(
        p.graph.pending(),
        Pending {
            load: 1,
            ..Default::default()
        }
    );
    assert_eq!(p.width()?, 123.);
    assert_eq!(
        p.vm.eval::<u32>("document.getElementById('box').offsetHeight")?,
        47
    );
    p.css(print, "print.css", "#box { width: 75px }")?;
    assert_eq!(p.width()?, 123.);
    assert_eq!(p.graph.pending(), Pending::default());
    let requests = p
        .graph
        .trace()
        .filter(|e| matches!(e.phase, Phase::Requested(_)))
        .count();
    assert_eq!(requests, 5);
    println!(
        "CSS response order second, first, nested, tail, print. Applied width 123 and imported height 47."
    );
    Ok(())
}

#[test]
fn earlier_base_is_retained_while_dom_changes_use_the_live_first_base() -> PortResult<()> {
    let mut p = Page::new(
        r#"<link rel=stylesheet href=early.css><base id=b href=/pub/><base href=/ignored/>
        <link id=s rel=stylesheet href=late.css><body><div id=box>x</div>"#,
    )?;
    let (early, _) = p.expect("early.css", "style")?;
    let (late, _) = p.expect("/pub/late.css", "style")?;
    p.css(early, "early.css", "#box{width:120px}")?;
    p.css(late, "/pub/late.css", "#box{width:340px}")?;
    assert_eq!(p.width()?, 340.);
    p.vm.execute("document.getElementById('b').href='/other/';document.getElementById('s').href='changed.css'")?;
    p.update()?;
    let (other, _) = p.expect("/other/changed.css", "style")?;
    assert_eq!(p.width()?, 120.);
    p.reply(
        other,
        "/other/changed.css",
        404,
        "text/html",
        b"<style>#box{width:0}</style>",
    )?;
    p.update()?;
    assert_eq!(p.width()?, 120.);
    assert!(p.graph.pending() == Pending::default());
    assert!(p.graph.next_command().is_none());
    p.vm.execute("document.getElementById('s').remove();document.getElementById('b').remove()")?;
    p.update()?;
    assert_eq!(p.graph.base().as_str(), "https://example.test/ignored/");
    Ok(())
}

#[test]
fn parser_and_dynamic_blockers_are_distinct_and_failed_css_unblocks() -> PortResult<()> {
    let mut p = Page::new(
        "<head><link rel=stylesheet href=wide.css media='(min-width: 600px)'><body>Loading",
    )?;
    assert_eq!(p.graph.pending().load, 1);
    assert!(p.graph.script_barrier().is_empty());
    let (wide, _) = p.expect("wide.css", "style")?;
    p.resize(800.)?;
    let barrier = p.graph.script_barrier();
    assert_eq!(barrier.len(), 1);
    p.vm.execute("const link=document.createElement('link');link.rel='stylesheet';link.href='async.css';document.head.appendChild(link)")?;
    p.update()?;
    let (dynamic, _) = p.expect("async.css", "style")?;
    assert_eq!(
        p.graph.pending(),
        Pending {
            load: 2,
            script: 1,
            render: 1,
            ..Default::default()
        }
    );
    p.reply(wide, "wide.css", 200, "text/html", b"#box{width:1px}")?;
    p.update()?;
    assert!(!p.graph.blocked(&barrier));
    p.graph.receive(
        DOC,
        dynamic,
        ResponsePart::Failed("blocked by policy".into()),
    )?;
    p.update()?;
    assert_eq!(p.graph.pending(), Pending::default());
    let mut errors = 0;
    while let Some(event) = p.graph.next_notice() {
        if matches!(event, Notice::Element { result: Err(_), .. }) {
            errors += 1
        }
    }
    assert_eq!(errors, 2);
    Ok(())
}

#[test]
fn width_density_picture_reselection_does_not_change_the_authored_fallback() -> PortResult<()> {
    let mut p = Page::new(
        r#"<picture>
        <source type="image/unknown" srcset="bad.png">
        <source media="(min-width: 650px)" srcset="wide.png 1x, retina.png 2x">
        <img id=box src="fallback.png" srcset="small.png 400w, medium.png 800w" sizes="(min-width: 400px) calc(100vw - 50px), 50vw">
        </picture>"#,
    )?;
    let (small, _) = p.expect("small.png", "image")?;
    p.png(small, "small.png", 400, 200)?;
    assert_eq!(p.width()?, 180.);
    assert!(p.vm.eval::<bool>("const image=document.getElementById('box');image instanceof HTMLImageElement && image.complete && image.naturalWidth===180 && image.naturalHeight===90 && image.currentSrc.endsWith('/small.png')")?);
    p.resize(450.)?;
    let (medium, _) = p.expect("medium.png", "image")?;
    p.resize(720.)?;
    assert!(matches!(p.graph.next_command(),Some(Command::Cancel(id))if id==medium));
    assert_eq!(
        p.graph.receive(DOC, medium, ResponsePart::End),
        Err(PortError::Stale)
    );
    let (retina, _) = p.expect("retina.png", "image")?;
    p.png(retina, "retina.png", 720, 360)?;
    assert_eq!(p.width()?, 360.);
    assert!(p.vm.eval::<bool>("image.getAttribute('src')==='fallback.png'&&image.currentSrc.endsWith('/retina.png')&&image.naturalWidth===360")?);
    assert_eq!(
        p.graph.policy().budget().available().pixels,
        p.graph.policy().budget().limits().pixels - 720 * 360
    );
    p.vm.execute("image.remove()")?;
    p.update()?;
    assert_eq!(
        p.graph.policy().budget().available(),
        p.graph.policy().budget().limits()
    );
    Ok(())
}

#[test]
fn lazy_failed_and_detached_image_lifetimes_do_not_alias() -> PortResult<()> {
    let mut p = Page::new("<img id=lazy src=late.png loading=lazy><img id=bad src=bad.png>")?;
    let (bad, _) = p.expect("bad.png", "image")?;
    assert!(p.graph.next_command().is_none());
    assert_eq!(
        p.graph.pending(),
        Pending {
            load: 1,
            lazy: 1,
            ..Default::default()
        }
    );
    p.reply(bad, "bad.png", 200, "image/png", b"broken")?;
    p.update()?;
    assert!(matches!(
        p.graph.next_notice(),
        Some(Notice::Element { result: Err(_), .. })
    ));
    assert!(p.vm.eval::<bool>(
        "document.getElementById('bad').complete && !document.getElementById('bad').naturalWidth"
    )?);
    p.graph.activate_lazy(p.element("lazy")?)?;
    p.update()?;
    assert_eq!(p.graph.pending(), Pending::default());
    let (lazy, _) = p.expect("late.png", "image")?;
    p.png(lazy, "late.png", 33, 15)?;
    p.vm.execute("const beacon=new Image(1,1);beacon.src='ack.png'")?;
    p.update()?;
    let (detached, _) = p.expect("ack.png", "image")?;
    p.png(detached, "ack.png", 1, 1)?;
    assert!(p.vm.eval::<bool>("!beacon.isConnected && beacon instanceof Image && beacon.naturalWidth===1 && beacon.complete")?);
    p.vm.execute("document.body.appendChild(beacon)")?;
    p.update()?;
    assert!(p.graph.next_command().is_none());
    assert!(p.vm.eval::<bool>("beacon.isConnected&&beacon.naturalWidth===1")?);
    Ok(())
}

#[test]
fn preload_reuse_requires_identical_security_mode_credentials_integrity_and_epoch() -> PortResult<()>
{
    let mut p = Page::new(
        r#"<link rel=preload as=script href=x.js crossorigin=anonymous nonce=n integrity="sha256-test">
        <link rel=modulepreload href=mod.js>"#,
    )?;
    let (x, request) = p.expect("x.js", "script")?;
    assert!(request.speculative);
    let (module, _) = p.expect("mod.js", "module")?;
    p.reply(x, "x.js", 200, "text/javascript", b"const X=1")?;
    p.update()?;
    assert_eq!(p.graph.pending(), Pending::default());
    let attrs = Attributes::from([
        ("crossorigin".into(), "anonymous".into()),
        ("nonce".into(), "n".into()),
        ("integrity".into(), "sha256-test".into()),
    ]);
    let base = p.graph.base().clone();
    let ticket = p
        .graph
        .script(&base, "x.js#fragment", &attrs, false, Queue::Blocking)?;
    assert_eq!(
        p.graph.outcome(ticket).unwrap().unwrap().bytes(),
        b"const X=1"
    );
    assert_eq!(p.graph.pending().parser, 1);
    p.graph.complete(ticket, Ok(()));
    let same = p
        .graph
        .script(&base, "mod.js", &Attributes::new(), true, Queue::Deferred)?;
    assert!(p.graph.next_command().is_none());
    p.reply(
        module,
        "mod.js",
        200,
        "text/javascript",
        b"export default 5",
    )?;
    assert!(p.graph.outcome(same).unwrap().is_ok());
    p.graph.complete(same, Ok(()));
    assert_eq!(
        p.graph
            .trace()
            .filter(|t| matches!(t.phase, Phase::Reused { preload: true, .. }))
            .count(),
        2
    );
    println!("Two security-matched preloads reused, one completed and one in flight.");
    for (key, value) in [
        ("crossorigin", "use-credentials"),
        ("nonce", "n2"),
        ("integrity", "sha256-other"),
        ("referrerpolicy", "no-referrer"),
        ("crossorigin", ""),
    ] {
        let mut different = attrs.clone();
        if value.is_empty() {
            different.remove(key);
        } else {
            different.insert(key.into(), value.into());
        }
        let pre = p.graph.preload(&base, "dep.js", &attrs, "script")?;
        let active = p
            .graph
            .script(&base, "dep.js", &different, false, Queue::Async)?;
        p.expect("dep.js", "script")?;
        p.expect("dep.js", "script")?;
        p.graph.cancel(pre);
        p.graph.cancel(active);
        assert!(matches!(p.graph.next_command(), Some(Command::Cancel(_))));
        assert!(matches!(p.graph.next_command(), Some(Command::Cancel(_))));
    }
    p.graph.preload(&base, "security.js", &attrs, "script")?;
    p.graph.change_context()?;
    p.graph
        .script(&base, "security.js", &attrs, false, Queue::Deferred)?;
    p.expect("security.js", "script")?;
    p.expect("security.js", "script")?;
    Ok(())
}

#[test]
fn font_fallback_and_css_images_resolve_against_final_imported_url() -> PortResult<()> {
    let mut p = Page::new(r#"<style>@import "theme/a.css";</style><div id=box>Font</div>"#)?;
    let (a, _) = p.expect("theme/a.css", "style")?;
    p.css(a,"/static/fonts/theme.css",r#"
        @font-face{font-family:News;src:url(ghost.woff2) format('woff2'), url(ok.woff);font-weight:400}
        @font-face{font-family:Unused;src:url(unused.woff)}
        #box{font-family:News, serif;background-image:url("../image/banner.png")}
        .absent{background-image:url(unused.png)}"#)?;
    let (img, _) = p.expect("/static/image/banner.png", "image")?;
    let (font, request) = p.expect("/static/fonts/ghost.woff2", "font")?;
    assert_eq!(request.mode, "cors");
    assert_eq!(request.credentials, "same-origin");
    assert!(p.graph.next_command().is_none());
    p.reply(
        font,
        "/static/fonts/ghost.woff2",
        404,
        "text/plain",
        b"missing",
    )?;
    p.update()?;
    let (fallback, _) = p.expect("/static/fonts/ok.woff", "font")?;
    p.reply(
        fallback,
        "/static/fonts/ok.woff",
        200,
        "font/woff",
        b"wOFF fixture",
    )?;
    p.reply(
        img,
        "/static/image/banner.png",
        200,
        "image/png",
        b"PNG fixture",
    )?;
    p.update()?;
    let mut callbacks = 0;
    while let Some(notice) = p.graph.next_notice() {
        if let Notice::Asset { ticket, asset } = notice {
            let response = p.graph.outcome(ticket).unwrap().unwrap();
            match asset {
                Asset::Font(face) => {
                    assert_eq!(face.family, "news");
                    assert_eq!(response.bytes(), b"wOFF fixture");
                }
                Asset::CssImage => assert_eq!(response.bytes(), b"PNG fixture"),
            }
            p.vm.with_document(|doc| p.graph.finish_asset(doc, ticket, Ok(())))?;
            callbacks += 1;
        }
    }
    assert_eq!(callbacks, 2);
    assert_eq!(p.graph.pending(), Pending::default());
    Ok(())
}

#[test]
fn frame_waits_for_independent_child_completion_and_stale_updates_release_all_charges()
-> PortResult<()> {
    let mut p = Page::new("<iframe id=f src=frame.html></iframe><img src=outstanding.png>")?;
    let (frame, request) = p.expect("frame.html", "iframe")?;
    assert_eq!(request.mode, "navigate");
    let (image, _) = p.expect("outstanding.png", "image")?;
    p.reply(
        frame,
        "/final-child.html",
        200,
        "text/html",
        b"<html>child</html>",
    )?;
    p.update()?;
    let Some(Notice::Frame { node, ticket }) = p.graph.next_notice() else {
        panic!("child is missing")
    };
    assert_eq!(p.graph.pending().load, 2);
    let child = p.graph.policy().child(
        DocumentId {
            surface: 102,
            generation: 1,
        },
        &p.graph.outcome(ticket).unwrap().unwrap().url,
    )?;
    p.graph.finish_frame(node, ticket, Ok(()))?;
    assert_eq!(p.graph.pending().load, 1);
    p.graph.close();
    assert!(matches!(p.graph.next_command(),Some(Command::Cancel(id))if id==image));
    assert_eq!(
        p.graph.receive(DOC, image, ResponsePart::End),
        Err(PortError::Closed)
    );
    assert_eq!(
        p.graph.policy().budget().available(),
        p.graph.policy().budget().limits()
    );
    p.graph.policy().close();
    assert!(child.require_live().is_err());
    Ok(())
}

#[test]
fn inline_frames_are_local_bounded_and_never_inherit_script_privileges_from_a_data_url()
-> PortResult<()> {
    let mut p = Page::new(
        r#"<base href=/docs/>
        <iframe id=one src="data:text/html;base64,PGI+SGk8L2I+"></iframe>
        <iframe id=two sandbox srcdoc="<strong>Text</strong>" src="/should-not-fetch"></iframe>
        <iframe id=three srcdoc=""></iframe>
        <iframe id=four src="data:text/html,%3Cp%3E%C3%A9%3C/p%3E"></iframe>"#,
    )?;
    assert!(p.graph.next_command().is_none());
    assert_eq!(p.graph.pending().load, 4);
    for (name, origin, scripts, html) in [
        ("one", FrameOrigin::Opaque, true, "<b>Hi</b>"),
        ("two", FrameOrigin::Opaque, false, "<strong>Text</strong>"),
        ("three", FrameOrigin::Inherited, true, ""),
        ("four", FrameOrigin::Opaque, true, "<p>é</p>"),
    ] {
        let Some(Notice::Frame { ticket, node }) = p.graph.next_notice() else {
            panic!("expected inline frame")
        };
        assert_eq!(node, p.element(name)?);
        let info = p.graph.frame_info(node, ticket)?;
        let child = p.graph.admit_child(
            node,
            ticket,
            DocumentId {
                surface: 1000 + node,
                generation: 1,
            },
        )?;
        if origin == FrameOrigin::Opaque {
            assert_eq!(child.principal().origin, "null");
            assert_eq!(child.storage(), Err(PortError::Denied));
        } else {
            assert_eq!(child.principal().origin, "https://example.test")
        }
        assert_eq!(info.origin, origin);
        assert_eq!(info.scripts, scripts);
        if name == "two" || name == "three" {
            assert_eq!(info.base.as_str(), "https://example.test/docs/")
        }
        assert_eq!(
            p.graph.outcome(ticket).unwrap().unwrap().bytes(),
            html.as_bytes()
        );
        p.graph.finish_frame(node, ticket, Ok(()))?;
        child.require_live()?;
        p.vm.execute(&format!("document.getElementById('{name}').remove()"))?;
        p.update()?;
        assert!(child.require_live().is_err());
        assert_eq!(p.graph.frame_info(node, ticket), Err(PortError::Stale));
    }
    assert_eq!(p.graph.pending(), Pending::default());
    assert!(!p.graph.trace().any(|e| e.url.contains("PGI+")));
    assert_eq!(
        p.graph.policy().budget().available(),
        p.graph.policy().budget().limits()
    );
    Ok(())
}

#[test]
fn cross_origin_start_denial_cannot_release_a_preload_or_other_documents_bytes() -> PortResult<()> {
    let mut p = Page::new(
        r#"<link rel=modulepreload href="https://other.test/module.js"><img id=box src=a.png>"#,
    )?;
    let Some(Command::Start { job, resource, .. }) = p.graph.next_command() else {
        panic!("start")
    };
    assert_eq!(resource.mode, "cors");
    p.graph.started(job, Err(PortError::Denied))?;
    let (img, _) = p.expect("a.png", "image")?;
    p.update()?;
    assert!(matches!(
        p.graph.next_notice(),
        Some(Notice::Element {
            result: Err(Failure::Policy(PortError::Denied)),
            ..
        })
    ));
    let base = p.graph.base().clone();
    let ticket = p.graph.script(
        &base,
        "https://other.test/module.js",
        &Attributes::new(),
        true,
        Queue::Deferred,
    )?;
    let (retry, _) = p.expect("https://other.test/module.js", "module")?;
    let stale = DocumentId {
        generation: 6,
        ..DOC
    };
    assert_eq!(
        p.graph.receive(stale, img, ResponsePart::Bytes(vec![1])),
        Err(PortError::Stale)
    );
    p.graph
        .receive(DOC, retry, ResponsePart::Failed("CORS".to_owned()))?;
    assert!(matches!(
        p.graph.outcome(ticket),
        Some(Err(Failure::Network(_)))
    ));
    p.graph.complete(ticket, Err(PortError::Denied.into()));
    p.graph.policy().close();
    assert!(p.graph.receive(DOC, img, ResponsePart::End).is_err());
    assert!(matches!(p.graph.next_command(),Some(Command::Cancel(id))if id==img));
    Ok(())
}

#[test]
fn response_quota_failure_cancels_transport_and_never_publishes_partial_images() -> PortResult<()> {
    let mut p = Page::new("<img id=box src=partial.png>")?;
    let (image, _) = p.expect("partial.png", "image")?;
    let left = p.graph.policy().budget().available().bytes;
    let block = p
        .graph
        .policy()
        .budget()
        .reserve(Charge::ResponseBytes, left - 10)?;
    p.graph.receive(
        DOC,
        image,
        ResponsePart::Head {
            status: 200,
            final_url: "https://example.test/partial.png".into(),
            headers: vec![],
        },
    )?;
    p.graph
        .receive(DOC, image, ResponsePart::Bytes(vec![1; 7]))?;
    p.graph
        .receive(DOC, image, ResponsePart::Bytes(vec![2; 7]))?;
    assert!(matches!(p.graph.next_command(),Some(Command::Cancel(id))if id==image));
    p.update()?;
    assert!(matches!(
        p.graph.next_notice(),
        Some(Notice::Element {
            result: Err(Failure::Policy(PortError::Quota)),
            ..
        })
    ));
    drop(block);
    assert_eq!(
        p.graph.policy().budget().available(),
        p.graph.policy().budget().limits()
    );
    assert_eq!(p.graph.pending(), Pending::default());
    Ok(())
}

#[test]
fn completion_does_not_become_a_second_http_cache_and_cancelling_one_use_preserves_others()
-> PortResult<()> {
    let mut p = Page::new("<body>cache</body>")?;
    let base = p.graph.base().clone();
    let attrs = Attributes::new();
    let pre = p.graph.preload(&base, "pre.js", &attrs, "script")?;
    let (first, _) = p.expect("pre.js", "script")?;
    p.graph.receive(
        DOC,
        first,
        ResponsePart::Head {
            status: 200,
            final_url: "https://example.test/pre.js".into(),
            headers: vec![("Cache-Control".into(), "private, no-store".into())],
        },
    )?;
    p.graph.receive(DOC, first, ResponsePart::End)?;
    p.graph.cancel(pre);
    let a = p
        .graph
        .script(&base, "pre.js", &attrs, false, Queue::Async)?;
    let b = p
        .graph
        .script(&base, "pre.js", &attrs, false, Queue::Async)?;
    let (flight, _) = p.expect("pre.js", "script")?;
    p.graph.cancel(a);
    assert!(p.graph.next_command().is_none());
    p.reply(flight, "pre.js", 200, "text/javascript", b"ok()")?;
    assert_eq!(p.graph.outcome(b).unwrap().unwrap().bytes(), b"ok()");
    p.graph.complete(b, Ok(()));
    let _ = p
        .graph
        .script(&base, "pre.js", &attrs, false, Queue::Async)?;
    let (revalidate, _) = p.expect("pre.js", "script")?;
    assert_ne!(revalidate, flight);
    Ok(())
}

#[test]
fn blocked_inline_sources_never_enter_sync_style_or_resource_discovery() -> PortResult<()> {
    use domport_core::dom::InlineKind;
    let mut doc = Document::empty(DOC, VIEW)?;
    let checks = Rc::new(std::cell::RefCell::new(Vec::new()));
    let record = checks.clone();
    doc.set_style_policy(move |source| {
        record.borrow_mut().push((
            source.kind,
            source.duplicate_attributes,
            source.parser_inserted,
        ));
        source.kind == InlineKind::Element
            && source.nonce == "approved"
            && !source.duplicate_attributes
    })?;
    let policy = DocumentPolicy::web(DOC, URL, "test")?;
    let vm = Rc::new(Vm::with_budget(
        doc,
        Default::default(),
        policy.budget().clone(),
    )?);
    let mut graph = Resources::new(policy, URL)?;
    graph.bind(&vm)?;
    let mut loader = HtmlLoader::new(vm.clone(), URL, Some("utf-8"))?;
    loader.load_local(br#"<!DOCTYPE html><html><head>
      <style nonce=approved>div {width:65px; height:4px}</style>
      <style id=denied nonce=approved nonce=wrong>@import "forbidden.css";div{width:2px!important}</style>
      <style id=live>div{width:7px!important}</style></head>
      <body><div id=target nonce=approved style="width:11px;background-image:url(leak.png)"></div>
      <script>
      const target=document.getElementById('target'),live=document.getElementById('live')
      globalThis.measured=[target.getAttribute('style'),target.style.cssText,
         getComputedStyle(target).width,target.offsetWidth]
      live.setAttribute('nonce','approved'); measured.push(target.offsetWidth)
      live.removeAttribute('nonce'); measured.push(target.offsetWidth)
      target.style.height='9px'; measured.push(target.style.height,target.offsetHeight)
      target.setAttribute('style','width:4px'); measured.push(target.style.height,target.offsetWidth)
      target.style.cssText='width:22px'; measured.push(target.offsetWidth)
      const s=document.createElement('style');s.textContent='@import "leak.css";div{width:2px!important}'
      document.head.appendChild(s); measured.push(target.offsetWidth)
      </script>"#)?;
    let measured = vm.eval::<String>("JSON.stringify(measured)")?;
    assert_eq!(
        measured,
        r#"["width:11px;background-image:url(leak.png)","","65px",65,7,65,"9px",9,"9px",65,22,22]"#
    );
    vm.with_document(|doc| {
        graph.update(doc, Discovery::Parser)?;
        assert_eq!(doc.styles()?.sheet_ids().count(), 1);
        assert_eq!(doc.set_style_policy(|_| true), Err(PortError::Busy));
        Ok(())
    })?;
    assert!(graph.next_command().is_none());
    let checks = checks.borrow();
    for required in [
        (InlineKind::Attribute, false, true),
        (InlineKind::Attribute, false, false),
        (InlineKind::Element, true, true),
        (InlineKind::Element, false, false),
    ] {
        assert!(checks.contains(&required));
    }
    Ok(())
}

#[test]
fn opaque_frames_do_not_inherit_credentials_or_reuse_the_parent_key() -> PortResult<()> {
    let parent = DocumentPolicy::web(DOC, URL, "test")?;
    let child = parent.opaque_child(DocumentId {
        generation: 8,
        ..DOC
    })?;
    let payload = "data:text/html,%3Cdiv%3E";
    assert!(Resources::new(parent.clone(), payload).is_err());
    assert!(Resources::new(child.clone(), "data:text/plain,wrong").is_err());
    let mut resources = Resources::new(child.clone(), payload)?;
    let base = resources.base().clone();
    let ticket = resources.script(
        &base,
        "https://example.test/foreign.js",
        &Attributes::new(),
        false,
        Queue::Async,
    )?;
    let Some(Command::Start { resource, job, .. }) = resources.next_command() else {
        panic!("missing opaque frame request")
    };
    assert_eq!(resource.credentials, "omit");
    assert_eq!(resource.request.document, child.id());
    resources.started(job, Ok(80))?;
    resources.receive(child.id(), 80, ResponsePart::Failed("CORS".into()))?;
    resources.complete(ticket, Err(Failure::Network("CORS".into())));
    let events: Vec<_> = resources.drain_trace().collect();
    assert_eq!(events.len(), 4);
    assert!(
        events
            .iter()
            .all(|e| e.document == child.id() && e.ticket == ticket)
    );
    assert!(events.iter().skip(1).all(|e| e.request == Some(80)));
    assert!(
        events
            .windows(2)
            .all(|w| w[0].monotonic_ns <= w[1].monotonic_ns && w[0].sequence + 1 == w[1].sequence)
    );
    parent.close();
    assert!(
        resources
            .script(
                &base,
                "https://example.test/later.js",
                &Attributes::new(),
                false,
                Queue::Async
            )
            .is_err()
    );
    Ok(())
}

fn graph_for_module_imports(csp: &str) -> PortResult<Resources> {
    let policy = DocumentPolicy::web(DOC, URL, "tests")?;
    let client = crate::network::Client::new(
        policy.clone(),
        URL,
        vec![("content-security-policy".into(), csp.into())],
    )?;
    Resources::for_client(policy, URL, &std::rc::Rc::new(client))
}

#[test]
fn module_import_reuse_requires_equivalent_parser_policy_and_matching_request() -> PortResult<()> {
    let url = Url::parse(URL).unwrap();
    let attrs = Attributes::new();
    for (csp, share) in [
        ("script-src 'self'", true),
        ("script-src-elem 'self'; script-src 'strict-dynamic'", true),
        ("script-src 'strict-dynamic'", false),
        ("DEFAULT-SRC 'STRICT-DYNAMIC'", false),
        ("script-src 'self', script-src-elem 'strict-dynamic'", false),
    ] {
        let mut graph = graph_for_module_imports(csp)?;
        graph.preload(&url, "dep.js", &attrs, "module")?;
        let Some(Command::Start { job, options, .. }) = graph.next_command() else {
            panic!("missing preload")
        };
        assert!(options.parser_inserted);
        graph.started(job, Ok(1))?;
        graph.module_dependency(&url, "dep.js", &attrs, true, false)?;
        if share {
            assert!(graph.next_command().is_none());
            assert!(
                graph
                    .trace()
                    .any(|t| matches!(t.phase, Phase::Reused { preload: true, .. }))
            );
        } else {
            let Some(Command::Start { options, .. }) = graph.next_command() else {
                panic!("parser policy mismatch in {csp}")
            };
            assert!(!options.parser_inserted);
        }
    }
    let policy = DocumentPolicy::web(DOC, URL, "tests")?;
    let client = std::rc::Rc::new(crate::network::Client::new(policy.clone(), URL, vec![])?);
    assert!(Resources::for_client(DocumentPolicy::web(DOC, URL, "tests")?, URL, &client).is_err());
    let other = crate::network::Client::new(
        policy.clone(),
        URL,
        vec![(
            "content-security-policy".into(),
            "script-src 'strict-dynamic'".into(),
        )],
    )?;
    let mut graph = Resources::for_client(policy, URL, &client)?;
    graph.preload(&url, "dep.js", &attrs, "module")?;
    assert_eq!(
        graph.submit_to(&other, |_| panic!()),
        Err(PortError::Denied)
    );
    assert_eq!(
        graph.receive_from(&other, |_, _| panic!()),
        Err(PortError::Denied)
    );
    drop(client);
    assert_eq!(graph.submit_to(&other, |_| panic!()), Err(PortError::Stale));
    assert!(matches!(graph.next_command(), Some(Command::Start { .. })));
    for (key, value) in [
        ("crossorigin", "use-credentials"),
        ("nonce", "new"),
        ("integrity", "sha256-other"),
        ("referrerpolicy", "no-referrer"),
        ("context", ""),
        ("destination", "script"),
        ("reverse", ""),
    ] {
        let mut graph = graph_for_module_imports("")?;
        if key == "reverse" {
            graph.module_dependency(&url, "dep.js", &attrs, true, false)?;
            graph.preload(&url, "dep.js", &attrs, "module")?;
        } else {
            let destination = if key == "destination" {
                value
            } else {
                "module"
            };
            graph.preload(&url, "dep.js", &attrs, destination)?;
            let mut consumer = attrs.clone();
            if key == "context" {
                graph.change_context()?;
            } else if key != "destination" {
                consumer.insert(key.into(), value.into());
            }
            graph.module_dependency(&url, "dep.js", &consumer, true, false)?;
        }
        for inserted in [key != "reverse", key == "reverse"] {
            let Some(Command::Start { options, .. }) = graph.next_command() else {
                panic!("unexpected reuse for {key}")
            };
            assert_eq!(options.parser_inserted, inserted);
        }
    }
    Ok(())
}

#[test]
fn completed_module_preload_must_be_reusable_and_may_only_be_consumed_once() -> PortResult<()> {
    let url = Url::parse(URL).unwrap();
    let attrs = Attributes::new();
    for (header, value, share) in [
        ("cache-control", "no-cache", true),
        ("cache-control", "private, no-store", false),
        ("vary", "*", false),
    ] {
        let mut graph = graph_for_module_imports("")?;
        graph.preload(&url, "dep.js", &attrs, "module")?;
        let Some(Command::Start { job, .. }) = graph.next_command() else {
            panic!("missing preload")
        };
        graph.started(job, Ok(1))?;
        graph.receive(
            DOC,
            1,
            ResponsePart::Head {
                status: 200,
                final_url: url.join("dep.js").unwrap().to_string(),
                headers: vec![
                    ("content-type".into(), "text/javascript".into()),
                    (header.into(), value.into()),
                ],
            },
        )?;
        graph.receive(DOC, 1, ResponsePart::Bytes(b"export default 5".to_vec()))?;
        graph.receive(DOC, 1, ResponsePart::End)?;
        let ticket = graph.module_dependency(&url, "dep.js", &attrs, true, false)?;
        if share {
            assert_eq!(
                graph.outcome(ticket).unwrap().unwrap().bytes(),
                b"export default 5"
            );
            assert!(graph.next_command().is_none());
            graph.complete(ticket, Ok(()));
            // A parser-created request uses the original preload's exact key,
            // even if the first consumer was a dynamic import. Neither form
            // may read the retained result after the preload was consumed.
            let parsed = graph.module_dependency(&url, "dep.js", &attrs, true, true)?;
            assert!(graph.outcome(parsed).is_none());
            assert!(matches!(
                graph.next_command(),
                Some(Command::Start { options, .. }) if options.parser_inserted
            ));
            graph.module_dependency(&url, "dep.js", &attrs, true, false)?;
        } else {
            assert!(graph.outcome(ticket).is_none());
        }
        assert!(matches!(graph.next_command(), Some(Command::Start { .. })));
    }
    Ok(())
}

#[test]
fn pending_wrapper_for_detached_image_survives_gc_and_reentrant_source_change() -> PortResult<()> {
    let mut p = Page::new("<body>")?;
    p.vm.execute(
        r#"
      globalThis.events=[]
      ;(() => {
        const image=new Image()
        globalThis.weak=new WeakRef(image)
        image.token='original'
        image.onload=image.onerror=function(e) {
          events.push([e.type, this.token, e.target===weak.deref(), this.isConnected].join(':'))
          if(e.type==='load') this.src='bad.png'
        }
        image.src='first.png'
      })()
    "#,
    )?;
    for (name, success) in [("first.png", true), ("bad.png", false)] {
        for _ in 0..2 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        p.update()?;
        let (ticket, _) = p.expect(name, "image")?;
        if success {
            p.png(ticket, name, 4, 5)?;
        } else {
            p.reply(ticket, name, 404, "text/plain", b"missing")?;
        }
        p.update()?;
        let Some(Notice::Element { node, result }) = p.graph.next_notice() else {
            panic!("missing {name}")
        };
        assert_eq!(result.is_ok(), success);
        p.vm.collect_garbage()?;
        p.vm.dispatch_web_event(
            crate::web::WebTarget::Node(node),
            if success { "load" } else { "error" },
        )?;
        assert!(p.graph.next_notice().is_none());
        if success {
            assert_eq!(
                p.vm.eval::<Vec<String>>("events")?,
                ["load:original:true:false"]
            );
        }
    }
    assert_eq!(
        p.vm.eval::<Vec<String>>("events")?,
        ["load:original:true:false", "error:original:true:false"]
    );
    for _ in 0..3 {
        p.vm.execute("void 0")?;
        p.vm.collect_garbage()?;
    }
    assert!(p.vm.eval::<bool>("weak.deref() === undefined")?);
    Ok(())
}

#[test]
fn pending_wrapper_retires_when_there_is_no_image_to_deliver() -> PortResult<()> {
    for action in [
        "image.removeAttribute('src')",
        "image.src=''",
        "image.srcset=''; image.removeAttribute('src')",
    ] {
        let mut p = Page::new("<body>")?;
        p.vm.execute(&format!("(()=>{{const image=new Image(); globalThis.weak=new WeakRef(image);image.src='never.png';{action}}})()"))?;
        p.update()?;
        assert!(p.graph.next_command().is_none());
        for _ in 0..3 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        assert!(p.vm.eval::<bool>("weak.deref()===undefined")?);
    }
    Ok(())
}

#[test]
fn pending_wrapper_cancellation_and_close_retire_outstanding_image_roots() -> PortResult<()> {
    for close in [true, false] {
        let mut p = Page::new("<body>")?;
        p.vm.execute("(()=>{const image=new Image();globalThis.weak=new WeakRef(image);image.src='pending.png'})()")?;
        p.update()?;
        p.expect("pending.png", "image")?;
        p.vm.collect_garbage()?;
        assert!(p.vm.eval::<bool>("!!weak.deref()")?);
        if close {
            p.graph.close();
        } else {
            p.vm.execute("weak.deref().removeAttribute('src')")?;
            p.update()?;
        }
        for _ in 0..3 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        assert!(p.vm.eval::<bool>("weak.deref()===undefined")?);
        assert!(p.graph.next_notice().is_none());
    }
    Ok(())
}

#[test]
fn pending_wrapper_abort_drops_image_roots_before_and_after_discovery() -> PortResult<()> {
    for discovered in [false, true] {
        let mut p = Page::new("<body>")?;
        p.vm.execute("(()=>{const image=new Image();globalThis.weak=new WeakRef(image);image.src='pending.png'})()")?;
        if discovered {
            p.update()?;
            p.expect("pending.png", "image")?;
        }
        p.vm.collect_garbage()?;
        assert!(p.vm.eval::<bool>("!!weak.deref()")?);
        p.vm.with_document(|doc| p.graph.abort_loading(doc))?;
        for _ in 0..3 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        assert!(p.vm.eval::<bool>("weak.deref()===undefined")?);
        assert!(p.graph.next_notice().is_none());
    }
    Ok(())
}
