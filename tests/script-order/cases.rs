use super::*;
#[test]
fn closing_retained_dynamic_imports_releases_all_quickjs_tokens() -> PortResult<()> {
    for _ in 0..8 {
        let doc = Document::new(
            DocumentId {
                surface: 1,
                generation: 1,
            },
            Viewport {
                width: 360.,
                height: 640.,
                scale: 2.,
            },
        )?;
        let mut vm = Vm::new(doc)?;
        let queue = dynamic::install(&vm)?;
        vm.execute("globalThis.pending=import('./never.js');")?;
        assert_eq!(queue.borrow().len(), 1);
        vm.close();
        assert_eq!(vm.execute("throw Error('closed')"), Err(PortError::Closed));
    }
    Ok(())
}

use crate::{
    resources::{Command, Notice},
    web::{ReadyState, WebTarget},
};
const DOC: DocumentId = DocumentId {
    surface: 101,
    generation: 11,
};
const PAGE: &str = "https://fixture.test/orders/index.html";
const VIEW: Viewport = Viewport {
    width: 360.,
    height: 720.,
    scale: 2.,
};
const REQUEST: RequestId = 52;
const START: &str = "<script nonce=valid>globalThis.log=[];globalThis.mark=(m)=>log.push(m);document.addEventListener('DOMContentLoaded',()=>mark('DCL'));addEventListener('load',()=>mark('load'))</script>";
struct Policy;
impl ScriptPolicy for Policy {
    fn check_inline(&self, script: InlineScript<'_>) -> PortResult<()> {
        if script.nonce == Some("blocked") || script.duplicate_attributes {
            Err(PortError::Denied)
        } else {
            Ok(())
        }
    }
}
struct Page {
    vm: Rc<Vm<Document>>,
    resources: SharedResources,
    scripts: Rc<Scripts>,
    stream: DocumentStream,
    requests: BTreeMap<String, (RequestId, Resource)>,
    count: RequestId,
    loaded: bool,
}
impl Page {
    fn parse(markup: &str) -> PortResult<Self> {
        Self::start(&format!("<!doctype html>{START}{markup}"), true)
    }
    fn start(markup: &str, eof: bool) -> PortResult<Self> {
        let policy = DocumentPolicy::web(DOC, PAGE, "shared")?;
        let vm = Rc::new(Vm::with_budget(
            Document::empty(DOC, VIEW)?,
            Default::default(),
            policy.budget().clone(),
        )?);
        let resources = Rc::new(RefCell::new(Resources::new(policy, PAGE)?));
        let scripts = Scripts::new(&vm, resources.clone(), Rc::new(Policy))?;
        let mut stream = DocumentStream::with_scripts(
            vm.clone(),
            REQUEST,
            PAGE,
            &vec![("content-type".into(), "text/html; charset=UTF-8".into())],
            Default::default(),
            scripts.clone(),
        )?;
        assert_eq!(stream.offer(DOC, REQUEST, markup.as_bytes())?, markup.len());
        if eof {
            stream.finish(DOC, REQUEST)?
        }
        let mut page = Self {
            vm,
            resources,
            scripts,
            stream,
            requests: Default::default(),
            count: 100,
            loaded: false,
        };
        page.drive()?;
        Ok(page)
    }
    fn drive(&mut self) -> PortResult<Step> {
        for _ in 0..512 {
            let step = self.scripts.step(&mut self.stream)?;
            self.commands()?;
            loop {
                let notice = self.resources.borrow_mut().next_notice();
                match notice {
                    Some(Notice::Element { node, result }) => {
                        self.vm.dispatch_web_event(
                            WebTarget::Node(node),
                            if result.is_ok() { "load" } else { "error" },
                        )?;
                    }
                    None => break,
                    other => panic!("unhandled {other:?}"),
                }
            }
            match step {
                Step::Parsed => {
                    assert!(self.vm.set_ready_state(ReadyState::Interactive)?);
                    self.scripts.begin_deferred()?;
                }
                Step::DeferredDone => {
                    self.vm
                        .dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
                }
                Step::Replaced { .. } => return Ok(step),
                Step::Yield => {}
                Step::Waiting | Step::Idle | Step::NeedInput => {
                    if !self.loaded
                        && self.scripts.deferred_done()
                        && !self.scripts.delays_load()
                        && self.resources.borrow().pending().load == 0
                    {
                        self.loaded = true;
                        assert!(self.vm.set_ready_state(ReadyState::Complete)?);
                        self.vm.dispatch_web_event(WebTarget::Window, "load")?;
                        continue;
                    }
                    return Ok(step);
                }
            }
        }
        panic!("script scheduler did not quiesce")
    }
    fn commands(&mut self) -> PortResult<()> {
        loop {
            let Some(command) = self.resources.borrow_mut().next_command() else {
                break;
            };
            match command {
                Command::Start { job, resource, .. } => {
                    self.count += 1;
                    let url = resource.request.url.clone();
                    assert!(
                        self.requests
                            .insert(url.clone(), (self.count, *resource))
                            .is_none(),
                        "duplicate {url}"
                    );
                    // Record starts after dropping the mutable command borrow.
                    self.pending_start(job, self.count)?;
                }
                Command::Cancel(id) => self.requests.retain(|_, (n, _)| *n != id),
            }
        }
        Ok(())
    }
    fn pending_start(&self, job: Ticket, id: RequestId) -> PortResult<()> {
        self.resources.borrow_mut().started(job, Ok(id))
    }
    fn url(name: &str) -> String {
        Url::parse(PAGE).unwrap().join(name).unwrap().to_string()
    }
    fn id(&self, name: &str) -> RequestId {
        self.requests
            .get(&Self::url(name))
            .unwrap_or_else(|| panic!("expected {name}, available {:?}", self.requests.keys()))
            .0
    }
    fn deliver(
        &mut self,
        name: &str,
        target: &str,
        status: u16,
        headers: Headers,
        body: &str,
    ) -> PortResult<()> {
        let request = self.id(name);
        self.requests.remove(&Self::url(name));
        let mut r = self.resources.borrow_mut();
        r.receive(
            DOC,
            request,
            ResponsePart::Head {
                status,
                final_url: Self::url(target),
                headers,
            },
        )?;
        for data in body.as_bytes().chunks(9) {
            r.receive(DOC, request, ResponsePart::Bytes(data.to_vec()))?
        }
        r.receive(DOC, request, ResponsePart::End)
    }
    fn respond(&mut self, name: &str, code: &str) -> PortResult<()> {
        let mime = if name.ends_with(".css") {
            "text/css"
        } else {
            "text/javascript"
        };
        self.deliver(
            name,
            name,
            200,
            vec![("content-type".into(), mime.into())],
            code,
        )?;
        self.drive()?;
        Ok(())
    }
    fn events(&self) -> PortResult<Vec<String>> {
        self.vm.eval("log")
    }
}

