use super::*;

const ID: DocumentId = DocumentId {
    surface: 31,
    generation: 7,
};
const VP: Viewport = Viewport {
    width: 360.,
    height: 640.,
    scale: 2.,
};
const BASE: &str = "https://example.test/blog/post/";

fn realm(id: DocumentId) -> Rc<Vm<Document>> {
    Rc::new(Vm::new(Document::empty(id, VP).unwrap()).unwrap())
}

#[test]
fn parser_inserts_and_executes_against_the_same_reentrant_realm() -> PortResult<()> {
    let vm = realm(ID);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
    let html = r#"<!doctype html><html><head><script>
        let order = [];
        if(document.body!==null || document.head.parentNode!==document.documentElement) throw Error('synthetic body');
        order.push('head')
        </script></head><body><div id="box" style="width: 123px">한글</div><script>
        const box = document.getElementById('box')
        if(box.offsetWidth!==123 || document.getElementById('later')) throw Error('premature tail')
        order.push('first')
        document.write('<em id="inserted">Hello', '!</em><script>order.push("nested")<\/script>')
        if(document.getElementById('inserted').textContent!=='Hello!' || order.at(-1)!=='nested') throw Error('write')
        order.push('returned')
        box.style.width='220px'
        Promise.resolve().then(()=>order.push('microtask'))
        </script><p id="later">end</p><script>
        if(!document.getElementById('later') || document.getElementById('box')!==box) throw Error('identity')
        order.push('last')
        </script></body></html>"#;
    loader.load_local(html.as_bytes())?;
    assert_eq!(
        vm.eval::<String>("order.join(',')")?,
        "head,first,nested,returned,microtask,last"
    );
    assert_eq!(vm.eval::<String>("document.characterSet")?, "UTF-8");
    assert_eq!(vm.eval::<String>("document.URL")?, BASE);
    assert_eq!(vm.eval::<i32>("box.offsetWidth")?, 220);
    let batch = vm.with_document(|d| d.flush())?.unwrap();
    assert!(batch.ops.iter().any(
        |op| matches!(op,MountOp::Create{initial,..} if initial.frame.is_some_and(|f|f.width==220.))
    ));
    Ok(())
}

#[test]
fn split_responses_observe_the_same_live_dom_in_quickjs_at_every_boundary() -> PortResult<()> {
    let html = "<p id=a>한글&amp;A</p><script>let t=document.getElementById('a').textContent; if(document.getElementById('b')) throw Error('tail')</script><b id=b>B</b><script>t+=document.getElementById('b').textContent</script>";
    let bytes = html.as_bytes();
    for i in 0..=bytes.len() {
        let vm = realm(ID);
        let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
        for (part, end) in [(&bytes[..i], false), (&bytes[i..], true)] {
            let mut state = loader.feed(ID, part, end)?;
            while let ParserState::Suspended(point) = state {
                let script = loader.script(point)?;
                loader.evaluate_classic(point, &script.source, BASE)?;
                assert_eq!(
                    loader.evaluate_classic(point, "throw 0", BASE),
                    Err(PortError::Stale)
                );
                state = loader.resume(point)?;
            }
        }
        assert_eq!(vm.eval::<String>("t")?, "한글&AB", "split at byte {i}");
        assert_eq!(loader.state()?, ParserState::Complete);
    }
    Ok(())
}

#[test]
fn old_callbacks_and_writes_are_revoked_only_when_replacement_commits() -> PortResult<()> {
    let vm = realm(ID);
    let next_id = DocumentId {
        generation: 8,
        ..ID
    };
    let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
    let ParserState::Suspended(old) =
        loader.feed(ID, b"<p id=a>old</p><script>bad()</script>later", false)?
    else {
        panic!()
    };
    assert_eq!(loader.replace(realm(ID), BASE, None), Err(PortError::Stale));
    assert_eq!(
        loader.replace(realm(next_id), "bogus", None),
        Err(PortError::Invalid)
    );
    assert_eq!(
        vm.eval::<String>("document.getElementById('a').textContent")?,
        "old"
    );
    assert_eq!(loader.state()?, ParserState::Suspended(old));
    let next = realm(next_id);
    loader.replace(next.clone(), BASE, None)?;
    assert_eq!(
        loader.evaluate_classic(old, "globalThis.wrong=true", BASE),
        Err(PortError::Stale)
    );
    assert_eq!(loader.write(old, "bad"), Err(PortError::Stale));
    assert_eq!(loader.resume(old), Err(PortError::Stale));
    assert_eq!(loader.feed(ID, b"late", true), Err(PortError::Stale));
    assert_eq!(vm.with_document(|doc| doc.body()), Err(PortError::Closed));
    assert!(vm.execute("document.body.textContent='bad'").is_err());
    loader.load_local(b"<p id=b>new</p>")?;
    assert!(next.eval::<bool>("document.body.textContent==='new' && typeof wrong==='undefined' && document.getElementById('a')===null")?);
    Ok(())
}

