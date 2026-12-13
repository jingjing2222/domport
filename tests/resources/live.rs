use super::*;
use crate::network::Client;
use server::Server;

fn transmit(page: &mut Page, client: &Client) -> PortResult<()> {
    page.graph.submit_to(client, |_| {})?;
    page.graph.receive_from(client, |_, _| {})?;
    page.update()
}
#[test]
fn applied_redirected_http_imports_and_cache_revalidation_survive_reversed_responses()
-> PortResult<()> {
    let mut server = Server::new();
    let url = server.url("/post/index.html");
    let mut p = Page::at(
        &url,
        r#"<base href="/styles/">
        <link rel=stylesheet href="a.css">
        <link rel=stylesheet href="b.css">
        <link rel=preload as=script href="cached.js">
        <body><div id=target></div>"#,
    )?;
    let client = Client::new(p.graph.policy().clone(), &url, vec![])?;
    server.until(|s| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(
            s.requested("/styles/a.css")
                && s.requested("/styles/b.css")
                && s.requested("/styles/cached.js"),
        )
    })?;
    assert_eq!(p.graph.pending().render, 2);
    server.send(
        "/styles/b.css",
        200,
        "Content-Type: text/css\r\n",
        b"#target{width:123px}",
    );
    server.send(
        "/styles/cached.js",
        200,
        "Content-Type: text/javascript\r\nETag: \"probe\"\r\nCache-Control: no-cache\r\n",
        b"globalThis.x=7",
    );
    server.until(|_| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(client.pending() == 1)
    })?;
    assert_eq!(p.graph.pending().render, 1);
    server.send(
        "/styles/a.css",
        302,
        "Location: /relocated/root.css\r\n",
        b"",
    );
    server.until(|s| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(s.requested("/relocated/root.css"))
    })?;
    server.send(
        "/relocated/root.css",
        200,
        "Content-Type: text/css\r\n",
        br#"@import "level/two.css";#target{width:77px}"#,
    );
    server.until(|s| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(s.requested("/relocated/level/two.css"))
    })?;
    assert_eq!(p.graph.pending().script, 1);
    server.send(
        "/relocated/level/two.css",
        200,
        "Content-Type: text/css\r\n",
        b"#target{height:45px}",
    );
    server.until(|_| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(p.graph.pending().render == 0)
    })?;
    let target = p.element("target")?;
    let frame = p.vm.with_document(|doc| doc.frame(target))?;
    assert_eq!((frame.width, frame.height), (123., 45.));
    let fetch = |p: &mut Page| {
        let base = p.graph.base().clone();
        p.graph.script(
            &base,
            "cached.js",
            &Attributes::new(),
            false,
            Queue::Blocking,
        )
    };
    let first = fetch(&mut p)?;
    assert_eq!(
        p.graph.outcome(first).unwrap().unwrap().bytes(),
        b"globalThis.x=7"
    );
    p.graph.complete(first, Ok(()));
    let next = fetch(&mut p)?;
    server.until(|s| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(s.requested("/styles/cached.js"))
    })?;
    let headers = server.requests.last().unwrap().1.to_ascii_lowercase();
    assert!(headers.contains("if-none-match: \"probe\""), "{headers}");
    server.send("/styles/cached.js", 304, "ETag: \"probe\"\r\n", b"");
    server.until(|_| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(p.graph.outcome(next).is_some())
    })?;
    assert_eq!(
        p.graph.outcome(next).unwrap().unwrap().bytes(),
        b"globalThis.x=7"
    );
    p.graph.complete(next, Ok(()));
    assert_eq!(p.graph.pending(), Pending::default());
    assert_eq!(
        server
            .sent
            .iter()
            .filter(|path| path.ends_with("cached.js"))
            .count(),
        2
    );
    assert_eq!(
        p.graph
            .trace()
            .filter(|e| matches!(e.phase, Phase::Reused { preload: true, .. }))
            .count(),
        1
    );
    println!(
        "Live HTTP reverse CSS, redirect, nested import, exact preload reuse and ETag 304 verified."
    );
    Ok(())
}

