use super::*;
use crate::{contract::*, dom::Document, html::HtmlParser};
use std::{cell::RefCell, rc::Rc};

const ID: DocumentId = DocumentId {
    surface: 32,
    generation: 5,
};
const VP: Viewport = Viewport {
    width: 390.,
    height: 800.,
    scale: 3.,
};
fn parse(text: &str) -> PortResult<Document> {
    let doc = Rc::new(RefCell::new(Document::empty(ID, VP)?));
    doc.borrow_mut()
        .set_style_base_url("https://example.test/blog/post/index.html")?;
    let mut parser = HtmlParser::new(doc.clone(), Some("UTF-8"))?;
    assert_eq!(
        parser.feed(ID, text.as_bytes(), true)?,
        ParserState::Complete
    );
    drop(parser);
    Ok(Rc::try_unwrap(doc).ok().unwrap().into_inner())
}
fn find(doc: &Document, id: &str) -> NodeId {
    doc.get_element_by_id(id).unwrap().unwrap()
}
fn val(doc: &mut Document, id: NodeId, property: &str) -> String {
    doc.computed(id, property, doc.viewport()).unwrap()
}

#[test]
fn calculated_opacity_resolves_typed_math_and_clamps_after_substitution() -> PortResult<()> {
    let mut doc = parse("<!doctype html><div id=box style='--alpha:.75'></div>")?;
    let id = find(&doc, "box");
    for (expression, expected) in [
        ("calc(0.5)", "0.5"),
        ("calc(25% + 37.5%)", "0.625"),
        ("calc((.25 + .5) / 2)", "0.375"),
        ("calc(0.5 - 1.5)", "0"),
        ("calc(90% * 2)", "1"),
        ("min(.75,.5)", "0.5"),
        ("max(20%,30%)", "0.3"),
        ("clamp(.1,.3,.7)", "0.3"),
        ("calc(var(--alpha) * 0.5)", "0.375"),
    ] {
        doc.set_style(id, "opacity", expression)?;
        assert_eq!(val(&mut doc, id, "opacity"), expected, "{expression}");
    }
    doc.set_style(id, "--alpha", ".25")?;
    assert_eq!(val(&mut doc, id, "opacity"), "0.125");
    doc.set_style(id, "--alpha", "3px")?;
    assert_eq!(val(&mut doc, id, "opacity"), "1");
    Ok(())
}

#[test]
fn calculated_opacity_rejects_dimensions_and_mixed_types_before_cascading() -> PortResult<()> {
    let mut doc = parse("<!doctype html><div id=box></div>")?;
    let id = find(&doc, "box");
    for expression in [
        "calc(2px)",
        "calc(2px - 2px + 20%)",
        "calc(25% + 0.25)",
        "(.5)",
        "min(20%, .75)",
        "calc(.5) .3",
        "calc(.5 + )",
    ] {
        let style = format!("opacity:.4; opacity:{expression}");
        doc.set_attribute(id, "style", Some(&style))?;
        assert_eq!(val(&mut doc, id, "opacity"), "0.4", "{expression}");
    }
    Ok(())
}

#[test]
fn nested_layers_use_an_implicit_final_sublayer_and_keep_the_parent_order() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        @layer first, second;
        @layer first {
            @layer left, right;
            @layer left { div {width:11px; height:12px!important; margin-top:13px; padding-left:15px!important} }
            div {width:21px; height:22px!important}
        }
        @layer second { div {left:31px;top:32px!important} }
        @layer first.right { div {left:41px;top:42px!important; padding-left:45px!important; margin-top:43px} }
        @layer first.left.reopened { div {margin-top:53px;padding-left:55px!important} }
        @layer first.left { div {margin-top:63px; padding-left:65px!important} }
    </style><div id=target></div>"#,
    )?;
    let id = find(&doc, "target");
    assert_eq!(
        [
            "width",
            "height",
            "left",
            "top",
            "margin-top",
            "padding-left"
        ]
        .map(|name| val(&mut doc, id, name)),
        ["21px", "12px", "31px", "42px", "43px", "55px"]
    );
    Ok(())
}

