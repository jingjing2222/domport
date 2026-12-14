//! Compiled only in a disposable remote-observation runtime. Never retain
//! URLs, request bytes, OS messages, certificates or the source errors.
use std::{error::Error, io};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub(in crate::network) struct SendDetail {
    builder: bool,
    connect: bool,
    timeout: bool,
    request: bool,
    body: bool,
    io: &'static str,
}

fn category(kind: io::ErrorKind) -> &'static str {
    use io::ErrorKind::*;
    match kind {
        ConnectionReset => "reset",
        UnexpectedEof => "unexpected-eof",
        BrokenPipe => "broken-pipe",
        ConnectionRefused => "refused",
        ConnectionAborted => "aborted",
        NotConnected => "not-connected",
        InvalidData => "invalid-data",
        TimedOut => "timed-out",
        _ => "other",
    }
}

// An upper layer can wrap a specific cause as io::ErrorKind::Other.
// Prefer the first recognized code without formatting any source.
fn cause(err: &(dyn Error + 'static)) -> &'static str {
    let mut next = err.source();
    let mut result = "none";
    for _ in 0..10 {
        let Some(source) = next else { break };
        if let Some(error) = source.downcast_ref::<io::Error>() {
            result = category(error.kind());
            if result != "other" {
                return result;
            }
        }
        next = source.source();
    }
    result
}

impl SendDetail {
    pub(in crate::network) fn capture(err: &reqwest::Error) -> Self {
        Self {
            builder: err.is_builder(),
            connect: err.is_connect(),
            timeout: err.is_timeout(),
            request: err.is_request(),
            body: err.is_body(),
            io: cause(err),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct Wrapped(io::Error);

    impl std::fmt::Display for Wrapped {
        fn fmt(&self, _: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            panic!("transport errors must never be formatted")
        }
    }

    impl Error for Wrapped {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(&self.0)
        }
    }

    #[test]
    fn remote_failure_has_only_closed_categories() {
        use io::ErrorKind::*;
        for (kind, expected) in [
            (UnexpectedEof, "unexpected-eof"),
            (ConnectionReset, "reset"),
            (ConnectionRefused, "refused"),
            (TimedOut, "timed-out"),
            (BrokenPipe, "broken-pipe"),
            (InvalidData, "invalid-data"),
            (NotConnected, "not-connected"),
            (ConnectionAborted, "aborted"),
            (Interrupted, "other"),
        ] {
            let err = Wrapped(io::Error::new(kind, "private error text"));
            assert_eq!(cause(&err), expected);
        }
        let inner = Wrapped(io::Error::from(BrokenPipe));
        let specific = Wrapped(io::Error::new(ConnectionReset, inner));
        let outer = Wrapped(io::Error::other(specific));
        assert_eq!(cause(&outer), "reset", "first recognized source");
        let mut err = Wrapped(io::Error::from(UnexpectedEof));
        for _ in 0..12 {
            err = Wrapped(io::Error::other(err));
        }
        assert_eq!(cause(&err), "other");
        let err = reqwest::Client::new()
            .get("private fixture text")
            .build()
            .unwrap_err();
        let detail = serde_json::to_value(SendDetail::capture(&err)).unwrap();
        assert_eq!(
            detail,
            serde_json::json!({"builder":true, "connect":false, "timeout":false,
                "request":false, "body":false, "io":"none"})
        );
    }
}
