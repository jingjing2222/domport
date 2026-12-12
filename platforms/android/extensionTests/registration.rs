//! Replay only the methods observed in the Android APK against the P00 port.
//! The device record, not this contract test, supplies the actual API outcomes.
use domport_core::contract::{doubles::HostDouble, *};

fn main() -> PortResult<()> {
    let doc = DocumentId {
        surface: 7,
        generation: 41,
    };
    let principal = Principal {
        app: Some("provider-tests".into()),
        account: "test".into(),
        origin: "https://app.example".into(),
        top_level: true,
    };
    let mut host = HostDouble::default();
    let mut methods = Vec::new();
    for arg in std::env::args().skip(1) {
        let fields: Vec<_> = arg.split('/').collect();
        assert_eq!(fields.len(), 5);
        let method = Method {
            capability: fields[0].into(),
            major: fields[1].parse().unwrap(),
            min_minor: fields[2].parse().unwrap(),
            method: fields[3].parse().unwrap(),
            scope: fields[4].into(),
        };
        assert!(!host.allows(doc, &principal, &method));
        host.grants.push((doc, principal.clone(), method.clone()));
        methods.push(method);
    }
    assert_eq!(methods.len(), 2);
    let method = |name: &str, scope: &str| Method {
        capability: name.to_owned(),
        major: 1,
        min_minor: 0,
        method: 1,
        scope: scope.to_owned(),
    };
    let haptics = method("domport.haptics", "haptics.selection");
    let android = method("domport.android.probe", "probe.ping");
    let ios = method("domport.ios.probe", "probe.ping");
    assert!(!host.allows(doc, &principal, &ios));
    for (index, method) in [haptics.clone(), haptics.clone(), android]
        .into_iter()
        .enumerate()
    {
        assert!(host.allows(doc, &principal, &method));
        host.submit(Call {
            document: doc,
            request: (index + 1) as u64,
            handle: if index == 2 { 2 } else { 1 },
            method,
            payload: Vec::new(),
        })?;
    }
    assert_eq!(host.calls.len(), 3);
    host.close(doc);
    assert!(host.calls.is_empty());
    assert!(!host.allows(doc, &principal, &haptics));
    assert_eq!(
        host.resolve(doc, 1, NativeResult::Cancelled),
        Err(PortError::Stale)
    );
    println!("P00 registration, separate requests, wrong-platform absence and retirement passed");
    Ok(())
}
