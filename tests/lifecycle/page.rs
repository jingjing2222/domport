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
fn browser_heading_paragraph_and_link_defaults_preserve_authored_styles() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    let vm = f.page.vm()?;
    vm.with_document(|doc| doc.set_native_scroll(true))?;
    f.feed(
        r#"<!doctype html><style>
       body{color: #123456} h1 {height:38px} p{height:19px}
       :where(.custom){font-size:13px;margin:3px 0;color:inherit}
       </style><body><main><h1 id=title>Title</h1><p id=first>One</p>
       <p id=second>Two</p><a href='/next' id=link>Next</a>
       <a href='/next' class=custom id=override>Other</a>
       <h2 class=custom id=small>Small</h2><p class=custom id=third>End</p></main>"#,
        true,
    )?;
    let properties = vm.eval::<Vec<String>>(
        r#"
      ['title','first','second','link','override','small','third'].map(id=>{
        const style=getComputedStyle(document.getElementById(id))
        return [style.fontSize,style.marginTop,style.color].join('/')
      })
    "#,
    )?;
    assert_eq!(
        properties,
        [
            "32px/21.44px/rgb(18, 52, 86)",
            "16px/16px/rgb(18, 52, 86)",
            "16px/16px/rgb(18, 52, 86)",
            "16px/0px/rgb(0, 0, 238)",
            "13px/3px/rgb(18, 52, 86)",
            "13px/3px/rgb(18, 52, 86)",
            "13px/3px/rgb(18, 52, 86)",
        ]
    );
    let tops = vm.eval::<Vec<f64>>(r#"
        ['title','first','second','link'].map(id=>document.getElementById(id).getBoundingClientRect().top)
    "#)?;
    for (observed, expected) in tops.iter().zip([21.44, 80.88, 115.88, 150.88]) {
        assert!((observed - expected).abs() < 0.01, "{tops:?}");
    }
    Ok(())
}

#[test]
fn browser_controls_use_platform_metrics_and_yield_to_ordinary_author_selectors() -> PortResult<()>
{
    for (os, font, button_border) in [("android", "13.3333px", "2px"), ("ios", "11px", "1px")] {
        let mut f = Fixture::new(URL)?;
        let vm = f.page.vm()?;
        vm.with_document(|doc| realm::platform_defaults(doc, os))?;
        f.feed(r#"<!doctype html><style>
           body{font: 21px/34px monospace}
           :where(.override) {font-size:18px;line-height:27px;border:0;padding:5px;box-sizing:content-box}
           </style><body><button id=b>Save</button><input id=field><input id=search type=search>
           <button id=own class=override>Own</button><button id=inherited style="font:inherit">Inherited</button>"#,true)?;
        let out = vm.eval::<Vec<String>>(
            r#"
          ['b','field','search','own','inherited'].map(id=>{
             let c=getComputedStyle(document.getElementById(id));
             return [c.fontSize,c.lineHeight,c.boxSizing,c.borderTopWidth,c.paddingLeft].join('/')
          })"#,
        )?;
        let padding = if os == "ios" { "11px" } else { "6px" };
        assert_eq!(
            out[0],
            format!("{font}/normal/border-box/{button_border}/{padding}")
        );
        assert!(out[1].starts_with(&format!("{font}/normal/content-box/")));
        assert!(out[2].starts_with(&format!("{font}/normal/border-box/")));
        assert_eq!(out[3], "18px/27px/content-box/0px/5px");
        assert!(out[4].starts_with("21px/34px/"));
    }
    Ok(())
}

#[test]
fn ios_native_chrome_yields_to_styled_surfaces_and_authored_dimensions() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    let vm = f.page.vm()?;
    vm.with_document(|doc| realm::platform_defaults(doc, "ios"))?;
    f.feed(
        r#"<!doctype html><body>
        <button id=a>Plain</button><button style="background:transparent">Transparent</button>
        <input type=submit value=Submit><input type=button disabled value=Disabled>
        <button style="border:0; padding-left:17px">Borderless</button>
        <button style="appearance:none;min-height:41px">Custom</button>
        <button style="font-size:22px;color:inherit">Larger</button>
        <select><option>Default</option></select>
        <input type=checkbox><input type=radio>
        "#,
        true,
    )?;
    let observed = vm.eval::<Vec<String>>(r#"
        Array.from(document.querySelectorAll('button,input,select'), el=>{
          const c=getComputedStyle(el);
          return [c.paddingLeft,c.paddingRight,c.minHeight,c.borderTopWidth].map(parseFloat).map(Math.round).join('/');
        })"#)?;
    assert_eq!(
        observed,
        [
            "11/11/20/1",
            "6/6/0/1",
            "11/11/20/1",
            "11/11/20/1",
            "17/6/0/0",
            "6/6/41/1",
            "22/22/40/1",
            "5/5/20/1",
            "0/0/16/0",
            "0/0/16/0"
        ]
    );
    assert_eq!(vm.eval::<String>("const target=document.getElementById('a');target.style.backgroundColor='red'; getComputedStyle(target).paddingRight")?, "6px");
    assert_eq!(
        vm.eval::<String>(
            "target.style.removeProperty('background-color'); getComputedStyle(target).paddingRight"
        )?,
        "11px"
    );
    Ok(())
}

#[test]
fn browser_form_foregrounds_follow_cascade_and_enabled_state() -> PortResult<()> {
    form_foregrounds(std::env::consts::OS)
}

#[test]
fn ios_button_foreground_yields_to_author_styles_and_disabled_state() -> PortResult<()> {
    form_foregrounds("ios")
}

fn form_foregrounds(os: &str) -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    let ios = os == "ios";
    if os != std::env::consts::OS {
        f.page
            .vm()?
            .with_document(|doc| realm::platform_defaults(doc, os))?;
    }
    f.feed(
        r#"<!doctype html><style>body{color:#213335}:where(.override){color:#123456}</style>
        <button>Default</button><button id=disabled disabled>Disabled</button>
        <button class=override disabled>Custom</button><input value=a>
        <input disabled value=b><input type=button disabled value=blocked>
        <input type=SUBMIT disabled value=post><input type=reset disabled value=restore>
        <textarea disabled>text</textarea><select disabled><option>disabled</option></select>
        <fieldset disabled><button>Field</button><input type=text></fieldset>
        <button style="color:inherit">Inherited</button>
        <button class=override>Author</button>
        <button style="border:0">Border</button>
        <button style="background:transparent">Background</button>
        <input type=button style="appearance:none" value=Plain>
        <input type=reset style="-webkit-appearance:none" value=Reset>
        <input type=submit value=Submit>
        <button class=override style="background:green">Branded</button>"#,
        true,
    )?;
    let black = "rgb(0, 0, 0)";
    let button = if ios {
        "rgba(60, 60, 67, 0.298)"
    } else {
        "rgba(16, 16, 16, 0.3)"
    };
    let editor = if ios {
        "rgb(87, 87, 87)"
    } else {
        "rgb(84, 84, 84)"
    };
    let styled = if ios { "rgb(0, 136, 255)" } else { black };
    let colors = f.page.vm()?.eval::<Vec<String>>(
        "Array.from(document.querySelectorAll('button,input,textarea,select'),e=>getComputedStyle(e).color)"
    )?;
    assert_eq!(
        colors,
        [
            black,
            button,
            "rgb(18, 52, 86)",
            black,
            editor,
            button,
            button,
            button,
            editor,
            if ios { button } else { "rgb(128, 128, 128)" },
            button,
            editor,
            "rgb(33, 51, 53)",
            "rgb(18, 52, 86)",
            styled,
            styled,
            styled,
            styled,
            if ios { "rgb(255, 255, 255)" } else { black },
            "rgb(18, 52, 86)",
        ]
    );
    let batch = f.commit()?;
    for (label, color) in [
        ("Default", 0x0000_00ff),
        ("Border", if ios { 0x0088_ffff } else { 0x0000_00ff }),
        ("Branded", 0x1234_56ff),
        ("Author", 0x1234_56ff),
        ("Disabled", if ios { 0x3c3c_434c } else { 0x1010_104d }),
        ("Custom", 0x1234_56ff),
        ("Inherited", 0x2133_35ff),
    ] {
        let target = view(&batch, label);
        let actual = batch.ops.iter().find_map(|op| match op {
            MountOp::Create { id, initial, .. } if *id == target => initial.foreground,
            _ => None,
        });
        assert_eq!(actual, Some(color), "{label}");
    }
    let disabled = view(&batch, "Disabled");
    assert_eq!(
        f.page.vm()?.eval::<String>(
            "const control=document.querySelector('#disabled'); control.removeAttribute('disabled'); getComputedStyle(control).color"
        )?,
        black
    );
    let actual = f.commit()?.ops.iter().find_map(|op| match op {
        MountOp::Update { id, patch } if *id == disabled => patch.foreground,
        _ => None,
    });
    assert_eq!(actual, Some(0x0000_00ff));
    Ok(())
}

#[test]
fn resource_timing_keeps_network_order_while_the_document_turn_is_busy() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(
        r#"<script defer src="/a.js"></script><script defer src="/b.js"></script>"#,
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/a.js") && s.requested("/b.js"))
    })?;
    // Drain neither request until both I/O tasks have finished. Each short
    // response fits in the transport queue. No timer guesses at scheduling.
    for (i, name) in ["/b.js", "/a.js"].iter().enumerate() {
        server.send(name, 200, "Content-Type: text/javascript\r\n", b"void 0");
        server.until(|_| Ok::<_, PortError>(f.page.realm.client.finished_transports() == i + 1))?;
    }
    let before_poll = f.page.vm()?.eval::<f64>("performance.now()")?;
    f.drain()?;
    let times = f.page.vm()?.eval::<Vec<f64>>(
        r#"
        ['b.js','a.js'].flatMap(file => {
            const entry=performance.getEntriesByType('resource').find(r=>r.name.endsWith('/'+file));
            return [entry.startTime,entry.responseStart,entry.responseEnd]
        })
    "#,
    )?;
    assert_eq!(times.len(), 6);
    assert!(
        times[0] <= times[1]
            && times[1] <= times[2]
            && times[3] <= times[4]
            && times[4] <= times[5]
    );
    assert!(times[2] < times[4]);
    assert!(times[5] <= before_poll);
    assert!(f.page.complete());
    Ok(())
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
        b"globalThis.asyncTime=performance.now(); mark('async')",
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
      performance.getEntriesByType('resource')[0].responseEnd < performance.getEntriesByType('resource')[1].responseEnd &&
      performance.getEntriesByType('resource')[1].responseEnd <= asyncTime &&
      asyncTime <= performance.now()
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
        saved.onclick=e=>(globalThis.tapTime=[e.timeStamp,performance.now(),e.isTrusted],mark('tapped'))
        setTimeout(()=>mark('timer'),20)
        mark('init')</script>"#
        ),
        true,
    )?;
    let first = f.render()?.unwrap();
    assert_eq!(f.page.hide(true, f.time), Err(PortError::Busy));
    f.page.ack(DOC.generation, first.revision, true)?;
    let retained = f.page.vm()?;
    let deadline = retained.next_timer_ns()?.unwrap();
    let timeline = f.page.realm.time_origin.clone();
    let origin = retained.eval::<f64>("performance.timeOrigin")?;
    let start = timeline.now_ms();
    let elapsed = retained.eval::<f64>("performance.now()")?;
    assert!(start <= elapsed && elapsed <= timeline.now_ms());
    assert!(deadline > f.time && deadline - f.time <= 20_000_000);
    f.page.hide(true, f.time)?;
    let frozen = timeline.now_ms();
    assert!(elapsed <= frozen);
    f.time += 4_000_000_000;
    assert_eq!(f.page.pump(f.time), Err(PortError::Stale));
    assert_eq!(
        f.page.click(click(&first, view(&first, "same"))),
        Err(PortError::Stale)
    );
    assert!(matches!(f.page.render(f.time), Err(PortError::Stale)));
    assert_eq!(
        retained.eval::<bool>("document.hidden"),
        Err(PortError::Stale)
    );
    assert_eq!(timeline.now_ms(), frozen);
    let before_restore = std::time::Instant::now();
    f.page.restore(f.time)?;
    assert_eq!(retained.next_timer_ns()?, Some(deadline + 4_000_000_000));
    assert_eq!(retained.eval::<f64>("performance.timeOrigin")?, origin);
    let restored = retained.eval::<f64>("performance.now()")?;
    assert!(restored >= frozen);
    assert!(restored - frozen <= before_restore.elapsed().as_secs_f64() * 1000.);
    assert_eq!(f.page.restore(f.time), Err(PortError::Stale));
    assert!(Rc::ptr_eq(&retained, &f.page.vm()?));
    assert!(retained.eval::<bool>("!document.hidden&&saved===document.querySelector('button')")?);
    f.drain()?;
    assert!(f.render()?.is_none());
    f.page.click(Tap {
        monotonic_ns: f.time,
        ..click(&first, view(&first, "same"))
    })?;
    let sample = retained.eval::<f64>("tapTime[0]")?;
    assert!(sample >= frozen && sample <= timeline.now_ms());
    assert!(
        retained
            .eval::<bool>("tapTime[0]<=tapTime[1]&&tapTime[1]<=performance.now()&&tapTime[2]")?
    );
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
fn measurements_advance_within_one_host_turn_and_input_keeps_the_sample_instant() -> PortResult<()>
{
    let mut f = Fixture::new(URL)?;
    f.feed(
        r#"<!doctype html><body><button>same</button><script>
        globalThis.clicks=[];
        document.querySelector('button').onclick=e=>clicks.push(e.timeStamp)
        globalThis.frameSamples=[]
        requestAnimationFrame(t=>frameSamples.push(t))
        requestAnimationFrame(t=>frameSamples.push(t))
        </script>"#,
        true,
    )?;
    let first = f.commit()?;
    let vm = f.page.vm()?;
    let before = f.page.realm.time_origin.now_ms();
    assert!(vm.eval::<bool>(r#"(()=>{
        const first=performance.now()
        const counts=Array.from({length:16},()=>new Event('test').timeStamp)
        const last=performance.now()
        return frameSamples.length===2 && frameSamples[0]===frameSamples[1] && frameSamples[0]<=first &&
            first<=counts[0] && counts.every((n,i)=>i===0||counts[i-1]<=n) &&
            counts[15]<=last && first<last
    })()"#)?);
    // No additional scheduler tick. The delay between these input samples
    // must not include either the time in JS or native queueing.
    for instant in [f.time - 1_000, f.time, f.time] {
        f.page.click(Tap {
            monotonic_ns: instant,
            ..click(&first, view(&first, "same"))
        })?;
    }
    let stamps = vm.eval::<Vec<f64>>("clicks")?;
    assert_eq!(stamps.len(), 3);
    assert!((stamps[1] - stamps[0] - 0.001).abs() < 1e-6);
    assert_eq!(stamps[1], stamps[2]);
    assert!(stamps[2] <= before);
    Ok(())
}

