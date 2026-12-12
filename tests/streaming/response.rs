use super::*;
use flate2::{
    Compression,
    write::{GzEncoder, ZlibEncoder},
};
use std::{
    cell::{Cell, RefCell},
    io::Write,
};

const ID: DocumentId = DocumentId {
    surface: 42,
    generation: 3,
};
const REQUEST: RequestId = 104;
const URL: &str = "https://site.example/news/";
const VP: Viewport = Viewport {
    width: 360.,
    height: 640.,
    scale: 2.,
};
fn realm(id: DocumentId) -> PortResult<Rc<Vm<Document>>> {
    Ok(Rc::new(Vm::new(Document::empty(id, VP)?)?))
}

#[derive(Default)]
struct Policy {
    cancelled: RefCell<Vec<(DocumentId, RequestId)>>,
    exceptions: RefCell<Vec<String>>,
    requested: RefCell<Vec<String>>,
    inline: Cell<usize>,
    nested: Cell<usize>,
    opened: Cell<u64>,
}
impl ScriptPort for Policy {
    fn prepare(&self, script: &ParserScript, base: &str) -> PortResult<Action> {
        assert_eq!(base, URL);
        if let Some(src) = script.attributes.get("src") {
            self.requested.borrow_mut().push(src.clone());
            return Ok(Action::Wait);
        }
        if script
            .attributes
            .get("type")
            .is_some_and(|ty| ty != "text/javascript")
        {
            return Ok(Action::Handled);
        }
        self.inline.set(self.inline.get() + 1);
        Ok(Action::Classic {
            source: script.source.clone(),
            url: base.into(),
        })
    }
    fn written_inline(&self, script: &ParserScript) -> PortResult<bool> {
        assert!(!script.attributes.contains_key("src"));
        self.nested.set(self.nested.get() + 1);
        Ok(true)
    }
    fn exception(&self, _: InsertionPoint, message: &str) {
        self.exceptions.borrow_mut().push(message.to_owned());
    }
    fn cancel(&self, document: DocumentId, request: RequestId) {
        self.cancelled.borrow_mut().push((document, request));
    }
    fn supports_open(&self) -> bool {
        true
    }
    fn open(&self, old: DocumentId, url: &str) -> PortResult<Replacement> {
        assert_eq!(url, URL);
        self.opened.set(self.opened.get() + 1);
        let id = DocumentId {
            generation: old.generation + 1,
            ..old
        };
        Ok(Replacement {
            vm: realm(id)?,
            request: REQUEST + self.opened.get(),
        })
    }
}
fn job(headers: Headers, limits: Limits) -> PortResult<(DocumentStream, Rc<Policy>)> {
    let policy = Rc::new(Policy::default());
    let stream =
        DocumentStream::with_scripts(realm(ID)?, REQUEST, URL, &headers, limits, policy.clone())?;
    Ok((stream, policy))
}
fn ready(stream: &mut DocumentStream) -> PortResult<Progress> {
    for _ in 0..10000 {
        let progress = stream.pump()?;
        if progress != Progress::Yield {
            return Ok(progress);
        }
    }
    panic!("stream failed to make progress")
}
fn feed(stream: &mut DocumentStream, mut input: &[u8]) -> PortResult<()> {
    while !input.is_empty() {
        let count = stream.offer(ID, REQUEST, input)?;
        assert!(count > 0);
        input = &input[count..];
        assert_eq!(ready(stream)?, Progress::NeedInput);
    }
    Ok(())
}
fn finish(stream: &mut DocumentStream) -> PortResult<()> {
    stream.finish(ID, REQUEST)?;
    assert_eq!(ready(stream)?, Progress::Complete);
    assert_eq!(stream.pump()?, Progress::Complete);
    Ok(())
}
fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut e = GzEncoder::new(Vec::new(), Compression::fast());
    e.write_all(bytes).unwrap();
    e.finish().unwrap()
}
fn deflate(bytes: &[u8]) -> Vec<u8> {
    let mut e = ZlibEncoder::new(Vec::new(), Compression::fast());
    e.write_all(bytes).unwrap();
    e.finish().unwrap()
}
fn br(bytes: &[u8]) -> Vec<u8> {
    let mut data = Vec::new();
    {
        let mut w = brotli::CompressorWriter::new(&mut data, 4096, 4, 18);
        w.write_all(bytes).unwrap();
    }
    data
}
fn coding(name: &str) -> Headers {
    vec![("Content-Encoding".into(), name.into())]
}

