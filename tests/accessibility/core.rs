use super::*;

fn document() -> PortResult<Document> {
    Document::new(
        DocumentId {
            surface: 16,
            generation: 4,
        },
        Viewport {
            width: 320.,
            height: 640.,
            scale: 2.,
        },
    )
}
fn element(
    doc: &mut Document,
    parent: NodeId,
    tag: &str,
    attrs: &[(&str, &str)],
) -> PortResult<NodeId> {
    let node = doc.create_element(tag)?;
    doc.set_style(node, "width", "190px")?;
    doc.set_style(node, "height", "38px")?;
    for (key, value) in attrs {
        doc.set_attribute(node, key, Some(value))?;
    }
    doc.append_child(parent, node)?;
    Ok(node)
}
fn flush(doc: &mut Document) -> PortResult<()> {
    if let Some(batch) = doc.flush()? {
        doc.ack(4, batch.revision, true)?;
    }
    Ok(())
}
fn request(doc: &Document, tree: &Tree, id: NodeId) -> Request {
    Request {
        document: doc.identity(),
        revision: doc.applied_revision(),
        sequence: tree.sequence,
        node: id,
        action: action::ACTIVATE,
        monotonic_ns: 12,
    }
}

#[test]
fn logical_order_and_actions_survive_view_flattening() -> PortResult<()> {
    let mut doc = document()?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    doc.set_native_scroll(true)?;
    let body = doc.body()?;
    let heading = element(
        &mut doc,
        body,
        "h1",
        &[("id", "page"), ("aria-label", "Reader")],
    )?;
    let target = element(
        &mut doc,
        body,
        "div",
        &[
            ("role", "button"),
            ("aria-pressed", "true"),
            ("aria-labelledby", "page page"),
            ("aria-label", "fallback"),
        ],
    )?;
    let child = element(&mut doc, target, "div", &[])?;
    let disabled = element(
        &mut doc,
        body,
        "button",
        &[("disabled", ""), ("aria-label", "Later")],
    )?;
    let hidden = element(&mut doc, body, "div", &[("aria-hidden", "true")])?;
    element(&mut doc, hidden, "button", &[("aria-label", "Never read")])?;
    flush(&mut doc)?;
    let first = tree.snapshot(&mut doc, &mut editors, Ok)?.unwrap();
    assert_eq!(&first[..4], b"DPA1");
    assert_eq!(
        tree.entries.iter().map(|x| x.node).collect::<Vec<_>>(),
        [heading, target, disabled]
    );
    assert_eq!(tree.entries[1].name, "Reader");
    assert_eq!(tree.entries[1].view, Some(target));
    assert_ne!(tree.entries[1].flags & state::PRESSED, 0);
    let stale = request(&doc, &tree, target);
    tree.validate(&doc, &editors, stale)?;
    assert_eq!(
        tree.validate(&doc, &editors, request(&doc, &tree, disabled)),
        Err(PortError::Denied)
    );
    assert!(tree.snapshot(&mut doc, &mut editors, Ok)?.is_none());
    doc.set_style(target, "display", "contents")?;
    doc.set_style(child, "transform", "translateX(12px)")?;
    flush(&mut doc)?;
    assert_eq!(tree.validate(&doc, &editors, stale), Err(PortError::Stale));
    assert!(tree.snapshot(&mut doc, &mut editors, Ok)?.is_some());
    assert_eq!(tree.entries[1].view, None);
    assert_eq!(tree.entries[1].node, target);
    assert_eq!(tree.entries[1].frame, doc.bounding_rect(child)?);
    tree.validate(&doc, &editors, request(&doc, &tree, target))?;
    doc.remove_child(body, target)?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(
        tree.validate(&doc, &editors, request(&doc, &tree, target)),
        Err(PortError::Stale)
    );
    Ok(())
}