#[test]
fn hidden_rotation_is_visible_to_pageshow_before_the_first_restored_mount() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(
        r#"<!doctype html><body><script>
        globalThis.observed=[]
        const record=e=>observed.push([e.type,innerWidth,innerHeight,devicePixelRatio].join(':'))
        document.addEventListener('visibilitychange',e=>{if(!document.hidden)record(e)})
        addEventListener('pageshow',e=>{if(e.persisted)record(e)})
        addEventListener('resize',record)
        </script>"#,
        true,
    )?;
    let landscape = Viewport {
        width: 640.,
        height: 360.,
        scale: 3.,
    };
    f.page.hide(true, f.time)?;
    f.time += 300_000_000;
    f.page.restore_into(f.time, landscape)?;
    f.page.resize(landscape)?;
    assert_eq!(
        f.page.vm()?.eval::<Vec<String>>("observed")?,
        [
            "visibilitychange:640:360:3",
            "pageshow:640:360:3",
            "resize:640:360:3"
        ]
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
fn attached_frame_requires_an_active_same_origin_document() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/owner"))?;
    f.feed(r#"<!doctype html><body><iframe id=plain></iframe>
        <iframe id=blocked sandbox></iframe>
        <iframe id=xml src="/doc.xml"></iframe>
        <script>
          const plainFrame=document.getElementById('plain'), xmlFrame=document.getElementById('xml')
          globalThis.initial = frames[0]===plainFrame.contentWindow &&
            frames[0].document===plainFrame.contentDocument && !!plainFrame.contentDocument.body &&
            document.getElementById('blocked').contentDocument===null && xmlFrame.contentDocument===null
        </script>"#, true)?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/doc.xml"))
    })?;
    server.send(
        "/doc.xml",
        200,
        "Content-Type: application/xml\r\n",
        b"<root>inert</root>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let vm = f.page.vm()?;
    assert!(vm.eval::<bool>("initial && frames.length===3 && frames[2]===xmlFrame.contentWindow")?);
    vm.execute("const prior=frames[2], inert=prior.document")?;
    assert!(vm.eval::<bool>("inert.defaultView===prior && inert.documentElement instanceof prior.Element && inert.documentElement.textContent==='inert'")?);
    vm.execute("xmlFrame.src='data:text/html,<p>opaque</p>'")?;
    f.drain()?;
    assert!(vm.eval::<bool>("inert.defaultView===null && xmlFrame.contentDocument===null && (()=>{try { return !prior.document } catch(e) {return e.name==='SecurityError'}})()")?);
    Ok(())
}

#[test]
fn embedded_viewport_clips_both_axes_without_a_native_scroll_plan() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(r#"<!doctype html><body style="margin:0">
      <iframe style="display:block;width:90px;height:45px;border:0;overflow:visible"
        srcdoc="&lt;body style='margin:0'&gt;&lt;button style='width:220px;height:120px'&gt;large&lt;/button&gt;"></iframe>
      <button>neighbor</button>"#,true)?;
    let batch = f.commit()?;
    let child = view(&batch, "large");
    let neighbor = view(&batch, "neighbor");
    let viewport = batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Insert { parent, id, .. } if *id == child => Some(*parent),
            _ => None,
        })
        .expect("embedded content parent");
    assert_ne!(viewport, 1);
    let props = |key| {
        batch
            .ops
            .iter()
            .find_map(|op| match op {
                MountOp::Create { id, initial, .. } if *id == key => Some(initial),
                _ => None,
            })
            .expect("mounted view")
    };
    let rect = props(viewport).frame.as_ref().unwrap();
    assert_eq!([rect.width, rect.height], [90., 45.]);
    let overflow = props(child).frame.as_ref().unwrap();
    assert!(overflow.width > rect.width && overflow.height > rect.height);
    assert_eq!(props(viewport).clipping, Some(3));
    assert_eq!(props(neighbor).clipping, None);
    assert!(f.render()?.is_none());
    Ok(())
}

#[test]
fn iframe_css_content_box_overrides_html_hints_and_moves_the_embedded_origin() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(r#"<!doctype html><body style="margin:0">
      <iframe width=300 height=200 style="display:block;box-sizing:border-box;width:50%;height:108px;padding:6px 8px;border:2px solid;transform:scale(1.5);transform-origin:0 0"
       srcdoc="&lt;body style='margin:0'&gt;&lt;button&gt;hit&lt;/button&gt;"></iframe>"#, true)?;
    let batch = f.commit()?;
    let child = f.page.children.values().next().unwrap().page.vm()?;
    assert_eq!(
        child.eval::<String>("[innerWidth,innerHeight,devicePixelRatio].join(':')")?,
        "160:92:2"
    );
    let embedded = batch
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { id, initial, .. }
                if *id > 1u64 << 33
                    && initial
                        .frame
                        .as_ref()
                        .is_some_and(|f| f.width == 160. && f.height == 92.) =>
            {
                initial.frame.as_ref()
            }
            _ => None,
        })
        .expect("iframe content viewport");
    assert_eq!([embedded.x, embedded.y], [10., 8.]);
    child.execute("const seen=[];addEventListener('resize',()=>seen.push(innerWidth));document.querySelector('button').onclick=e=>seen.push(e.clientX,e.clientY)")?;
    let mut tap = click(&batch, view(&batch, "hit"));
    tap.x = 24.;
    tap.y = 18.;
    f.page.click(tap)?;
    assert_eq!(child.eval::<Vec<i32>>("seen.slice()")?, [6, 4]);
    f.page.resize(Viewport {
        width: 480.,
        ..VIEW
    })?;
    f.commit()?;
    assert_eq!(child.eval::<Vec<i32>>("seen.slice()")?, [6, 4, 220]);
    assert_eq!(child.eval::<i32>("innerWidth")?, 220);
    assert!(f.render()?.is_none());
    assert_eq!(child.eval::<i32>("seen.length")?, 3);
    Ok(())
}

#[test]
fn iframe_html_hints_size_the_owner_and_default_only_unspecified_dimensions() -> PortResult<()> {
    for (hint, width, height) in [
        ("", 300, 150),
        ("width=123 height=47", 123, 47),
        ("width=130 height=64 style='height:91px;border:0'", 130, 91),
    ] {
        let mut f = Fixture::new(URL)?;
        f.feed(
            &format!(
                r#"<!doctype html><body style="margin:0"><iframe {hint} srcdoc="hello"></iframe>"#
            ),
            true,
        )?;
        f.commit()?;
        let child = f.page.children.values().next().unwrap().page.vm()?;
        assert_eq!(
            child.eval::<Vec<i32>>("[innerWidth,innerHeight]")?,
            [width, height]
        );
        assert_eq!(f.page.vm()?.eval::<Vec<i32>>("(()=>{const r=document.querySelector('iframe').getBoundingClientRect();return [r.width,r.height]})()")?,[width,height]);
    }
    Ok(())
}

fn input_row(bytes: &[u8], view: NodeId) -> Option<&[u8]> {
    assert_eq!(&bytes[..4], b"DPS2");
    let count = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
    assert_eq!(bytes.len(), 40 + count * 88);
    let mut rows = bytes[40..]
        .chunks_exact(88)
        .filter(|row| row[..8] == view.to_le_bytes());
    let row = rows.next();
    assert!(rows.next().is_none());
    row
}

fn embedded_view(
    f: &Fixture,
    batch: &MountBatch,
    child: &Vm<Document>,
    selector: &str,
) -> PortResult<NodeId> {
    let node =
        child.with_document(|doc| Ok(doc.query_selector_all(doc.document_node(), selector)?[0]))?;
    f.page.vm()?.with_document(|doc| {
        for op in &batch.ops {
            if let MountOp::Create { id, .. } = op
                && doc.frame_target(click(batch, *id))? == Some((child.identity(), node))
            {
                return Ok(*id);
            }
        }
        Err(PortError::NotFound)
    })
}

fn scrolling_frame() -> PortResult<(Fixture, MountBatch, Rc<Vm<Document>>)> {
    let mut f = Fixture::new(URL)?;
    f.page.vm()?.enable_native_scroll()?;
    f.feed(
        r#"<!doctype html><body style="margin:0">
      <iframe style="display:block;margin-left:24px;width:160px;height:120px;border:0" srcdoc="
        &lt;body style='margin:0'&gt;
        &lt;button id=no style='pointer-events:none'&gt;disabled&lt;/button&gt;
        &lt;div id=p style='overflow:auto;height:50px;width:100px;touch-action:pan-y'&gt;
          &lt;div id=st style='position:sticky;top:0;height:10px'&gt;top&lt;/div&gt;
          &lt;div style='height:250px'&gt;body&lt;/div&gt;
        &lt;/div&gt;"></iframe>"#,
        true,
    )?;
    let batch = f.commit()?;
    let child = f.page.children.values().next().unwrap().page.vm()?;
    Ok((f, batch, child))
}

#[test]
fn embedded_plan_tracks_hit_rules_and_sticky_owners_even_without_a_visual_diff() -> PortResult<()> {
    use domport_core::pointer::{
        PAN_Y,
        plan::{OVERFLOW_X, SKIP_HIT, STICKY},
    };
    let (mut f, batch, child) = scrolling_frame()?;
    let button = view(&batch, "disabled");
    let panel = embedded_view(&f, &batch, &child, "#p")?;
    let sticky = embedded_view(&f, &batch, &child, "#st")?;
    assert_eq!(
        f.page.input_plan::<()>(|_| Err(PortError::Quota)),
        Err(PortError::Quota)
    );
    let plan = f.page.input_plan(Ok)?.unwrap();
    let flags = |bytes: &[u8], id| {
        input_row(bytes, id).map_or(0, |row| u32::from_le_bytes(row[16..20].try_into().unwrap()))
    };
    assert_eq!(flags(&plan, button) & SKIP_HIT, SKIP_HIT);
    assert_eq!(flags(&plan, panel) & (OVERFLOW_X << 1), OVERFLOW_X << 1);
    assert_eq!(
        &input_row(&plan, panel).unwrap()[20..24],
        &PAN_Y.to_le_bytes()
    );
    assert_eq!(flags(&plan, sticky) & STICKY, STICKY);
    assert_eq!(
        &input_row(&plan, sticky).unwrap()[8..16],
        &panel.to_le_bytes()
    );
    assert!(f.page.input_plan(Ok)?.is_none());
    child.execute("document.getElementById('no').style.pointerEvents='auto'")?;
    f.drain()?;
    assert!(f.render()?.is_none());
    let next = f.page.input_plan(Ok)?;
    assert!(next.is_some());
    let next = next.unwrap();
    assert_eq!(flags(&next, button) & SKIP_HIT, 0);
    assert!(f.page.input_plan(Ok)?.is_none());
    f.page
        .vm()?
        .execute("document.querySelector('iframe').style.pointerEvents='none'")?;
    f.drain()?;
    assert!(f.render()?.is_none());
    let blocked = f.page.input_plan(Ok)?;
    assert!(blocked.is_some());
    let blocked = blocked.unwrap();
    assert_eq!(flags(&blocked, button) & SKIP_HIT, SKIP_HIT);
    assert_eq!(flags(&blocked, panel) & SKIP_HIT, SKIP_HIT);
    Ok(())
}