#[test]
fn nested_layers_keep_dotted_and_anonymous_siblings_in_order_across_sheets() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html>
        <style>@layer base.nested, overrides;
            @layer overrides { div {width:50px; height:20px!important} }
        </style><style id=owner>
            @layer base {
               @layer { div {margin-top:1px; margin-left:1px!important} }
               @layer { div {margin-top:2px; margin-left:2px!important} }
               div {width:90px; height:40px!important; padding-left:revert-layer}
               @layer nested { div {padding-left:33px} }
            }
        </style><div id=target></div>"#,
    )?;
    let id = find(&doc, "target");
    assert_eq!(
        [
            "width",
            "height",
            "margin-top",
            "margin-left",
            "padding-left"
        ]
        .map(|name| val(&mut doc, id, name)),
        ["50px", "40px", "2px", "1px", "33px"]
    );
    let owner = find(&doc, "owner");
    doc.styles_mut()?
        .edit_sheet(SheetId::Element(owner), |sheet| {
            sheet.insert_rule(
                "@layer base.late { div {width:88px; height:89px!important} }",
                1,
            )?;
            Ok(())
        })?;
    assert_eq!(val(&mut doc, id, "width"), "50px");
    assert_eq!(val(&mut doc, id, "height"), "89px");
    let mut imported = StyleSheet::at_url(
        "@import url(early.css) layer(base.nested);",
        "https://example.test/styles/site.css",
    )?;
    imported.set_import(
        0,
        StyleSheet::parse("@layer source { div {width:98px; height:99px!important} }"),
    )?;
    doc.styles_mut()?.add_sheet(imported);
    assert_eq!(val(&mut doc, id, "width"), "50px");
    assert_eq!(val(&mut doc, id, "height"), "99px");
    Ok(())
}

#[test]
fn origins_revert_specificity_layers_and_inline_important() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        @layer reset, theme;
        @layer reset { #box {color:green !important; width:10px; padding:2px} }
        @layer theme { .box {color:blue !important;width:20px; padding:4px} }
        #box { padding:revert-layer; color:white !important }
        .box, #box { margin-top:5px }
        .box { margin-top:7px; height:8px }
        :where(#box) { height:10px }
        :is(#box,.another) { border:2px solid currentColor }
    </style><div id="box" class="box" style="color:red"></div>"#,
    )?;
    let id = find(&doc, "box");
    assert_eq!(val(&mut doc, id, "width"), "20px");
    assert_eq!(val(&mut doc, id, "color"), "rgb(0, 128, 0)");
    assert_eq!(val(&mut doc, id, "border-right-color"), "rgb(0, 128, 0)");
    assert_eq!(val(&mut doc, id, "padding-left"), "4px");
    assert_eq!(val(&mut doc, id, "margin-top"), "5px");
    assert_eq!(val(&mut doc, id, "height"), "8px");
    assert_eq!(doc.offset_width(id)?, 32);
    doc.set_style_property(id, "color", "red", "IMPORTANT")?;
    assert_eq!(val(&mut doc, id, "color"), "rgb(255, 0, 0)");
    let mut user = StyleSheet::parse("div {color: purple !important; width:45px}");
    user.origin = Origin::User;
    doc.styles_mut()?.add_sheet(user);
    assert_eq!(val(&mut doc, id, "color"), "rgb(128, 0, 128)");
    doc.set_style(id, "width", "revert")?;
    assert_eq!(val(&mut doc, id, "width"), "45px");
    let mut ua = StyleSheet::parse("* {color:blue !important}");
    ua.origin = Origin::UserAgent;
    doc.styles_mut()?.add_sheet(ua);
    assert_eq!(val(&mut doc, id, "color"), "rgb(0, 0, 255)");
    Ok(())
}

#[test]
fn cycle_edges_include_fallbacks_and_inherited_values_are_already_computed() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
        :root {--Unit:12px; --initial:var(--Unit); --word: 'var(--Unit)' }
        section { --Unit:7px; --x:var(--y); --y:var(--x, 2px); --z:var(--Unit,var(--z)); --n:9;
            --usable:var(--y,var(--initial)); --empty:; --custom: A; --CUSTOM:B }
        p { width:var(--usable); height:var(--z, 21px); padding:var(--Unit) var(--initial);
            margin:var(--missing, calc(1px + var(--Unit))); color:red; color:var(--none);
            min-width:var(--n)px; border-width: var(--empty, 5px); }
    </style><section><p id=p></p></section>"#,
    )?;
    let p = find(&doc, "p");
    assert_eq!(val(&mut doc, p, "--custom"), "A");
    assert_eq!(val(&mut doc, p, "--CUSTOM"), "B");
    assert_eq!(val(&mut doc, p, "--word"), "'var(--Unit)'");
    assert_eq!(val(&mut doc, p, "--x"), "");
    assert_eq!(val(&mut doc, p, "--y"), "");
    assert_eq!(val(&mut doc, p, "--z"), "");
    assert_eq!(val(&mut doc, p, "width"), "12px");
    assert_eq!(val(&mut doc, p, "height"), "21px");
    assert_eq!(val(&mut doc, p, "padding"), "7px 12px");
    assert_eq!(val(&mut doc, p, "margin"), "8px");
    assert_eq!(val(&mut doc, p, "color"), "rgb(0, 0, 0)");
    assert_eq!(val(&mut doc, p, "min-width"), "auto");
    assert_eq!(val(&mut doc, p, "border-width"), "0px");
    Ok(())
}