#[test]
fn explicit_labels_descriptions_dynamic_checks_and_secure_redaction() -> PortResult<()> {
    let mut doc = document()?;
    let body = doc.body()?;
    let label = element(&mut doc, body, "label", &[("for", "username")])?;
    let text = doc.create_text("  User   name  ")?;
    doc.append_child(label, text)?;
    let note = element(&mut doc, body, "span", &[("id", "note"), ("hidden", "")])?;
    let detail = doc.create_text("This is help")?;
    doc.append_child(note, detail)?;
    let field = element(
        &mut doc,
        body,
        "input",
        &[
            ("id", "username"),
            ("placeholder", "Wrong"),
            ("required", ""),
            ("aria-describedby", "note"),
        ],
    )?;
    let secure = element(
        &mut doc,
        body,
        "input",
        &[
            ("aria-label", "Passcode"),
            ("type", "password"),
            ("value", "private-token"),
        ],
    )?;
    let check = element(
        &mut doc,
        body,
        "input",
        &[("type", "checkbox"), ("aria-label", "Subscribe")],
    )?;
    flush(&mut doc)?;
    let mut editors = Editors::default();
    editors.plan(&doc, Ok)?;
    let mut tree = Tree::default();
    let bytes = tree.snapshot(&mut doc, &mut editors, Ok)?.unwrap();
    assert!(!bytes.windows(13).any(|word| word == b"private-token"));
    assert_eq!(
        tree.entries.iter().map(|row| row.node).collect::<Vec<_>>(),
        [field, secure, check]
    );
    assert_eq!(tree.entries[0].name, "User name");
    assert_eq!(tree.entries[0].hint, "This is help");
    assert_eq!(tree.entries[0].flags & state::REQUIRED, state::REQUIRED);
    assert_eq!(tree.entries[1].value, "");
    assert_eq!(tree.entries[1].flags & state::SECURE, state::SECURE);
    // A role update must never make a password observable, even if
    // the page supplies a second representation of it for accessibility.
    doc.set_attribute(secure, "role", Some("textbox"))?;
    doc.set_attribute(secure, "aria-label", Some("New passcode"))?;
    doc.set_attribute(secure, "aria-valuetext", Some("private-token"))?;
    flush(&mut doc)?;
    let updated = tree.snapshot(&mut doc, &mut editors, Ok)?.unwrap();
    assert!(!updated.windows(13).any(|word| word == b"private-token"));
    assert_eq!(tree.entries[1].node, secure);
    assert_eq!(tree.entries[1].name, "New passcode");
    assert_eq!(tree.entries[1].value, "");
    assert_eq!(tree.entries[1].flags & state::SECURE, state::SECURE);
    let old = request(&doc, &tree, check);
    doc.set_control_checked(check, true)?;
    editors.write(&doc, field, "Reader")?;
    flush(&mut doc)?;
    assert_eq!(tree.validate(&doc, &editors, old), Err(PortError::Stale));
    let failed = tree.snapshot::<()>(&mut doc, &mut editors, |_| Err(PortError::Quota));
    assert_eq!(failed, Err(PortError::Quota));
    assert!(tree.snapshot(&mut doc, &mut editors, Ok)?.is_some());
    assert_eq!(tree.entries[0].value, "Reader");
    assert_ne!(tree.entries[2].flags & state::CHECKED, 0);
    Ok(())
}

#[test]
fn visible_children_can_override_css_visibility_but_not_subtree_exclusions() -> PortResult<()> {
    let mut doc = document()?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    let body = doc.body()?;
    let outer = element(&mut doc, body, "div", &[("aria-label", "Hidden")])?;
    doc.set_style(outer, "visibility", "hidden")?;
    let inherited = element(&mut doc, outer, "button", &[("aria-label", "Inherits")])?;
    let inner = element(&mut doc, outer, "button", &[("aria-label", "Read me")])?;
    doc.set_style(inner, "visibility", "visible")?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(
        tree.entries.iter().map(|e| e.node).collect::<Vec<_>>(),
        [inner]
    );
    assert_eq!(tree.entries[0].name, "Read me");
    tree.validate(&doc, &editors, request(&doc, &tree, inner))?;
    doc.set_attribute(outer, "aria-hidden", Some("true"))?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert!(tree.entries.is_empty());
    doc.set_attribute(outer, "aria-hidden", None)?;
    doc.set_style(outer, "display", "none")?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert!(tree.entries.is_empty());
    doc.set_style(outer, "display", "block")?;
    doc.set_style(outer, "visibility", "visible")?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(
        tree.entries.iter().map(|e| e.node).collect::<Vec<_>>(),
        [outer, inherited, inner]
    );
    Ok(())
}

