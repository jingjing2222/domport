//! Navigation-local monotonic time. The host can coalesce many document
//! turns into one tick, so a tick is a scheduling input, not a stopwatch.
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

pub(crate) struct Timeline {
    start: Cell<Instant>,
    frozen: Cell<Option<Instant>>,
    anchor: Cell<Option<(u64, Duration)>>,
}
impl Default for Timeline {
    fn default() -> Self {
        Self {
            start: Cell::new(Instant::now()),
            frozen: Cell::new(None),
            anchor: Cell::new(None),
        }
    }
}
impl Timeline {
    fn elapsed(&self, now: Instant) -> Duration {
        self.frozen
            .get()
            .unwrap_or(now)
            .duration_since(self.start.get())
    }
    pub(crate) fn now_ms(&self) -> f64 {
        self.at_ms(Instant::now())
    }
    pub(crate) fn at_ms(&self, instant: Instant) -> f64 {
        self.elapsed(instant).as_secs_f64() * 1000.
    }
    pub(crate) fn freeze(&self, now: Instant) {
        self.frozen.set(Some(now));
        self.anchor.set(None);
    }
    pub(crate) fn resume(&self, now: Instant) {
        if let Some(since) = self.frozen.take() {
            self.start.set(self.start.get() + now.duration_since(since));
        }
    }
    /// Pair the first host tick after creation or thaw with its active time.
    /// Later input retains its original sample time, including queue delay.
    pub(super) fn tick(&self, host_ns: u64) {
        if self.anchor.get().is_none() {
            self.anchor
                .set(Some((host_ns, self.elapsed(Instant::now()))))
        }
    }
    pub(super) fn event_ms(&self, host_ns: u64) -> f64 {
        let now = self.now_ms();
        let Some((anchor, elapsed)) = self.anchor.get() else {
            return now;
        };
        let delta = i128::from(host_ns) - i128::from(anchor);
        (elapsed.as_secs_f64() * 1000. + delta as f64 / 1e6).clamp(0., now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn multiple_freezes_preserve_exact_active_intervals_and_reset_input_sample_origin() {
        let clock = Timeline::default();
        let start = clock.start.get();
        let seconds = Duration::from_secs;
        clock.tick(7_000_000_000);
        clock.freeze(start + seconds(1));
        assert_eq!(clock.elapsed(start + seconds(100)), seconds(1));
        assert!(clock.anchor.get().is_none());
        clock.resume(start + seconds(100));
        assert_eq!(clock.elapsed(start + seconds(102)), seconds(3));
        clock.freeze(start + seconds(106));
        clock.resume(start + seconds(222));
        assert_eq!(clock.elapsed(start + seconds(223)), seconds(8));
    }
}
