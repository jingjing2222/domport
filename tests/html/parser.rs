use crate::contract::*;
use crate::dom::{Document, MutationKind};
use crate::html::{HtmlParser, parse_fragment};
use std::{cell::RefCell, rc::Rc};

const ID: DocumentId = DocumentId {
    surface: 42,
    generation: 8,
};
const VP: Viewport = Viewport {
    width: 360.,
    height: 640.,
    scale: 2.,
};
type Access = Rc<RefCell<Document>>;

fn empty() -> Access {
    Rc::new(RefCell::new(Document::empty(ID, VP).unwrap()))
}

fn markup(d: &Document, root: NodeId) -> String {
    let node = d.node_ref(root).unwrap();
    let inner = node
        .children
        .iter()
        .map(|&id| markup(d, id))
        .collect::<String>();
    match &node.kind {
        NodeKind::Element(tag) => format!("<{tag}>{inner}</{tag}>"),
        NodeKind::Comment(data) => format!("<!--{data}-->"),
        NodeKind::Text(data) => data.clone(),
        NodeKind::Document | NodeKind::Fragment => inner,
    }
}

#[test]
fn script_suspends_the_tree_builder_before_later_nodes_and_reenters_in_order() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    let html = "<!doctype html><body><p id=first>한글 &amp; A</p><script>one()</script><b id=last>later</b>";
    let ParserState::Suspended(outer) = parser.feed(ID, html.as_bytes(), true)? else {
        panic!()
    };
    assert_eq!(parser.script(outer)?.source, "one()");
    assert_eq!(d.borrow().get_element_by_id("last")?, None);
    assert_eq!(parser.feed(ID, b"unexpected", false), Err(PortError::Busy));
    parser.write(outer, "<span id=wri")?;
    parser.write(outer, "tten>1<script>two()</script>3</span>")?;
    let ParserState::Suspended(inner) = parser.state()? else {
        panic!()
    };
    assert_ne!(inner, outer);
    assert_eq!(parser.script(inner)?.source, "two()");
    let written = d.borrow().get_element_by_id("written")?.unwrap();
    assert_eq!(d.borrow().text_content(written)?, "1two()");
    parser.write(inner, "<i>2</i>")?;
    assert_eq!(parser.resume(inner)?, ParserState::Suspended(outer));
    assert_eq!(parser.resume(inner), Err(PortError::Stale));
    assert_eq!(d.borrow().text_content(written)?, "1two()23");
    assert_eq!(d.borrow().get_element_by_id("last")?, None);
    assert_eq!(parser.resume(outer)?, ParserState::Complete);
    assert!(d.borrow().get_element_by_id("last")?.is_some());
    assert_eq!(parser.write(outer, "<i>bad</i>"), Err(PortError::Stale));
    assert_eq!(
        markup(&d.borrow(), d.borrow().document_node()),
        "<html><head></head><body><p>한글 & A</p><script>one()</script><span>1<script>two()</script><i>2</i>3</span><b>later</b></body></html>"
    );
    Ok(())
}

type Schedule = (String, Vec<(String, String)>, String);

fn parse_schedule(parts: &[&[u8]], header: Option<&str>) -> PortResult<Schedule> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), header)?;
    let mut pauses = vec![];
    for (i, bytes) in parts.iter().enumerate() {
        let mut state = parser.feed(ID, bytes, i + 1 == parts.len())?;
        while let ParserState::Suspended(point) = state {
            pauses.push((
                parser.script(point)?.source,
                markup(&d.borrow(), d.borrow().document_node()),
            ));
            state = parser.resume(point)?;
        }
    }
    assert_eq!(parser.state()?, ParserState::Complete);
    let html = markup(&d.borrow(), d.borrow().document_node());
    Ok((html, pauses, parser.encoding().unwrap().into()))
}

#[test]
fn all_boundaries_preserve_crlf_comments_entities_utf8_and_script_observations() -> PortResult<()> {
    let html = "<!doctype html><!--alpha--><html lang=ko><head><meta charset=utf-8><script>head()</script></head><body><p>가\r\n나&amp;;&#x1f338;\u{feff}</p><script>let s='한글';</script><b>뒤</b></body></html>";
    let bytes = html.as_bytes();
    let expected = parse_schedule(&[bytes], None)?;
    assert!(expected.0.contains("<p>가\n나&;🌸\u{feff}</p>"));
    assert_eq!(expected.1.len(), 2);
    assert!(!expected.1[0].1.contains("<body>"));
    assert!(!expected.1[1].1.contains("뒤"));
    for i in 0..=bytes.len() {
        let (a, b) = bytes.split_at(i);
        assert_eq!(parse_schedule(&[a, b], None)?, expected, "split {i}");
    }
    assert_eq!(
        parse_schedule(&bytes.chunks(1).collect::<Vec<_>>(), None)?,
        expected
    );
    Ok(())
}

