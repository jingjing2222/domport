//! Replay the actual registered Swift table and observed request IDs into
//! P00's HostDouble. This is a contract check, separate from native evidence.
use domport_core::contract::{doubles::HostDouble, *};
use std::io::{self, BufRead};

fn main() -> PortResult<()> {
    let mut host = HostDouble::default();
    let doc = DocumentId {
        surface: 7,
        generation: 1,
    };
    let principal = Principal {
        origin: "https://example.test".into(),
        account: "test-account".into(),
        app: Some("test.app".into()),
        top_level: true,
    };
    let mut registrations = Vec::new();
    let mut deliveries = Vec::new();
    for row in io::stdin().lock().lines() {
        let line = row.unwrap();
        let cells: Vec<_> = line.split('\t').collect();
        match cells.as_slice() {
            ["register", capability, major, minor, id, scope] => {
                let method = Method {
                    capability: (*capability).into(),
                    major: major.parse().unwrap(),
                    min_minor: minor.parse().unwrap(),
                    method: id.parse().unwrap(),
                    scope: (*scope).into(),
                };
                assert!(!host.allows(doc, &principal, &method));
                host.grants.push((doc, principal.clone(), method.clone()));
                registrations.push(method);
            }
            ["delivered", capability, request, result] => {
                let index = registrations
                    .iter()
                    .position(|m| m.capability == *capability)
                    .expect("unregistered Swift call");
                let method = &registrations[index];
                assert!(host.allows(doc, &principal, method));
                let request = request.parse().unwrap();
                let call = Call {
                    document: doc,
                    request,
                    handle: (index + 1) as u64,
                    method: method.clone(),
                    payload: Vec::new(),
                };
                host.submit(call.clone())?;
                assert_eq!(host.submit(call.clone()), Err(PortError::Invalid));
                host.resolve(doc, request, NativeResult::Ok(result.as_bytes().to_vec()))?;
                assert_eq!(host.cancel(doc, request), Err(PortError::Stale));
                deliveries.push(call);
            }
            _ => panic!("invalid Swift registration evidence"),
        }
    }
    assert_eq!(registrations.len(), 2);
    assert_eq!(deliveries.len(), 3);
    assert_eq!(host.replies.len(), 3);
    assert_ne!(deliveries[0].request, deliveries[1].request);
    assert_eq!(deliveries[0].handle, deliveries[1].handle);
    assert_eq!(deliveries[0].method.capability, "domport.haptics");
    assert_eq!(deliveries[2].method.capability, "domport.ios.probe");
    let mut android = deliveries[2].method.clone();
    android.capability = "domport.android.probe".into();
    assert!(!host.allows(doc, &principal, &android));
    host.close(doc);
    assert!(!host.allows(doc, &principal, &deliveries[0].method));
    assert_eq!(host.submit(deliveries.remove(0)), Err(PortError::Stale));
    println!("HostDouble verified two registered methods, three distinct calls and revocation");
    Ok(())
}