#[test]
fn real_cors_failure_and_removal_preserve_unrelated_inflight_clients() -> PortResult<()> {
    let local = Server::new();
    let mut foreign = Server::new();
    let url = local.url("/page.html");
    let mut p = Page::at(
        &url,
        &format!(
            r#"<link id=css rel=stylesheet crossorigin href="{}"><body><img id=gone src="{}">"#,
            foreign.url("/denied.css"),
            foreign.url("/pending.png")
        ),
    )?;
    let client = Client::new(p.graph.policy().clone(), &url, vec![])?;
    foreign.until(|s| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(s.requested("/denied.css") && s.requested("/pending.png"))
    })?;
    assert!(foreign.requests.iter().any(|(path, h)| {
        path == "/denied.css"
            && h.to_ascii_lowercase()
                .contains(&format!("origin: {}", local.origin))
    }));
    assert_eq!(client.pending(), 2);
    p.vm.execute("document.getElementById('gone').remove()")?;
    p.update()?;
    p.graph.submit_to(&client, |_| {})?;
    assert_eq!(client.pending(), 1);
    foreign.send(
        "/denied.css",
        200,
        "Content-Type: text/css\r\n",
        b"body{width:31px}",
    );
    foreign.until(|_| {
        transmit(&mut p, &client)?;
        Ok::<_, PortError>(client.pending() == 0)
    })?;
    let css = p.element("css")?;
    assert!(
        matches!(p.graph.next_notice(),Some(Notice::Element{node,result:Err(Failure::Network(reason))}) if node==css && reason=="CORS")
    );
    assert_eq!(p.graph.pending(), Pending::default());
    assert_eq!(
        p.graph.policy().budget().available(),
        p.graph.policy().budget().limits()
    );
    println!(
        "Live HTTP cross-origin request denied, second in-flight request cancelled and charges released."
    );
    Ok(())
}

#[test]
fn identical_document_numbers_do_not_authorize_another_policy() -> PortResult<()> {
    let server = Server::new();
    let url = server.url("/story");
    let mut page = Page::at(&url, "<link rel=stylesheet href=style.css>")?;
    let separate = Client::new(DocumentPolicy::web(DOC, &url, "tests")?, &url, vec![])?;
    assert!(separate.check_policy(page.graph.policy()).is_err());
    let submitted = page.graph.submit_to(&separate, |_| {});
    assert!(
        matches!(submitted, Err(PortError::Stale | PortError::Denied)),
        "a second policy drained the graph's start queue: {submitted:?}"
    );
    assert_eq!(separate.pending(), 0);
    let owner = Client::new(page.graph.policy().clone(), &url, vec![])?;
    assert!(page.graph.submit_to(&owner, |_| {})?);
    assert_eq!(owner.pending(), 1);
    page.graph.close();
    assert!(page.graph.submit_to(&owner, |_| {})?);
    assert_eq!(owner.pending(), 0);
    Ok(())
}

// The W11 sequence starts from one on every Client. Even a client for the
// same policy can have a separate response queue and response headers.
fn two_queues() -> PortResult<(Server, Page, Client, Client, Ticket)> {
    let mut server = Server::new();
    let url = server.url("/story");
    let mut page = Page::at(&url, "<body></body>")?;
    let owner = Client::new(page.graph.policy().clone(), &url, vec![])?;
    let other = Client::new(page.graph.policy().clone(), &url, vec![])?;
    let base = page.graph.base().clone();
    let ticket = page
        .graph
        .script(&base, "ours.js", &Attributes::new(), false, Queue::Blocking)?;
    let mut first = None;
    page.graph.submit_to(&owner, |dispatch| {
        if let Dispatch::Started { id, .. } = dispatch {
            first = Some(id)
        }
    })?;
    let second = other.start(request(
        DOC,
        &base,
        "other.js",
        "script",
        &Attributes::new(),
        Blockers::default(),
        false,
    )?)?;
    assert_eq!(first, Some(second));
    server.until(|s| {
        assert!(owner.poll()?.is_none() && other.poll()?.is_none());
        Ok::<_, PortError>(s.requested("/ours.js") && s.requested("/other.js"))
    })?;
    Ok((server, page, owner, other, ticket))
}