#[test]
fn bom_overrides_transport_and_transport_overrides_meta_with_split_decoding() -> PortResult<()> {
    let html = "<meta charset=windows-1252><p>가🌸</p>";
    let utf16: Vec<u8> = [0xfe, 0xff]
        .into_iter()
        .chain(html.encode_utf16().flat_map(u16::to_be_bytes))
        .collect();
    let (tree, _, encoding) =
        parse_schedule(&utf16.chunks(1).collect::<Vec<_>>(), Some("windows-1252"))?;
    assert!(tree.contains("가🌸"));
    assert_eq!(encoding, "UTF-16BE");
    let utf8 = [b"\xef\xbb\xbf".as_slice(), html.as_bytes()].concat();
    assert_eq!(
        parse_schedule(&utf8.chunks(1).collect::<Vec<_>>(), Some("windows-1252"))?.0,
        tree
    );
    assert_eq!(parse_schedule(&[html.as_bytes()], Some("utf-8"))?.0, tree);

    let (bytes,_,errors) = encoding_rs::EUC_KR.encode("<!--<meta charset=utf-8>--><meta content='text/html; charset=EUC-KR' http-equiv='content-type'><p>한글</p>");
    assert!(!errors);
    let (tree, _, encoding) = parse_schedule(&bytes.chunks(1).collect::<Vec<_>>(), None)?;
    assert!(tree.contains("<p>한글</p>"));
    assert_eq!(encoding, "EUC-KR");
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), Some("UTF-8"))?;
    parser.feed(ID, b"<p>\xe2\x82", true)?;
    assert!(parser.had_decoding_errors());
    assert_eq!(d.borrow().text_content(d.borrow().body()?)?, "\u{fffd}");
    Ok(())
}

#[test]
fn foster_parenting_template_inertness_foreign_attributes_and_duplicate_metadata() -> PortResult<()>
{
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    let html = "<!doctype html><body><table>before<tr><td>A<td>B</table><template id=t><em>one</em><script>never()</script></template><svg id=s viewBox='0 0 12 12'><linearGradient/></svg><p id=first id=second>ok";
    assert_eq!(
        parser.feed(ID, html.as_bytes(), true)?,
        ParserState::Complete
    );
    let d = d.borrow();
    let body = d.body()?;
    let tree = markup(&d, body);
    assert!(
        tree.starts_with("<body>before<table><tbody><tr><td>A</td><td>B</td></tr></tbody></table>"),
        "{tree}"
    );
    let template = d.get_element_by_id("t")?.unwrap();
    let info = parser.metadata();
    assert_eq!(info.doctype.as_ref().unwrap().name, "html");
    assert_eq!(info.quirks, Some(html5ever::tree_builder::NoQuirks));
    let contents = info.templates[&template];
    assert!(d.children(template)?.is_empty());
    assert!(!d.is_connected(contents)?);
    assert_eq!(markup(&d, contents), "<em>one</em><script>never()</script>");
    assert!(
        info.inert_scripts
            .contains(&d.last_child(contents)?.unwrap())
    );
    let svg = d.get_element_by_id("s")?.unwrap();
    assert_eq!(info.namespaces[&svg], "http://www.w3.org/2000/svg");
    assert_eq!(d.node_ref(svg)?.attributes["viewBox"], "0 0 12 12");
    assert!(tree.contains("<linearGradient>"));
    assert!(
        info.duplicates
            .contains(&d.get_element_by_id("first")?.unwrap())
    );
    assert!(d.get_element_by_id("second")?.is_none());
    assert!(info.parse_errors > 0);
    Ok(())
}

#[test]
fn fragment_contexts_and_inner_html_scripts_are_inert() -> PortResult<()> {
    let d = Rc::new(RefCell::new(Document::new(ID, VP)?));
    for (tag, source, expected) in [
        ("table", "<tr><td>A", "<tbody><tr><td>A</td></tr></tbody>"),
        ("tr", "<td>A<td>B", "<td>A</td><td>B</td>"),
        ("textarea", "<b>&amp;", "<b>&"),
        ("style", "<b>&amp;", "<b>&amp;"),
        (
            "select",
            "<option>first<option>second",
            "<option>first</option><option>second</option>",
        ),
        (
            "div",
            "<script>never()</script><em>tail</em>",
            "<script>never()</script><em>tail</em>",
        ),
    ] {
        let context = d.borrow_mut().create_element(tag)?;
        let fragment = parse_fragment(d.clone(), context, source)?;
        assert_eq!(
            markup(&d.borrow(), fragment.root),
            expected,
            "context {tag}"
        );
        assert!(!d.borrow().is_connected(fragment.root)?);
        if tag == "div" {
            assert_eq!(fragment.metadata.inert_scripts.len(), 1);
        }
    }
    assert!(d.borrow_mut().flush()?.is_none());
    Ok(())
}

