//! Ordinary GET form, tested through real navigation and the host's input ports.
use domport_core::accessibility::{Request, action};
use domport_runtime::{
    contract::*,
    document::Surface,
    remote::{Kind, Settings},
};
use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    thread,
    time::{Duration, Instant},
};

fn round_trip(scripting: bool, assistive: bool) -> PortResult<()> {
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let thread = thread::spawn(move || {
        let mut routes = Vec::new();
        for body in [
            r#"<!doctype html><meta charset=utf-8><body><form method=get action=/save>
            <input name=title value=Hill aria-label=Title>
            <input type=hidden name=token value=T>
            <input type=button name=unused value=Other>
            <input type=reset>
            <input disabled type=submit name=ignored value=Disabled>
            <input type=SuBmIt name=send value="Send note">
            <input type=submit name=alternate>
            <script>document.querySelector('form').addEventListener('submit',event=>{
              document.querySelector('[name=token]').value=event.submitter.value
            })</script></form>"#,
            "<!doctype html><body>Saved",
        ] {
            let (mut peer, _) = server.accept().unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut reader = BufReader::new(&peer);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            routes.push(request.split(' ').nth(1).unwrap().to_owned());
            while !request.trim().is_empty() {
                request.clear();
                assert!(reader.read_line(&mut request).unwrap() > 0);
            }
            write!(peer,"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).unwrap();
        }
        routes
    });
    let mut surface = Surface::new(
        7,
        Viewport {
            width: 400.,
            height: 680.,
            scale: 2.,
        },
    )?;
    let mut settings = Settings::ephemeral()?;
    settings.scripting = scripting;
    surface.configure_remote(settings)?;
    let epoch = Instant::now();
    let tick = |surface: &mut Surface| -> PortResult<()> {
        let start = Instant::now();
        loop {
            let event = surface.remote_step(epoch.elapsed().as_nanos() as u64)?;
            if event.kind == Kind::Complete {
                return Ok(());
            }
            assert!(
                matches!(event.kind, Kind::None | Kind::Start | Kind::Commit),
                "{event:?}"
            );
            assert!(
                start.elapsed() < Duration::from_secs(8),
                "navigation stalled"
            );
            if !event.work {
                thread::sleep(Duration::from_millis(2));
            }
        }
    };
    surface.load_url(&(origin + "/"))?;
    tick(&mut surface)?;
    let batch = surface.flush()?.expect("first mount");
    surface.ack(batch.generation, batch.revision, true)?;
    let vm = surface.vm()?;
    let node = |name: &str| {
        vm.with_document(|doc| {
            let id = doc
                .query_selector(doc.document_node(), &format!("[name={name}]"))?
                .unwrap();
            Ok((id, doc.applied_view(id)?))
        })
    };
    let (submit, view) = node("send")?;
    let view = view.unwrap();
    assert_eq!(node("token")?.1, None);
    let mut labels = vec![];
    for op in &batch.ops {
        if let MountOp::Create {
            id,
            view: kind,
            initial,
        } = op
        {
            if *kind == ViewKind::Button {
                labels.push(initial.text.as_deref().unwrap());
                assert!(initial.frame.unwrap().height > 0.);
            }
            if *id == view {
                assert_eq!(*kind, ViewKind::Button);
            }
        }
    }
    assert_eq!(
        labels,
        ["Other", "Reset", "Disabled", "Send note", "Submit"]
    );
    let editors = vm.editor_plan(Ok)?.unwrap();
    assert_eq!(&editors[..4], b"DPE1");
    assert_eq!(u32::from_le_bytes(editors[4..8].try_into().unwrap()), 1);
    assert_eq!(
        u64::from_le_bytes(editors[32..40].try_into().unwrap()),
        node("title")?.1.unwrap()
    );
    let semantics = vm.accessibility_plan(Ok)?.unwrap();
    assert_eq!(&semantics[..4], b"DPA1");
    let activate = |id| {
        vm.accessibility_action(Request {
            document: vm.identity(),
            revision: batch.revision,
            sequence: u64::from_le_bytes(semantics[32..40].try_into().unwrap()),
            node: id,
            action: action::ACTIVATE,
            monotonic_ns: 1_000_000,
        })
    };
    let click = |surface: &Surface, id| {
        surface.click(Tap {
            surface_id: batch.surface_id,
            generation: batch.generation,
            revision: batch.revision,
            view_id: id,
            x: 1.,
            y: 1.,
            monotonic_ns: 2_000_000,
        })
    };
    let (disabled, ignored) = node("ignored")?;
    assert_eq!(activate(disabled), Err(PortError::Denied));
    click(&surface, ignored.unwrap())?;
    click(&surface, node("unused")?.1.unwrap())?;
    assert_eq!(
        surface.remote_step(epoch.elapsed().as_nanos() as u64)?.kind,
        Kind::None
    );
    if assistive {
        activate(submit)?;
    } else {
        click(&surface, view)?;
    }
    tick(&mut surface)?;
    let token = if scripting { "Send+note" } else { "T" };
    assert_eq!(
        thread.join().unwrap(),
        [
            "/".to_owned(),
            format!("/save?title=Hill&token={token}&send=Send+note")
        ]
    );
    Ok(())
}

#[test]
fn buttons_and_keyboard_fields_remain_distinct_in_both_script_modes() -> PortResult<()> {
    for scripting in [false, true] {
        for assistive in [false, true] {
            round_trip(scripting, assistive)?;
        }
    }
    Ok(())
}

#[test]
fn observe_fetch_and_xhr_delivery_without_recording_request_data() -> PortResult<()> {
    use Exchange::*;
    for (kind, truncated, before_head) in [
        (Fetch, false, false),
        (Xhr, false, false),
        (Fetch, true, false),
        (Fetch, false, true),
        (Xhr, false, true),
    ] {
        observe_exchange(kind, truncated, before_head)?;
    }
    Ok(())
}

#[test]
fn script_header_failure_belongs_only_to_its_network_request() -> PortResult<()> {
    observe_exchange(Exchange::Script, false, true)
}

#[derive(PartialEq)]
enum Exchange {
    Fetch,
    Xhr,
    Script,
}

fn assert_closed_send(detail: &serde_json::Value) {
    assert_eq!(
        detail.as_object().map(|d| d.len()),
        Some(6),
        "missing send detail"
    );
    assert_eq!(detail["request"], true);
    for key in ["builder", "connect", "timeout", "body"] {
        assert_eq!(detail[key], false, "{key}");
    }
    assert!(matches!(
        detail["io"].as_str(),
        Some("none" | "unexpected-eof" | "reset" | "aborted")
    ));
}

fn observe_exchange(kind: Exchange, truncated: bool, before_head: bool) -> PortResult<()> {
    use serde_json::{Value, json};
    let xhr = kind == Exchange::Xhr;
    let script = kind == Exchange::Script;
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", server.local_addr().unwrap());
    let method = if xhr { "POST" } else { "GET" };
    let action = if xhr {
        r#"let x = new XMLHttpRequest(); x.open("POST","/private-url"); x.send()"#
    } else {
        r#"fetch("/private-url").then(r => r.text()).catch(() => {})"#
    };
    let page = if script {
        r#"<!doctype html><body>Start<script src="/private-url"></script>"#.to_string()
    } else {
        format!("<!doctype html><body>Start<script>{action}</script>")
    };
    let (terminal, completed) = std::sync::mpsc::channel::<()>();
    let worker = thread::spawn(move || {
        server.set_nonblocking(true).unwrap();
        let start = Instant::now();
        for (verb, path, status, body) in [
            ("GET", "/", "200 OK", page.as_str()),
            (method, "/private-url", "403 Forbidden", "private-body"),
        ] {
            let mut peer = loop {
                assert!(start.elapsed() < Duration::from_secs(10), "missing client");
                match server.accept() {
                    Ok((peer, _)) => break peer,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2))
                    }
                    Err(e) => panic!("loopback accept failed: {:?}", e.kind()),
                }
            };
            peer.set_nonblocking(false).unwrap();
            peer.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut input = BufReader::new(&peer);
            let mut line = String::new();
            input.read_line(&mut line).unwrap();
            assert!(line.starts_with(&format!("{verb} {path} ")));
            while !line.trim().is_empty() {
                line.clear();
                assert!(input.read_line(&mut line).unwrap() > 0);
            }
            // The request headers arrived. Close before sending
            // any response headers, independently of body truncation.
            if before_head && path == "/private-url" {
                drop(peer);
                continue;
            }
            let count = body.len() + usize::from(truncated && path != "/");
            write!(peer, "HTTP/1.1 {status}\r\nContent-Type: text/html\r\nX-Test: private-header\r\nContent-Length: {count}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}").unwrap();
        }
        // Keep the listener alive until the app reports a terminal state.
        // A retry must not disappear as an unobserved connection refusal.
        loop {
            let done = completed.try_recv();
            match server.accept() {
                Ok(_) => return false,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => (),
                Err(e) => panic!("loopback accept failed: {:?}", e.kind()),
            }
            if !matches!(done, Err(std::sync::mpsc::TryRecvError::Empty)) {
                return true;
            }
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "missing terminal state"
            );
            thread::sleep(Duration::from_millis(2));
        }
    });
    let mut surface = Surface::new(
        7,
        Viewport {
            width: 400.,
            height: 680.,
            scale: 2.,
        },
    )?;
    let mut settings = Settings::ephemeral()?;
    settings.scripting = true;
    surface.configure_remote(settings)?;
    let epoch = Instant::now();
    surface.load_url(&format!("{origin}/"))?;
    loop {
        let event = surface.remote_step(epoch.elapsed().as_nanos() as u64)?;
        if let Some(page) = surface.remote_page() {
            let bytes = page.observe_remote(&origin, br#"{"exchange":true,"traces":true}"#, 0)?;
            let view: Value = serde_json::from_slice(&bytes).unwrap();
            let mark = &view["exchange"];
            assert!(!mark.to_string().contains("private-"));
            if script {
                assert_eq!(mark["sequence"], 0);
                assert!(mark.get("send").is_none());
                let rows = view["traces"]["resources"].as_array().unwrap();
                if rows.iter().any(|r| r["event"] == "Failed") {
                    let requested = rows.iter().find(|r| r["event"] == "Requested").unwrap();
                    let id = requested["request"].as_u64().unwrap();
                    assert!(id > 0);
                    for row in rows {
                        if row["event"] == "Failed" {
                            assert_eq!(row["ticket"], requested["ticket"]);
                            assert_eq!(row["request"], id);
                            assert_eq!(row["failure"], "network-or-tls");
                            assert!(!row["send"].to_string().contains("private-"));
                            assert_closed_send(&row["send"]);
                        } else {
                            assert!(row.get("send").is_none());
                        }
                    }
                    let plain: Value =
                        serde_json::from_slice(&page.observe_remote(&origin, b"{}", 0)?).unwrap();
                    assert!(plain.get("traces").is_none());
                    break;
                }
            } else if matches!(
                mark["phase"].as_str(),
                Some("delivered" | "response-body" | "network-or-tls" | "timeout")
            ) {
                assert_eq!(mark["sequence"], 1);
                assert!(mark["ticket"].as_u64().is_some_and(|id| id > 0));
                assert_eq!(mark["kind"], if xhr { "xhr-post" } else { "fetch-get" });
                assert_eq!(mark["local"], false);
                if before_head {
                    assert_eq!(mark["phase"], "network-or-tls");
                    assert_eq!(mark["status"], 0);
                    assert_eq!(mark["bytes"], 0);
                    assert_closed_send(&mark["send"]);
                } else {
                    assert!(mark.get("send").is_none());
                    assert_eq!(mark["status"], 403);
                    if truncated {
                        assert_eq!(mark["phase"], "response-body");
                    } else {
                        assert_eq!(mark["phase"], "delivered");
                        assert_eq!(mark["bytes"], json!("private-body".len()));
                    }
                }
                let plain: Value =
                    serde_json::from_slice(&page.observe_remote(&origin, b"{}", 0)?).unwrap();
                assert!(plain.get("exchange").is_none());
                break;
            }
        }
        assert!(
            epoch.elapsed() < Duration::from_secs(8),
            "missing web exchange"
        );
        if !event.work {
            thread::sleep(Duration::from_millis(2))
        }
    }
    let _ = terminal.send(());
    assert!(worker.join().unwrap(), "unexpected additional connection");
    Ok(())
}
