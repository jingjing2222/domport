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
