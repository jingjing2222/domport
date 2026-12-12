use std::collections::BTreeMap;

/// Decoded values. No JavaScript object references may leave the document thread.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Void,
    Null,
    Boolean(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Record(BTreeMap<String, Value>),
}

#[derive(Debug, PartialEq)]
pub struct Field {
    pub name: &'static str,
    pub optional: bool,
    pub ty: Schema,
}

#[derive(Debug, PartialEq)]
pub enum Schema {
    Void,
    Null,
    Boolean,
    Number,
    String,
    Enum(&'static [&'static str]),
    Nullable(&'static Schema),
    Array(&'static Schema),
    Record(&'static [Field]),
}

impl Schema {
    pub fn accepts(&self, value: &Value) -> bool {
        match (self, value) {
            (Self::Void, Value::Void)
            | (Self::Null | Self::Nullable(_), Value::Null)
            | (Self::Boolean, Value::Boolean(_))
            | (Self::String, Value::String(_)) => true,
            (Self::Number, Value::Number(n)) => n.is_finite(),
            (Self::Enum(values), Value::String(s)) => values.contains(&s.as_str()),
            (Self::Nullable(inner), other) => inner.accepts(other),
            (Self::Array(inner), Value::Array(items)) => items.iter().all(|v| inner.accepts(v)),
            (Self::Record(fields), Value::Record(record)) => {
                record.keys().all(|key| fields.iter().any(|f| f.name == key))
                    && fields.iter().all(|field| match record.get(field.name) {
                        Some(v) => field.ty.accepts(v),
                        None => field.optional,
                    })
            }
            _ => false,
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct MethodSpec {
    pub key: MethodKey,
    pub capability: &'static str,
    pub major: u32,
    pub minor: u32,
    pub id: u32,
    pub scope: &'static str,
    pub thread: &'static str,
    pub slot: &'static str,
    pub targets: &'static [&'static str],
    pub test_only: bool,
    pub arguments: &'static [Schema],
    pub result: Schema,
}

impl MethodSpec {
    pub fn accepts(&self, args: &[Value]) -> bool {
        self.arguments.len() == args.len()
            && self.arguments.iter().zip(args).all(|(ty, v)| ty.accepts(v))
    }
}

pub fn lookup(capability: &str, major: u32, id: u32) -> Option<&'static MethodSpec> {
    METHODS
        .iter()
        .find(|m| m.capability == capability && m.major == major && m.id == id)
}