#[test]
fn swapped_response_queue_cannot_publish_another_clients_bytes() -> PortResult<()> {
    let (mut server, mut page, owner, other, ticket) = two_queues()?;
    let header = "Content-Type: text/javascript\r\n";
    server.send("/other.js", 200, header, b"other");
    let mut rejected = false;
    server.until(|_| {
        match page.graph.receive_from(&other, |_, _| {}) {
            Err(PortError::Denied | PortError::Stale) => rejected = true,
            Err(error) => return Err(error),
            Ok(_) => {}
        }
        Ok(rejected || page.graph.outcome(ticket).is_some())
    })?;
    assert!(
        rejected,
        "the graph consumed the other client's response for a colliding request ID"
    );
    assert!(page.graph.outcome(ticket).is_none());
    assert_eq!(other.pending(), 1);
    server.send("/ours.js", 200, header, b"ours");
    server.until(|_| {
        page.graph.receive_from(&owner, |_, _| {})?;
        Ok::<_, PortError>(page.graph.outcome(ticket).is_some())
    })?;
    assert_eq!(
        page.graph.outcome(ticket).unwrap().unwrap().bytes(),
        b"ours"
    );
    assert_eq!(other.pending(), 1);
    Ok(())
}

#[test]
fn swapped_command_queue_cannot_cancel_another_clients_request() -> PortResult<()> {
    let (_server, mut page, owner, other, ticket) = two_queues()?;
    page.graph.cancel(ticket);
    let submitted = page.graph.submit_to(&other, |_| {});
    assert!(
        matches!(submitted, Err(PortError::Denied | PortError::Stale)),
        "a switched client consumed the owner's cancellation: {submitted:?}"
    );
    assert_eq!((owner.pending(), other.pending()), (1, 1));
    assert!(page.graph.submit_to(&owner, |_| {})?);
    assert_eq!((owner.pending(), other.pending()), (0, 1));
    Ok(())
}

#[test]
fn graph_does_not_consume_an_unrelated_exchange_on_its_own_client() -> PortResult<()> {
    let mut page = Page::new("<body></body>")?;
    let profile = crate::network::Profile::new(crate::storage::Database::memory()?, "tab")?;
    // Both requests have a terminal response available on the first poll.
    profile.offline(true);
    let client = profile.connect(page.graph.policy().clone(), URL, vec![])?;
    let base = page.graph.base().clone();
    let outside = client.start(request(
        DOC,
        &base,
        "other.js",
        "script",
        &Attributes::new(),
        Blockers::default(),
        false,
    )?)?;
    let ours = page
        .graph
        .script(&base, "ours.js", &Attributes::new(), false, Queue::Blocking)?;
    page.graph.submit_to(&client, |_| {})?;
    assert!(
        page.graph
            .receive_from(&client, |id, _| assert_ne!(id, outside))?
    );
    assert!(page.graph.outcome(ours).unwrap().is_err());
    assert!(!page.graph.receive_from(&client, |_, _| {})?);
    assert!(matches!(client.poll()?, Some((id, ResponsePart::Failed(_))) if id == outside));
    Ok(())
}

#[test]
fn revocation_drains_only_the_bound_clients_cancellations() -> PortResult<()> {
    let (_server, mut page, owner, other, _) = two_queues()?;
    page.graph.policy().close();
    assert!(page.graph.submit_to(&other, |_| {}).is_err());
    assert!(page.graph.receive_from(&owner, |_, _| {}).is_err());
    assert!(
        page.graph
            .submit_to(&owner, |cmd| assert!(matches!(cmd, Dispatch::Cancelled(_))))?
    );
    assert_eq!((owner.pending(), other.pending()), (0, 1));
    Ok(())
}

#[test]
fn replacing_a_dropped_owner_does_not_transfer_its_queue() -> PortResult<()> {
    let (_server, mut page, owner, other, ticket) = two_queues()?;
    drop(owner);
    page.graph.cancel(ticket);
    assert!(page.graph.submit_to(&other, |_| {}).is_err());
    assert_eq!(other.pending(), 1);
    Ok(())
}