#[test]
fn cssom_rule_and_declaration_changes_reach_geometry_without_dom_writes() -> PortResult<()> {
    let mut doc =
        parse("<!doctype html><style id=theme>#box {width: 50px}</style><div id=box></div>")?;
    let owner = find(&doc, "theme");
    let id = find(&doc, "box");
    let key = SheetId::Element(owner);
    assert_eq!(doc.offset_width(id)?, 50);
    let initial = doc.mutation_version();
    doc.styles_mut()?.edit_sheet(key, |s| {
        assert_eq!(s.rules().len(), 1);
        assert_eq!(s.insert_rule("?? {width:4px}", 1), Err(PortError::Syntax));
        assert_eq!(
            s.insert_rule("@import 'x.css';", 1),
            Err(PortError::Hierarchy)
        );
        assert_eq!(s.insert_rule("p{} div{}", 1), Err(PortError::Syntax));
        assert_eq!(s.delete_rule(2), Err(PortError::NotFound));
        let block = s.rule_mut(0)?.declarations_mut().unwrap();
        assert!(block.set_property("WIDTH", "75px", "important"));
        assert_eq!(block.priority("width"), "important");
        assert_eq!(block.item(0), Some("width"));
        assert!(!block.set_property("width", "100px", "high"));
        s.insert_rule("#box {width:80px}", 1)?;
        Ok(())
    })?;
    assert_eq!(doc.offset_width(id)?, 75);
    assert_eq!(doc.mutation_version(), initial);
    doc.styles_mut()?.edit_sheet(key, |sheet| {
        let block = sheet.rule_mut(0)?.declarations_mut().unwrap();
        assert_eq!(block.remove_property("width"), "75px");
        assert!(block.is_empty());
        Ok(())
    })?;
    assert_eq!(doc.offset_width(id)?, 80);
    doc.styles_mut()?.edit_sheet(key, |sheet| {
        sheet.rule_mut(1)?.set_selector_text("#other")?;
        assert!(sheet.css_text().contains("#other"));
        Ok(())
    })?;
    assert_eq!(doc.offset_width(id)?, 390);
    doc.styles_mut()?.edit_sheet(key, |sheet| {
        sheet.replace_sync("div {width: 23px}");
        Ok(())
    })?;
    assert_eq!(doc.offset_width(id)?, 23);
    let stats = doc.style_stats();
    assert_eq!(
        doc.styles_mut()?.edit_sheet(key, |sheet| {
            sheet.disabled = true;
            sheet.delete_rule(99)
        }),
        Err(PortError::NotFound)
    );
    assert_eq!(doc.offset_width(id)?, 23);
    assert_eq!(doc.style_stats(), stats);
    doc.set_text(owner, "div {width:44px}")?;
    assert_eq!(doc.offset_width(id)?, 44);
    let text = doc.first_child(owner)?.unwrap();
    doc.set_text(text, "div { width: 56px }")?;
    assert_eq!(doc.offset_width(id)?, 56);
    doc.set_attribute(owner, "media", Some("print"))?;
    assert_eq!(doc.offset_width(id)?, 390);
    doc.set_attribute(owner, "media", Some("screen"))?;
    assert_eq!(doc.offset_width(id)?, 56);
    doc.remove_child(doc.parent(owner)?.unwrap(), owner)?;
    assert_eq!(doc.offset_width(id)?, 390);
    Ok(())
}

