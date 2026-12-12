use extension_fixture::{Handlers, MethodKey, Value, dispatch, lookup};

#[derive(Default)]
struct Host {
    haptics: usize,
    echoes: usize,
}
impl Handlers for Host {
    type Output = Value;
    fn haptics_selection_changed(&mut self) -> Value {
        self.haptics += 1;
        Value::Void
    }
    fn android_probe_ping(&mut self) -> Value {
        Value::String("android".into())
    }
    fn ios_probe_ping(&mut self) -> Value {
        Value::String("ios".into())
    }
    fn ios_live_activities_start(&mut self, _: &Value) -> Value {
        unreachable!("a schema does not install a Live Activity")
    }
    fn round_trip_echo(&mut self, input: &Value) -> Value {
        self.echoes += 1;
        input.clone()
    }
    fn round_trip_measure(&mut self, _: &Value, _: &Value) -> Value {
        Value::Number(0.)
    }
}

fn main() {
    let mut host = Host::default();
    let key = MethodKey::HapticsSelectionChanged;
    assert_eq!(lookup("domport.haptics", 1, 1).unwrap().key, key);
    assert!(lookup("domport.haptics", 2, 1).is_none());
    assert!(lookup("domport.haptics", 1, 2).is_none());
    for _ in 0..2 {
        assert_eq!(dispatch(&mut host, key, &[]), Some(Value::Void));
    }
    assert_eq!(dispatch(&mut host, key, &[Value::Null]), None);
    assert_eq!(host.haptics, 2);
    let method = lookup("domport.round-trip", 2, 7).unwrap();
    let mut fields = std::collections::BTreeMap::from([
        ("id".to_owned(), Value::String("9007199254740993".into())),
        ("enabled".to_owned(), Value::Boolean(true)),
        ("phase".to_owned(), Value::String("승인".into())),
        ("scores".to_owned(), Value::Array(vec![Value::Number(1.25), Value::Null])),
        ("special".to_owned(), Value::Null),
        ("records".to_owned(), Value::Array(vec![Value::Record(
            std::collections::BTreeMap::from([
                ("code".into(), Value::String("한글 🪷".into())),
                ("count".into(), Value::Number(-7.5)),
            ]),
        )])),
    ]);
    for note in [None, Some(Value::Null), Some(Value::String("memo".into()))] {
        if let Some(value) = note {
            fields.insert("note".to_owned(), value);
        }
        let arg = Value::Record(fields.clone());
        let result = dispatch(&mut host, method.key, std::slice::from_ref(&arg)).unwrap();
        assert_eq!(result, arg);
        assert!(method.result.accepts(&result));
    }
    for (name, value) in [
        ("scores", Value::Array(vec![Value::Number(f64::NAN)])),
        ("extra", Value::Null),
        ("phase", Value::String("unexpected".into())),
        ("id", Value::Number(2.)),
    ] {
        let mut changed = fields.clone();
        changed.insert(name.to_string(), value);
        assert!(dispatch(&mut host, method.key, &[Value::Record(changed)]).is_none());
    }
    assert_eq!(host.echoes, 3);
    assert!(!lookup("domport.round-trip", 2, 9)
        .unwrap().result.accepts(&Value::Number(f64::INFINITY)));
    println!("PASS Rust fixed dispatch, record, optional, null, enum and finite-number checks");
}
