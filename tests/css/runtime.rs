use super::*;
use domport_core::contract::StylePort;

#[test]
fn quickjs_sees_real_styles_in_the_same_turn_and_mount_only_gets_final_geometry() -> PortResult<()>
{
    let id = DocumentId {
        surface: 5,
        generation: 2,
    };
    let vp = Viewport {
        width: 360.,
        height: 720.,
        scale: 3.,
    };
    let vm = Rc::new(Vm::new(Document::empty(id, vp)?)?);
    let mut loader = HtmlLoader::new(vm.clone(), "https://example.test/news/post/", None)?;
    loader.load_local(
        br#"<!doctype html><head><style id="rules">
        :root { --step: 20px }
        .card { width: calc(var(--step) * 6); height: 30px; background-image: url(../image.png) }
        .card.wide { width: 220px }
    </style></head><body><div id="box" class="card"></div><script>
        const box = document.getElementById('box')
        if (box.offsetWidth !== 120) throw Error('initial style')
        box.setAttribute('class','card wide')
        if (box.offsetWidth !== 220) throw Error('class change')
        box.style.width = (box.offsetWidth + 20) + 'px'
        if (box.offsetWidth !== 240) throw Error('inline change')
    </script>"#,
    )?;
    vm.with_document(|doc| {
        let id = doc.get_element_by_id("box")?.unwrap();
        assert_eq!(
            doc.computed(id, "background-image", vp)?,
            r#"url("https://example.test/news/image.png")"#
        );
        let batch = doc.flush()?.unwrap();
        let widths: Vec<_> = batch
            .ops
            .iter()
            .filter_map(|op| match op {
                MountOp::Create { initial, .. } => initial.frame.map(|f| f.width),
                _ => None,
            })
            .collect();
        assert_eq!(widths, vec![240.]);
        Ok(())
    })
}