#[test]
fn queries_are_scoped_ordered_and_include_relational_form_and_foreign_rules() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><html lang="ko-KR"><style>
        :lang(ko) > input:checked {width: 90px}
        #a:focus-visible {height:50px}
        fieldset:has(input:checked) + p {color:green}
        p::before{content:"추천";color: red;}
        linearGradient{opacity:.5}
    </style><form id=scope><fieldset disabled><legend><input id=a type=checkbox checked></legend>
    <input id=b required></fieldset><p id=c class="tag.one" data-cat="Home Featured"></p></form>
    <svg><linearGradient id="svg" viewBox="x"/></svg><p class="tag.one"></p>"#,
    )?;
    let [scope, a, b, c, svg] = ["scope", "a", "b", "c", "svg"].map(|id| find(&doc, id));
    let root = doc.document_node();
    assert_eq!(
        doc.query_selector_all(
            scope,
            r#":scope > p.tag\.one, input:is(:checked, :required), p[data-cat~="featured" i]"#
        )?,
        vec![a, b, c]
    );
    assert_eq!(
        doc.query_selector_all(scope, ":scope")?,
        Vec::<NodeId>::new()
    );
    assert_eq!(
        doc.query_selector(root, ":scope > body > form")?,
        Some(scope)
    );
    assert_eq!(
        doc.query_selector_all(root, "::before")?,
        Vec::<NodeId>::new()
    );
    assert!(doc.matches(a, ":enabled:checked:lang(ko)")?);
    assert!(doc.matches(b, ":disabled:required")?);
    assert!(doc.matches(svg, "linearGradient[viewBox]")?);
    assert!(!doc.matches(svg, "lineargradient[viewbox]")?);
    assert_eq!(doc.closest(a, "form")?, Some(scope));
    assert_eq!(doc.closest(scope, ":scope")?, Some(scope));
    assert_eq!(
        doc.query_selector_all(root, "input, :unknown-state"),
        Err(PortError::Syntax)
    );
    assert_eq!(val(&mut doc, a, "width"), "90px");
    assert_eq!(val(&mut doc, c, "color"), "rgb(0, 128, 0)");
    assert_eq!(
        doc.pseudo_style(c, "::before")?.get("color"),
        "rgb(255, 0, 0)"
    );
    doc.styles_mut()?.set_state(a, "checked", Some(false));
    assert_eq!(val(&mut doc, c, "color"), "rgb(0, 0, 0)");
    doc.styles_mut()?.set_state(a, "focus-visible", Some(true));
    assert_eq!(val(&mut doc, a, "height"), "50px");
    assert_eq!(val(&mut doc, svg, "opacity"), "0.5");
    Ok(())
}

#[test]
fn responsive_conditions_logical_edges_and_used_lengths_update_after_rotation() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html><style>
      html {font-size:20px}
      article {font-size: 125%; direction: rtl; margin-inline: 7px 9px;
         padding-block: 4px 6px; width: calc(100% - 2rem); height: clamp(10px,2em,70px);}
      @supports (display:grid) and selector(:has(div)) {
        @media screen and (min-width: 40em) and (orientation:landscape) {
          article{display:grid; width: min(50vw, 25rem)}
        }
      }
      @supports (unknown-value:bogus){article{width:1px}}
      @media (prefers-color-scheme:dark){article{background:#222}}
    </style><article id=x></article>"#,
    )?;
    let id = find(&doc, "x");
    assert_eq!(val(&mut doc, id, "margin-left"), "9px");
    assert_eq!(val(&mut doc, id, "margin-right"), "7px");
    assert_eq!(val(&mut doc, id, "font-size"), "25px");
    assert_eq!(val(&mut doc, id, "height"), "50px");
    assert_eq!(doc.offset_width(id)?, 350);
    let landscape = Viewport {
        height: 390.,
        width: 800.,
        scale: 3.,
    };
    doc.resize(landscape)?;
    assert_eq!(val(&mut doc, id, "display"), "grid");
    assert_eq!(doc.offset_width(id)?, 400);
    let dark = MediaOptions {
        dark: true,
        ..Default::default()
    };
    doc.styles_mut()?.set_media(dark);
    assert_eq!(val(&mut doc, id, "background-color"), "rgb(34, 34, 34)");
    assert!(dark.matches(
        "(400px < width <= 800px) and (resolution: 3dppx)",
        landscape
    ));
    assert!(!dark.matches("print, (width >= 801px)", landscape));
    assert!(dark.matches("not print", landscape));
    Ok(())
}