#[test]
fn reference_fixture_combines_parser_dynamic_scripts_404_and_top_level_await() -> PortResult<()> {
    let mut p = Page::start(include_str!("reference.html"), true)?;
    let assets: BTreeMap<String, String> =
        serde_json::from_str(include_str!("assets.json")).unwrap();
    assert_eq!(p.events()?, ["loading", "config"]);
    for name in ["b.js", "between.mjs", "classic.js"] {
        p.respond(name, &assets[name])?;
        assert_eq!(p.events()?, ["loading", "config"]);
    }
    assert!(!p.vm.eval::<bool>("!!document.getElementById('sentinel')")?);
    p.respond("held.css", &assets["held.css"])?;
    assert_eq!(
        p.events()?,
        [
            "loading",
            "config",
            "classic:123px:false:classic.js",
            "classic-microtask"
        ]
    );
    p.deliver("missing.js", "missing.js", 404, vec![], "missing")?;
    p.drive()?;
    for name in ["last.js", "natural.js", "a.js", "first.js"] {
        p.respond(name, &assets[name])?
    }
    let events = p.events()?;
    println!(
        "S04 differential {}",
        serde_json::to_string(&events).unwrap()
    );
    check_order(
        &events,
        &[
            "loading",
            "config",
            "classic:123px:false:classic.js",
            "classic-microtask",
            "error:missing",
            "recovered",
            "write-start",
            "written",
            "write-end",
            "dynamic-inline:sync",
            "after-dynamic-inline",
            "interactive",
            "A:interactive",
            "A-microtask",
            "inline-module",
            "module:true",
            "B",
            "resumed",
            "DCL",
            "complete",
            "load",
        ],
    );
    check_order(
        &events,
        &[
            "insert:first.js:false",
            "insert:last.js:false",
            "insert:natural.js:true",
            "dynamic-A",
            "dynamic-B",
            "load",
        ],
    );
    check_order(&events, &["natural", "detached:present:false:true", "load"]);
    check_order(&events, &["module:true", "external-load", "load"]);
    assert!(!events.iter().any(|s| s.starts_with("forbidden")));
    assert!(p.loaded && p.requests.is_empty());
    Ok(())
}

fn check_order(events: &[String], names: &[&str]) {
    let mut last = None;
    for name in names {
        let indices: Vec<_> = events
            .iter()
            .enumerate()
            .filter_map(|(i, v)| (v == name).then_some(i))
            .collect();
        assert_eq!(
            indices.len(),
            1,
            "missing or duplicated {name} in {events:?}"
        );
        assert!(
            last.is_none_or(|i| i < indices[0]),
            "incorrect {name} in {events:?}"
        );
        last = Some(indices[0]);
    }
}