#[test]
fn visible_label_descendants_contribute_without_hidden_siblings() -> PortResult<()> {
    let mut doc = document()?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    let body = doc.body()?;
    let label = element(&mut doc, body, "label", &[("for", "field")])?;
    let wrapper = element(&mut doc, label, "span", &[("aria-label", "Wrong")])?;
    doc.set_style(wrapper, "visibility", "hidden")?;
    let hidden = doc.create_text("Do not speak")?;
    doc.append_child(wrapper, hidden)?;
    let visible = element(&mut doc, wrapper, "span", &[])?;
    doc.set_style(visible, "visibility", "visible")?;
    let spoken = doc.create_text("Visible")?;
    doc.append_child(visible, spoken)?;
    let field = element(&mut doc, body, "input", &[("id", "field")])?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(tree.entries.len(), 1);
    assert_eq!(tree.entries[0].node, field);
    assert_eq!(tree.entries[0].name, "Visible");
    Ok(())
}

#[test]
fn explicit_references_follow_hidden_state_of_each_referenced_root() -> PortResult<()> {
    let mut doc = document()?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    let body = doc.body()?;
    let label = element(
        &mut doc,
        body,
        "h2",
        &[("id", "f"), ("aria-labelledby", "b")],
    )?;
    let a = doc.create_text("A")?;
    doc.append_child(label, a)?;
    let excluded = element(&mut doc, label, "span", &[("hidden", "")])?;
    let x = doc.create_text("X")?;
    doc.append_child(excluded, x)?;
    let hidden = element(&mut doc, body, "span", &[("id", "h"), ("hidden", "")])?;
    let nested = element(&mut doc, hidden, "span", &[("hidden", "")])?;
    let b = doc.create_text("B")?;
    doc.append_child(nested, b)?;
    let duplicate = element(&mut doc, body, "span", &[("id", "h")])?;
    let ignored = doc.create_text("duplicate")?;
    doc.append_child(duplicate, ignored)?;
    let button = element(
        &mut doc,
        body,
        "button",
        &[
            ("id", "b"),
            ("aria-label", "삭제"),
            ("aria-labelledby", "b f h"),
            ("aria-describedby", "f h"),
        ],
    )?;
    let content = doc.create_text("×")?;
    doc.append_child(button, content)?;
    let mut check = |doc: &mut Document, name: &str, hint: &str| -> PortResult<()> {
        flush(doc)?;
        tree.snapshot(doc, &mut editors, Ok)?;
        let entry = tree.entries.iter().find(|e| e.node == button).unwrap();
        assert_eq!(entry.name, name);
        assert_eq!(entry.hint, hint);
        Ok(())
    };
    // A reference to f must not follow its own reference back to b.
    // h is directly referenced while hidden, so its hidden child contributes.
    check(&mut doc, "삭제 A B", "A B")?;
    doc.set_attribute(hidden, "hidden", None)?;
    check(&mut doc, "삭제 A", "A")?;
    doc.set_style(label, "display", "none")?;
    check(&mut doc, "삭제 A X", "A X")?;
    doc.set_style(label, "display", "block")?;
    doc.set_attribute(excluded, "hidden", None)?;
    doc.set_attribute(excluded, "aria-hidden", Some("true"))?;
    check(&mut doc, "삭제 A", "A")?;
    doc.set_attribute(button, "aria-labelledby", Some("missing"))?;
    check(&mut doc, "삭제", "A")?;
    doc.set_attribute(button, "aria-label", None)?;
    check(&mut doc, "×", "A")?;
    Ok(())
}

#[test]
fn inline_name_fragments_keep_only_authored_spaces_and_box_boundaries() -> PortResult<()> {
    let mut doc = document()?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    let body = doc.body()?;
    let button = element(&mut doc, body, "button", &[])?;
    let first = doc.create_text("파일")?;
    doc.append_child(button, first)?;
    let span = element(&mut doc, button, "span", &[])?;
    let part = doc.create_text("삭제")?;
    doc.append_child(span, part)?;
    let last = doc.create_text("중")?;
    doc.append_child(button, last)?;
    let mut check = |doc: &mut Document, name: &str| -> PortResult<()> {
        flush(doc)?;
        tree.snapshot(doc, &mut editors, Ok)?;
        let row = tree
            .entries
            .iter()
            .find(|item| item.node == button)
            .unwrap();
        assert_eq!(row.name, name);
        Ok(())
    };
    check(&mut doc, "파일삭제중")?;
    doc.set_style(span, "display", "block")?;
    check(&mut doc, "파일 삭제 중")?;
    doc.set_style(span, "display", "inline-block")?;
    check(&mut doc, "파일 삭제 중")?;
    doc.set_style(span, "display", "contents")?;
    check(&mut doc, "파일 삭제 중")?;
    doc.set_style(span, "display", "inline")?;
    doc.set_attribute(span, "hidden", Some(""))?;
    check(&mut doc, "파일중")?;
    doc.set_attribute(span, "hidden", None)?;
    doc.set_attribute(span, "aria-label", Some("정리"))?;
    check(&mut doc, "파일 정리 중")?;
    doc.set_attribute(span, "aria-label", None)?;
    doc.set_text(first, "파일  \n")?;
    check(&mut doc, "파일 삭제중")?;
    doc.set_text(first, "파일")?;
    doc.set_text(part, "삭제\t")?;
    check(&mut doc, "파일삭제 중")?;
    doc.set_text(part, "삭제")?;
    element(&mut doc, button, "br", &[])?;
    let tail = doc.create_text("대기")?;
    doc.append_child(button, tail)?;
    check(&mut doc, "파일삭제중 대기")?;
    Ok(())
}

