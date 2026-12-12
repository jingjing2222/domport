use super::*;
use crate::network::Client;
use server::Server;

struct Authorize(Rc<Client>);
impl ScriptPolicy for Authorize {
    fn check_inline(&self, script: InlineScript<'_>) -> PortResult<()> {
        self.0.check_inline(
            "script",
            script.nonce.unwrap_or_default(),
            script.source,
            script.duplicate_attributes,
            script.parser_inserted,
        )
    }
}

#[test]
fn live_http_order_and_csp_cover_nested_graph_credentials_and_real_integrity_checks()
-> PortResult<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use sha2::{Digest, Sha384};
    let mut server = Server::new();
    let url = server.url("/main.html");
    let policy = DocumentPolicy::web(DOC, &url, "test")?;
    let headers = vec![
        ("Content-Type".into(), "text/html; charset=UTF-8".into()),
        (
            "Content-Security-Policy".into(),
            "script-src 'nonce-valid' 'strict-dynamic'".into(),
        ),
    ];
    let client = Rc::new(Client::new(policy.clone(), &url, headers.clone())?);
    let vm = Rc::new(Vm::with_budget(
        Document::empty(DOC, VIEW)?,
        Default::default(),
        policy.budget().clone(),
    )?);
    let graph = Rc::new(RefCell::new(Resources::for_client(policy, &url, &client)?));
    let scheduler = Scripts::new(&vm, graph.clone(), Rc::new(Authorize(client.clone())))?;
    let mut stream = DocumentStream::with_scripts(
        vm.clone(),
        REQUEST,
        &url,
        &headers,
        Default::default(),
        scheduler.clone(),
    )?;
    let code = b"mark('B')";
    let integrity = STANDARD.encode(Sha384::digest(code));
    let source = format!(
        r#"<!DOCTYPE html>{START}<script nonce=valid>
      document.addEventListener('securitypolicyviolation',e=>mark('policy:'+e.blockedURI.split('/').pop()))
      addEventListener('error',e=>mark('failed:'+e.target.id),true)</script>
      <script nonce=valid defer src=a.js></script>
      <script nonce=valid type=module src=graph.mjs></script>
      <script nonce=valid defer integrity="sha384-{integrity}" src=b.js></script>
      <script id=denied src=forbidden.js></script><script>mark('forbidden-inline')</script>
      <script id=sri nonce=valid integrity="sha384-{integrity}" src=invalid.js></script>
      <body><script nonce=valid>
        const el=document.createElement('script');el.type='module';el.src='dynamic.mjs';document.body.appendChild(el);
        mark('inline')</script>"#
    );
    stream.offer(DOC, REQUEST, source.as_bytes())?;
    stream.finish(DOC, REQUEST)?;
    let mut done = false;
    let mut turn = || -> PortResult<bool> {
        graph.borrow_mut().receive_from(&client, |_, _| {})?;
        let step = scheduler.step(&mut stream)?;
        graph.borrow_mut().submit_to(&client, |_| {})?;
        match step {
            Step::Parsed => {
                vm.set_ready_state(ReadyState::Interactive)?;
                scheduler.begin_deferred()?;
            }
            Step::DeferredDone => {
                vm.dispatch_web_event(WebTarget::Document, "DOMContentLoaded")?;
                done = true;
            }
            _ => {}
        }
        Ok(done && !scheduler.pending())
    };
    server.until(|s| {
        turn()?;
        Ok::<_, PortError>(
            ["/a.js", "/b.js", "/graph.mjs", "/invalid.js"]
                .iter()
                .all(|file| s.requested(file)),
        )
    })?;
    let js = "Content-Type: text/javascript\r\n";
    server.send("/b.js", 200, js, code);
    server.send("/invalid.js", 200, js, b"mark('forbidden-sri')");
    server.send(
        "/graph.mjs",
        200,
        js,
        b"import {x} from './child.mjs';mark('module:'+x)",
    );
    server.until(|s| {
        turn()?;
        Ok::<_, PortError>(s.requested("/child.mjs") && s.requested("/dynamic.mjs"))
    })?;
    server.send("/child.mjs", 200, js, b"export const x=42");
    server.send("/dynamic.mjs", 200, js, b"mark('dynamic')");
    server.until(|_| {
        turn()?;
        Ok::<_, PortError>(client.pending() == 1)
    })?;
    assert_eq!(
        vm.eval::<Vec<String>>("log.slice()")?,
        [
            "policy:forbidden.js",
            "failed:denied",
            "policy:inline",
            "failed:sri",
            "inline",
            "dynamic"
        ]
    );
    server.send(
        "/a.js",
        200,
        js,
        b"mark('A');queueMicrotask(()=>mark('checkpoint'))",
    );
    server.until(|_| turn())?;
    let events = vm.eval::<Vec<String>>("log.slice()")?;
    check_order(
        &events,
        &["inline", "A", "checkpoint", "module:42", "B", "DCL"],
    );
    assert!(!events.iter().any(|e| e.starts_with("forbidden")));
    assert_eq!(server.sent.len(), 6);
    assert_eq!(client.pending(), 0);
    println!(
        "Live HTTP module graph, strict-dynamic CSP, SRI refusal, B before A on wire, A then module then B in QuickJS."
    );
    Ok(())
}