#[test]
fn preload_eligibility_observes_every_cache_control_and_vary_field() -> PortResult<()> {
    let mut server = Server::new();
    let url = server.url("/story");
    let mut page = Page::at(&url, "<body></body>")?;
    let base = page.graph.base().clone();
    let client = Client::new(page.graph.policy().clone(), &url, vec![])?;
    let attrs = Attributes::new();
    let mut reused = vec![];
    for (path, headers) in [
        (
            "/allowed.js",
            "Cache-Control: max-age=60\r\nVary: Accept, Accept-Encoding\r\n",
        ),
        ("/direct.js", "Cache-Control: no-store\r\n"),
        (
            "/repeated.js",
            "Cache-Control: max-age=60\r\nCache-Control: private, NO-STORE\r\n",
        ),
        ("/vary.js", "Vary: Accept\r\nVary: *\r\n"),
        ("/combined.js", "Vary: Accept, *\r\n"),
    ] {
        let preload = page.graph.preload(&base, path, &attrs, "script")?;
        server.until(|s| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(s.requested(path))
        })?;
        server.send(
            path,
            200,
            &format!("Content-Type: text/javascript\r\n{headers}"),
            b"first",
        );
        server.until(|_| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(page.graph.outcome(preload).is_some())
        })?;
        assert_eq!(
            page.graph.outcome(preload).unwrap().unwrap().bytes(),
            b"first"
        );
        let ticket = page
            .graph
            .script(&base, path, &attrs, false, Queue::Blocking)?;
        if let Some(result) = page.graph.outcome(ticket) {
            assert_eq!(result.unwrap().bytes(), b"first");
            reused.push(path);
        } else {
            server.until(|s| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(s.requested(path))
            })?;
            server.send(path, 200, "Content-Type: text/javascript\r\n", b"fresh");
            server.until(|_| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(page.graph.outcome(ticket).is_some())
            })?;
            assert_eq!(
                page.graph.outcome(ticket).unwrap().unwrap().bytes(),
                b"fresh"
            );
        }
        page.graph.complete(preload, Ok(()));
        page.graph.complete(ticket, Ok(()));
    }
    assert_eq!(reused, ["/allowed.js"]);
    Ok(())
}

#[test]
fn cookie_change_cannot_reuse_a_preload_from_a_different_cache_variant() -> PortResult<()> {
    let mut server = Server::new();
    let url = server.url("/story");
    let mut page = Page::at(&url, "<body></body>")?;
    let base = page.graph.base().clone();
    let client = Client::new(page.graph.policy().clone(), &url, vec![])?;
    let attrs = Attributes::new();
    let path = "/identity.js";
    let headers =
        "Content-Type: text/javascript\r\nCache-Control: private, max-age=120\r\nVary: Cookie\r\n";
    let preload = page.graph.preload(&base, path, &attrs, "script")?;
    server.until(|s| {
        transmit(&mut page, &client)?;
        Ok::<_, PortError>(s.requested(path))
    })?;
    assert!(
        !server
            .requests
            .last()
            .unwrap()
            .1
            .to_ascii_lowercase()
            .contains("cookie:")
    );
    server.send(path, 200, headers, b"guest");
    server.until(|_| {
        transmit(&mut page, &client)?;
        Ok::<_, PortError>(page.graph.outcome(preload).is_some())
    })?;
    assert_eq!(
        page.graph.outcome(preload).unwrap().unwrap().bytes(),
        b"guest"
    );
    client.set_cookie("audience=member; Path=/")?;
    assert_eq!(client.cookie()?, "audience=member");
    let ticket = page
        .graph
        .script(&base, path, &attrs, false, Queue::Blocking)?;
    assert!(
        page.graph.outcome(ticket).is_none(),
        "the member request consumed the guest preload"
    );
    server.until(|s| {
        transmit(&mut page, &client)?;
        Ok::<_, PortError>(s.requested(path))
    })?;
    assert!(
        server
            .requests
            .last()
            .unwrap()
            .1
            .to_ascii_lowercase()
            .contains("cookie: audience=member")
    );
    server.send(path, 200, headers, b"member");
    server.until(|_| {
        transmit(&mut page, &client)?;
        Ok::<_, PortError>(page.graph.outcome(ticket).is_some())
    })?;
    assert_eq!(
        page.graph.outcome(ticket).unwrap().unwrap().bytes(),
        b"member"
    );
    Ok(())
}