const PAGE: &str = concat!(
    "<!doctype html><meta charset=utf-8><body><!--주석--><div id=a title='서울' style='width:123px'>한\r\n글&amp;☀</div>",
    r#"<script>const a=document.getElementById('a');let order=[document.readyState,a.offsetWidth,a.textContent,!!document.getElementById('end')];"#,
    r#"document.write('<i id="b">한&amp;</i><script>order.push("nested")<\/script>');"#,
    r#"order.push('outer');Promise.resolve().then(()=>order.push('micro'))</script>"#,
    "<div id=end>끝</div><script>order.push('last')</script>"
);

fn snapshot(parts: &[&[u8]]) -> PortResult<(Vec<NodeSnapshot>, String)> {
    let (mut stream, policy) = job(vec![], Limits::default())?;
    for bytes in parts {
        feed(&mut stream, bytes)?;
    }
    finish(&mut stream)?;
    assert_eq!(stream.stats().wire_bytes, PAGE.len());
    assert_eq!(stream.stats().decoded_bytes, PAGE.len());
    assert_eq!(*policy.exceptions.borrow(), Vec::<String>::new());
    assert_eq!((policy.inline.get(), policy.nested.get()), (2, 1));
    let value = stream.vm().eval::<String>("order.join('|')")?;
    assert_eq!(value, "loading|123|한\n글&☀|false|nested|outer|micro|last");
    assert!(stream.vm().eval::<bool>("document.querySelectorAll('#b').length===1 && document.getElementById('b').textContent==='한&'")?);
    let dom = stream
        .vm()
        .with_document(|doc| Ok(doc.subtree(doc.document_node())?.cloned().collect()))?;
    Ok((dom, value))
}

#[test]
fn all_byte_boundaries_preserve_dom_and_script_observations() -> PortResult<()> {
    let page = PAGE.as_bytes();
    let expected = snapshot(&[page])?;
    for index in 0..=page.len() {
        assert_eq!(
            snapshot(&[&page[..index], &page[index..]])?,
            expected,
            "split {index}"
        );
    }
    assert_eq!(snapshot(&page.chunks(1).collect::<Vec<_>>())?, expected);
    println!(
        "passed {} two-part schedules and a bytewise response",
        page.len() + 1
    );
    Ok(())
}

#[test]
fn every_single_byte_of_compressed_korean_input_is_incremental() -> PortResult<()> {
    let page = "<!doctype html><meta charset=utf-8><p>한글\r\n&amp;🚀".as_bytes();
    let mid = page.len() / 2;
    for (encoding, encoded) in [
        ("identity", page.to_vec()),
        ("GZIP", gzip(page)),
        ("deflate", deflate(page)),
        ("br", br(page)),
        ("gzip, br", br(&gzip(page))),
        ("gzip", [gzip(&page[..mid]), gzip(&page[mid..])].concat()),
    ] {
        let (mut stream, _) = job(coding(encoding), Limits::default())?;
        for part in encoded.chunks(1) {
            feed(&mut stream, part)?;
        }
        finish(&mut stream)?;
        assert_eq!(stream.stats().wire_bytes, encoded.len());
        assert_eq!(stream.stats().decoded_bytes, page.len(), "{encoding}");
        assert_eq!(stream.encoding(), Some("UTF-8"));
        assert!(!stream.had_decoding_errors());
        assert_eq!(
            stream.vm().eval::<String>("document.body.textContent")?,
            "한글\n&🚀"
        );
    }
    Ok(())
}