#[test]
fn fieldset_first_legend_preserves_only_eligible_accessibility_actions() -> PortResult<()> {
    let mut doc = document()?;
    let body = doc.body()?;
    let group = element(&mut doc, body, "fieldset", &[("disabled", "")])?;
    // The exception uses the first legend, even with a preceding sibling.
    let ordinary = element(&mut doc, group, "button", &[("aria-label", "Later")])?;
    let first = element(&mut doc, group, "legend", &[])?;
    let wrapper = element(&mut doc, first, "span", &[])?;
    let toggle = element(&mut doc, wrapper, "button", &[("aria-label", "Enable")])?;
    let second = element(&mut doc, group, "legend", &[])?;
    let other = element(&mut doc, second, "button", &[("aria-label", "Second")])?;
    let link = element(
        &mut doc,
        group,
        "a",
        &[("href", "#details"), ("aria-label", "Help")],
    )?;
    let nested = element(&mut doc, first, "fieldset", &[("disabled", "")])?;
    let inner = element(&mut doc, nested, "input", &[("aria-label", "Inner")])?;
    let mut editors = Editors::default();
    let mut tree = Tree::default();
    flush(&mut doc)?;
    editors.plan(&doc, Ok)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    let actions_for = |tree: &Tree, id| {
        let entry = tree
            .entries
            .iter()
            .find(|entry| entry.node == id)
            .expect("accessible control");
        (entry.flags & state::DISABLED, entry.actions)
    };
    assert_eq!(actions_for(&tree, toggle), (0, action::ACTIVATE));
    assert_eq!(actions_for(&tree, link), (0, action::ACTIVATE));
    for id in [ordinary, other, inner] {
        assert_eq!(actions_for(&tree, id), (state::DISABLED, 0), "{id}");
    }
    let old = request(&doc, &tree, toggle);
    tree.validate(&doc, &editors, old)?;
    doc.insert_before(group, second, Some(first))?;
    flush(&mut doc)?;
    editors.plan(&doc, Ok)?;
    assert_eq!(tree.validate(&doc, &editors, old), Err(PortError::Stale));
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(actions_for(&tree, toggle), (state::DISABLED, 0));
    assert_eq!(actions_for(&tree, other), (0, action::ACTIVATE));
    assert_eq!(
        tree.validate(&doc, &editors, request(&doc, &tree, toggle)),
        Err(PortError::Denied)
    );
    doc.set_attribute(group, "disabled", None)?;
    doc.set_attribute(first, "aria-disabled", Some("true"))?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(actions_for(&tree, toggle), (state::DISABLED, 0));
    assert_eq!(actions_for(&tree, ordinary), (0, action::ACTIVATE));
    doc.set_attribute(first, "aria-disabled", None)?;
    doc.set_attribute(nested, "disabled", None)?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(actions_for(&tree, inner), (0, action::FOCUS));
    assert_eq!(actions_for(&tree, toggle), (0, action::ACTIVATE));
    Ok(())
}