#[test]
fn either_async_schedule_preserves_the_deferred_list_and_never_runs_in_receive() -> PortResult<()> {
    for early in [true, false] {
        let mut p = Page::parse(
            r#"<script async defer src=x.js></script><script src=a.js defer></script>
            <script type=module src=m.js></script><script defer src=b.js></script>
            <body><script defer>mark('configuration')</script>"#,
        )?;
        assert_eq!(p.events()?, ["configuration"]);
        if early {
            p.deliver(
                "x.js",
                "x.js",
                200,
                vec![("content-type".into(), "text/javascript".into())],
                "mark('async')",
            )?;
            assert_eq!(p.events()?, ["configuration"]);
            p.drive()?;
        }
        p.respond("b.js", "mark('B')")?;
        p.respond("m.js", "mark('module')")?;
        p.respond("a.js", "mark('A')")?;
        if !early {
            assert!(p.scripts.deferred_done() && !p.loaded);
            p.respond("x.js", "mark('async')")?;
        }
        let expected = if early {
            ["configuration", "async", "A", "module", "B", "DCL", "load"]
        } else {
            ["configuration", "A", "module", "B", "DCL", "async", "load"]
        };
        assert_eq!(p.events()?, expected);
    }
    Ok(())
}

#[test]
fn module_cycles_import_maps_redirect_bases_and_dynamic_network_imports_share_one_realm()
-> PortResult<()> {
    let mut p = Page::parse(
        r#"<script type="importmap">{"imports":{"entry":"./root.mjs","leaf":"./leaf.mjs","pkg/":"/lib/"},
        "scopes":{"/cdn/":{"leaf":"./leaf.mjs"}}}</script><script type=module src="graph.mjs"></script>
        <script type=module src="graph.mjs"></script><body>modules"#,
    )?;
    p.respond("graph.mjs",r#"import {answer} from "entry";
        mark("graph:"+answer()); const part="late"; import("pkg/"+part+".mjs").then(m=>mark("dynamic:"+m.value));
        import("leaf").then(m=>mark("cached:"+m.get()))"#)?;
    p.deliver(
        "root.mjs",
        "/cdn/resolved.mjs",
        200,
        vec![("content-type".into(), "text/javascript".into())],
        r#"
        import {get} from 'leaf';import {amount} from './amount.mjs';mark('root:'+import.meta.url);
        export const n=amount;export function answer(){return get()}"#,
    )?;
    p.drive()?;
    assert!(p.events()?.is_empty());
    p.respond("/cdn/amount.mjs", "export const amount=41")?;
    p.respond(
        "leaf.mjs",
        "import {n} from 'entry'; mark('leaf'); export function get(){return n+1}",
    )?;
    assert!(p.loaded, "dynamic import must not gate window.load");
    p.respond("/lib/late.mjs", "export {value} from './dep.mjs'")?;
    p.respond("/lib/dep.mjs", "export const value=7")?;
    let log = p.events()?;
    check_order(
        &log,
        &[
            "leaf",
            "root:https://fixture.test/cdn/resolved.mjs",
            "graph:42",
            "DCL",
            "load",
            "dynamic:7",
        ],
    );
    check_order(&log, &["graph:42", "cached:42"]);
    assert!(p.requests.is_empty() && !p.scripts.pending());
    Ok(())
}

#[test]
fn failed_types_integrity_and_inline_policy_recover_at_the_exact_parser_point() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script>
      addEventListener('error',e=>mark(e.target===window?'exception':'failed:'+e.target.id),true);
      document.addEventListener('securitypolicyviolation',e=>mark('denied:'+e.blockedURI))
      </script>
      <script nomodule src=ignored.js></script><script type=application/json src=ignored2.js></script>
      <script nonce=blocked>mark('forbidden-inline')</script>
      <script id=mime src=mime.js></script><script id=sri integrity="sha384-bad" src=sri.js></script>
      <script id=cors src=cors.js crossorigin></script><script type=module id=graph src=bad.mjs></script>
      <script>mark('before');throw Error('expected')</script><script>mark('after')</script>"#,
    )?;
    p.deliver(
        "mime.js",
        "mime.js",
        200,
        vec![
            ("Content-Type".into(), "text/plain".into()),
            ("X-Content-Type-Options".into(), "nosniff".into()),
        ],
        "mark('forbidden')",
    )?;
    p.drive()?;
    p.respond("sri.js", "mark('forbidden')")?;
    let id = p.id("cors.js");
    p.requests.remove(&Page::url("cors.js"));
    p.resources
        .borrow_mut()
        .receive(DOC, id, ResponsePart::Failed("CORS".into()))?;
    p.drive()?;
    p.respond("bad.mjs", "import './missing.mjs'; mark('forbidden')")?;
    p.deliver("missing.mjs", "missing.mjs", 404, vec![], "")?;
    p.drive()?;
    assert_eq!(
        p.events()?,
        [
            "denied:inline",
            "failed:mime",
            "failed:sri",
            "failed:cors",
            "before",
            "exception",
            "after",
            "failed:graph",
            "DCL",
            "load"
        ]
    );
    assert!(p.requests.is_empty());
    Ok(())
}