#[test]
fn parser_text_joins_across_chunks_and_observers_keep_their_old_values() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), Some("utf-8"))?;
    parser.feed(ID, b"<p>a", false)?;
    parser.feed(ID, "한".as_bytes(), false)?;
    parser.feed(ID, b"b", false)?;
    parser.feed(ID, b"c", true)?;
    let mut d = d.borrow_mut();
    let p = d.first_child(d.body()?)?.unwrap();
    assert_eq!(d.children(p)?.len(), 1);
    let text = d.first_child(p)?.unwrap();
    let changes = d.take_mutations();
    d.set_text(text, "replaced")?;
    let snapshots = changes
        .iter()
        .filter_map(|m| match &m.kind {
            MutationKind::CharacterDataAppend(delta) => {
                Some((delta.old_value(), delta.value(), delta.appended()))
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(
        snapshots,
        [
            ("a".into(), "a한".into(), "한".into()),
            ("a한".into(), "a한b".into(), "b".into()),
            ("a한b".into(), "a한bc".into(), "c".into()),
        ]
    );
    Ok(())
}

#[test]
fn cancellation_or_replacement_cannot_consume_stale_network_or_write_events() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    let next = DocumentId {
        generation: ID.generation + 1,
        ..ID
    };
    assert_eq!(parser.feed(next, b"<p>", false), Err(PortError::Stale));
    let ParserState::Suspended(point) =
        parser.feed(ID, b"<body>first<script>x</script>tail", false)?
    else {
        panic!()
    };
    parser.cancel(next);
    assert_eq!(parser.state()?, ParserState::Suspended(point));
    parser.cancel(ID);
    assert_eq!(parser.resume(point), Err(PortError::Stale));
    assert_eq!(parser.write(point, "bad"), Err(PortError::Stale));
    assert_eq!(parser.feed(ID, b"bad", true), Err(PortError::Stale));
    assert_eq!(d.borrow().text_content(d.borrow().body()?)?, "firstx");

    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    parser.feed(ID, b"<p>original", false)?;
    *d.borrow_mut() = Document::empty(next, VP)?;
    assert_eq!(parser.feed(ID, b"<p>bad", true), Err(PortError::Stale));
    assert!(d.borrow().document_element()?.is_none());
    Ok(())
}

#[test]
fn token_port_observes_only_consumed_input_and_stops_on_failure() -> PortResult<()> {
    struct Tokens(Rc<RefCell<Vec<HtmlToken>>>);
    impl TokenPort for Tokens {
        fn emit(&mut self, doc: DocumentId, token: HtmlToken) -> PortResult<()> {
            assert_eq!(doc, ID);
            if matches!(&token, HtmlToken::Start(name,_) if name=="stop") {
                return Err(PortError::Denied);
            }
            self.0.borrow_mut().push(token);
            Ok(())
        }
    }
    let d = empty();
    let log: Rc<RefCell<Vec<HtmlToken>>> = Rc::default();
    let mut parser =
        HtmlParser::new(d.clone(), None)?.observe_tokens(Box::new(Tokens(log.clone())));
    let ParserState::Suspended(p) = parser.feed(
        ID,
        b"<!doctype html><body><script>x</script><b>tail</b>",
        true,
    )?
    else {
        panic!()
    };
    assert_eq!(log.borrow().last(), Some(&HtmlToken::End("script".into())));
    parser.resume(p)?;
    assert_eq!(log.borrow().last(), Some(&HtmlToken::Eof));
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?.observe_tokens(Box::new(Tokens(log)));
    assert_eq!(
        parser.feed(ID, b"<body>before<stop>after", true),
        Err(PortError::Denied)
    );
    assert_eq!(d.borrow().text_content(d.borrow().body()?)?, "before");
    Ok(())
}

#[test]
fn malformed_markup_and_foreign_content_survive_single_byte_feeds() -> PortResult<()> {
    for source in [
        "",
        "<!doctype html><b><p>alpha</b>beta</p>",
        "<!-- an unclosed comment",
        "<table>X<tr><td>one<td>two</table>tail",
        "<table><b>alpha<tr><td>beta</b></td></tr></table>",
        "<body><p id=first><p id=second><form><form><input></form>",
        "<plaintext>unclosed &amp; <b>",
        "<textarea>\r\nA&amp;B</textarea>",
        "<div><svg><g><![CDATA[<x>]]></g><foreignObject><p>X</p></foreignObject></svg></div>",
        "<math><annotation-xml encoding='text/html'><div>x</div></annotation-xml></math>",
        "<table><template><template><table>x</table></template></template></table>",
        "<script>if(a < b) console.log('&amp;')</ScRiPt ><b>end</b>",
        "<script>unterminated",
        "<div data-x='&eacute;' data-y='\0'><!--a--!><b>\u{1f604}</b>",
        "<img src=x /><custom-widget attr=value/><!invalid>",
    ] {
        let bytes = source.as_bytes();
        let expected = parse_schedule(&[bytes], None)?;
        let parts = bytes
            .chunks(1)
            .chain(std::iter::once(&[][..]))
            .collect::<Vec<_>>();
        assert_eq!(parse_schedule(&parts, None)?, expected, "source {source}");
    }
    Ok(())
}

#[test]
fn insertion_point_can_finish_a_tag_and_entity_from_the_response() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    let ParserState::Suspended(point) =
        parser.feed(ID, b"<body><script></script>amp;</span>", false)?
    else {
        panic!()
    };
    parser.write(point, "<span>abc&")?;
    assert_eq!(parser.resume(point)?, ParserState::NeedBytes);
    assert_eq!(d.borrow().text_content(d.borrow().body()?)?, "abc&");
    assert_eq!(parser.feed(ID, b"", true)?, ParserState::Complete);
    assert_eq!(parser.feed(ID, b"", true), Err(PortError::Closed));
    Ok(())
}