#[test]
fn import_and_external_urls_stay_bound_to_their_own_stylesheet_in_tree_order() -> PortResult<()> {
    let mut doc = parse(
        r#"<!doctype html>
        <style id=first>.hero {background-image:url(first.png)}</style>
        <base href="/assets/"><style id=after>.hero {mask-image:url("mask.png")}</style>
        <link rel=stylesheet id=a href=a.css><link rel=stylesheet id=b href=b.css>
        <div id=box class=hero></div>"#,
    )?;
    let [a, b, id] = ["a", "b", "box"].map(|id| find(&doc, id));
    assert_eq!(
        val(&mut doc, id, "background-image"),
        r#"url("https://example.test/blog/post/first.png")"#
    );
    assert_eq!(
        val(&mut doc, id, "mask-image"),
        r#"url("https://example.test/assets/mask.png")"#
    );
    let mut earlier = StyleSheet::at_url(
        r#"@import url(../nested/base.css) screen; .hero{width: 88px}"#,
        "https://cdn.example.test/css/theme/a.css",
    )?;
    assert_eq!(
        earlier.import_url(0)?.as_str(),
        "https://cdn.example.test/css/nested/base.css"
    );
    earlier.set_import(
        0,
        StyleSheet::at_url(
            ".hero{background-image:url('../img/hero.webp')}",
            "https://redirect.test/fonts/theme/base.css",
        )?,
    )?;
    let later = StyleSheet::at_url(".hero{width:99px}", "https://example.test/assets/b.css")?;
    doc.styles_mut()?.attach_link(ID, b, later)?;
    doc.styles_mut()?.attach_link(ID, a, earlier)?;
    assert_eq!(doc.offset_width(id)?, 99);
    assert_eq!(
        val(&mut doc, id, "background-image"),
        r#"url("https://redirect.test/fonts/img/hero.webp")"#
    );
    let head = doc.parent(a)?.unwrap();
    doc.insert_before(head, b, Some(a))?;
    assert_eq!(doc.offset_width(id)?, 88);
    doc.set_attribute(a, "disabled", Some(""))?;
    assert_eq!(doc.offset_width(id)?, 99);
    assert_eq!(
        doc.styles_mut()?.attach_link(
            DocumentId {
                generation: 4,
                ..ID
            },
            a,
            StyleSheet::default()
        ),
        Err(PortError::Stale)
    );
    Ok(())
}

#[test]
fn cssom_declarations_recover_after_bad_values_and_preserve_quoted_semicolons() {
    let mut block = DeclarationBlock::parse(
        r#"--X:'left;right'; margin: 1px; width:10px !important; width:20px; height:bogus; display:grid; unknown-field:value; color:#aabbcc"#,
    );
    assert_eq!(block.get("--X"), "'left;right'");
    assert_eq!(block.get("--x"), "");
    assert_eq!(block.get("WIDTH"), "10px");
    assert_eq!(block.get("height"), "");
    assert_eq!(block.get("unknown-field"), "");
    assert_eq!(block.get("display"), "grid");
    assert_eq!(DeclarationBlock::parse(&block.serialize()), block);
    assert!(!block.set("width", "12px; color: purple"));
    assert!(!block.set("color", "red !important"));
    assert!(!block.set("width", "-10px"));
    assert!(block.set_css_text("padding: 1px 2px; font-weight:bold"));
    assert_eq!(block.len(), 2);
    assert_eq!(block.get("font-weight"), "bold");
}

#[test]
fn cssom_shorthand_updates_replace_overlapping_longhands_but_leave_other_sides_live()
-> PortResult<()> {
    let mut doc = parse(
        "<!doctype html><div id=box style='margin:1px 2px !important; margin-left:8px; width:20px'></div>",
    )?;
    let id = find(&doc, "box");
    assert_eq!(doc.style(id, "margin-left")?, "2px");
    assert_eq!(
        doc.inline_style(id).unwrap().priority("margin-left"),
        "important"
    );
    doc.set_style(id, "margin-left", "5px")?;
    assert_eq!(doc.style(id, "margin-left")?, "5px");
    assert_eq!(doc.style(id, "margin-top")?, "1px");
    assert_eq!(doc.style(id, "margin")?, "");
    assert_eq!(val(&mut doc, id, "margin"), "1px 2px 1px 5px");
    doc.set_style(id, "margin", "9px 6px")?;
    assert_eq!(doc.style(id, "margin-left")?, "6px");
    assert_eq!(doc.style(id, "margin")?, "9px 6px");
    doc.set_style(id, "margin-right", "")?;
    assert_eq!(doc.style(id, "margin-right")?, "");
    assert_eq!(doc.style(id, "margin-bottom")?, "9px");
    assert_eq!(val(&mut doc, id, "margin-right"), "0px");
    assert_eq!(doc.offset_width(id)?, 20);
    Ok(())
}