#[test]
fn asynchronous_module_completion_does_not_hold_the_ordered_list_or_dcl() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script type=module>
        mark('tla-start');await new Promise(resolve=>setTimeout(resolve,80));mark('tla-end')
        </script><script defer src=after.js></script>"#,
    )?;
    p.respond("after.js", "mark('after')")?;
    assert_eq!(p.events()?, ["tla-start", "after", "DCL", "load"]);
    assert!(p.scripts.pending() && !p.scripts.delays_load());
    assert!(!p.vm.run_one_task(79_000_000)?);
    assert!(p.vm.run_one_task(80_000_000)?);
    p.drive()?;
    assert_eq!(
        p.events()?,
        ["tla-start", "after", "DCL", "load", "tla-end"]
    );
    let phases = p.scripts.take_trace();
    let waiting = phases.iter().find(|t| t.stage == Stage::Awaiting).unwrap();
    assert!(phases.iter().any(|t| t.node == waiting.node
        && t.sequence > waiting.sequence
        && t.stage == Stage::Finished));
    assert!(!p.scripts.pending());
    Ok(())
}

#[test]
fn streaming_scripts_can_request_an_image_at_loading_before_eof_and_then_cancel() -> PortResult<()>
{
    let mut p = Page::start(
        r#"<!doctype html><body><div id="early">Early</div><script>
        if (document.readyState === 'loading' && document.getElementById('early') &&
            !document.getElementById('tail')) {
            const image=document.createElement('img')
            image.id='early-signal'; image.width=1; image.height=1; image.alt=''
            image.src='ack.png'; document.body.appendChild(image)
        }
    </script>"#,
        false,
    )?;
    let img = p.id("ack.png");
    assert_eq!(p.requests[&Page::url("ack.png")].1.destination, "image");
    assert!(!p.stream.stats().source_ended);
    assert!(!p.loaded);
    p.vm.execute("globalThis.retained=import('./cancel.mjs');setTimeout(()=>document.body.textContent='stale',0)")?;
    p.drive()?;
    let script = p.id("cancel.mjs");
    p.stream.cancel(DOC, REQUEST)?;
    assert_eq!(p.vm.run_one_task(1_000_000), Err(PortError::Closed));
    for id in [img, script] {
        assert_eq!(
            p.resources.borrow_mut().receive(DOC, id, ResponsePart::End),
            Err(PortError::Closed)
        )
    }
    p.commands()?;
    assert!(p.requests.is_empty());
    Ok(())
}

#[test]
fn written_external_scripts_pause_at_the_nested_point_without_replaying_outer_code()
-> PortResult<()> {
    let mut p = Page::parse(
        r#"<body><script id=outer>
        mark(document.currentScript.id)
        document.write('<div id="inside"></div><script src="inner.js"><\/script><div id="after"></div>')
        mark('returned')
        </script><div id=sentinel></div><script>mark('tail')</script>"#,
    )?;
    assert_eq!(p.events()?, ["outer", "returned"]);
    assert!(!p.vm.eval::<bool>("!!document.getElementById('after')")?);
    p.respond("inner.js",r#"mark(document.currentScript.getAttribute('src')+':'+
        !!document.getElementById('inside')+':'+!!document.getElementById('after')+':'+!!document.getElementById('sentinel'))
        document.write('<script>mark("nested")<\/script>')"#)?;
    assert_eq!(
        p.events()?,
        [
            "outer",
            "returned",
            "inner.js:true:false:false",
            "nested",
            "tail",
            "DCL",
            "load"
        ]
    );
    Ok(())
}

#[test]
fn dynamic_insertions_preserve_fragment_order_forced_async_and_inert_clones() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<body><script>
        const holder=document.createElement('section')
        holder.innerHTML='<script>mark("forbidden-inner")<\/script>'
        document.body.appendChild(holder);document.body.appendChild(holder.firstChild.cloneNode(true))
        const fragment=document.createDocumentFragment()
        const make=(name)=>{
          const script=document.createElement('script')
          script.text='mark("'+name+'");document.currentScript.remove()'
          return script
        }
        const later=make('second')
        fragment.appendChild(make('first'));fragment.appendChild(later)
        document.body.appendChild(fragment)
        document.body.appendChild(later)
        document.body.appendChild(later.cloneNode(true))
        const attached=document.createElement('script')
        document.body.appendChild(attached)
        attached.textContent='mark("after-set")'
        mark(document.currentScript!==null?'restored':'forbidden-null')
    </script>"#,
    )?;
    assert_eq!(
        p.events()?,
        ["first", "second", "after-set", "restored", "DCL", "load"]
    );
    p.drive()?;
    assert_eq!(p.events()?.len(), 6);
    Ok(())
}

#[test]
fn late_import_maps_keep_discovery_and_evaluation_on_the_same_url() -> PortResult<()> {
    for map in [
        r#"{"imports":{"./dir/a.mjs":"./wrong.mjs","late":"./fresh.mjs"}}"#,
        r#"{"imports":{"./dir/":"./wrong/","late":"./fresh.mjs"}}"#,
        r#"{"scopes":{"./":{"./dir/a.mjs":null,"late":"./fresh.mjs"}}}"#,
        r#"{"scopes":{"./index.html":{"./dir/":"./wrong/","late":"./fresh.mjs"}}}"#,
    ] {
        let mut p = Page::parse(&format!(
            r#"<script type=module>import {{value}} from './dir/a.mjs';mark('first:'+value)</script>
            <script type=importmap>{map}</script>
            <script type=module>import {{value}} from '/orders/dir/a.mjs';import {{late}} from 'late';mark(value+late)</script>"#
        ))?;
        assert_eq!(
            p.requests.keys().cloned().collect::<Vec<_>>(),
            [Page::url("dir/a.mjs"), Page::url("fresh.mjs")],
            "The later import map retargeted a discovered dependency: {map}"
        );
        p.respond("fresh.mjs", "export const late=':late'")?;
        p.respond("dir/a.mjs", "export const value='original'")?;
        assert_eq!(
            p.events()?,
            ["first:original", "original:late", "DCL", "load"],
            "{map}"
        );
        assert!(p.loaded && p.requests.is_empty());
    }
    Ok(())
}