#[test]
fn visible_body_can_mount_while_the_response_is_open() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), None)?;
    assert_eq!(
        parser.feed(
            ID,
            b"<body><div id=first style='width:123px;height:40px'></div>",
            false
        )?,
        ParserState::NeedBytes
    );
    let id = d.borrow().get_element_by_id("first")?.unwrap();
    let batch = d.borrow_mut().flush()?.unwrap();
    assert!(
        matches!(&batch.ops[..],[MountOp::Create{id:node,initial,..},MountOp::Insert{..}] if id==*node && initial.frame.unwrap().width==123.)
    );
    d.borrow_mut().ack(ID.generation, batch.revision, true)?;
    assert_eq!(parser.feed(ID, b"</body>", true)?, ParserState::Complete);
    assert!(d.borrow_mut().flush()?.is_none());
    Ok(())
}

#[test]
fn fragment_preserves_foreign_context_and_stays_detached_until_explicitly_inserted()
-> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), Some("utf-8"))?;
    parser.feed(ID, b"<body><svg id=icon></svg>", true)?;
    let svg = d.borrow().get_element_by_id("icon")?.unwrap();
    let fragment = parser.fragment(svg, "<linearGradient id=fill/>")?;
    let tag = d.borrow().first_child(fragment.root)?.unwrap();
    assert_eq!(
        fragment.metadata.namespaces[&tag],
        "http://www.w3.org/2000/svg"
    );
    assert_eq!(
        d.borrow().node(tag)?.kind,
        NodeKind::Element("linearGradient".into())
    );
    assert!(!d.borrow().is_connected(tag)?);
    d.borrow_mut().append_child(svg, fragment.root)?;
    assert!(d.borrow().is_connected(tag)?);
    Ok(())
}

#[test]
fn mathml_fragment_context_uses_the_current_annotation_encoding() -> PortResult<()> {
    let d = empty();
    let mut parser = HtmlParser::new(d.clone(), Some("utf-8"))?;
    parser.feed(
        ID,
        b"<math><annotation-xml id=ctx encoding='text/html'></annotation-xml></math>",
        true,
    )?;
    let context = d.borrow().get_element_by_id("ctx")?.unwrap();
    for (encoding, html) in [
        (Some("text/html"), true),
        (Some("Application/XHTML+XML"), true),
        (Some("text/html;charset=UTF-8"), false),
        (Some("image/svg+xml"), false),
        (None, false),
    ] {
        d.borrow_mut()
            .set_attribute(context, "encoding", encoding)?;
        let fragment = parser.fragment(context, "<custom-element>child</custom-element>")?;
        let tag = d.borrow().first_child(fragment.root)?.unwrap();
        assert_eq!(
            fragment.metadata.namespaces.get(&tag).map(String::as_str),
            if html {
                None
            } else {
                Some("http://www.w3.org/1998/Math/MathML")
            },
            "encoding {encoding:?}"
        );
    }
    Ok(())
}