#[test]
fn embedded_scroll_uses_the_owning_document_and_never_echoes_native_offsets() -> PortResult<()> {
    let (mut f, batch, child) = scrolling_frame()?;
    let panel = embedded_view(&f, &batch, &child, "#p")?;
    let mut sample = click(&batch, panel);
    sample.x = 0.;
    sample.y = 27.;
    f.page.vm()?.execute(
        "let outerScrolls=0;document.addEventListener('scroll',()=>outerScrolls++,true)",
    )?;
    child.execute("const panel=document.getElementById('p');const events=[];
      panel.addEventListener('scroll',()=>{events.push(panel.scrollTop);if(panel.scrollTop===36)panel.scrollTop=47});
      panel.addEventListener('scrollend',()=>events.push(-1))")?;
    assert_eq!(
        f.page.native_scroll(sample, 1, false),
        Err(PortError::Stale)
    );
    assert!(f.page.input_plan(Ok)?.is_some());
    assert_eq!(f.page.native_scroll(sample, 1, false), Ok(()));
    assert_eq!(child.eval::<Vec<i32>>("events.slice()")?, [27]);
    assert_eq!(
        f.page.native_scroll(sample, 1, false),
        Err(PortError::Stale)
    );
    assert!(f.page.input_plan(Ok)?.is_none());
    sample.y = 36.;
    f.page.native_scroll(sample, 2, false)?;
    assert_eq!(child.eval::<i32>("panel.scrollTop")?, 47);
    let changed = f.page.input_plan(Ok)?;
    assert!(changed.is_some());
    let changed = changed.unwrap();
    assert_eq!(&changed[32..40], &2u64.to_le_bytes());
    assert_eq!(
        &input_row(&changed, panel).unwrap()[28..32],
        &47f32.to_le_bytes()
    );
    sample.y = 47.;
    f.page.native_scroll(sample, 3, true)?;
    assert!(f.page.input_plan(Ok)?.is_none());
    assert_eq!(child.eval::<Vec<i32>>("events.slice()")?, [27, 36, -1]);
    assert_eq!(f.page.vm()?.eval::<i32>("outerScrolls")?, 0);
    f.page
        .vm()?
        .execute("document.querySelector('iframe').remove()")?;
    assert_eq!(
        f.page.native_scroll(sample, 4, false),
        Err(PortError::Stale)
    );
    f.drain()?;
    let next = f.commit()?;
    assert!(input_row(&f.page.input_plan(Ok)?.unwrap(), panel).is_none());
    sample.revision = next.revision;
    assert_eq!(
        f.page.native_scroll(sample, 4, false),
        Err(PortError::Stale)
    );
    Ok(())
}

#[test]
fn lifecycle_touch_suppression_capture_and_scroll_share_the_document_clock() -> PortResult<()> {
    use domport_core::pointer::{Device, Phase, Sample};
    let mut f = Fixture::new(URL)?;
    f.page.vm()?.enable_native_scroll()?;
    f.feed(r#"<!doctype html><body style="margin:0"><button>source</button><button>capture</button>
        <div style="height:1500px"></div><script>
        const [source, other] = document.querySelectorAll("button")
        const times=[], clicks=[]
        source.addEventListener("touchstart",e=>e.preventDefault(),{once:true,passive:false})
        source.addEventListener("pointerdown",e=>times.push(e.timeStamp))
        source.addEventListener("touchend",e=>times.push(e.timeStamp))
        document.addEventListener("scroll",e=>times.push(e.timeStamp))
        document.addEventListener("click",e=>{times.push(e.timeStamp);clicks.push(e.target.textContent)})
        </script>"#,true)?;
    let batch = f.commit()?;
    let vm = f.page.vm()?;
    f.page.input_plan(Ok)?.unwrap();
    let hit = Tap {
        monotonic_ns: f.time,
        ..click(&batch, view(&batch, "source"))
    };
    let event = |phase| Sample {
        hit,
        phase,
        pointer: 41,
        device: Device::Touch,
        pressure: 0.5,
        width: 1.,
        height: 1.,
        buttons: 1,
    };
    assert!(!f.page.pointer(event(Phase::Down))?);
    f.page.pointer(event(Phase::Up))?;
    assert!(!f.page.click(hit)?);
    assert_eq!(vm.eval::<i32>("clicks.length")?, 0);
    vm.execute("source.addEventListener('pointerdown',e=>other.setPointerCapture(e.pointerId),{once:true})")?;
    f.page.pointer(event(Phase::Down))?;
    f.page.pointer(event(Phase::Up))?;
    assert!(f.page.click(hit)?);
    assert_eq!(vm.eval::<Vec<String>>("clicks.slice()")?, ["capture"]);
    f.page.native_scroll(
        Tap {
            view_id: 1,
            x: 0.,
            y: 9.,
            ..hit
        },
        1,
        false,
    )?;
    let times = vm.eval::<Vec<f64>>("times.slice()")?;
    assert_eq!(times.len(), 6);
    assert!(times.iter().all(|time| *time == times[0]));
    assert!(times[0] < hit.monotonic_ns as f64 / 1e6);
    Ok(())
}

#[test]
fn embedded_native_contacts_use_the_child_viewport_and_stop_at_its_boundary() -> PortResult<()> {
    use domport_core::pointer::{Device, Phase, Sample};
    let mut f = Fixture::new(URL)?;
    f.feed(r#"<!doctype html><body style="margin:0">
        <script>const outer=[];addEventListener('pointerdown',()=>outer.push('leak'))</script>
        <iframe id=f style="display:block;margin-left:31px;margin-top:13px;width:120px;height:80px;border:0"
          srcdoc="&lt;body style='margin:0'&gt;&lt;button&gt;inside&lt;/button&gt;"></iframe>
        <button>outside</button>"#,true)?;
    let batch = f.commit()?;
    let child = f.page.children.values().next().unwrap().page.vm()?;
    child.execute(r#"const seen=[];
        for(const name of ['pointerdown','touchstart','pointermove','pointerup','touchend','pointercancel','click'])
            document.querySelector('button').addEventListener(name,e=>seen.push(
              e.type.startsWith('touch') ? e.type : [e.type,e.clientX,e.clientY].join(':')))"#)?;
    let mut tap = click(&batch, view(&batch, "inside"));
    tap.x = 40.;
    tap.y = 20.;
    let event = |phase, dt| Sample {
        hit: Tap {
            monotonic_ns: tap.monotonic_ns + dt,
            ..tap
        },
        phase,
        pointer: 17,
        device: Device::Touch,
        pressure: 0.5,
        width: 2.,
        height: 2.,
        buttons: 1,
    };
    assert_eq!(f.page.pointer(event(Phase::Down, 0)), Ok(true));
    assert_eq!(f.page.pointer(event(Phase::Down, 1)), Err(PortError::Stale));
    f.page.pointer(event(Phase::Move, 2))?;
    f.page.pointer(event(Phase::Up, 3))?;
    f.page.click(tap)?;
    assert_eq!(
        child.eval::<Vec<String>>("seen.slice()")?,
        [
            "pointerdown:9:7",
            "touchstart",
            "pointermove:9:7",
            "pointerup:9:7",
            "touchend",
            "click:9:7"
        ]
    );
    assert_eq!(f.page.vm()?.eval::<i32>("outer.length")?, 0);
    f.page.pointer(event(Phase::Down, 4))?;
    let mut cancel = event(Phase::Cancel, 5);
    cancel.hit.view_id = 0;
    assert_eq!(f.page.pointer(cancel), Ok(true));
    assert_eq!(child.eval::<String>("seen.at(-1)")?, "pointercancel:9:7");
    f.page.pointer(event(Phase::Down, 6))?;
    f.page
        .vm()?
        .execute("document.getElementById('f').remove()")?;
    f.drain()?;
    assert_eq!(f.page.pointer(event(Phase::Up, 7)), Err(PortError::Stale));
    assert_eq!(f.page.pointer(event(Phase::Down, 8)), Err(PortError::Stale));
    let next = f.commit()?;
    let mut down = event(Phase::Down, 9);
    down.hit.view_id = view(&batch, "outside");
    down.hit.revision = next.revision;
    assert_eq!(f.page.pointer(down), Ok(true));
    assert_eq!(f.page.vm()?.eval::<i32>("outer.length")?, 1);
    Ok(())
}

#[test]
fn nested_pointer_capture_projects_each_frame_before_delivering_the_event() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(r#"<!doctype html><body style="margin:0">
        <iframe style="display:block;border:0;width:140px;height:90px;margin-left:8px;transform-origin:0 0;transform:scale(2)"
        srcdoc="&lt;body style='margin:0'&gt;&lt;iframe style='display:block;border:0;margin-top:5px;width:60px;height:40px' srcdoc='&amp;lt;button&amp;gt;deep&amp;lt;/button&amp;gt;'&gt;&lt;/iframe&gt;"></iframe>
        <button>parent</button>"#,true)?;
    let batch = f.commit()?;
    let nested = f
        .page
        .children
        .values()
        .next()
        .unwrap()
        .page
        .children
        .values()
        .next()
        .unwrap()
        .page
        .vm()?;
    nested.execute(
        r#"const trace=[]; const b=document.querySelector("button");
        for (const type of ["pointerdown","pointermove","pointerup"])
            b.addEventListener(type,e=>trace.push([type,e.clientX,e.clientY].join('/')))"#,
    )?;
    use domport_core::pointer::{Device, Phase, Sample};
    let mut contact = Sample {
        hit: click(&batch, view(&batch, "deep")),
        phase: Phase::Down,
        pointer: 33,
        device: Device::Touch,
        pressure: 0.25,
        width: 1.,
        height: 1.,
        buttons: 1,
    };
    contact.hit.x = 28.;
    contact.hit.y = 22.;
    assert_eq!(f.page.pointer(contact), Ok(true));
    contact.hit.view_id = view(&batch, "parent");
    contact.hit.x = 36.;
    contact.hit.y = 30.;
    contact.hit.monotonic_ns += 1;
    contact.phase = Phase::Move;
    assert_eq!(f.page.pointer(contact), Ok(true));
    contact.hit.monotonic_ns += 1;
    contact.phase = Phase::Up;
    assert_eq!(f.page.pointer(contact), Ok(true));
    assert_eq!(
        nested.eval::<Vec<String>>("trace.slice()")?,
        ["pointerdown/10/6", "pointermove/14/10", "pointerup/14/10"]
    );
    Ok(())
}

#[test]
fn nested_message_sources_are_distinct_routable_and_follow_only_live_contexts() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(r#"<!doctype html><script>
        const peers = [], observations = []
        onmessage = event => {
            const sender = event.source
            if (!peers.includes(sender)) peers.push(sender)
            observations.push([event.data, peers.indexOf(sender), sender===frames[0], sender.closed].join('/'))
            sender.postMessage('wrong', 'https://other.test')
            sender.postMessage('response-' + event.data, '*')
        }
        </script><iframe srcdoc="&lt;iframe id='a' srcdoc='first'&gt;&lt;/iframe&gt;&lt;iframe id='b' srcdoc='second'&gt;&lt;/iframe&gt;"></iframe>"#, true)?;
    let top = f.page.vm()?;
    let children = |f: &Fixture| -> PortResult<Vec<Rc<Vm<Document>>>> {
        f.page
            .children
            .values()
            .next()
            .unwrap()
            .page
            .children
            .values()
            .map(|frame| frame.page.vm())
            .collect()
    };
    let listen =
        r#"const received = []; onmessage = e => received.push(e.data + '/' + (e.source===top))"#;
    let initial = children(&f)?;
    assert_eq!(initial.len(), 2);
    for child in &initial {
        child.execute(listen)?;
    }
    for (index, name) in [(0, "one"), (1, "two"), (0, "again")] {
        initial[index].execute(&format!("top.postMessage('{name}', '*')"))?;
        f.drain()?;
    }
    assert_eq!(
        top.eval::<Vec<String>>("observations.slice()")?,
        [
            "one/0/false/false",
            "two/1/false/false",
            "again/0/false/false"
        ]
    );
    assert_eq!(
        initial[0].eval::<Vec<String>>("received.slice()")?,
        ["response-one/true", "response-again/true"]
    );
    assert_eq!(
        initial[1].eval::<Vec<String>>("received.slice()")?,
        ["response-two/true"]
    );
    let middle = f.page.children.values().next().unwrap().page.vm()?;
    middle.execute("document.getElementById('a').srcdoc='new first'")?;
    f.drain()?;
    let next = children(&f)?;
    next[0].execute(listen)?;
    top.execute("peers[0].postMessage('new document','*')")?;
    next[0].execute("top.postMessage('replaced','*')")?;
    f.drain()?;
    assert_eq!(
        next[0].eval::<Vec<String>>("received.slice()")?,
        ["new document/true", "response-replaced/true"]
    );
    assert_eq!(
        top.eval::<String>("observations.at(-1)")?,
        "replaced/0/false/false"
    );
    middle.execute(
        "const saved=document.getElementById('a'), old=saved.contentWindow; saved.remove()",
    )?;
    f.drain()?;
    assert!(top.eval::<bool>("peers[0].closed && !peers[1].closed")?);
    top.execute("peers[0].postMessage('stale','*');peers[1].postMessage('live','*')")?;
    f.drain()?;
    assert_eq!(
        initial[1].eval::<Vec<String>>("received.slice()")?,
        ["response-two/true", "live/true"]
    );
    // Reusing the exact same DOM node after a real detach creates a fresh
    // browsing context. Neither a direct nor a distant old proxy can reach it.
    middle.execute("document.body.appendChild(saved)")?;
    f.drain()?;
    let fresh = children(&f)?
        .into_iter()
        .find(|vm| !Rc::ptr_eq(vm, &initial[1]))
        .unwrap();
    fresh.execute(listen)?;
    assert!(middle.eval::<bool>("old.closed && old !== saved.contentWindow")?);
    fresh.execute("top.postMessage('fresh','*')")?;
    f.drain()?;
    assert_eq!(
        top.eval::<String>("observations.at(-1)")?,
        "fresh/2/false/false"
    );
    top.execute("peers[0].postMessage('lost','*');peers[2].postMessage('new','*')")?;
    middle.execute(
        "old.postMessage('wrong owner','*');saved.contentWindow.postMessage('parent','*')",
    )?;
    f.drain()?;
    assert_eq!(
        fresh.eval::<Vec<String>>("received.slice()")?,
        ["response-fresh/true", "new/true", "parent/false"]
    );
    assert!(top.eval::<bool>("peers[0].closed && !peers[2].closed")?);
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

#[test]
fn bounded_font_sources_validate_directories_before_native_registration() -> PortResult<()> {
    let ttf = include_bytes!("fonts/square.ttf");
    for bytes in [
        ttf.as_slice(),
        include_bytes!("fonts/square.woff").as_slice(),
        include_bytes!("fonts/square.woff2").as_slice(),
    ] {
        let decoded = super::fonts::decode(bytes)?;
        assert_eq!(&decoded[..4], &[0, 1, 0, 0]);
        assert!(decoded.windows(4).any(|b| b == b"glyf"));
        assert!(super::fonts::decode(&bytes[..bytes.len() / 2]).is_err());
        let mut oversized = bytes.to_vec();
        oversized[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
        if bytes != ttf {
            assert_eq!(super::fonts::decode(&oversized), Err(PortError::Quota))
        }
    }
    let mut table = include_bytes!("fonts/square.woff").to_vec();
    table[56..60].copy_from_slice(&u32::MAX.to_be_bytes());
    assert_eq!(super::fonts::decode(&table), Err(PortError::Quota));
    let mut overlapping = ttf.to_vec();
    let start = overlapping[20..24].to_vec();
    overlapping[36..40].copy_from_slice(&start);
    assert!(super::fonts::decode(&overlapping).is_err());
    Ok(())
}

#[test]
fn svg_runs_inherit_web_font_metrics_and_body_defaults_yield_to_authors() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/page"))?;
    f.feed(
        r#"<!doctype html><style>
        @font-face{font-family:Sample;src:url(sample.woff2)}
        </style><body><svg><text x="10" y="75" font-size="50" font-family="Sample">I<tspan id="part">II</tspan></text></svg>"#,
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/sample.woff2"))
    })?;
    server.send(
        "/sample.woff2",
        200,
        "Content-Type: font/woff2\r\n",
        include_bytes!("fonts/square.woff2"),
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete() && !f.page.graph.borrow().fonts_loading())
    })?;
    let vm = f.page.vm()?;
    let bounds = "JSON.stringify((({left,top,width,height})=>[left,top,width,height])(document.querySelector('tspan').getBoundingClientRect()))";
    assert_eq!(vm.eval::<String>(bounds)?, "[68,43,100,50]");
    vm.execute("const reset=document.createElement('style');reset.textContent='* {margin:0}';document.head.appendChild(reset)")?;
    assert_eq!(vm.eval::<String>(bounds)?, "[60,35,100,50]");
    vm.execute("document.querySelector('tspan').style.fontSize='25px'")?;
    assert_eq!(vm.eval::<String>(bounds)?, "[60,55,50,25]");
    Ok(())
}

#[test]
fn late_font_falls_back_to_valid_source_and_registry_survives_only_cached_lifetime()
-> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    let seen = Rc::new(RefCell::new(Vec::new()));
    let retired = Rc::new(RefCell::new(Vec::new()));
    let (records, released) = (seen.clone(), retired.clone());
    f.page.set_asset_handler(
        Rc::new(move |id, scope, asset, bytes| {
            let Asset::Font(face) = asset else {
                return Err(PortError::Unsupported);
            };
            assert_eq!(id, DOC);
            assert_ne!(scope, 0);
            assert!(face.family.eq_ignore_ascii_case("Square"));
            assert_eq!(&bytes[..4], &[0, 1, 0, 0]);
            records.borrow_mut().push(scope);
            Ok(())
        }),
        Rc::new(move |scope| released.borrow_mut().push(scope)),
    )?;
    f.feed(
        r#"<!doctype html><style>
       @font-face{font-family:Square;src:url(a.woff2),url(b.woff2)}
       p{font-family:Square,serif;font-size:19px}
       </style><body><p>IIII</p><span>unchanged</span>
       <p style="font-family:sans-serif,Square">generic first</p>
       <p style="font-family:system-ui,Square">UI first</p>
       <p style="font-family:Local,Square,serif">installed first</p>
       <p style="font-family:'A, B', Square">comma first</p>"#,
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/a.woff2"))
    })?;
    let first = f.commit()?;
    let affected = view(&first, "IIII");
    let installed = view(&first, "unchanged");
    let before = first
        .ops
        .iter()
        .find_map(|op| match op {
            MountOp::Create { id, initial, .. } if *id == affected => initial.font.as_ref(),
            _ => None,
        })
        .expect("initial font");
    assert_eq!(before.size, 19.);
    assert_eq!(before.revision as u32, 0);
    assert_ne!(
        first.encode_for_host(true, true)?,
        first.encode_with_layout(true)?
    );
    let mut legacy = first.clone();
    for op in &mut legacy.ops {
        if let MountOp::Create { initial, .. } = op {
            initial.font = None
        }
    }
    assert_eq!(first.encode()?, legacy.encode()?);
    assert_eq!(
        first.encode_with_layout(true)?,
        legacy.encode_with_layout(true)?
    );
    server.send("/a.woff2", 200, "Content-Type: font/woff2\r\n", b"invalid");
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/b.woff2"))
    })?;
    assert!(seen.borrow().is_empty());
    server.send(
        "/b.woff2",
        200,
        "Content-Type: font/woff2\r\n",
        include_bytes!("fonts/square.woff2"),
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(!seen.borrow().is_empty() && f.page.complete())
    })?;
    assert_eq!(seen.borrow().len(), 1);
    let font_patch = f.render()?;
    assert!(font_patch.is_some());
    let mut late = font_patch.unwrap();
    f.page.ack(late.generation, late.revision, true)?;
    assert!(
        late.ops
            .iter()
            .all(|op| matches!(op,MountOp::Update{id,..} if *id!=installed))
    );
    let update = |label| {
        let target = view(&first, label);
        late.ops.iter().find_map(|op| match op {
            MountOp::Update { id, patch } if *id == target => patch.font.as_ref(),
            _ => None,
        })
    };
    // A definite generic cannot be replaced by a later web font.
    assert!(update("generic first").is_none());
    assert!(update("UI first").is_none());
    let local = update("installed first").expect("platform-dependent family order");
    assert_eq!(local.revision, before.revision + 1);
    assert_eq!(local.family.to_lowercase(), "local,square");
    let comma = update("comma first").expect("preserved quoted family");
    assert_eq!(comma.family.to_lowercase(), r#""a, b",square"#);
    let changed = late
        .ops
        .iter_mut()
        .find_map(|op| match op {
            MountOp::Update { id, patch } if *id == affected => patch.font.as_mut(),
            _ => None,
        })
        .expect("registered font");
    assert_eq!(changed.revision, before.revision + 1);
    assert_eq!(changed.size, 19.);
    assert!(changed.family.eq_ignore_ascii_case("square"));
    changed.size = f32::NAN;
    assert_eq!(late.encode_for_host(true, true), Err(PortError::Invalid));
    assert!(late.encode_with_layout(true).is_ok());
    f.page.hide(true, f.time)?;
    assert!(retired.borrow().is_empty());
    f.page.restore(f.time + 10000)?;
    f.page.close();
    f.page.close();
    assert_eq!(*retired.borrow(), *seen.borrow());
    Ok(())
}