#[test]
fn native_checkedness_and_role_specific_mixed_states_do_not_conflict() -> PortResult<()> {
    let mut doc = document()?;
    let body = doc.body()?;
    let check = element(
        &mut doc,
        body,
        "input",
        &[
            ("type", "checkbox"),
            ("aria-label", "Native"),
            ("aria-checked", "true"),
        ],
    )?;
    let radio = element(
        &mut doc,
        body,
        "input",
        &[
            ("type", "radio"),
            ("checked", ""),
            ("aria-label", "One"),
            ("aria-checked", "mixed"),
        ],
    )?;
    let mut custom = vec![];
    for (role, key, state) in [
        ("checkbox", "aria-checked", "mixed"),
        ("radio", "aria-checked", "mixed"),
        ("switch", "aria-checked", "mixed"),
        ("button", "aria-pressed", "mixed"),
        ("switch", "aria-checked", "true"),
        ("button", "aria-checked", "true"),
        ("checkbox", "aria-pressed", "mixed"),
    ] {
        custom.push(element(
            &mut doc,
            body,
            "div",
            &[("role", role), (key, state), ("aria-label", "Test")],
        )?);
    }
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    let bits = |tree: &Tree, id| {
        tree.entries
            .iter()
            .find(|e| e.node == id)
            .expect("control")
            .flags
            & (state::CHECKED | state::MIXED | state::PRESSED)
    };
    assert_eq!(
        bits(&tree, check),
        0,
        "checkedness comes from the native control"
    );
    assert_eq!(bits(&tree, radio), state::CHECKED);
    assert_eq!(
        custom.iter().map(|&id| bits(&tree, id)).collect::<Vec<_>>(),
        [state::MIXED, 0, 0, state::MIXED, state::CHECKED, 0, 0]
    );
    doc.set_control_checked(check, true)?;
    doc.set_attribute(check, "aria-checked", Some("false"))?;
    doc.set_attribute(custom[3], "aria-pressed", Some("true"))?;
    doc.set_attribute(custom[0], "aria-checked", Some("true"))?;
    flush(&mut doc)?;
    tree.snapshot(&mut doc, &mut editors, Ok)?;
    assert_eq!(bits(&tree, check), state::CHECKED);
    assert_eq!(bits(&tree, custom[0]), state::CHECKED);
    assert_eq!(bits(&tree, custom[3]), state::PRESSED);
    Ok(())
}

#[test]
fn aria_disabled_override_does_not_enable_a_disabled_html_control() -> PortResult<()> {
    let mut doc = document()?;
    let body = doc.body()?;
    let group = element(&mut doc, body, "div", &[("aria-disabled", "true")])?;
    let button = element(&mut doc, group, "button", &[("aria-label", "Submit")])?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    for (value, disabled, expected) in [
        (None, None, 0),
        (Some("false"), None, action::ACTIVATE),
        (Some("false"), Some(""), 0),
        (Some("true"), None, 0),
        (None, None, 0),
    ] {
        doc.set_attribute(button, "aria-disabled", value)?;
        doc.set_attribute(button, "disabled", disabled)?;
        flush(&mut doc)?;
        tree.snapshot(&mut doc, &mut editors, Ok)?;
        let row = tree.entries.iter().find(|e| e.node == button).unwrap();
        assert_eq!(row.actions, expected, "{value:?} {disabled:?}");
        assert_eq!(row.flags & state::DISABLED != 0, expected == 0);
    }
    Ok(())
}

#[test]
fn indeterminate_selector_updates_without_fabricating_a_content_attribute() -> PortResult<()> {
    let mut doc = document()?;
    let body = doc.body()?;
    let style = doc.create_element("style")?;
    let rule = doc.create_text("input:indeterminate { opacity: 0.5 }")?;
    doc.append_child(style, rule)?;
    doc.append_child(body, style)?;
    let box_id = element(
        &mut doc,
        body,
        "input",
        &[("type", "checkbox"), ("indeterminate", "")],
    )?;
    let progress = element(&mut doc, body, "progress", &[])?;
    assert!(doc.matches(progress, ":indeterminate")?);
    doc.set_attribute(progress, "value", Some("0"))?;
    assert!(!doc.matches(progress, ":indeterminate")?);
    doc.set_attribute(progress, "value", None)?;
    assert!(doc.matches(progress, ":indeterminate")?);
    assert!(!doc.matches(box_id, ":indeterminate")?);
    doc.set_attribute(box_id, "indeterminate", None)?;
    assert_eq!(doc.computed_style(box_id)?.get("opacity"), "1");
    let version = doc.mutation_version();
    doc.set_control_indeterminate(box_id, true)?;
    assert!(doc.matches(box_id, ":indeterminate")?);
    assert_eq!(doc.computed_style(box_id)?.get("opacity"), "0.5");
    assert_eq!(doc.mutation_version(), version);
    doc.set_control_checked(box_id, true)?;
    assert!(doc.matches(box_id, ":checked:indeterminate")?);
    doc.set_control_indeterminate(box_id, false)?;
    assert_eq!(doc.computed_style(box_id)?.get("opacity"), "1");
    assert!(doc.matches(box_id, ":checked:not(:indeterminate)")?);
    assert_eq!(doc.mutation_version(), version);
    Ok(())
}