#[test]
fn response_bytes_never_execute_scripts_or_bypass_the_scheduler() -> PortResult<()> {
    let vm = realm(ID);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, Some("utf-8"))?;
    let html =
        b"<p id=first>early<script src='remote.js'>globalThis.bad=1</script><p id=late>later";
    let ParserState::Suspended(point) = loader.feed(ID, html, false)? else {
        panic!()
    };
    assert_eq!(loader.script(point)?.attributes["src"], "remote.js");
    assert!(vm.eval::<bool>("typeof bad==='undefined' && document.getElementById('late')===null")?);
    loader.evaluate_classic(
        point,
        "globalThis.ok = true;document.write('<b id=written>now</b>')",
        BASE,
    )?;
    assert!(vm.eval::<bool>(
        "ok && !!document.getElementById('written') && !document.getElementById('late')"
    )?);
    assert_eq!(loader.resume(point)?, ParserState::NeedBytes);
    assert!(vm.eval::<bool>("!!document.getElementById('late')")?);
    assert_eq!(loader.feed(ID, b"", true)?, ParserState::Complete);
    Ok(())
}

#[test]
fn inert_content_does_not_run_and_local_loading_reports_missing_schedulers() -> PortResult<()> {
    let vm = realm(ID);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
    loader.load_local(b"<script type=application/json>throw 0</script><template><script>throw 0</script></template><p>ok")?;
    assert_eq!(vm.eval::<String>("document.body.textContent")?, "ok");
    let mut no_scripts = HtmlLoader::with_scripting(realm(ID), BASE, None, false)?;
    no_scripts.load_local(b"<body><script>throw 1</script><noscript><p>fallback</p></noscript>")?;
    for html in [
        "<script type=module>throw 0</script>",
        "<script src=foo></script>",
    ] {
        let mut another = HtmlLoader::new(realm(ID), BASE, None)?;
        assert_eq!(
            another.load_local(html.as_bytes()),
            Err(PortError::Unsupported)
        );
    }
    Ok(())
}

#[test]
fn loader_drops_without_forming_a_vm_callback_cycle() -> PortResult<()> {
    let vm = realm(ID);
    let weak = Rc::downgrade(&vm);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
    loader.load_local(b"<p>hi<script>window.saved = document.write</script>")?;
    drop(loader);
    assert!(vm.execute("saved('late')").is_err());
    drop(vm);
    assert!(weak.upgrade().is_none());
    Ok(())
}

#[test]
fn nested_written_script_errors_leave_the_outer_insertion_point_live() -> PortResult<()> {
    let vm = realm(ID);
    let mut loader = HtmlLoader::new(vm.clone(), BASE, None)?;
    loader.load_local(br#"<body><script>
        globalThis.steps = []
        try {
          document.write('<script>steps.push("nested");throw new Error("written failure")<\/script><em id="one">A</em>')
        } catch (error) { steps.push('caught') }
        steps.push('outer')
        document.write('<script>steps.push("again")<\/script><b id="two">B</b>')
    </script><i id=tail>C</i><script>
        steps.push(['one','two','tail'].map(id=>document.getElementById(id).textContent).join(''))
    </script>"#)?;
    assert_eq!(loader.state()?, ParserState::Complete);
    assert_eq!(
        vm.eval::<String>("steps.join(',')")?,
        "nested,outer,again,ABC"
    );
    let errors = loader.take_written_errors();
    assert_eq!(errors.len(), 1);
    assert!(errors[0].1.contains("written failure"));
    Ok(())
}