#[test]
fn redirected_preloads_compare_only_credentials_sent_on_each_hop() -> PortResult<()> {
    for (redirect_policy, final_cookie, reusable) in [
        ("", "unrelated=1; HttpOnly; Path=/other/", true),
        ("", "secret=2; HttpOnly; Path=/private/", false),
        (
            "Cache-Control: no-store\r\n",
            "other=3; Path=/other/",
            false,
        ),
    ] {
        let mut server = Server::new();
        let url = server.url("/story");
        let mut page = Page::at(&url, "<body></body>")?;
        let client = Client::new(page.graph.policy().clone(), &url, vec![])?;
        let base = page.graph.base().clone();
        let attrs = Attributes::new();
        let preload = page
            .graph
            .preload(&base, "/redirect.js", &attrs, "script")?;
        server.until(|s| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(s.requested("/redirect.js"))
        })?;
        server.send(
            "/redirect.js",
            302,
            &format!("Location: /private/app.js\r\n{redirect_policy}"),
            b"",
        );
        server.until(|s| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(s.requested("/private/app.js"))
        })?;
        server.send(
            "/private/app.js",
            200,
            &format!(
                "Content-Type: text/javascript\r\nVary: Cookie\r\nSet-Cookie: {final_cookie}\r\n"
            ),
            b"guest",
        );
        server.until(|_| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(page.graph.outcome(preload).is_some())
        })?;
        assert_eq!(
            page.graph.outcome(preload).unwrap().unwrap().bytes(),
            b"guest"
        );
        assert_eq!(client.cookie()?, "");
        let ticket = page
            .graph
            .script(&base, "/redirect.js", &attrs, false, Queue::Blocking)?;
        assert_eq!(
            page.graph.outcome(ticket).is_some(),
            reusable,
            "{redirect_policy} {final_cookie}"
        );
        if !reusable {
            server.until(|s| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(s.requested("/redirect.js"))
            })?;
            server.send("/redirect.js", 302, "Location: /private/app.js\r\n", b"");
            server.until(|s| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(s.requested("/private/app.js"))
            })?;
            assert_eq!(
                server
                    .requests
                    .last()
                    .unwrap()
                    .1
                    .to_ascii_lowercase()
                    .contains("cookie: secret=2"),
                final_cookie.starts_with("secret=")
            );
            server.send(
                "/private/app.js",
                200,
                "Content-Type: text/javascript\r\n",
                b"fresh",
            );
            server.until(|_| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(page.graph.outcome(ticket).is_some())
            })?;
            assert_eq!(
                page.graph.outcome(ticket).unwrap().unwrap().bytes(),
                b"fresh"
            );
        }
    }
    Ok(())
}

#[test]
fn explicit_request_cache_directives_prevent_completed_preload_reuse() -> PortResult<()> {
    let mut server = Server::new();
    let url = server.url("/story");
    let mut page = Page::at(&url, "<body></body>")?;
    let client = Client::new(page.graph.policy().clone(), &url, vec![])?;
    let base = page.graph.base().clone();
    let mut reused = Vec::new();
    for (path, directive) in [
        ("/allowed.mjs", "max-age=60"),
        ("/private.mjs", "NO-STORE"),
        ("/validate.mjs", "no-cache"),
    ] {
        let mut res = request(
            DOC,
            &base,
            path,
            "module",
            &Attributes::new(),
            Blockers::default(),
            true,
        )?;
        res.request.headers = vec![
            ("Cache-Control".into(), "no-transform".into()),
            ("cache-control".into(), directive.into()),
        ];
        let preload = page.graph.discover_with(res.clone(), Options::default())?;
        server.until(|s| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(s.requested(path))
        })?;
        let wire = server.requests.last().unwrap().1.to_ascii_lowercase();
        assert!(wire.contains(&format!(
            "cache-control: no-transform, {}",
            directive.to_ascii_lowercase()
        )));
        server.send(path, 200, "Content-Type: text/javascript\r\n", b"first");
        server.until(|_| {
            transmit(&mut page, &client)?;
            Ok::<_, PortError>(page.graph.outcome(preload).is_some())
        })?;
        assert_eq!(
            page.graph.outcome(preload).unwrap().unwrap().bytes(),
            b"first"
        );
        res.speculative = false;
        let use_ticket = page.graph.discover_with(res, Options::default())?;
        if page.graph.outcome(use_ticket).is_some() {
            reused.push(path);
        } else {
            server.until(|s| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(s.requested(path))
            })?;
            server.send(path, 200, "Content-Type: text/javascript\r\n", b"fresh");
            server.until(|_| {
                transmit(&mut page, &client)?;
                Ok::<_, PortError>(page.graph.outcome(use_ticket).is_some())
            })?;
            assert_eq!(
                page.graph.outcome(use_ticket).unwrap().unwrap().bytes(),
                b"fresh"
            );
        }
        page.graph.complete(preload, Ok(()));
        page.graph.complete(use_ticket, Ok(()));
    }
    assert_eq!(reused, ["/allowed.mjs"]);
    Ok(())
}