#[test]
fn navigation_requested_during_a_parser_turn_is_forwarded_only_once() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed("<body><script>location.assign('/from-page')</script>", true)?;
    let nav = f.page.take_navigation()?.unwrap();
    assert_eq!(nav.url.as_str(), "https://fixture.test/from-page");
    assert_eq!(nav.method, "GET");
    assert!(f.page.take_navigation()?.is_none());
    Ok(())
}

#[test]
fn policy_filters_first_base_and_local_frames_before_script_execution() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::with_headers(
        &server.url("/dir/index.html"),
        vec![(
            "Content-Security-Policy".into(),
            "base-uri 'none'; frame-src 'none'; script-src 'nonce-ok'; style-src 'nonce-ok'".into(),
        )],
    )?;
    f.feed(r#"<base href="/denied/"><link rel=stylesheet nonce="ok" title="a" title="b" href="dup.css">
        <body><iframe src="data:text/html,&lt;button&gt;bad&lt;/button&gt;"></iframe>
        <iframe srcdoc="&lt;script&gt;parent.postMessage('should not run','*')&lt;/script&gt;&lt;button&gt;child&lt;/button&gt;"></iframe>
        <script nonce=ok>globalThis.messages=[];addEventListener('message',e=>messages.push(e.data))</script>
        <img src="icon.png">"#,true)?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/dir/icon.png"))
    })?;
    assert_eq!(f.page.graph.borrow().base().path(), "/dir/index.html");
    assert!(!server.requested("/dir/dup.css"));
    server.send("/dir/icon.png", 200, "Content-Type: image/png\r\n", PIXEL);
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert_eq!(f.page.children.len(), 1);
    assert!(f.page.vm()?.eval::<bool>("messages.length===0")?);
    Ok(())
}

#[test]
fn viewport_activates_only_intersecting_lazy_items_and_body_removal_clears_the_scene()
-> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/doc"))?;
    f.feed(
        r#"<body><button>previous</button>
        <img style="display:block;width:32px;height:16px" loading=lazy src="visible.png">
        <div style="height:900px"></div>
        <img style="display:block;width:32px;height:16px" loading=lazy src="below.png">"#,
        true,
    )?;
    assert!(f.page.complete());
    assert_eq!(f.page.graph.borrow().pending().lazy, 2);
    let first = f.commit()?;
    let previous = view(&first, "previous");
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/visible.png"))
    })?;
    assert!(!server.requested("/below.png"));
    assert_eq!(f.page.graph.borrow().pending().lazy, 1);
    server.send("/visible.png", 200, "Content-Type: image/png\r\n", PIXEL);
    f.page.vm()?.eval::<()>("document.body.remove()")?;
    f.drain()?;
    let removal = f.commit()?;
    assert!(
        removal
            .ops
            .iter()
            .any(|op| matches!(op,MountOp::Destroy{id} if *id==previous))
    );
    Ok(())
}

#[test]
fn held_tls_fixture_advances_only_through_native_mount_and_trusted_clicks() {
    with_held_fixture(drive_held)
}
#[test]
fn url_surface_restores_parked_scene_then_document_open_replaces_owner() {
    with_held_fixture(drive_restoration)
}

fn with_held_fixture(drive: fn(&str) -> PortResult<()>) {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let work = tempfile::tempdir().unwrap();
    let log = work.path().join("http.jsonl");
    let mut fixture = Command::new("node")
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../tests/lifecycle/fixture.mjs"
        ))
        .arg(&log)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut config = String::new();
    BufReader::new(fixture.stdout.take().unwrap())
        .read_line(&mut config)
        .unwrap();
    let outcome = std::panic::catch_unwind(|| drive(&config));
    drop(fixture.stdin.take());
    let child = fixture.wait().unwrap();
    let trace = std::fs::read_to_string(log).unwrap_or_default();
    eprintln!("S05 loopback trace {trace}");
    outcome.unwrap().unwrap();
    assert!(child.success());
    assert!(!trace.contains("error"));
    assert!(trace.contains("open async") && trace.contains("end /held.css"));
}