#[test]
fn late_import_maps_only_exclude_matching_successful_resolutions() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script type=module>import './dir/a.mjs'</script>
        <script type=importmap>{"imports":{"./dir/":"./wrong/"},
          "scopes":{"/unrelated/":{"./dir/":"./other/"}}}</script>"#,
    )?;
    // A conflicting prefix must be discarded as a whole. A non-matching
    // referrer scope can still resolve the very same normalized specifier.
    assert_eq!(
        p.vm.resolve_module(PAGE, "./dir/b.mjs")?,
        Page::url("dir/b.mjs")
    );
    assert_eq!(
        p.vm.resolve_module(&Page::url("/unrelated/mod.mjs"), "/orders/dir/a.mjs")?,
        Page::url("other/a.mjs")
    );
    assert!(p.vm.resolve_module(PAGE, "missing").is_err());
    let map = maps::ImportMap::parse(
        &url::Url::parse(PAGE).unwrap(),
        r#"{"imports":{"missing":"./now.mjs"}}"#,
    )?;
    p.vm.install_script_map(map)?;
    assert_eq!(p.vm.resolve_module(PAGE, "missing")?, Page::url("now.mjs"));
    p.respond("dir/a.mjs", "export {}")?;
    assert!(p.loaded && p.requests.is_empty());
    Ok(())
}

#[test]
fn scoped_absolute_and_prefix_maps_are_resolved_against_the_referrer() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<base href="/files/"><script type=importmap>{
        "imports":{"api":"./fallback.mjs","./alias.mjs":"./right.mjs","pkg/":"./modules/","denied":null},
        "scopes":{"./scoped/":{"api":"./local.mjs"}}
        }</script><script type=module src="scoped/index.mjs"></script>"#,
    )?;
    p.respond("/files/scoped/index.mjs",r#"import {label} from 'api'; import {right} from '../alias.mjs'; import {x} from 'pkg/x.mjs';
        mark(label+right+x); import('denied').catch(()=>mark('denied'));
        import('pkg/../private.mjs').catch(()=>mark('blocked-prefix'))"#)?;
    p.respond("/files/modules/x.mjs", "export const x=3")?;
    p.respond("/files/right.mjs", "export const right=2")?;
    p.respond("/files/local.mjs", "export const label='local:'")?;
    check_order(&p.events()?, &["local:23", "denied", "blocked-prefix"]);
    assert!(p.requests.is_empty() && p.loaded);
    Ok(())
}

#[test]
fn replacement_revokes_inflight_scripts_and_retained_module_tokens() -> PortResult<()> {
    struct Replace;
    impl ScriptPolicy for Replace {
        fn check_inline(&self, _: InlineScript<'_>) -> PortResult<()> {
            Ok(())
        }
        fn allow_replacement(&self) -> bool {
            true
        }
        fn replace(&self, old: DocumentId, url: &str) -> PortResult<NewRealm> {
            let id = DocumentId {
                generation: old.generation + 1,
                ..old
            };
            let policy = DocumentPolicy::web(id, url, "shared")?;
            let vm = Rc::new(Vm::with_budget(
                Document::empty(id, VIEW)?,
                Default::default(),
                policy.budget().clone(),
            )?);
            Ok(NewRealm {
                vm,
                resources: Rc::new(RefCell::new(Resources::new(policy, url)?)),
                request: REQUEST + 1,
                policy: Rc::new(Replace),
            })
        }
    }
    let vm = Rc::new(Vm::new(Document::empty(DOC, VIEW)?)?);
    let resources = Rc::new(RefCell::new(Resources::new(
        DocumentPolicy::web(DOC, PAGE, "shared")?,
        PAGE,
    )?));
    let scripts = Scripts::new(&vm, resources.clone(), Rc::new(Replace))?;
    let mut stream = DocumentStream::with_scripts(
        vm.clone(),
        REQUEST,
        PAGE,
        &vec![("Content-Type".into(), "text/html; charset=UTF-8".into())],
        Default::default(),
        scripts.clone(),
    )?;
    let input=br#"<!doctype html><script async src="late.js"></script><script>
        globalThis.old=import('./never.js')
        document.open();document.write('<!doctype html><p id=new>new</p><script>globalThis.ok=1<\/script>');document.close();
        </script><p id=stale>old</p>"#;
    stream.offer(DOC, REQUEST, input)?;
    stream.finish(DOC, REQUEST)?;
    let mut replaced = false;
    for _ in 0..40 {
        match scripts.step(&mut stream)? {
            Step::Replaced { document, request } => {
                replaced = true;
                assert_eq!(document.generation, DOC.generation + 1);
                assert_eq!(request, REQUEST + 1);
            }
            Step::Parsed => break,
            Step::Yield => {}
            other => panic!("unexpected {other:?}"),
        }
    }
    assert!(replaced);
    assert_eq!(vm.execute("throw Error('stale')"), Err(PortError::Closed));
    assert!(stream.vm().eval::<bool>(
        "ok===1&&!!document.getElementById('new')&&!document.getElementById('stale')"
    )?);
    assert!(resources.borrow_mut().next_command().is_none());
    Ok(())
}

