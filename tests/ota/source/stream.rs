use super::{Budget, Connection, Event, PortError, runtime, verified_stream};
use crate::{policy::Quotas, versions::Error};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};

const SIZE: u64 = 8 * 16384;
const MAX_WAIT: Duration = Duration::from_secs(8);

fn budget(bytes: u64) -> Budget {
    Budget::new(Quotas {
        bytes,
        ..Quotas::default()
    })
}
fn next(c: &mut Connection) -> Event {
    runtime().unwrap().block_on(async {
        let (_, event) = tokio::time::timeout(MAX_WAIT, c.receiver.recv())
            .await
            .unwrap()
            .unwrap();
        event
    })
}
fn stalled(budget: &Budget, value: u8) -> Connection {
    let mut c = verified_stream(budget, SIZE, move || {
        Ok((vec![], vec![value; SIZE as usize]))
    })
    .unwrap();
    assert!(matches!(next(&mut c), Event::Head(200, _)));
    // Let the reader reach the first chunk, then leave more bytes than
    // can fit in all the channel's slots together.
    assert!(matches!(next(&mut c), Event::Bytes(v) if v == vec![value; 16384]));
    c
}
fn cancel(mut c: Connection) {
    let task = c.task.take().unwrap();
    drop(c);
    task.abort();
    let result = runtime().unwrap().block_on(task);
    assert!(result.is_ok() || result.unwrap_err().is_cancelled());
}

#[test]
fn stalled_reads_share_the_document_limit_until_finished_or_cancelled() {
    let b = budget(2 * SIZE);
    let mut first = stalled(&b, 17);
    assert_eq!(b.available().bytes, SIZE);
    let second = stalled(&b, 99);
    assert_eq!(b.available().bytes, 0);
    assert!(matches!(
        verified_stream(&b, 1, || panic!("must not read")),
        Err(PortError::Quota)
    ));
    cancel(second);
    assert_eq!(b.available().bytes, SIZE);
    for _ in 1..8 {
        assert!(matches!(next(&mut first), Event::Bytes(v) if v == vec![17; 16384]));
    }
    assert!(matches!(next(&mut first), Event::End));
    runtime()
        .unwrap()
        .block_on(first.task.take().unwrap())
        .unwrap();
    assert_eq!(b.available(), b.limits());
}

#[test]
fn cancelling_the_waiter_cannot_reclaim_a_running_blocking_read() {
    let b = budget(SIZE);
    let (started, ready) = mpsc::channel();
    let (resume, gate) = mpsc::channel();
    let mut c = verified_stream(&b, SIZE, move || {
        let bytes = vec![0; SIZE as usize];
        started.send(()).unwrap();
        gate.recv_timeout(MAX_WAIT).unwrap();
        Ok((vec![], bytes))
    })
    .unwrap();
    ready.recv_timeout(MAX_WAIT).unwrap();
    let task = c.task.take().unwrap();
    task.abort();
    assert!(
        runtime()
            .unwrap()
            .block_on(task)
            .unwrap_err()
            .is_cancelled()
    );
    drop(c);
    // The async future is gone, but the blocking read has not returned.
    assert_eq!(b.available().bytes, 0);
    resume.send(()).unwrap();
    let deadline = Instant::now() + MAX_WAIT;
    while b.available().bytes == 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert_eq!(b.available(), b.limits());
}

#[test]
fn failed_verification_releases_its_reservation_without_a_response_head() {
    let b = budget(SIZE);
    let mut c = verified_stream(&b, SIZE, || Err(Error::Integrity)).unwrap();
    assert!(matches!(next(&mut c), Event::Failure("local integrity")));
    runtime().unwrap().block_on(c.task.take().unwrap()).unwrap();
    assert!(c.receiver.is_empty());
    assert_eq!(b.available(), b.limits());
}