fn drive_held(config: &str) -> PortResult<()> {
    use crate::{navigation::Navigation, network::Profile, storage::Database};
    use std::time::{Duration, Instant};
    let env: serde_json::Value = serde_json::from_str(config).unwrap();
    let profile = Profile::new(Database::memory()?, "held")?
        .with_root(env["ca"].as_str().unwrap().as_bytes())?;
    let mut url = env["url"].as_str().unwrap().to_owned();
    let images = ImageBackend::new(|bytes| {
        if bytes.get(..4) == Some(b"\x89PNG") {
            ImageSize::checked(24, 12)
        } else {
            Err(PortError::Invalid)
        }
    });
    let generations = Rc::new(Cell::new(DOC.generation));
    let start = Instant::now();
    let mut phases = Vec::new();
    for offset in 0..2 {
        let id = DocumentId {
            generation: DOC.generation + offset,
            ..DOC
        };
        generations.set(id.generation);
        let policy = DocumentPolicy::web(id, &url, "reader")?;
        let network = profile.connect(policy.clone(), &url, vec![])?;
        network.start(Navigation::get(&url)?.resource(id, REQUEST))?;
        let mut active = None::<Page>;
        let mut eof = false;
        let mut target = None;
        loop {
            assert!(
                start.elapsed() < Duration::from_secs(18),
                "page stopped at {phases:?}"
            );
            let now = start.elapsed().as_nanos() as u64;
            if let Some((_, part)) = network.poll()? {
                match part {
                    ResponsePart::Head {
                        final_url, headers, ..
                    } => {
                        let client =
                            profile.connect(policy.clone(), &final_url, headers.clone())?;
                        let mut page = Page::new(
                            policy.clone(),
                            Rc::new(client),
                            &final_url,
                            headers,
                            REQUEST,
                            Host {
                                viewport: VIEW,
                                text: None,
                                images: Some(&images),
                                native_scroll: false,
                                generations: generations.clone(),
                            },
                        )?;
                        page.set_asset_handler(Rc::new(|_, _, _, _| Ok(())), Rc::new(|_| {}))?;
                        active = Some(page);
                    }
                    ResponsePart::Bytes(ref bytes) => assert_eq!(
                        active.as_mut().unwrap().receive(id, REQUEST, &part)?,
                        bytes.len()
                    ),
                    ResponsePart::End => {
                        active.as_mut().unwrap().receive(id, REQUEST, &part)?;
                        eof = true
                    }
                    other => panic!("{other:?}"),
                }
            }
            if let Some(page) = active.as_mut() {
                for _ in 0..8 {
                    if !page.pump(now)? {
                        break;
                    }
                }
                if let Some(batch) = page.render(now)? {
                    page.ack(id.generation, batch.revision, true)?;
                    for op in &batch.ops {
                        let (node, props) = match op {
                            MountOp::Create {
                                id,
                                view: ViewKind::Button,
                                initial,
                            } => (*id, initial),
                            MountOp::Update { id, patch } if target == Some(*id) => (*id, patch),
                            _ => continue,
                        };
                        let Some(label) = props.text.as_deref() else {
                            continue;
                        };
                        target = Some(node);
                        if label == "Waiting" {
                            continue;
                        }
                        phases.push(label.to_string());
                        match label {
                            "Before EOF" => assert!(!eof),
                            "Interactive" => assert!(eof && !page.complete()),
                            "Ready" => assert!(eof && page.complete()),
                            "Styled first" => {
                                assert_eq!(props.frame.unwrap().width, 123.);
                                continue;
                            }
                            other => panic!("unexpected button {other}"),
                        }
                        page.click(click(&batch, node))?;
                    }
                }
                if let Some(nav) = page.take_navigation()? {
                    assert_eq!(offset, 0);
                    url = nav.url.to_string();
                    break;
                }
                if offset == 1 && page.complete() && target.is_some() {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }
    assert_eq!(
        phases,
        ["Before EOF", "Interactive", "Ready", "Styled first"]
    );
    Ok(())
}

fn supersede_queued_restore(
    surface: &mut crate::document::Surface,
    now: u64,
    generation: Generation,
) -> PortResult<()> {
    use crate::remote::Kind;
    let original = surface.effective_url().unwrap();
    let page = surface.vm()?;
    let url = format!("{original}#newer");
    let step = |s: &mut crate::document::Surface| s.remote_step_with_cache(now, true);
    for from_page in [false, true] {
        // Queue a cached Back. A newer local navigation must win before the
        // restoration gets a chance to replace the live document.
        let pending = surface.traverse(-1)?;
        let start = step(surface)?;
        assert_eq!((start.kind, start.request), (Kind::Start, pending));
        let expected = if from_page {
            page.eval::<()>("location.hash='newer'")?;
            None
        } else {
            Some(surface.load_url(&url)?)
        };
        let cancel = step(surface)?;
        assert_eq!((cancel.kind, cancel.request), (Kind::Cancelled, pending));
        let fragment = step(surface)?;
        assert_eq!(
            (fragment.kind, fragment.generation),
            (Kind::Fragment, generation)
        );
        assert!(expected.is_none_or(|request| request == fragment.request));
        assert_ne!(fragment.request, pending);
        assert_eq!(fragment.url, url);
        assert!(Rc::ptr_eq(&page, &surface.vm()?));
        let rewind = surface.traverse(-1)?;
        let fragment = step(surface)?;
        assert_eq!((fragment.kind, fragment.request), (Kind::Fragment, rewind));
        assert_eq!(fragment.url, original);
        assert_eq!(surface.generation(), Some(generation));
    }
    Ok(())
}

fn drive_restoration(config: &str) -> PortResult<()> {
    use crate::{
        document::Surface,
        network::Profile,
        remote::{Kind, Settings},
        storage::Database,
    };
    use std::time::{Duration, Instant};
    let env: serde_json::Value = serde_json::from_str(config).unwrap();
    let profile = Profile::new(Database::memory()?, "held")?
        .with_root(env["ca"].as_str().unwrap().as_bytes())?;
    let mut surface = Surface::new(DOC.surface, VIEW)?;
    surface.configure_remote(Settings {
        profile,
        account: "reader".into(),
        scripting: true,
    })?;
    surface.set_image_backend(ImageBackend::new(|_| ImageSize::checked(24, 12)))?;
    surface.set_asset_backend(AssetHandlers {
        install: Rc::new(|_, _, _, _| Ok(())),
        release: Rc::new(|_| {}),
    })?;
    surface.load_url(env["url"].as_str().unwrap())?;
    let start = Instant::now();
    let mut commits = Vec::new();
    let mut labels = Vec::new();
    let mut target = None;
    let mut article = None;
    let mut saved = None;
    loop {
        assert!(
            start.elapsed() < Duration::from_secs(25),
            "stopped at {labels:?} commits {commits:?}"
        );
        let event = surface.remote_step_with_cache(start.elapsed().as_nanos() as u64, true)?;
        assert_ne!(event.kind, Kind::Failed);
        if event.kind == Kind::Commit {
            assert!(commits.last().is_none_or(|&old| old < event.generation));
            match commits.len() {
                0 => {
                    assert_eq!((event.views.park, event.views.restore), (0, 0));
                    article = Some(surface.vm()?);
                }
                1 => {
                    assert_eq!((event.views.park, event.views.restore), (commits[0], 0));
                    target = None;
                    assert_eq!(
                        article.as_ref().unwrap().eval::<bool>("true"),
                        Err(PortError::Stale)
                    );
                }
                2 => {
                    assert_eq!(event.views.restore, commits[0]);
                    assert!(Rc::ptr_eq(article.as_ref().unwrap(), &surface.vm()?));
                    let tap: Tap = saved.unwrap();
                    target = Some(tap.view_id);
                    assert_eq!(
                        surface.ack(tap.generation, tap.revision, true),
                        Err(PortError::Stale)
                    );
                    assert_eq!(surface.click(tap), Err(PortError::Stale));
                    let now = start.elapsed().as_nanos() as u64;
                    let complete = surface.remote_step_with_cache(now, true)?;
                    assert_eq!(complete.kind, Kind::Complete);
                    assert_eq!(complete.request, event.request);
                    assert_eq!(complete.generation, event.generation);
                    assert_eq!(complete.url, event.url);
                    let id = surface.load_url(&format!("{}#again", event.url))?;
                    let fragment = surface.remote_step_with_cache(now, true)?;
                    assert_eq!((fragment.kind, fragment.request), (Kind::Fragment, id));
                    assert_eq!(fragment.generation, event.generation);
                }
                3 => {
                    assert_eq!((event.views.park, event.views.restore), (0, 0));
                    assert!(!Rc::ptr_eq(article.as_ref().unwrap(), &surface.vm()?));
                    assert!(article.as_ref().unwrap().eval::<bool>("true").is_err());
                    target = None;
                }
                _ => panic!("extra commit {event:?}"),
            }
            commits.push(event.generation);
        }
        if surface.generation().is_some()
            && let Some(batch) = surface.flush()?
        {
            assert_eq!(Some(&batch.generation), commits.last());
            surface.ack(batch.generation, batch.revision, true)?;
            for op in &batch.ops {
                let (node, props) = match op {
                    MountOp::Create {
                        id,
                        view: ViewKind::Button,
                        initial,
                    } => (*id, initial),
                    MountOp::Update { id, patch } if target == Some(*id) => (*id, patch),
                    MountOp::Create { .. } if commits.len() == 3 => {
                        panic!("restored page recreated views")
                    }
                    _ => continue,
                };
                target = Some(node);
                let Some(label) = props.text.as_deref() else {
                    continue;
                };
                if label == "Waiting" {
                    continue;
                }
                labels.push(label.to_owned());
                let tap = click(&batch, node);
                match label {
                    "Before EOF" | "Interactive" => {}
                    "Ready" => saved = Some(tap),
                    "Styled first" => {
                        assert_eq!(props.frame.unwrap().width, 123.);
                        supersede_queued_restore(
                            &mut surface,
                            start.elapsed().as_nanos() as u64,
                            batch.generation,
                        )?;
                    }
                    "Restored" => {
                        assert_eq!(commits.len(), 3);
                        surface.vm()?.eval::<()>("document.open();document.write('<body><button>Replaced</button>');document.close()")?;
                        continue;
                    }
                    "Replaced" => {
                        assert_eq!(commits.len(), 4);
                        assert_eq!(
                            labels,
                            [
                                "Before EOF",
                                "Interactive",
                                "Ready",
                                "Styled first",
                                "Restored",
                                "Replaced"
                            ]
                        );
                        return Ok(());
                    }
                    other => panic!("unexpected button {other}"),
                }
                surface.click(tap)?;
            }
        }
        if !event.work {
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

#[test]
fn cached_traversals_follow_live_entry_keys_through_push_and_eviction() -> PortResult<()> {
    use crate::{document::Surface, remote::Kind};
    let mut server = Server::new();
    let mut surface = Surface::new(DOC.surface, VIEW)?;
    let mut now = 0;
    let mut step = |s: &mut Surface| {
        now += 1_000_000;
        s.remote_step_with_cache(now, true)
    };
    let mut pages = vec![];
    for path in ["/first", "/second"] {
        let request = surface.load_url(&server.url(path))?;
        server.until(|s| {
            step(&mut surface)?;
            Ok::<_, PortError>(s.requested(path))
        })?;
        server.send(
            path,
            200,
            "Content-Type: text/html\r\nCache-Control: private, max-age=90\r\n",
            b"<!doctype html><body>entry",
        );
        server.until(|_| {
            let event = step(&mut surface)?;
            assert!(event.request == request || event.kind == Kind::None);
            Ok::<_, PortError>(event.kind == Kind::Complete)
        })?;
        pages.push(surface.vm()?);
    }
    // Supersede older queued activations even when Back uses a parked VM.
    pages[1].eval::<()>("location.assign('/superseded')")?;
    let back = surface.traverse(-1)?;
    assert_eq!(step(&mut surface)?.kind, Kind::Start);
    pages[1].eval::<()>("history.pushState(null,'','#additional')")?;
    assert_eq!(step(&mut surface)?.kind, Kind::Fragment);
    let restored = step(&mut surface)?;
    assert_eq!((restored.kind, restored.request), (Kind::Commit, back));
    assert_ne!(restored.views.park, 0);
    assert_ne!(restored.views.restore, 0);
    assert_eq!(step(&mut surface)?.kind, Kind::Complete);
    assert!(Rc::ptr_eq(&pages[0], &surface.vm()?));
    assert_eq!(pages[0].eval::<u32>("history.length")?, 3);

    let forward = surface.traverse(1)?;
    assert_eq!(step(&mut surface)?.kind, Kind::Start);
    pages[0].eval::<()>("history.pushState(null,'','#truncate')")?;
    assert_eq!(step(&mut surface)?.kind, Kind::Fragment);
    let stopped = step(&mut surface)?;
    assert_eq!((stopped.kind, stopped.request), (Kind::Cancelled, forward));
    assert!(Rc::ptr_eq(&pages[0], &surface.vm()?));
    assert_eq!(surface.traverse(1), Err(PortError::NotFound));
    assert_eq!(surface.effective_url(), Some(server.url("/first#truncate")));
    assert_eq!(server.requests.len(), 2);
    Ok(())
}

#[test]
fn strict_dynamic_trust_does_not_authorize_a_new_inline_script_body() -> PortResult<()> {
    let mut f = Fixture::with_headers(
        URL,
        vec![(
            "Content-Security-Policy".into(),
            "script-src 'nonce-ok' 'strict-dynamic' 'unsafe-inline'".into(),
        )],
    )?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><script>mark("parser-blocked")</script>
        <script nonce=ok>
        for (const [name, nonce] of [["dynamic-blocked",""],["dynamic-allowed","ok"]]) {{
            const script = document.createElement("script")
            if (nonce) script.setAttribute("nonce", nonce)
            script.textContent = "mark('" + name + "')"
            document.body.appendChild(script)
        }}
        </script>"#
        ),
        true,
    )?;
    let log = f.log()?;
    assert!(log.iter().any(|s| s == "dynamic-allowed"), "{log:?}");
    assert!(!log.iter().any(|s| s.ends_with("-blocked")), "{log:?}");
    assert!(f.page.complete());
    Ok(())
}

#[test]
fn committed_cancel_keeps_the_live_scene_but_retires_old_work_before_or_after_eof() -> PortResult<()>
{
    use crate::{document::Surface, remote::Kind};
    for eof in [false, true] {
        let mut server = Server::new();
        let mut surface = Surface::new(DOC.surface, VIEW)?;
        let id = surface.load_url(&server.url("/document"))?;
        let mut clock = 0;
        let mut tick = |surface: &mut Surface| {
            clock += 1_000_000;
            surface.remote_step_with_cache(clock, true)
        };
        server.until(|s| {
            tick(&mut surface)?;
            Ok::<_, PortError>(s.requested("/document"))
        })?;
        let html = br#"<!doctype html><meta charset=utf-8><body><button>early</button>
            <script>
            globalThis.notices=[]
            addEventListener("load",()=>notices.push("load"))
            addEventListener("pageshow",()=>notices.push("show"))
            const button=document.querySelector("button")
            button.addEventListener("click",()=>button.textContent="still active")
            fetch('/fetch').then(()=>notices.push("fetch")).catch(()=>notices.push("aborted fetch"))
            import('/dynamic.mjs').then(()=>notices.push("module")).catch(()=>notices.push("aborted import"))
            </script><img src="/pending.png"><script async src="/async.js"></script></body>"#;
        if eof {
            server.send(
                "/document",
                200,
                "Content-Type: text/html; charset=utf-8\r\n",
                html,
            )
        } else {
            server.open_html("/document", html)
        }
        server.until(|server| {
            let event = tick(&mut surface)?;
            assert_ne!(event.kind, Kind::Failed);
            let ready = surface.remote_page().is_some_and(|p| {
                p.ready_state()
                    == if eof {
                        ReadyState::Interactive
                    } else {
                        ReadyState::Loading
                    }
            });
            Ok::<_, PortError>(
                ready
                    && ["/pending.png", "/async.js", "/dynamic.mjs", "/fetch"]
                        .iter()
                        .all(|path| server.requested(path)),
            )
        })?;
        let vm = surface.vm()?;
        let first = surface.flush()?.unwrap();
        let button = view(&first, "early");
        surface.ack(first.generation, first.revision, true)?;
        surface.cancel(id)?;
        let terminal = tick(&mut surface)?;
        assert_eq!((terminal.kind, terminal.request), (Kind::Cancelled, id));
        assert_eq!(surface.cancel(id), Err(PortError::Stale));
        assert_eq!(surface.generation(), Some(first.generation));
        assert!(Rc::ptr_eq(&vm, &surface.vm()?));
        let mut notices = vm.eval::<Vec<String>>("notices.slice()")?;
        notices.sort();
        assert_eq!(notices, ["aborted fetch", "aborted import"]);
        assert_eq!(vm.eval::<String>("document.readyState")?, "complete");
        assert!(vm.eval::<bool>("button.isConnected")?);
        assert!(!surface.remote_page().unwrap().cacheable());
        assert_eq!(surface.remote_page().unwrap().active_client().pending(), 0);
        surface.click(click(&first, button))?;
        for _ in 0..12 {
            assert_eq!(tick(&mut surface)?.kind, Kind::None)
        }
        let update = surface.flush()?.unwrap();
        assert!(update.ops.iter().any(|op|matches!(op,MountOp::Update{id,patch} if *id==button&&patch.text.as_deref()==Some("still active"))));
        assert!(
            !update
                .ops
                .iter()
                .any(|op| matches!(op, MountOp::Create { .. }))
        );
        surface.ack(update.generation, update.revision, true)?;
        assert_eq!(vm.eval::<i32>("notices.length")?, 2);
        vm.eval::<()>("document.open();document.write('<body>after abort');document.close()")?;
        let replacement = tick(&mut surface)?;
        assert_eq!(replacement.kind, Kind::Commit);
        assert!(replacement.generation > first.generation);
        assert!(vm.eval::<bool>("true").is_err());
    }
    Ok(())
}

#[test]
fn attribute_handlers_observe_csp_listener_order_and_replacement() -> PortResult<()> {
    for (directive, enabled) in [("'none'", false), ("'unsafe-inline'", true)] {
        let mut f = Fixture::with_headers(
            URL,
            vec![(
                "Content-Security-Policy".into(),
                format!("script-src 'nonce-ok'; script-src-attr {directive}"),
            )],
        )?;
        f.feed(r#"<!doctype html><button id=b onclick="order.push(this.id+':'+event.type);return false">tap</button>
        <script nonce=ok>
          const order=globalThis.order=[], btn=document.getElementById('b')
          document.addEventListener('securitypolicyviolation',e=>order.push(e.effectiveDirective))
          btn.addEventListener('click',()=>order.push('listener'))
          const fire=()=>btn.dispatchEvent(new Event('click',{cancelable:true}))
          order.push(String(fire()))
          btn.onclick=()=>order.push('assigned')
          fire()
          btn.removeAttribute('onclick')
          fire()
        </script>"#, true)?;
        let seen = f.page.vm()?.eval::<Vec<String>>("order")?;
        if enabled {
            assert_eq!(
                seen,
                [
                    "b:click", "listener", "false", "assigned", "listener", "listener"
                ]
            );
        } else {
            assert_eq!(
                seen,
                [
                    "listener",
                    "true",
                    "listener",
                    "assigned",
                    "listener",
                    "script-src-attr"
                ]
            );
        }
    }
    Ok(())
}

#[test]
fn parser_script_reports_before_microtasks_and_load_writes_at_the_same_insertion_point()
-> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index"))?;
    f.feed(r#"<!doctype html><script>globalThis.log=[];onerror=()=>log.push("error")</script>
        <body><script src="/script" onload="log.push('load');document.write('&lt;i&gt;added&lt;/i&gt;')"></script><b>tail</b>"#,true)?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/script"))
    })?;
    server.send(
        "/script",
        200,
        "Content-Type: text/javascript\r\n",
        b"log.push('body'); queueMicrotask(()=>log.push('job'));throw Error('authored')",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert_eq!(f.log()?, ["body", "error", "job", "load"]);
    assert_eq!(
        f.page
            .vm()?
            .eval::<String>("document.body.textContent.trim()")?,
        "addedtail"
    );
    Ok(())
}

#[test]
fn inert_parse_and_nested_writes_share_the_arena_without_crossing_style_or_script_scopes()
-> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(
        "<!doctype html><body><style>body{color:red}</style><iframe></iframe>",
        true,
    )?;
    let vm = f.page.vm()?;
    vm.execute(r#"
        const inert=new DOMParser().parseFromString('<!doctype html><p>first\rnext\nlast<script>globalThis.leak=true</script>','text/html')
        const child=frames[0].document
        child.open()
        child.write('<style>body {color:rgb(1, 2, 3)}</style><body><div id=t>')
        const t=child.getElementById('t')
        const obs=new MutationObserver(()=>{})
        obs.observe(t,{subtree:true,childList:true,characterData:true,characterDataOldValue:true})
        child.write('a&amp;b</ignored>c')
        child.write('d</div><script>document.write("<i>child</i>")</script>')
        child.close()
        const changes=obs.takeRecords().map(r=>[r.type,r.oldValue])
    "#)?;
    assert!(vm.eval::<bool>(r#"!globalThis.leak && inert.doctype.name==='html' &&
        inert.querySelector('p').firstChild.data==='first\nnext\nlast' &&
        child.querySelector('i').textContent==='child' && child.querySelector('i').ownerDocument===child &&
        !document.querySelector('i') && t.textContent==='a&bcd'"#)?);
    assert_eq!(
        vm.eval::<String>("JSON.stringify(changes)")?,
        r#"[["childList",null],["characterData","a&b"],["characterData","a&bc"]]"#
    );
    assert!(vm.eval::<bool>(
        r#"child.querySelector('style').sheet.cssRules.length===1 &&
        child.defaultView.getComputedStyle(child.body).color==='rgb(1, 2, 3)' &&
        getComputedStyle(document.body).color!=='rgb(1, 2, 3)'"#
    )?);
    Ok(())
}

#[test]
fn same_origin_streaming_frame_observers_see_prefix_and_stop_preserves_it() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/parent"))?;
    f.feed(
        r#"<!doctype html><body><script>
       globalThis.logs=[]
       globalThis.watchChild=d=>{
         globalThis.seen=d
         const observer=new MutationObserver(records=>{
           const el=d.getElementById('child')
           if(el) logs.push(el.textContent)
         })
         observer.observe(d,{childList:true,characterData:true,subtree:true})
       }
       </script><iframe id=embedded src="/stream"></iframe>"#,
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/stream"))
    })?;
    server.open_html(
        "/stream",
        br#"<!doctype html><script>parent.watchChild(document)</script><div id=child>prefix"#,
    );
    let vm = f.page.vm()?;
    server.until(|_| {
        f.drain()?;
        vm.eval::<bool>("logs.includes('prefix')")
    })?;
    assert!(!f.page.complete());
    assert!(vm.eval::<bool>(
        "seen===frames[0].document && seen===document.querySelector('iframe').contentDocument"
    )?);
    vm.execute("frames[0].stop()")?;
    f.drain()?;
    assert!(vm.eval::<bool>("seen.getElementById('child').textContent==='prefix'")?);
    vm.execute("document.querySelector('iframe').src='data:text/html,<p>opaque</p>'")?;
    f.drain()?;
    assert!(vm.eval::<bool>("document.querySelector('iframe').contentDocument===null && (()=>{try{seen.getElementById('child');return false}catch(e){return e.name==='SecurityError'}})()")?);
    Ok(())
}

#[test]
fn static_import_consumes_modulepreload_before_or_after_its_completion() -> PortResult<()> {
    use crate::resources::Phase;
    for preloaded in [true, false] {
        let mut server = Server::new();
        let mut f = Fixture::new(&server.url("/index.html"))?;
        f.feed(
            r#"<!doctype html><script type="importmap">{"imports":{"leaf":"./leaf.js"}}</script>
            <link rel="modulepreload" href="/leaf.js">
            <script type="module" src="/entry.js"></script>"#,
            true,
        )?;
        server.until(|server| {
            f.drain()?;
            Ok::<_, PortError>(server.requested("/leaf.js") && server.requested("/entry.js"))
        })?;
        let leaf = |server: &mut Server| {
            server.send(
                "/leaf.js",
                200,
                "Content-Type: text/javascript\r\nCache-Control: no-cache\r\nETag: \"version\"\r\n",
                b"export const number=42",
            );
        };
        if preloaded {
            leaf(&mut server);
            server.until(|_| {
                f.drain()?;
                Ok::<_, PortError>(f.page.realm.client.pending() == 1)
            })?;
        }
        server.send(
            "/entry.js",
            200,
            "Content-Type: text/javascript\r\n",
            b"import {number} from 'leaf';globalThis.answer=number",
        );
        server.until(|_| {
            f.drain()?;
            let graph = f.page.graph.borrow();
            let found = graph
                .trace()
                .filter(|t| t.url.ends_with("/leaf.js"))
                .collect::<Vec<_>>();
            assert_eq!(
                found
                    .iter()
                    .filter(|t| matches!(t.phase, Phase::Requested(_)))
                    .count(),
                1,
                "modulepreload duplicated its request: {found:?}"
            );
            Ok::<_, PortError>(
                found
                    .iter()
                    .any(|t| matches!(t.phase, Phase::Reused { preload: true, .. })),
            )
        })?;
        if !preloaded {
            leaf(&mut server);
        }
        server.until(|_| {
            f.drain()?;
            Ok::<_, PortError>(f.page.complete())
        })?;
        assert_eq!(server.requests.len(), 2);
        assert_eq!(f.page.vm()?.eval::<u32>("answer")?, 42);
        assert_eq!(f.page.realm.client.pending(), 0);
    }
    Ok(())
}

#[test]
fn first_render_uses_the_live_tree_after_parser_and_animation_callbacks() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(
        r#"<!doctype html><body><section id=hidden><button>hidden</button></section>
        <button id=button>removed</button>
        <script>
          document.getElementById('hidden').style.display='none'
          const action=document.getElementById('button')
          action.textContent='intermediate'
          requestAnimationFrame(()=>action.textContent='ready')
        </script>"#,
        false,
    )?;
    let first = f.commit()?;
    assert!(first.ops.iter().any(|op| matches!(op, MountOp::Create { initial, .. } if initial.text.as_deref() == Some("ready"))));
    let id = view(&first, "ready");
    assert!(!f.page.stream.stats().source_ended);
    for op in &first.ops {
        if let MountOp::Create { initial, .. } = op {
            assert!(!matches!(
                initial.text.as_deref(),
                Some("removed" | "intermediate" | "hidden")
            ));
        }
    }
    assert!(f.render()?.is_none());
    f.feed("<script>action.textContent='later'</script>", true)?;
    let next = f.commit()?;
    assert!(
        next.ops
            .iter()
            .any(|op| matches!(op, MountOp::Update { id: current, .. } if *current == id))
    );
    assert!(
        next.ops
            .iter()
            .all(|op| !matches!(op, MountOp::Create { .. }))
    );
    Ok(())
}

#[test]
fn deferred_script_waits_for_a_later_stylesheet_and_dcl_can_add_a_load_blocker() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(
        &format!(
            r#"{OBSERVE}<script>
          document.addEventListener('DOMContentLoaded',()=>Promise.resolve().then(()=>{{
            const image=document.createElement('img')
            image.onload=()=>mark('image')
            image.src='dcl.png'
            document.body.appendChild(image)
            mark('checkpoint')
          }}))
        </script><script defer src="deferred.js"></script>
        <link rel=stylesheet href=style.css><body><button>ready</button>"#
        ),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/style.css") && s.requested("/deferred.js"))
    })?;
    server.send(
        "/deferred.js",
        200,
        "Content-Type: text/javascript\r\n",
        b"mark('defer:'+document.readyState)",
    );
    server.until(|_| {
        f.drain()?;
        // Count the response itself. An early script may have started another
        // request in the same pump, leaving the outstanding count unchanged.
        f.page.vm()?.eval::<bool>(
            "performance.getEntriesByType('resource').some(e=>e.name.endsWith('/deferred.js'))",
        )
    })?;
    assert_eq!(f.log()?, ["loading", "interactive"]);
    assert!(f.render()?.is_none());
    server.send(
        "/style.css",
        200,
        "Content-Type: text/css\r\n",
        b"button{width:123px}",
    );
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/dcl.png"))
    })?;
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "defer:interactive",
            "DCL",
            "checkpoint"
        ]
    );
    assert!(!f.page.complete());
    let first = f.commit()?;
    view(&first, "ready");
    server.send("/dcl.png", 200, "Content-Type: image/png\r\n", PIXEL);
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "defer:interactive",
            "DCL",
            "checkpoint",
            "image",
            "complete",
            "load",
            "show:false"
        ]
    );
    Ok(())
}