#[test]
fn disabled_scripting_preserves_noscript_content_without_starting_fetches() -> PortResult<()> {
    struct Disabled;
    impl ScriptPolicy for Disabled {
        fn scripting(&self) -> bool {
            false
        }
        fn check_inline(&self, _: InlineScript<'_>) -> PortResult<()> {
            panic!("disabled script preparation")
        }
    }
    let vm = Rc::new(Vm::new(Document::empty(DOC, VIEW)?)?);
    let resources = Rc::new(RefCell::new(Resources::new(
        DocumentPolicy::web(DOC, PAGE, "test")?,
        PAGE,
    )?));
    let scripts = Scripts::new(&vm, resources.clone(), Rc::new(Disabled))?;
    let mut stream = DocumentStream::with_scripts(
        vm.clone(),
        REQUEST,
        PAGE,
        &vec![],
        Default::default(),
        scripts.clone(),
    )?;
    let input =
        br#"<!doctype html><body><script>globalThis.ran=1</script><script src="never.js"></script>
        <noscript><p id=available>Readable</p></noscript>"#;
    stream.offer(DOC, REQUEST, input)?;
    stream.finish(DOC, REQUEST)?;
    for _ in 0..8 {
        match scripts.step(&mut stream)? {
            Step::Parsed => break,
            Step::Yield => {}
            unexpected => panic!("{unexpected:?}"),
        }
    }
    assert!(vm.eval::<bool>(
        "typeof ran==='undefined' && document.getElementById('available').textContent==='Readable'"
    )?);
    assert!(resources.borrow_mut().next_command().is_none());
    Ok(())
}

#[path = "http.rs"]
mod http;
use crate::resources::tests::server;

#[test]
fn later_parser_sheet_holds_the_entire_deferred_list() -> PortResult<()> {
    let mut p = Page::parse(
        "<script defer src=a.js></script><script type=module>mark('M')</script><link rel=stylesheet href=held.css>",
    )?;
    p.respond("a.js", "mark('A')")?;
    let early = p.events()?;
    p.respond("held.css", "body{background:#fff}")?;
    assert_eq!(p.events()?, ["A", "M", "DCL", "load"]);
    assert_eq!(
        early,
        Vec::<String>::new(),
        "defer ran before later held CSS"
    );
    Ok(())
}
#[test]
fn pending_external_keeps_detached_script_identity_and_handlers() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<body><script>(()=>{const el=document.createElement('script')
        el.src='late.js'; el.saved='yes'
        el.onload=function(){mark('loaded:'+this.saved)}
        document.body.appendChild(el); el.remove()})()</script>"#,
    )?;
    p.vm.collect_garbage()?;
    p.vm.collect_garbage()?;
    p.vm.execute("void 0")?;
    p.respond("late.js", "mark('ran:'+document.currentScript.saved)")?;
    assert_eq!(p.events()?, ["DCL", "ran:yes", "loaded:yes", "load"]);
    Ok(())
}
#[test]
fn reentrant_inline_errors_reach_window_before_append_returns() -> PortResult<()> {
    for source in ["throw Error('inline')", "const = 2"] {
        let markup = r#"<body><script id="outer">
  let failed = false
  window.addEventListener('error', event => {
    event.preventDefault()
    failed = true
    mark('error:' + (document.currentScript?.id ?? '-'))
    const fallback = document.createElement('script')
    fallback.text = "mark('fallback')"
    document.body.appendChild(fallback)
    Promise.resolve().then(() => mark('error-job'))
  })
  const nested = document.createElement('script')
  nested.id = 'nested'
  nested.text = SOURCE
  Promise.resolve().then(() => mark('outer-job'))
  mark('before')
  try { document.body.appendChild(nested) } catch (_) { mark('threw-to-caller') }
  mark('after:' + failed + ':' + document.currentScript.id)
</script>"#;
        let p = Page::parse(&markup.replace("SOURCE", &format!("{source:?}")))?;
        assert_eq!(
            p.events()?,
            [
                "before",
                "error:nested",
                "fallback",
                "after:true:outer",
                "outer-job",
                "error-job",
                "DCL",
                "load"
            ],
            "{source}"
        );
        let trace = p.scripts.take_trace();
        assert_eq!(
            trace
                .iter()
                .filter(|t| matches!(t.stage, Stage::Exception(_)))
                .count(),
            1
        );
        assert!(p.loaded && p.requests.is_empty());
    }
    Ok(())
}