#[test]
fn scroll_actions_require_a_reachable_display_pixel_on_an_allowed_axis() -> PortResult<()> {
    let mut doc = document()?;
    doc.set_native_scroll(true)?;
    let body = doc.body()?;
    doc.set_style(body, "margin", "0")?;
    let child = element(&mut doc, body, "div", &[])?;
    let button = element(&mut doc, child, "button", &[("aria-label", "Find me")])?;
    let mut tree = Tree::with_integer_scroll();
    let mut editors = Editors::default();
    for (width, height, scroll) in [
        ("320px", "640px", false),
        ("320px", "640.24px", false),
        ("320px", "640.25px", true),
        ("320px", "640.26px", true),
        ("320.25px", "640px", true),
        ("320.24px", "640.24px", false),
    ] {
        doc.set_style(child, "width", width)?;
        doc.set_style(child, "height", height)?;
        flush(&mut doc)?;
        tree.snapshot(&mut doc, &mut editors, Ok)?;
        let owner = tree.entries.iter().find(|e| e.node == body);
        assert_eq!(owner.is_some(), scroll, "{width} x {height}");
        assert_eq!(tree.entries.last().map(|e| e.node), Some(button));
        if let Some(row) = owner {
            assert_eq!(row.role, Role::Scroll);
            assert_eq!(row.actions, action::FORWARD | action::BACKWARD);
        }
    }
    Ok(())
}

#[test]
fn hiding_one_axis_does_not_make_its_overflow_an_assistive_target() -> PortResult<()> {
    let mut doc = document()?;
    doc.set_native_scroll(true)?;
    let body = doc.body()?;
    let outer = element(&mut doc, body, "div", &[])?;
    let inner = element(&mut doc, outer, "div", &[])?;
    doc.set_style(outer, "overflow-x", "auto")?;
    doc.set_style(outer, "overflow-y", "hidden")?;
    doc.set_style(inner, "height", "80px")?;
    let mut tree = Tree::default();
    let mut editors = Editors::default();
    for (width, scroll) in [("190px", false), ("192px", true), ("190px", false)] {
        doc.set_style(inner, "width", width)?;
        flush(&mut doc)?;
        tree.snapshot(&mut doc, &mut editors, Ok)?;
        assert_eq!(
            tree.entries
                .iter()
                .any(|e| e.node == outer && e.role == Role::Scroll),
            scroll,
            "{width}"
        );
    }
    Ok(())
}

#[test]
fn fractional_scrolling_changes_with_native_units_and_display_scale() -> PortResult<()> {
    let mut doc = document()?;
    doc.set_native_scroll(true)?;
    let body = doc.body()?;
    doc.set_style(body, "margin", "0")?;
    let child = element(&mut doc, body, "div", &[])?;
    doc.set_style(child, "height", "640.125px")?;
    let mut pixels = Tree::with_integer_scroll();
    let mut points = Tree::default();
    let mut editors = Editors::default();
    let mut earlier = None;
    for scale in [2., 4., 5., 3.] {
        doc.resize(Viewport {
            scale,
            ..doc.viewport()
        })?;
        flush(&mut doc)?;
        if let Some(old) = earlier {
            // The new surface may have identical entries, yet input for
            // the previous display scale must not run before publication.
            assert_eq!(
                pixels.action_step(&mut doc, &editors, old),
                Err(PortError::Stale)
            );
        }
        points.snapshot(&mut doc, &mut editors, Ok)?;
        assert!(pixels.snapshot(&mut doc, &mut editors, Ok)?.is_some());
        let page = |tree: &Tree| Request {
            action: action::FORWARD,
            ..request(&doc, tree, body)
        };
        let fractional = page(&points);
        let integer = page(&pixels);
        if let Some(old) = earlier {
            assert_eq!(
                pixels.action_step(&mut doc, &editors, old),
                Err(PortError::Stale)
            );
        }
        assert_eq!(
            points.action_step(&mut doc, &editors, fractional),
            Ok([0., 640.])
        );
        if scale >= 4. {
            assert_eq!(
                pixels.action_step(&mut doc, &editors, integer),
                Ok([0., 640.])
            );
            earlier = Some(integer);
        } else {
            assert!(pixels.entries.iter().all(|e| e.node != body));
            assert_eq!(
                pixels.action_step(&mut doc, &editors, integer),
                Err(PortError::Stale)
            );
        }
    }
    Ok(())
}