#[test]
fn child_navigation_replaces_only_its_realm_and_preserves_the_iframe_source() -> PortResult<()> {
    let mut server = Server::new();
    let owner = server.url("/index.html");
    let mut f = Fixture::new(&owner)?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><button>keep</button><iframe id=f src="/a"></iframe>
        <script>const frame=document.getElementById('f');frame.onload=()=>mark('frame')</script>"#
        ),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/a"))
    })?;
    server.send(
        "/a",
        200,
        "Content-Type: text/html\r\n",
        b"<!doctype html><button>A</button>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let first = f.commit()?;
    let top = f.page.vm()?;
    let old = f.page.children.values().next().unwrap().page.vm()?;
    let old_id = old.identity();
    old.execute("location.href='/wrong';location.href='/b'")?;
    f.drain()?;
    assert!(f.page.take_navigation()?.is_none());
    assert!(
        f.page
            .children
            .values()
            .next()
            .unwrap()
            .page
            .take_navigation()?
            .is_none(),
        "a navigation issued by the child must not remain queued"
    );
    assert_eq!(f.page.graph.borrow().pending().load, 1);
    assert!(!f.page.children.values().next().unwrap().cacheable());
    assert!(!f.page.cacheable());
    server.until(|s| {
        f.drain()?;
        assert!(!s.requested("/wrong"));
        Ok::<_, PortError>(s.requested("/b"))
    })?;
    assert_eq!(
        old.eval::<String>("document.querySelector('button').textContent")?,
        "A"
    );
    assert!(f.render()?.is_none());
    server.send(
        "/b",
        200,
        "Content-Type: text/html\r\n",
        b"<!doctype html><button>B</button>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.log()?.iter().filter(|s| *s == "frame").count() == 2)
    })?;
    let child = f.page.children.values().next().unwrap().page.vm()?;
    assert_ne!(old_id, child.identity());
    assert_eq!(old.execute("1"), Err(PortError::Closed));
    assert_eq!(child.eval::<String>("location.href")?, server.url("/b"));
    assert_eq!(child.eval::<i32>("history.length")?, 2);
    assert_eq!(top.eval::<String>("location.href")?, owner);
    assert_eq!(top.eval::<String>("frame.getAttribute('src')")?, "/a");
    assert!(Rc::ptr_eq(&top, &f.page.vm()?));
    assert!(f.page.take_navigation()?.is_none());
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "DCL",
            "frame",
            "complete",
            "load",
            "show:false",
            "frame"
        ]
    );
    assert_eq!(
        f.page.click(click(&first, view(&first, "A"))),
        Err(PortError::Stale)
    );
    let changed = f.commit()?;
    view(&changed, "B");
    assert!(
        !changed
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Destroy{id} if *id==view(&first,"keep")))
    );
    f.drain()?;
    assert!(f.render()?.is_none());
    assert_eq!(server.requests.len(), 2);
    Ok(())
}

