//! One short-lived W01 parser per open, inert document. All creations,
//! adoption and character-data edits use the containing document's arena.
use super::{document::Metadata, *};
use crate::bindings::bridge;
use domport_core::html::HtmlParser;

type Parser = HtmlParser<Rc<RefCell<Document>>>;

fn advance(
    parser: &mut Parser,
    metadata: &Metadata,
    action: &str,
    input: &str,
) -> PortResult<String> {
    let id = parser.identity();
    let state = match (action, parser.state()?) {
        ("resume", ParserState::Suspended(point)) => parser.resume(point)?,
        ("write", ParserState::Suspended(outer)) => {
            parser.write(outer, input)?;
            parser.state()?
        }
        ("write", ParserState::NeedBytes) => parser.feed(id, input.as_bytes(), false)?,
        ("close", ParserState::NeedBytes) => parser.feed(id, input.as_bytes(), true)?,
        _ => return Err(PortError::Invalid),
    };
    let info = parser.metadata();
    metadata.preserve(&info);
    let doctype = info
        .doctype
        .as_ref()
        .map(|d| [&d.name, &d.public_id, &d.system_id]);
    let (point, script) = match state {
        ParserState::Suspended(point) => (point.sequence, point.script),
        _ => (0, 0),
    };
    Ok(serde_json::json!({"point":point,"script":script,"doctype":doctype}).to_string())
}

pub(super) fn install<'js>(
    ctx: &Ctx<'js>,
    port: &Object<'js>,
    doc: Rc<RefCell<Document>>,
    info: &Metadata,
) -> JsResult<()> {
    let metadata = info.clone();
    port.set(
        "htmlStream",
        Function::new(
            ctx.clone(),
            move |cx: Ctx<'js>, root: NodeId, active: bool| {
                let parser = bridge(
                    &cx,
                    HtmlParser::with_root(doc.clone(), root, Some("utf-8"), active),
                )?;
                let state = RefCell::new(parser);
                let metadata = metadata.clone();
                Function::new(cx, move |ctx: Ctx<'_>, action: String, markup: String| {
                    let result = state
                        .try_borrow_mut()
                        .map_err(|_| PortError::Busy)
                        .and_then(|mut parser| advance(&mut parser, &metadata, &action, &markup));
                    bridge(&ctx, result)
                })
            },
        )?,
    )
}
