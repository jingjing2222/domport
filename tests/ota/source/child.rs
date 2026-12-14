//! A signed nested navigation must pin its script graph without giving the
//! child the entry's extension session. The TLS fixture rejects any network
//! request for these files and the outer test also inspects its request log.
use domport_runtime::{
    contract::{MountOp, PortResult},
    document::Surface,
    remote::Kind,
};

pub fn check(surface: &mut Surface) -> PortResult<()> {
    let initial = surface.policy()?;
    let lease = surface.app_lease().expect("pinned launch");
    let app = initial.principal().app.clone().expect("installed entry");
    surface
        .vm()?
        .execute("document.getElementById('child').click()")?;
    let ready = super::until(surface, Kind::Complete)?;
    assert!(ready.url.ends_with("/app/frame-owner.html"), "{ready:?}");
    assert_ne!(ready.generation, initial.id().generation);
    assert_eq!(surface.policy()?.principal().app.as_ref(), Some(&app));
    assert_eq!(surface.app_lease(), Some(lease.clone()));
    let vm = surface.vm()?;
    assert!(vm.eval::<bool>(
        "typeof __dp_domport_haptics_v1_m1==='function' && frames.length===1 && \
         frames[0]===document.getElementById('embedded').contentWindow && \
         typeof frames[0].__dp_domport_haptics_v1_m1==='undefined'"
    )?);
    let batch = surface.flush()?.expect("initial nested page mount");
    assert_eq!(batch.generation, ready.generation);
    let labels = batch
        .ops
        .iter()
        .filter_map(|op| match op {
            MountOp::Create { id, initial, .. } if *id > u32::MAX as u64 => initial.text.as_deref(),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert!(labels.contains(&"pinned"));
    assert!(!labels.contains(&"before"));
    surface.ack(batch.generation, batch.revision, true)?;
    assert!(vm.eval::<bool>(
        "(()=>{try {frames[0].postMessage({grant:__dp_domport_haptics_v1_m1},'*')} \
            catch(e){return e.name==='DataCloneError'} return false})()"
    )?);
    vm.execute("frames[0].postMessage('check',location.origin)")?;
    super::wait_js(surface, "received.length>=2")?;
    assert_eq!(
        vm.eval::<String>("received.join(',')")?,
        "pinned-frame,safe-reply"
    );
    // The same signed HTML in an opaque sandbox cannot read even a signed
    // script, and must not fall through to a network copy of that script.
    vm.execute(
        "globalThis.sandboxLoaded=false; const restricted=document.createElement('iframe'); \
         restricted.setAttribute('sandbox','allow-scripts'); \
         restricted.onload=()=>globalThis.sandboxLoaded=true; \
         restricted.src='frame.html'; document.body.appendChild(restricted)",
    )?;
    super::wait_js(surface, "sandboxLoaded")?;
    let second = surface.flush()?.expect("opaque frame mount");
    assert!(second.ops.iter().any(|op| matches!(op,
        MountOp::Create { id, initial, .. }
            if *id > u32::MAX as u64 && initial.text.as_deref() == Some("before")
    )));
    surface.ack(second.generation, second.revision, true)?;
    assert_eq!(
        vm.eval::<String>("received.join(',')")?,
        "pinned-frame,safe-reply"
    );
    // A newly authored inline document has a base URL but no authenticated
    // package response. Request a real signed path relative to that base.
    // Only the ordinary server copy may execute in this unprivileged realm.
    vm.execute(
        r#"globalThis.inlineNotice=null;
           const dynamic=document.createElement('iframe');
           addEventListener('message', e=>{
             if (e.source===dynamic.contentWindow) inlineNotice=e.data;
           });
           dynamic.srcdoc='<body><p>Web</p><script src="inline-source.js"></script>';
           document.body.appendChild(dynamic)"#,
    )?;
    super::wait_js(surface, "inlineNotice!==null")?;
    assert_eq!(
        vm.eval::<String>("inlineNotice")?,
        "web:about:srcdoc:/app/frame-owner.html:undefined"
    );
    assert_eq!(
        vm.eval::<String>("received.join(',')")?,
        "pinned-frame,safe-reply,web:about:srcdoc:/app/frame-owner.html:undefined"
    );
    assert_eq!(surface.policy()?.principal().app.as_ref(), Some(&app));
    assert_eq!(surface.app_lease(), Some(lease.clone()));
    eprintln!("PASS dynamic inline frame uses its inherited base without a package lease");

    // The child now submits a GET to the identical URL it just loaded
    // locally. The server's response and its script must both use the web.
    vm.execute("frames[0].postMessage('submit',location.origin)")?;
    super::wait_js(surface, "received.length>=4")?;
    assert_eq!(
        vm.eval::<String>("received.slice(3).join(',')")?,
        "from server:?route=child:undefined"
    );
    assert_eq!(surface.policy()?.id().generation, ready.generation);
    assert_eq!(surface.policy()?.principal().app.as_ref(), Some(&app));
    assert_eq!(surface.app_lease(), Some(lease));
    eprintln!("PASS child GET form and its response use the network at a signed URL");
    Ok(())
}