#[test]
fn child_navigation_during_parsing_keeps_the_parent_load_blocker() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index"))?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><iframe id=f src="a"></iframe>
        <script>document.getElementById('f').onload=()=>mark('frame')</script>"#
        ),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/a"))
    })?;
    server.send(
        "/a",
        200,
        "Content-Type: text/html\r\n",
        b"<!doctype html><script>location.replace('/b')</script>",
    );
    server.until(|s| {
        f.drain()?;
        assert!(!f.page.complete());
        Ok::<_, PortError>(s.requested("/b"))
    })?;
    assert_eq!(f.log()?, ["loading", "interactive", "DCL"]);
    server.send(
        "/b",
        200,
        "Content-Type: text/html\r\n",
        b"<!doctype html><button>final</button>",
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
            "frame",
            "complete",
            "load",
            "show:false"
        ]
    );
    view(&f.commit()?, "final");
    Ok(())
}

#[test]
fn child_navigation_noncommits_leave_the_old_page_and_http_errors_can_render() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index"))?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><iframe id=f srcdoc="&lt;button&gt;original&lt;/button&gt;"></iframe>
        <script>const frame=document.getElementById('f');frame.onload=()=>mark('frame')</script>"#
        ),
        true,
    )?;
    let original = f.page.children.values().next().unwrap().page.vm()?;
    let first = f.commit()?;
    view(&first, "original");
    let log = f.log()?;
    for (path, status, headers, body) in [
        ("/empty", 204, "", b"".as_slice()),
        ("/reset", 205, "", b"".as_slice()),
        (
            "/save",
            200,
            "Content-Type: text/html\r\nContent-Disposition: attachment; filename=note.html\r\n",
            b"<button>download</button>".as_slice(),
        ),
    ] {
        original.execute(&format!("location.href='{path}'"))?;
        server.until(|s| {
            f.drain()?;
            Ok::<_, PortError>(s.requested(path))
        })?;
        server.send(path, status, headers, body);
        server.until(|_| {
            f.drain()?;
            Ok::<_, PortError>(f.page.graph.borrow().pending().load == 0)
        })?;
        assert_eq!(f.log()?, log, "must not commit {status} {path}");
        assert_eq!(
            original.eval::<String>("document.querySelector('button').textContent")?,
            "original"
        );
        assert!(f.render()?.is_none());
    }
    original.execute("location.assign('/missing')")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/missing"))
    })?;
    server.send(
        "/missing",
        404,
        "Content-Type: text/html\r\n",
        b"<!doctype html><button>not found</button>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.graph.borrow().pending().load == 0)
    })?;
    let current = f.page.children.values().next().unwrap().page.vm()?;
    assert_eq!(current.eval::<String>("location.pathname")?, "/missing");
    assert_eq!(
        current.eval::<String>("document.body.textContent")?,
        "not found"
    );
    assert_eq!(f.log()?.len(), log.len() + 1);
    assert_eq!(original.execute("1"), Err(PortError::Closed));
    view(&f.commit()?, "not found");
    Ok(())
}

#[test]
fn child_navigation_fragment_and_owner_replacement_cancel_provisional_loads() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index"))?;
    f.feed(
        &format!(
            r#"{OBSERVE}<body><iframe id=f srcdoc="&lt;button&gt;original&lt;/button&gt;"></iframe>
        <script>const frame=document.getElementById('f');frame.onload=()=>mark('frame')</script>"#
        ),
        true,
    )?;
    let child = f.page.children.values().next().unwrap().page.vm()?;
    let first = f.commit()?;
    view(&first, "original");
    let baseline = f.log()?;
    child.execute("location.href='/first'")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/first"))
    })?;
    child.execute("location.hash='local'")?;
    f.drain()?;
    assert_eq!(child.eval::<String>("location.hash")?, "#local");
    assert_eq!(f.page.graph.borrow().pending().load, 0);
    assert_eq!(f.log()?, baseline);
    child.execute("location.href='/second'")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/second"))
    })?;
    f.page
        .vm()?
        .execute("frame.srcdoc='<button>owner</button>'")?;
    f.drain()?;
    assert_eq!(child.execute("1"), Err(PortError::Closed));
    assert_eq!(f.page.graph.borrow().pending().load, 0);
    assert_eq!(f.log()?.len(), baseline.len() + 1);
    view(&f.commit()?, "owner");
    Ok(())
}

// Two host names for the same loopback fixture give distinct schemeful
// sites without an external server. Inspect only these synthetic requests.
fn submit_child_form(
    cross_site: bool,
    sandbox: &str,
    child_headers: &str,
) -> PortResult<(Fixture, Server, String)> {
    let mut server = Server::new();
    let child = if cross_site {
        server.origin.replace("127.0.0.1", "localhost")
    } else {
        server.origin.clone()
    };
    let mut f = Fixture::with_headers(
        &server.url("/parent"),
        vec![(
            "Content-Security-Policy".into(),
            format!("frame-src 'self' {child}; form-action 'none'"),
        )],
    )?;
    f.page
        .realm
        .client
        .set_cookie("test=parent; Path=/; SameSite=Strict")?;
    assert_eq!(f.page.realm.client.cookie()?, "test=parent");
    f.feed(&format!(r#"{OBSERVE}<body><iframe {sandbox} referrerpolicy="no-referrer" src="{child}/child"></iframe>"#), true)?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/child"))
    })?;
    server.send(
        "/child",
        200,
        &format!("Content-Type: text/html\r\n{child_headers}"),
        format!(
            "<form method=post action={}><input name=q value=one></form>",
            server.url("/save")
        )
        .as_bytes(),
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let vm = f.page.children.values().next().unwrap().page.vm()?;
    server
        .expected_posts
        .insert("/save".into(), b"q=one".to_vec());
    vm.execute("document.querySelector('form').submit()")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/save"))
    })?;
    Ok((f, server, child))
}

fn frame_header<'a>(s: &'a Server, path: &str, name: &str) -> Option<&'a str> {
    let (_, fields) = s.requests.iter().find(|(p, _)| p == path).unwrap();
    let mut values = fields.lines().filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then_some(value.trim())
    });
    let value = values.next();
    assert!(values.next().is_none(), "duplicate {name}");
    value
}

#[test]
fn srcdoc_nested_frames_snapshot_their_containers_base_and_origin() -> PortResult<()> {
    let mut f = Fixture::new("https://frame.test/path/owner#outer")?;
    f.feed(r#"<!doctype html><base href="https://assets.test/a/"><body>
      <iframe srcdoc="&lt;base href='b/'&gt;&lt;body&gt;&lt;iframe srcdoc='nested'&gt;&lt;/iframe&gt;"></iframe>"#, true)?;
    f.drain()?;
    let owner = f.page.vm()?;
    assert_eq!(f.page.children.len(), 1);
    let child = &f.page.children.values().next().unwrap().page;
    let middle = child.vm()?;
    assert_eq!(child.children.len(), 1);
    let inner = child.children.values().next().unwrap().page.vm()?;
    for vm in [&middle, &inner] {
        assert_eq!(vm.eval::<String>("origin")?, "https://frame.test");
        assert_eq!(vm.eval::<String>("location.href")?, "about:srcdoc");
        assert_eq!(vm.eval::<String>("location.origin")?, "null");
        assert_eq!(
            vm.eval::<String>("document.baseURI")?,
            "https://assets.test/a/b/"
        );
    }
    owner.execute("document.querySelector('base').setAttribute('href','https://other.test/c/')")?;
    f.drain()?;
    assert_eq!(
        owner.eval::<String>("document.baseURI")?,
        "https://other.test/c/"
    );
    assert_eq!(
        middle.eval::<String>("document.baseURI")?,
        "https://assets.test/a/b/"
    );
    middle.execute("document.querySelector('base').remove()")?;
    f.drain()?;
    assert_eq!(
        middle.eval::<String>("document.baseURI")?,
        "https://assets.test/a/"
    );
    assert_eq!(
        inner.eval::<String>("new Request('asset').url")?,
        "https://assets.test/a/b/asset"
    );
    inner.execute("globalThis.hashes=[];addEventListener('hashchange', e=>hashes.push(e.oldURL,e.newURL));location.hash='one'")?;
    f.drain()?;
    assert_eq!(
        inner.eval::<Vec<String>>("hashes")?,
        ["about:srcdoc", "about:srcdoc#one"]
    );
    assert_eq!(
        inner.eval::<String>("document.baseURI")?,
        "https://assets.test/a/b/"
    );
    assert_eq!(f.page.graph.borrow().pending().load, 0);
    Ok(())
}

#[test]
fn srcdoc_inherits_resolution_without_changing_its_clients_origin() -> PortResult<()> {
    let mut server = Server::new();
    let base = server.url("/assets/").replace("127.0.0.1", "localhost");
    let mut f = Fixture::new(&server.url("/index"))?;
    f.page.realm.client.set_cookie("owner=yes; Path=/")?;
    f.feed(&format!(r#"<!doctype html><base href="{base}"><body>
        <iframe srcdoc="&lt;button&gt;inline&lt;/button&gt;&lt;img src='picture.png'&gt;"></iframe>"#),true)?;
    f.drain()?;
    assert_eq!(
        f.page.children.len(),
        1,
        "a cross-origin base must not discard srcdoc"
    );
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(!s.requests.is_empty())
    })?;
    assert_eq!(server.requests[0].0, "/assets/picture.png");
    assert_eq!(frame_header(&server, "/assets/picture.png", "cookie"), None);
    assert_eq!(
        frame_header(&server, "/assets/picture.png", "referer"),
        Some(server.url("/").as_str())
    );
    server.send(
        "/assets/picture.png",
        200,
        "Content-Type: image/png\r\n",
        PIXEL,
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let child = &f.page.children.values().next().unwrap().page;
    let vm = child.vm()?;
    assert_eq!(child.policy().principal().origin, server.origin);
    assert_eq!(vm.eval::<String>("origin")?, server.origin);
    assert_eq!(vm.eval::<String>("document.cookie")?, "owner=yes");
    assert_eq!(vm.eval::<String>("document.URL")?, "about:srcdoc");
    assert_eq!(vm.eval::<String>("document.baseURI")?, base);
    assert_eq!(
        vm.eval::<String>("new Request('resource').url")?,
        format!("{base}resource")
    );
    assert_eq!(child.graph.borrow().base().as_str(), base);
    vm.execute("location.hash='inline'")?;
    assert_eq!(vm.eval::<String>("document.URL")?, "about:srcdoc#inline");
    assert_eq!(vm.eval::<String>("location.href")?, "about:srcdoc#inline");
    assert_eq!(vm.eval::<String>("document.baseURI")?, base);
    vm.execute("history.replaceState({n:7},'');location.hash='';history.back()")?;
    assert_eq!(
        vm.eval::<String>("document.documentURI")?,
        "about:srcdoc#inline"
    );
    assert_eq!(vm.eval::<i32>("history.state.n")?, 7);
    assert!(child.realm.client.take_navigation()?.is_none());
    view(&f.commit()?, "inline");
    Ok(())
}

#[test]
fn srcdoc_uses_its_inherited_base_after_a_local_base_is_removed() -> PortResult<()> {
    let mut server = Server::new();
    let base = server.url("/directory/").replace("127.0.0.1", "localhost");
    let mut f = Fixture::new(&server.url("/owner"))?;
    f.feed(&format!(r#"<!doctype html><base href="{base}"><body>
        <iframe sandbox="allow-scripts" srcdoc="&lt;base href='sub/'&gt;&lt;body&gt;hello"></iframe>"#), true)?;
    f.drain()?;
    let child = &f.page.children.values().next().unwrap().page;
    let vm = child.vm()?;
    assert_eq!(vm.eval::<String>("origin")?, "null");
    assert_eq!(
        vm.eval::<String>("document.baseURI")?,
        format!("{base}sub/")
    );
    assert_eq!(child.graph.borrow().base().as_str(), format!("{base}sub/"));
    vm.execute("document.querySelector('base').remove();const im=document.createElement('img');im.src='after.png';document.body.appendChild(im)")?;
    assert_eq!(vm.eval::<String>("document.baseURI")?, base);
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(!s.requests.is_empty())
    })?;
    assert_eq!(server.requests[0].0, "/directory/after.png");
    assert_eq!(
        frame_header(&server, "/directory/after.png", "referer"),
        None
    );
    assert_eq!(
        frame_header(&server, "/directory/after.png", "cookie"),
        None
    );
    server.send(
        "/directory/after.png",
        200,
        "Content-Type: image/png\r\n",
        PIXEL,
    );
    Ok(())
}

#[test]
fn child_initiated_form_uses_child_site_but_parent_frame_policy() -> PortResult<()> {
    let (mut f, mut server, child) = submit_child_form(true, "", "")?;
    assert_eq!(
        frame_header(&server, "/save", "origin"),
        Some(child.as_str())
    );
    assert_eq!(frame_header(&server, "/save", "cookie"), None);
    assert_eq!(
        frame_header(&server, "/save", "referer"),
        Some(format!("{child}/").as_str())
    );
    server
        .expected_posts
        .insert("/finish".into(), b"q=one".to_vec());
    server.send(
        "/save",
        307,
        "Location: /finish\r\nSet-Cookie: changed=1; Path=/; SameSite=Strict\r\n",
        &[],
    );
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/finish"))
    })?;
    assert_eq!(
        frame_header(&server, "/finish", "origin"),
        Some(child.as_str())
    );
    assert_eq!(frame_header(&server, "/finish", "cookie"), None);
    assert_eq!(f.page.realm.client.cookie()?, "test=parent");
    server.send(
        "/finish",
        200,
        "Content-Type: text/html\r\nContent-Security-Policy: frame-ancestors 'self'\r\n",
        b"<button>posted</button>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.graph.borrow().pending().load == 0)
    })?;
    let current = f.page.children.values().next().unwrap().page.vm()?;
    assert_eq!(
        current.eval::<String>("document.body.textContent.trim()")?,
        "posted"
    );
    view(&f.commit()?, "posted");
    assert!(f.page.take_navigation()?.is_none());
    Ok(())
}