#[test]
fn inline_module_graph_errors_distinguish_fetch_from_evaluation() -> PortResult<()> {
    for (name, status, mime, body, event) in [
        ("missing", 404, "text/javascript", "", "element:root"),
        (
            "middle",
            200,
            "text/javascript",
            "import './nested.mjs'",
            "element:root",
        ),
        (
            "wrong",
            200,
            "text/plain",
            "export const n=1",
            "element:root",
        ),
        (
            "syntax",
            200,
            "text/javascript",
            "export const = 1",
            "window",
        ),
        (
            "throw",
            200,
            "text/javascript",
            "throw new Error('dependency')",
            "window",
        ),
    ] {
        let mut p = Page::parse(&format!(
            r#"<script>
              addEventListener('error',e=>{{if(e.target===window)mark('window')}});
              document.addEventListener('error',e=>mark('element:'+e.target.id),true);
              document.addEventListener('load',e=>{{if(e.target.id==='root')mark('unexpected-load')}},true);
            </script><script type=module id=root>import './{name}.mjs';mark('ran')</script>"#
        ))?;
        let path = format!("{name}.mjs");
        p.deliver(
            &path,
            &path,
            status,
            vec![("content-type".into(), mime.into())],
            body,
        )?;
        p.drive()?;
        if name == "middle" {
            p.deliver("nested.mjs", "nested.mjs", 404, vec![], "")?;
            p.drive()?;
        }
        assert_eq!(p.events()?, [event, "DCL", "load"], "dependency {name}");
        assert!(p.loaded && p.requests.is_empty());
    }
    Ok(())
}

#[test]
fn external_module_syntax_is_an_exception_not_a_fetch_failure() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script>
       addEventListener('error',e=>{if(e.target===window)mark('exception')})
       document.addEventListener('error',e=>mark('error:'+e.target.id),true)
       document.addEventListener('load',e=>{if(e.target.id==='broken')mark('module-load')},true)
       </script><script id=broken type=module src=broken.mjs></script>"#,
    )?;
    p.respond("broken.mjs", "export const = 1")?;
    let events = p.events()?;
    assert!(
        events == ["exception", "module-load", "DCL", "load"],
        "module error {events:?}"
    );
    Ok(())
}
#[test]
fn classic_initiated_dynamic_import_inherits_credentials() -> PortResult<()> {
    let mut p = Page::parse(r#"<script crossorigin=use-credentials src="parent.js"></script>"#)?;
    p.respond("parent.js", "import('./child.mjs')")?;
    let received = &p.requests[&Page::url("child.mjs")].1;
    assert_eq!(received.credentials, "include");
    Ok(())
}

#[test]
fn inline_module_with_or_without_dependencies_has_no_element_load() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script>
      document.addEventListener('load',e=>{ if(e.target.id)mark(e.target.id) },true)
    </script><script id=a type=module>mark('a ran')</script>
    <script id=b type=module>import './child.mjs';mark('b ran')</script>"#,
    )?;
    p.respond("child.mjs", "mark('dependency')")?;
    assert_eq!(p.events()?, ["a ran", "dependency", "b ran", "DCL", "load"]);
    Ok(())
}

#[test]
fn removed_inline_module_keeps_graph_owner_until_error_or_silent_completion() -> PortResult<()> {
    check_inline_module_owner(
        r#"<body><script>(() => {
          let s = document.createElement('script')
          s.type = 'module'
          s.text = "import './dependency.mjs'; mark('root')"
          document.body.appendChild(s)"#,
        true,
    )
}

#[test]
fn removed_parser_module_keeps_graph_owner_until_dcl() -> PortResult<()> {
    check_inline_module_owner(
        r#"<body><script id="owner" type="module">
          import './dependency.mjs'; mark('root')
        </script><script>(() => {
          let s = document.getElementById('owner')"#,
        false,
    )
}

fn check_inline_module_owner(start: &str, dynamic: bool) -> PortResult<()> {
    for success in [false, true] {
        let mut p = Page::parse(&format!(
            r#"{start}
              s.token = 'original'
              globalThis.weak = new WeakRef(s)
              s.onload = s.onerror = function (e) {{
                mark([e.type, this === e.target, this.token, this.isConnected, this === weak.deref()].join(':'))
              }}
              s.remove()
              s = null
            }})()</script>"#,
        ))?;
        // The pending graph must own the original wrapper across VM turns.
        for _ in 0..2 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        let mut expected = vec![];
        if dynamic {
            expected.push("DCL");
        }
        if success {
            p.respond("dependency.mjs", "mark('dependency')")?;
            expected.extend(["dependency", "root"]);
        } else {
            p.deliver("dependency.mjs", "dependency.mjs", 404, vec![], "")?;
            p.drive()?;
            expected.push("error:true:original:false:true");
        }
        if !dynamic {
            expected.push("DCL");
        }
        expected.push("load");
        assert_eq!(p.events()?, expected);
        for _ in 0..3 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        assert!(p.vm.eval::<bool>("weak.deref()===undefined")?);
    }
    Ok(())
}
#[test]
fn removed_external_module_keeps_its_wrapper_until_success_or_error() -> PortResult<()> {
    for success in [true, false] {
        let mut p = Page::parse(
            r#"<body><script>(() => {
          let s = document.createElement('script')
          s.type='module'; s.src='gone.mjs'; s.token='original'
          globalThis.weak=new WeakRef(s)
          s.onload = s.onerror = function(e) {
            mark([e.type,this===e.target,this.token,this.isConnected,this===weak.deref()].join(':'))
          }
          document.body.appendChild(s)
          s.remove()
          s=null
        })()</script>"#,
        )?;
        for _ in 0..2 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        if success {
            p.respond("gone.mjs", "mark('module')")?;
            assert_eq!(
                p.events()?,
                ["DCL", "module", "load:true:original:false:true", "load"]
            );
        } else {
            p.deliver("gone.mjs", "gone.mjs", 404, vec![], "")?;
            p.drive()?;
            assert_eq!(
                p.events()?,
                ["DCL", "error:true:original:false:true", "load"]
            );
        }
        for _ in 0..3 {
            p.vm.execute("void 0")?;
            p.vm.collect_garbage()?;
        }
        assert!(p.vm.eval::<bool>("weak.deref()===undefined")?);
    }
    Ok(())
}

