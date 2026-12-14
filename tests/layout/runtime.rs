use super::*;

#[test]
fn quickjs_observes_layout_transform_scroll_and_reflow_before_the_next_mount() -> PortResult<()> {
    let id = DocumentId {
        surface: 127,
        generation: 9,
    };
    let vp = Viewport {
        width: 360.,
        height: 720.,
        scale: 3.,
    };
    let vm = Rc::new(Vm::new(Document::empty(id, vp)?)?);
    let mut loader = HtmlLoader::new(vm.clone(), "https://example.test/geometry/", None)?;
    loader.load_local(
        br#"<!doctype html><style>
        #grid { position:relative;display:grid;grid-template-columns:40px 1fr;width:200px;gap:10px; }
        #slot { display:contents;position:relative; }
        #box { height:20px;transform:translate(5px,10px) scale(2);transform-origin:0 0; }
        #panel { height:60px;overflow:auto; } #content { height:300px; }
        </style><div id=grid><div></div><div id=slot><div id=box></div></div></div>
        <div id=panel><div id=content></div></div>
        <script>
        const [grid,slot,box,panel,content] = ['grid','slot','box','panel','content'].map(id => document.getElementById(id))
        function verify(actual, expected) {
            if (actual !== expected) throw Error('geometry: ' + actual + ' != ' + expected)
        }
        verify(slot.getClientRects().length,0)
        verify(box.offsetParent,grid)
        verify(box.offsetLeft,50)
        verify(box.offsetWidth,150)
        verify(box.offsetHeight,20)
        verify(box.getBoundingClientRect().width,300)
        grid.style.width = '320px'
        verify(box.offsetWidth,270)
        const rect = box.getBoundingClientRect()
        verify(rect.left,55)
        verify(rect.top,10)
        verify(rect.right,595)
        verify(rect.bottom,50)
        verify(panel.scrollHeight,300)
        verify(panel.clientHeight,60)
        panel.scrollTop = 105
        verify(panel.scrollTop,105)
        verify(content.getBoundingClientRect().top,-85)
        content.style.height = '70px'
        verify(panel.scrollTop,10)
        verify(content.getBoundingClientRect().top,10)
        box.setAttribute('data-verified', 'yes')
        </script>"#,
    )?;
    vm.with_document(|doc| {
        let el = doc.get_element_by_id("box")?.unwrap();
        assert_eq!(
            doc.node(el)?
                .attributes
                .get("data-verified")
                .map(String::as_str),
            Some("yes")
        );
        let batch = doc.flush()?.unwrap();
        assert_eq!(batch.revision, 1);
        assert!(batch.ops.iter().any(|op| matches!(op,
            MountOp::Create{id,initial,..} if *id == el && initial.frame.unwrap().width == 270.)));
        Ok(())
    })
}

#[test]
fn shared_sdk_fixture_checks_intrinsic_sizes_before_and_after_click() -> PortResult<()> {
    use domport_core::layout::{ImageBackend, ImageSize};
    let id = DocumentId {
        surface: 18,
        generation: 1,
    };
    let vp = Viewport {
        width: 392.,
        height: 692.,
        scale: 2.625,
    };
    let mut doc = Document::empty(id, vp)?;
    let backend = ImageBackend::new(|data| {
        assert_eq!(data.get(12..16), Some(b"IHDR".as_slice()));
        ImageSize::checked(
            u32::from_be_bytes(data[16..20].try_into().unwrap()),
            u32::from_be_bytes(data[20..24].try_into().unwrap()),
        )
    });
    doc.set_image_backend(Some(&backend))?;
    let vm = Rc::new(Vm::new(doc)?);
    let mut loader = HtmlLoader::new(vm.clone(), "https://example.test/", None)?;
    loader.load_local(include_bytes!("assets/layout.html"))?;
    vm.with_document(|doc| {
        let panel = doc.get_element_by_id("panel")?.unwrap();
        assert_eq!(doc.clip_axes(panel)?, [true, false]);
        Ok(())
    })?;
    vm.execute("document.getElementById('target').click()")?;
    vm.with_document(|doc| {
        let panel = doc.get_element_by_id("panel")?.unwrap();
        assert_eq!(doc.clip_axes(panel)?, [false, true]);
        let target = doc.get_element_by_id("target")?.unwrap();
        assert_eq!(doc.bounding_rect(target)?.width, 120.);
        Ok(())
    })
}

#[test]
fn ordinary_block_overflow_scrolls_the_viewport_in_the_same_script_turn() -> PortResult<()> {
    let id = DocumentId {
        surface: 128,
        generation: 1,
    };
    let viewport = Viewport {
        width: 360.,
        height: 640.,
        scale: 2.,
    };
    let vm = Rc::new(Vm::new(Document::empty(id, viewport)?)?);
    let mut loader = HtmlLoader::new(vm.clone(), "https://example.test/scroll/", None)?;
    loader.load_local(br#"<!doctype html><body><div id=top style="height:1000px"></div><div id=end style="height:40px"></div>"#)?;
    let observed = vm.eval::<Vec<i32>>(
        r#"
        const root=document.documentElement, end=document.getElementById('end')
        const values=[root.clientHeight,root.scrollHeight]
        root.scrollTop=82
        values.push(root.scrollTop,scrollY,end.getBoundingClientRect().top)
        scrollTo(0,5000)
        values.push(root.scrollTop,pageYOffset,end.getBoundingClientRect().top)
        document.getElementById('top').style.height='100px'
        values.push(root.scrollTop,scrollY,root.scrollHeight)
        values
    "#,
    )?;
    assert_eq!(observed, [640, 1040, 82, 82, 918, 400, 400, 600, 0, 0, 640]);
    Ok(())
}