#[test]
fn child_initiated_link_does_not_inherit_top_level_cookie_eligibility() -> PortResult<()> {
    let (mut f, mut server, child) = submit_child_form(true, "", "")?;
    server.send("/save", 204, "", &[]);
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.graph.borrow().pending().load == 0)
    })?;
    let vm = f.page.children.values().next().unwrap().page.vm()?;
    vm.execute(&format!("location.href='{}'", server.url("/next")))?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/next"))
    })?;
    assert_eq!(frame_header(&server, "/next", "origin"), None);
    assert_eq!(
        frame_header(&server, "/next", "referer"),
        Some(format!("{child}/").as_str())
    );
    assert_eq!(frame_header(&server, "/next", "cookie"), None);
    Ok(())
}

#[test]
fn child_initiated_form_preserves_same_site_navigation() -> PortResult<()> {
    let (_f, server, child) = submit_child_form(false, "", "")?;
    assert_eq!(
        frame_header(&server, "/save", "origin"),
        Some(child.as_str())
    );
    assert_eq!(
        frame_header(&server, "/save", "cookie"),
        Some("test=parent")
    );
    assert_eq!(
        frame_header(&server, "/save", "referer"),
        Some(server.url("/child").as_str())
    );
    Ok(())
}

#[test]
fn child_initiated_form_redacts_opaque_and_private_sources() -> PortResult<()> {
    for (cross_site, sandbox, headers) in [
        (false, "sandbox='allow-scripts allow-forms'", ""),
        (true, "sandbox='allow-scripts allow-forms'", ""),
        (true, "", "Referrer-Policy: no-referrer\r\n"),
        (true, "", "Referrer-Policy: same-origin\r\n"),
    ] {
        let (_f, server, _) = submit_child_form(cross_site, sandbox, headers)?;
        assert_eq!(frame_header(&server, "/save", "origin"), Some("null"));
        assert_eq!(frame_header(&server, "/save", "referer"), None);
        assert_eq!(frame_header(&server, "/save", "cookie"), None);
    }
    Ok(())
}

#[test]
fn child_initiated_redirect_checks_both_owners_and_keeps_the_current_page() -> PortResult<()> {
    // First the child permits both sites but the embedder restricts frames.
    // Then the embedder permits both and the child restricts form targets.
    for (cross_site, headers) in [
        (false, ""),
        (
            true,
            "Content-Security-Policy: form-action http://127.0.0.1:*\r\n",
        ),
    ] {
        let (mut f, mut server, _) = submit_child_form(cross_site, "", headers)?;
        let original = f.page.children.values().next().unwrap().page.vm()?;
        let target = server.url("/other").replace("127.0.0.1", "localhost");
        server.send("/save", 303, &format!("Location: {target}\r\n"), &[]);
        server.until(|s| {
            f.drain()?;
            Ok::<_, PortError>(s.requested("/other") || f.page.graph.borrow().pending().load == 0)
        })?;
        assert_eq!(server.requests.len(), 2);
        assert_eq!(
            original.eval::<String>("document.querySelector('input').value")?,
            "one"
        );
        assert_eq!(f.page.graph.borrow().pending().load, 0);
    }
    Ok(())
}

#[test]
fn child_initiated_redirect_keeps_the_initiator_across_a_site_change() -> PortResult<()> {
    let (mut f, mut server, child) = submit_child_form(true, "", "")?;
    server
        .expected_posts
        .insert("/back".into(), b"q=one".to_vec());
    server.send("/save", 307, &format!("Location: {child}/back\r\n"), &[]);
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/back"))
    })?;
    assert_eq!(frame_header(&server, "/back", "origin"), Some("null"));
    assert_eq!(frame_header(&server, "/back", "cookie"), None);
    Ok(())
}

#[test]
fn child_navigation_form_preserves_post_and_honors_sandbox_and_form_action() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index"))?;
    let form = "<form method=post action=/save><input name=q value='a b'></form>";
    f.feed(
        &format!(
            r#"{OBSERVE}<body>
        <iframe sandbox="allow-scripts" srcdoc="{form}"></iframe>
        <iframe src="/restricted"></iframe>
        <iframe srcdoc="{form}"></iframe>"#
        ),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/restricted"))
    })?;
    server.send(
        "/restricted",
        200,
        "Content-Type: text/html\r\nContent-Security-Policy: form-action 'none'\r\n",
        form.as_bytes(),
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    let children = f
        .page
        .children
        .values()
        .map(|c| c.page.vm())
        .collect::<PortResult<Vec<_>>>()?;
    assert_eq!(children.len(), 3);
    for child in &children[..2] {
        child.execute("document.querySelector('form').submit()")?;
        f.drain()?;
        assert_eq!(f.page.graph.borrow().pending().load, 0);
        // The network client also enforces form-action. It can reject a
        // wrongly queued request before this pump returns, hiding a transient
        // load blocker. A rejected submit must never allocate a parent job.
        assert_eq!(
            f.page
                .graph
                .borrow()
                .trace()
                .filter(|row| row.url.ends_with("/save"))
                .count(),
            0,
            "blocked form entered the parent frame resource graph"
        );
        assert!(f.page.take_navigation()?.is_none());
        assert_eq!(
            child.eval::<String>("document.querySelector('input').value")?,
            "a b"
        );
    }
    server
        .expected_posts
        .insert("/save".into(), b"q=a+b".to_vec());
    children[2].execute("document.querySelector('form').submit()")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/save"))
    })?;
    assert!(server.expected_posts.is_empty());
    assert_eq!(server.requests.len(), 2);
    assert_eq!(
        f.page
            .graph
            .borrow()
            .trace()
            .filter(|row| {
                row.url.ends_with("/save")
                    && matches!(row.phase, crate::resources::Phase::Requested(_))
            })
            .count(),
        1
    );
    server.send(
        "/save",
        200,
        "Content-Type: text/html\r\n",
        b"<!doctype html><button>posted</button>",
    );
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.graph.borrow().pending().load == 0)
    })?;
    assert_eq!(children[2].execute("1"), Err(PortError::Closed));
    assert!(f.page.take_navigation()?.is_none());
    view(&f.commit()?, "posted");
    Ok(())
}

#[test]
fn replacing_a_pending_iframe_releases_only_the_retired_document() -> PortResult<()> {
    let mut server = Server::new();
    let mut f = Fixture::new(&server.url("/index.html"))?;
    f.feed(
        &format!(r#"{OBSERVE}<body><iframe id=child src="old.html"></iframe>
        <script>const frame=document.getElementById('child');frame.onload=()=>mark('frame')</script>"#),
        true,
    )?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/old.html"))
    })?;
    assert_eq!(f.log()?, ["loading", "interactive", "DCL"]);
    f.page
        .vm()?
        .execute("frame.srcdoc='<button>new child</button><img src=new.png>'")?;
    server.until(|s| {
        f.drain()?;
        Ok::<_, PortError>(s.requested("/new.png"))
    })?;
    assert_eq!(f.log()?, ["loading", "interactive", "DCL"]);
    assert!(!f.page.complete());
    server.send("/new.png", 200, "Content-Type: image/png\r\n", PIXEL);
    server.until(|_| {
        f.drain()?;
        Ok::<_, PortError>(f.page.complete())
    })?;
    assert!(server.requested("/old.html"));
    assert_eq!(
        f.log()?,
        [
            "loading",
            "interactive",
            "DCL",
            "frame",
            "complete",
            "load",
            "show:false"
        ]
    );
    assert_eq!(f.page.children.len(), 1);
    view(&f.commit()?, "new child");
    Ok(())
}

#[test]
fn an_inflight_presentation_allows_js_but_only_its_own_ack_unblocks_caching() -> PortResult<()> {
    let mut f = Fixture::new(URL)?;
    f.feed(&format!(r#"{OBSERVE}<body><button>one</button>"#), true)?;
    f.page.take_trace();
    let first = f.render()?.unwrap();
    let id = view(&first, "one");
    assert_eq!(
        f.page
            .take_trace()
            .into_iter()
            .map(|t| t.event)
            .collect::<Vec<_>>(),
        [Event::Submitted(first.revision)]
    );
    f.page.vm()?.execute(
        "setTimeout(()=>{document.querySelector('button').textContent='two';mark('pong')},1)",
    )?;
    f.time += 5_000_000;
    f.drain()?;
    assert_eq!(f.log()?.last().unwrap(), "pong");
    for (generation, revision) in [
        (DOC.generation - 1, first.revision),
        (DOC.generation, first.revision + 1),
    ] {
        assert_eq!(
            f.page.ack(generation, revision, true),
            Err(PortError::Stale)
        );
        assert_eq!(f.page.hide(true, f.time), Err(PortError::Busy));
        assert!(!f.page.cacheable());
        assert!(f.page.take_trace().is_empty());
    }
    f.page.ack(DOC.generation, first.revision, true)?;
    assert!(f.page.cacheable());
    assert_eq!(
        f.page.ack(DOC.generation, first.revision, true),
        Err(PortError::Stale)
    );
    let later = f.render()?.unwrap();
    assert!(later.revision > first.revision);
    assert!(
        later
            .ops
            .iter()
            .any(|op| matches!(op, MountOp::Update { id: current, .. } if *current == id))
    );
    assert_eq!(
        f.page.ack(DOC.generation, first.revision, true),
        Err(PortError::Stale)
    );
    assert!(!f.page.cacheable());
    f.page.ack(DOC.generation, later.revision, true)?;
    let trace = f.page.take_trace();
    assert!(
        trace
            .iter()
            .all(|t| t.document == DOC && t.request == REQUEST)
    );
    assert_eq!(
        trace.into_iter().map(|t| t.event).collect::<Vec<_>>(),
        [
            Event::Acknowledged(first.revision),
            Event::Submitted(later.revision),
            Event::Acknowledged(later.revision)
        ]
    );
    assert!(f.page.cacheable());
    Ok(())
}