#[test]
fn classic_credentials_stay_with_the_referrer_across_later_callbacks() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script crossorigin=use-credentials>
          globalThis.withCreds=()=>import('./with.mjs')
        </script><script>
          globalThis.withoutCreds=()=>import('./without.mjs')
        </script>"#,
    )?;
    p.vm.execute("withoutCreds(); withCreds()")?;
    p.drive()?;
    for (name, mode) in [("without.mjs", "same-origin"), ("with.mjs", "include")] {
        assert_eq!(p.requests[&Page::url(name)].1.credentials, mode);
        p.respond(name, "export default 1")?;
    }
    Ok(())
}

#[test]
fn syntax_error_rejects_dynamic_import_in_the_owning_realm() -> PortResult<()> {
    let mut p = Page::parse(
        r#"<script>
        import('./bad.mjs').catch(error=>mark(error.name))
    </script>"#,
    )?;
    p.respond("bad.mjs", "export const = 1")?;
    assert_eq!(p.events()?, ["DCL", "load", "SyntaxError"]);
    Ok(())
}

#[test]
fn stopping_a_load_releases_pending_detached_scripts_without_dispatching_events() -> PortResult<()>
{
    let p = Page::parse(
        r#"<body><script>(() => {
        const script=document.createElement("script")
        script.src="never.js"
        script.onload=script.onerror=()=>mark("unexpected")
        globalThis.held=new WeakRef(script)
        document.body.appendChild(script)
        script.remove()
    })()</script>"#,
    )?;
    p.vm.collect_garbage()?;
    assert!(p.vm.eval::<bool>("!!held.deref()")?);
    p.scripts.abort_loading()?;
    for _ in 0..3 {
        p.vm.execute("void 0")?;
        p.vm.collect_garbage()?;
    }
    assert!(p.vm.eval::<bool>("held.deref()===undefined")?);
    assert_eq!(p.events()?, ["DCL"]);
    Ok(())
}

#[test]
fn pending_wrapper_character_data_change_prepares_parent_script_once() -> PortResult<()> {
    let p = Page::parse(
        r#"<body><script>
      for(const key of ['data','nodeValue','appendData','replaceData','textContent']){
        const script=document.createElement('script')
        const child=document.createTextNode('')
        script.appendChild(child)
        document.body.appendChild(script)
        const program="mark('"+key+"')"
        if(key==='appendData') child.appendData(program)
        else if(key==='replaceData') child.replaceData(0,0,program)
        else child[key]=program
        mark('after:'+key)
        child.data="mark('repeated')"
      }
    </script>"#,
    )?;
    assert_eq!(
        p.events()?,
        [
            "data",
            "after:data",
            "nodeValue",
            "after:nodeValue",
            "appendData",
            "after:appendData",
            "replaceData",
            "after:replaceData",
            "textContent",
            "after:textContent",
            "DCL",
            "load"
        ]
    );
    Ok(())
}

#[test]
fn fragment_insertion_prepares_only_the_new_subtrees() -> PortResult<()> {
    let p = Page::parse(
        r#"<body><script>
      const make=label=>{
        const script=document.createElement('script')
        script.text="mark('"+label+"')"
        return script
      }
      const existing=make('moved')
      existing.type='application/json'
      document.body.appendChild(existing)
      existing.type='text/javascript'
      document.body.appendChild(document.createDocumentFragment())
      mark('empty')
      const fragment=document.createDocumentFragment()
      const nested=document.createElement('section')
      nested.appendChild(make('nested'))
      fragment.appendChild(nested)
      fragment.appendChild(make('direct'))
      document.body.insertBefore(fragment, existing)
      mark('inserted')
      document.body.appendChild(existing)
      mark('after-move')
    </script>"#,
    )?;
    assert_eq!(
        p.events()?,
        [
            "empty",
            "nested",
            "direct",
            "inserted",
            "moved",
            "after-move",
            "DCL",
            "load"
        ]
    );
    Ok(())
}