#[test]
fn bom_transport_meta_and_partial_crlf_have_stable_precedence() -> PortResult<()> {
    let transport = |charset: &str| {
        vec![(
            "CONTENT-type".to_owned(),
            format!(r#"text/html; hint="x;charset=bad"; Charset = "{charset}""#),
        )]
    };
    let source = "<!doctype html><meta charset='euc-kr'><p>한글\r\nA";
    let legacy = encoding_rs::EUC_KR.encode(source).0.into_owned();
    let utf16 = [
        vec![0xff, 0xfe],
        source.encode_utf16().flat_map(u16::to_le_bytes).collect(),
    ]
    .concat();
    for (headers, bytes, codec) in [
        (transport("UTF-8"), utf16, "UTF-16LE"),
        (
            transport("windows-1252"),
            [b"\xef\xbb\xbf".to_vec(), source.as_bytes().to_vec()].concat(),
            "UTF-8",
        ),
        (transport("utf-8"), source.as_bytes().to_vec(), "UTF-8"),
        (transport("EUC-KR"), legacy.clone(), "EUC-KR"),
        (vec![], legacy, "EUC-KR"),
    ] {
        let (mut stream, _) = job(headers, Limits::default())?;
        for part in bytes.chunks(1) {
            feed(&mut stream, part)?;
        }
        finish(&mut stream)?;
        assert_eq!(stream.encoding(), Some(codec));
        assert!(!stream.had_decoding_errors());
        assert_eq!(
            stream.vm().eval::<String>("document.body.textContent")?,
            "한글\nA"
        );
    }
    let (mut stream, _) = job(transport("utf-8"), Limits::default())?;
    feed(&mut stream, b"<!doctype html><p>\xea\xb0")?;
    finish(&mut stream)?;
    assert!(stream.had_decoding_errors());
    assert_eq!(
        stream.vm().eval::<String>("document.body.textContent")?,
        "�"
    );
    Ok(())
}

#[test]
fn sync_flush_drains_pending_output_before_the_peer_sends_more_input() -> PortResult<()> {
    for (fill, budget) in [
        (9_000, 512),
        (24_000, 64 << 10),
        (32_768, 3071),
        (98_733, 1024),
    ] {
        let page = format!(
            "<!doctype html><meta charset=utf-8><!--{}--><script>globalThis.ran=1</script>",
            "v".repeat(fill)
        );
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        let mut zlib = ZlibEncoder::new(Vec::new(), Compression::fast());
        for target in [&mut gzip as &mut dyn Write, &mut zlib] {
            target.write_all(page.as_bytes()).unwrap();
            target.flush().unwrap();
        }
        let gzip_at = gzip.get_ref().len();
        let zlib_at = zlib.get_ref().len();
        let gz = gzip.finish().unwrap();
        let deflated = zlib.finish().unwrap();
        let mut chain = brotli::CompressorWriter::new(Vec::new(), 4096, 4, 18);
        chain.write_all(&gz[..gzip_at]).unwrap();
        chain.flush().unwrap();
        let br_at = chain.get_ref().len();
        chain.write_all(&gz[gzip_at..]).unwrap();
        for (coding_name, encoded, at) in [
            ("gzip", gz, gzip_at),
            ("deflate", deflated, zlib_at),
            ("gzip, br", chain.into_inner(), br_at),
        ] {
            let limits = Limits {
                bytes_per_turn: budget,
                ..Default::default()
            };
            let (mut stream, policy) = job(coding(coding_name), limits)?;
            feed(&mut stream, &encoded[..at])?;
            assert_eq!(
                stream.stats().decoded_bytes,
                page.len(),
                "{coding_name} {fill} budget {budget}"
            );
            assert!(!stream.stats().source_ended);
            assert_eq!(stream.vm().eval::<i32>("ran")?, 1);
            feed(&mut stream, &encoded[at..])?;
            finish(&mut stream)?;
            assert_eq!(policy.inline.get(), 1);
        }
    }
    Ok(())
}

#[test]
fn each_sync_flush_starts_at_the_correct_compression_window_position() -> PortResult<()> {
    // The first member and first flush deliberately misalign the next
    // refill. No compressed tail or network End is sent until script runs.
    let prefix = b"<!doctype html><meta charset=utf-8>";
    let html = format!(
        "<!--{}--><script>globalThis.readyAt=document.readyState</script>",
        "z".repeat(45_000)
    );
    for encoding in ["gzip", "deflate", "members"] {
        let mut zlib = ZlibEncoder::new(Vec::new(), Compression::fast());
        let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
        let (mut stream, _) = job(
            coding(if encoding == "members" {
                "gzip"
            } else {
                encoding
            }),
            Limits {
                bytes_per_turn: 1024,
                ..Default::default()
            },
        )?;
        if encoding == "members" {
            feed(&mut stream, &gzip(prefix))?;
        }
        let first = if encoding == "members" {
            b"<".as_slice()
        } else {
            prefix
        };
        let second = if encoding == "members" {
            &html[1..]
        } else {
            &html
        };
        for segment in [first, second.as_bytes()] {
            let data = if encoding == "deflate" {
                zlib.write_all(segment).unwrap();
                zlib.flush().unwrap();
                std::mem::take(zlib.get_mut())
            } else {
                gz.write_all(segment).unwrap();
                gz.flush().unwrap();
                std::mem::take(gz.get_mut())
            };
            feed(&mut stream, &data)?;
        }
        assert_eq!(
            stream.stats().decoded_bytes,
            prefix.len() + html.len(),
            "{encoding}"
        );
        assert_eq!(stream.vm().eval::<String>("readyAt")?, "loading");
        let tail = if encoding == "deflate" {
            zlib.finish().unwrap()
        } else {
            gz.finish().unwrap()
        };
        feed(&mut stream, &tail)?;
        finish(&mut stream)?;
    }
    Ok(())
}

#[test]
fn sync_flush_executes_once_before_eof_then_cancels_every_late_delivery() -> PortResult<()> {
    let head = br#"<!doctype html><meta charset=utf-8><div id=box style="width:123px"></div>
        <script>
        const original = document.getElementById('box');
        const early = [document.readyState, original.offsetWidth, !!document.getElementById('tail')];
        document.writeln('<i id="inserted">', 123, '</i>');
        </script>"#;
    let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(head).unwrap();
    encoder.flush().unwrap();
    let at = encoder.get_ref().len();
    encoder.write_all(b"<div id=tail>late</div>").unwrap();
    let encoded = encoder.finish().unwrap();
    for cancelled in [false, true] {
        let (mut stream, policy) = job(coding("gzip"), Limits::default())?;
        let first = ResponsePart::Bytes(encoded[..at].to_vec());
        assert_eq!(stream.receive(ID, REQUEST, &first)?, at);
        assert_eq!(stream.vm().eval::<String>("typeof early")?, "undefined");
        assert_eq!(ready(&mut stream)?, Progress::NeedInput);
        assert!(!stream.stats().source_ended);
        assert_eq!(
            stream.vm().eval::<String>("early.join('/')")?,
            "loading/123/false"
        );
        assert_eq!(
            stream
                .vm()
                .eval::<i32>("document.querySelectorAll('#inserted').length")?,
            1
        );
        let mount = stream.vm().with_document(|doc| doc.flush())?.unwrap();
        assert!(mount.ops.iter().any(|op| matches!(op, MountOp::Create { initial, .. } if initial.frame.is_some_and(|f| f.width == 123.))));
        assert_eq!(stream.cancel(ID, REQUEST + 1), Err(PortError::Stale));
        if cancelled {
            stream.receive(ID, REQUEST, &ResponsePart::Cancelled)?;
            assert_eq!(
                stream.offer(ID, REQUEST, &encoded[at..]),
                Err(PortError::Stale)
            );
            assert_eq!(stream.finish(ID, REQUEST), Err(PortError::Stale));
            assert_eq!(stream.pump(), Err(PortError::Stale));
            assert_eq!(*policy.cancelled.borrow(), [(ID, REQUEST)]);
            assert!(
                stream
                    .vm()
                    .eval::<bool>("!document.getElementById('tail')")?
            );
        } else {
            feed(&mut stream, &encoded[at..])?;
            finish(&mut stream)?;
            assert!(stream.vm().eval::<bool>(
                "original === document.getElementById('box') && !!document.getElementById('tail')"
            )?);
            assert_eq!(policy.inline.get(), 1);
        }
    }
    Ok(())
}

#[test]
fn scheduler_backpressure_keeps_network_suffix_and_insertion_point() -> PortResult<()> {
    let limits = Limits {
        buffered: 64,
        bytes_per_turn: 7,
        scripts_per_turn: 1,
        ..Default::default()
    };
    let (mut stream, policy) = job(vec![], limits)?;
    let input = b"<!doctype html><script src=x></script><p id=sentinel>tail";
    assert_eq!(stream.offer(ID, REQUEST, input)?, input.len());
    assert_eq!(stream.pump()?, Progress::Yield);
    let Progress::Suspended(point) = ready(&mut stream)? else {
        panic!("missing script");
    };
    let rest = vec![b'x'; 900];
    let accepted = stream.offer(ID, REQUEST, &rest)?;
    assert!(accepted > 0 && accepted < rest.len());
    assert_eq!(stream.queued(), 64);
    assert_eq!(stream.capacity(), 0);
    assert_eq!(stream.offer(ID, REQUEST, &rest[accepted..])?, 0);
    for _ in 0..5 {
        assert_eq!(stream.pump()?, Progress::Suspended(point));
    }
    assert_eq!(*policy.requested.borrow(), ["x"]);
    assert_eq!(stream.stats().backpressure, 2);
    assert_eq!(stream.stats().high_water, 64);
    assert_eq!(stream.script(point)?.attributes["src"], "x");
    assert_eq!(
        stream.resolve(
            InsertionPoint {
                sequence: point.sequence + 1,
                ..point
            },
            Action::Handled
        ),
        Err(PortError::Stale)
    );
    stream.resolve(point, Action::Classic {
        source: "const before=!!document.getElementById('sentinel');document.write('<b id=once>added</b>')".into(),
        url: format!("{URL}x"),
    })?;
    assert_eq!(
        stream.resolve(point, Action::Handled),
        Err(PortError::Stale)
    );
    assert_eq!(stream.vm().eval::<String>("typeof before")?, "undefined");
    assert_eq!(ready(&mut stream)?, Progress::NeedInput);
    feed(&mut stream, &rest[accepted..])?;
    finish(&mut stream)?;
    assert_eq!(stream.stats().wire_bytes, input.len() + rest.len());
    assert_eq!(stream.stats().decoded_bytes, input.len() + rest.len());
    assert_eq!(stream.queued(), 0);
    assert!(stream.vm().eval::<bool>(
        r#"!before && document.querySelectorAll('#once').length===1 &&
        document.getElementById('once').nextElementSibling.id==='sentinel' &&
        document.getElementById('sentinel').textContent==='tail'+'x'.repeat(900)"#
    )?);
    Ok(())
}

#[test]
fn nested_external_written_script_holds_outer_insertion_position_and_resumes_once() -> PortResult<()>
{
    let page = br#"<!doctype html><body><script>
      const log=['outer']
      document.write('<b id="before"></b><script src="inner.js"><\/script><i id="after"></i>')
      log.push(String(!!document.getElementById('after')))
      document.write('<em id="again"></em>')
      log.push('return')
      </script><p id=tail></p><script>log.push('last')</script>"#;
    let (mut stream, policy) = job(vec![], Limits::default())?;
    stream.offer(ID, REQUEST, page)?;
    stream.finish(ID, REQUEST)?;
    let Progress::Suspended(point) = ready(&mut stream)? else {
        panic!("missing inner script")
    };
    assert_eq!(*policy.requested.borrow(), ["inner.js"]);
    assert_eq!(
        stream.vm().eval::<String>("log.join(',')")?,
        "outer,false,return"
    );
    assert!(stream.vm().eval::<bool>("!!document.getElementById('before') && !document.getElementById('again') && !document.getElementById('tail')")?);
    stream.resolve(
        point,
        Action::Classic {
            source: r#"log.push('inner');document.write('<div id="during"></div>')"#.into(),
            url: format!("{URL}inner.js"),
        },
    )?;
    assert_eq!(ready(&mut stream)?, Progress::Complete);
    assert!(policy.exceptions.borrow().is_empty());
    assert_eq!(
        stream.vm().eval::<String>("log.join(',')")?,
        "outer,false,return,inner,last"
    );
    assert_eq!(
        stream
            .vm()
            .eval::<String>("Array.from(document.querySelectorAll('[id]'), e=>e.id).join(',')")?,
        "before,during,after,again,tail"
    );
    Ok(())
}

#[test]
fn nested_exceptions_restore_current_script_and_do_not_repeat_execution() -> PortResult<()> {
    let (mut stream, policy) = job(vec![], Limits::default())?;
    feed(
        &mut stream,
        br#"<!doctype html><script id="outer">
      const history=['start']
      document.write('<script>history.push("nested");throw Error("inside")<\/script>')
      history.push(document.currentScript.id)
      </script><script>history.push('last');throw Error('outside')</script><p id=end>tail"#,
    )?;
    finish(&mut stream)?;
    assert_eq!(
        stream.vm().eval::<String>("history.join(',')")?,
        "start,nested,outer,last"
    );
    assert_eq!(stream.stats().exceptions, 2);
    assert_eq!(policy.exceptions.borrow().len(), 2);
    assert!(policy.exceptions.borrow()[0].contains("inside"));
    assert!(policy.exceptions.borrow()[1].contains("outside"));
    Ok(())
}

#[test]
fn nested_open_retires_the_unparsed_write_before_a_second_script_can_run() -> PortResult<()> {
    let (mut stream, policy) = job(vec![], Limits::default())?;
    let data = br#"<!doctype html><script>
      const replace='document.open();document.write("<p id=fresh>new document</p>");document.close()'
      const stale='document.open();document.write("<p id=stale>retired script</p>");document.close()'
      document.write('<script>'+replace+'<\/script><script>'+stale+'<\/script>')
    </script><script src="unreachable"></script>"#;
    stream.offer(ID, REQUEST, data)?;
    assert!(matches!(ready(&mut stream)?, Progress::Replaced { .. }));
    assert_eq!(ready(&mut stream)?, Progress::Complete);
    assert_eq!(
        policy.nested.get(),
        1,
        "no second policy consultation after document.open"
    );
    assert_eq!(policy.opened.get(), 1);
    assert!(policy.requested.borrow().is_empty());
    assert!(
        stream.vm().eval::<bool>(
            "!!document.getElementById('fresh') && !document.getElementById('stale')"
        )?
    );
    Ok(())
}

#[test]
fn replacement_retires_the_old_tail_timers_and_requests_at_a_turn_boundary() -> PortResult<()> {
    let (mut stream, policy) = job(vec![], Limits::default())?;
    let old = stream.vm().clone();
    let data = br#"<!doctype html><div id=previous></div><script>
       setTimeout(()=>{document.body.textContent='wrong'},0)
       document.open()
       document.write('<!doctype html><p id="new">fresh</p>')
       document.writeln('<script>document.write("<i id=one></i>")<\/script>')
       document.close()
       </script><section id=oldTail></section>"#;
    stream.offer(ID, REQUEST, data)?;
    assert_eq!(policy.opened.get(), 0);
    let id = DocumentId {
        generation: 4,
        ..ID
    };
    assert_eq!(
        ready(&mut stream)?,
        Progress::Replaced {
            document: id,
            request: REQUEST + 1
        }
    );
    assert_eq!(
        old.execute("throw Error('retired')"),
        Err(PortError::Closed)
    );
    assert_eq!(old.run_tasks(1_000_000), Err(PortError::Closed));
    assert_eq!(stream.offer(ID, REQUEST, b"late"), Err(PortError::Stale));
    assert_eq!(
        stream.receive(ID, REQUEST, &ResponsePart::End),
        Err(PortError::Stale)
    );
    assert_eq!(*policy.cancelled.borrow(), [(ID, REQUEST)]);
    assert_eq!(ready(&mut stream)?, Progress::Complete);
    assert_eq!(stream.document(), id);
    assert!(stream.vm().eval::<bool>(
        r#"document.getElementById('new').textContent==='fresh' &&
       !document.getElementById('oldTail') && !document.getElementById('previous') &&
       document.querySelectorAll('#one').length === 1"#
    )?);
    stream
        .vm()
        .execute("document.open();document.write('<main id=live>')")?;
    let next = DocumentId {
        generation: 5,
        ..ID
    };
    assert_eq!(
        ready(&mut stream)?,
        Progress::Replaced {
            document: next,
            request: REQUEST + 2
        }
    );
    assert_eq!(ready(&mut stream)?, Progress::NeedInput);
    stream
        .vm()
        .execute("document.writeln('continued');document.close()")?;
    assert_eq!(ready(&mut stream)?, Progress::Complete);
    assert_eq!(
        stream
            .vm()
            .eval::<String>("document.getElementById('live').textContent")?,
        "continued\n"
    );
    assert!(policy.exceptions.borrow().is_empty());
    Ok(())
}

#[test]
fn corruption_truncation_expansion_and_network_failures_never_synthesize_eof() -> PortResult<()> {
    let data = b"<!doctype html><h1>body</h1>";
    for (name, encoded) in [
        ("gzip", gzip(data)),
        ("deflate", deflate(data)),
        ("br", br(data)),
    ] {
        for damaged in [
            encoded[..encoded.len() - 1].to_vec(),
            [encoded.as_slice(), &[0xab, 0xcc, 0x21]].concat(),
        ] {
            let (mut stream, policy) = job(coding(name), Limits::default())?;
            stream.offer(ID, REQUEST, &damaged)?;
            stream.finish(ID, REQUEST)?;
            assert_eq!(ready(&mut stream), Err(PortError::Io), "{name}");
            assert_eq!(stream.pump(), Err(PortError::Stale));
            assert_eq!(*policy.cancelled.borrow(), [(ID, REQUEST)]);
        }
    }
    let (mut stream, _) = job(
        coding("gzip"),
        Limits {
            decoded: 1024,
            ..Default::default()
        },
    )?;
    stream.offer(ID, REQUEST, &gzip(&vec![b'x'; 1 << 17]))?;
    stream.finish(ID, REQUEST)?;
    assert_eq!(stream.pump(), Err(PortError::Quota));
    assert!(stream.stats().decoded_bytes <= 1024);
    let (mut stream, _) = job(
        vec![],
        Limits {
            wire: 8,
            ..Default::default()
        },
    )?;
    assert_eq!(stream.offer(ID, REQUEST, data), Err(PortError::Quota));
    assert!(matches!(
        job(coding("unknown"), Limits::default()),
        Err(PortError::Unsupported)
    ));
    let (mut stream, policy) = job(vec![], Limits::default())?;
    stream.offer(ID, REQUEST, b"<!doctype html><script src=x></script>")?;
    let Progress::Suspended(point) = ready(&mut stream)? else {
        panic!("expected script")
    };
    assert_eq!(
        stream.receive(ID, REQUEST, &ResponsePart::Failed("reset".into())),
        Err(PortError::Io)
    );
    assert_eq!(
        stream.resolve(point, Action::Handled),
        Err(PortError::Stale)
    );
    assert_eq!(stream.queued(), 0);
    assert_eq!(*policy.cancelled.borrow(), [(ID, REQUEST)]);
    Ok(())
}

#[test]
fn an_inline_write_that_inserts_a_blocking_external_script_does_not_replay_the_outer_script()
-> PortResult<()> {
    let (mut stream, policy) = job(vec![], Limits::default())?;
    let data = br#"<!doctype html><script>
      const trace=['outer']
      const inner='trace.push("inner");document.write("<scr"+"ipt src=x></scr"+"ipt>");trace.push("wait")'
      document.write('<script>'+inner+'<\/script>')
      document.write('<p id=after>after</p>')
      trace.push('released')
      </script><script>trace.push('tail')</script>"#;
    stream.offer(ID, REQUEST, data)?;
    let Progress::Suspended(point) = ready(&mut stream)? else {
        panic!("missing inner request")
    };
    assert!(
        stream
            .vm()
            .eval::<bool>("!document.getElementById('after')")?
    );
    stream.resolve(
        point,
        Action::Classic {
            source: "trace.push('external')".into(),
            url: URL.into(),
        },
    )?;
    assert_eq!(ready(&mut stream)?, Progress::NeedInput);
    finish(&mut stream)?;
    assert_eq!(
        stream.vm().eval::<String>("trace.join(',')")?,
        "outer,inner,wait,released,external,tail"
    );
    assert!(
        stream
            .vm()
            .eval::<bool>("!!document.getElementById('after')")?
    );
    assert_eq!(policy.nested.get(), 1);
    assert_eq!(policy.inline.get(), 2);
    assert!(policy.exceptions.borrow().is_empty());
    Ok(())
}

#[test]
fn loopback_gzip_server_withholds_the_tail_until_a_live_script_signals() -> PortResult<()> {
    use std::{
        io::{BufRead, BufReader, Read},
        net::{TcpListener, TcpStream},
        sync::mpsc,
        thread,
        time::Duration,
    };
    const TIMEOUT: Duration = Duration::from_secs(15);
    let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let address = server.local_addr().unwrap();
    let mut socket = TcpStream::connect_timeout(&address, TIMEOUT).unwrap();
    let (mut peer, _) = server.accept().unwrap();
    drop(server);
    for stream in [&socket, &peer] {
        stream.set_read_timeout(Some(TIMEOUT)).unwrap();
        stream.set_write_timeout(Some(TIMEOUT)).unwrap();
    }
    let (send, receive) = mpsc::sync_channel::<String>(1);
    let request = format!("GET /held HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n");
    socket.write_all(request.as_bytes()).unwrap();
    let worker = thread::spawn(move || {
        let mut input = vec![0; request.len()];
        peer.read_exact(&mut input).unwrap();
        assert_eq!(input, request.as_bytes());
        let mut payload = GzEncoder::new(Vec::new(), Compression::fast());
        payload.write_all(br#"<!doctype html><div id=box style="width:123px"></div><script>
          const url = '/signal/'+ document.getElementById('box').offsetWidth + '/' + document.readyState
          if (!document.getElementById('tail')) document.write('<img id="probe" src="'+url+'">')
          </script>"#).unwrap();
        payload.flush().unwrap();
        let head = payload.get_ref();
        let first = head.len();
        write!(peer, "HTTP/1.1 200 OK\r\nContent-Type: text/html;charset=utf-8\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n{first:x}\r\n").unwrap();
        peer.write_all(head).unwrap();
        peer.write_all(b"\r\n").unwrap();
        peer.flush().unwrap();
        assert_eq!(
            receive.recv_timeout(TIMEOUT).unwrap(),
            "/signal/123/loading"
        );
        payload
            .write_all(b"<strong id=tail>arrived</strong>")
            .unwrap();
        let body = payload.finish().unwrap();
        let tail = &body[first..];
        write!(peer, "{:x}\r\n", tail.len()).unwrap();
        peer.write_all(tail).unwrap();
        peer.write_all(b"\r\n0\r\n\r\n").unwrap();
    });
    // This fixture controls HTTP transfer framing. The document runtime
    // receives the final response headers and the compressed entity bytes.
    let mut response = BufReader::new(socket);
    let mut line = String::new();
    response.read_line(&mut line).unwrap();
    assert_eq!(line, "HTTP/1.1 200 OK\r\n");
    let mut headers = vec![];
    loop {
        line.clear();
        response.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
        let (name, value) = line.split_once(':').unwrap();
        headers.push((name.to_owned(), value.trim().to_owned()));
    }
    let policy = Rc::new(Loopback);
    struct Loopback;
    impl ScriptPort for Loopback {
        fn prepare(&self, script: &ParserScript, url: &str) -> PortResult<Action> {
            assert!(url.starts_with("http://127.0.0.1:"));
            Ok(Action::Classic {
                source: script.source.clone(),
                url: url.into(),
            })
        }
    }
    let mut stream = DocumentStream::with_scripts(
        realm(ID)?,
        REQUEST,
        &format!("http://{address}/held"),
        &headers,
        Limits {
            buffered: 11,
            bytes_per_turn: 17,
            ..Default::default()
        },
        policy,
    )?;
    let mut chunks = 0;
    loop {
        line.clear();
        response.read_line(&mut line).unwrap();
        let size = usize::from_str_radix(line.trim(), 16).unwrap();
        let mut bytes = vec![0; size];
        response.read_exact(&mut bytes).unwrap();
        let mut crlf = [0; 2];
        response.read_exact(&mut crlf).unwrap();
        assert_eq!(&crlf, b"\r\n");
        if size == 0 {
            break;
        }
        feed(&mut stream, &bytes)?;
        chunks += 1;
        if chunks == 1 {
            assert!(!stream.stats().source_ended);
            let signal = stream
                .vm()
                .eval::<String>("document.getElementById('probe').getAttribute('src')")?;
            println!("before EOF: {signal}");
            send.send(signal).unwrap();
        }
    }
    worker.join().unwrap();
    finish(&mut stream)?;
    assert_eq!(chunks, 2);
    assert_eq!(
        stream
            .vm()
            .eval::<String>("document.getElementById('tail').textContent")?,
        "arrived"
    );
    assert!(stream.stats().backpressure > 0);
    Ok(())
}
