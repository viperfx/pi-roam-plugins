//! Local enrolment diagnostics. Only fixed labels and aggregate counters leave
//! this module. Never format an Iroh or filesystem error here.
use iroh::{Endpoint, Watcher};
use std::{
    fmt::Write as _,
    io::Write as _,
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        mpsc::{SyncSender, sync_channel},
    },
    thread,
};

#[derive(Clone, Copy)]
pub(super) enum RelayHealth {
    Disabled,
    Pending,
    Ready,
}

impl RelayHealth {
    pub(super) fn read(endpoint: &Endpoint, enabled: bool) -> Self {
        if !enabled {
            Self::Disabled
        } else if endpoint
            .home_relay_status()
            .get()
            .iter()
            .any(|relay| relay.is_connected())
        {
            Self::Ready
        } else {
            Self::Pending
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Pending => "pending",
            Self::Ready => "ready",
        }
    }
}

#[derive(Clone, Copy)]
pub(super) enum GuestStage {
    Offer,
    Connect,
    Hello,
    Acknowledgement,
    Persist,
    Paired,
    LinkClosed,
}

impl GuestStage {
    fn line(self, relay: RelayHealth, timed_out: bool) -> String {
        let (stage, outcome) = match self {
            Self::Offer => ("offer", "failed"),
            Self::Connect => ("connect", "failed"),
            Self::Hello => ("hello", "failed"),
            Self::Acknowledgement => ("acknowledgement", "failed"),
            Self::Persist => ("persist", "failed"),
            Self::Paired => ("persist", "paired"),
            Self::LinkClosed => ("link", "closed"),
        };
        let outcome = if timed_out { "timeout" } else { outcome };
        let suffix = if matches!(self, Self::Paired) {
            ""
        } else {
            "; retrying"
        };
        format!(
            "Hydra: relay={} stage={stage} outcome={outcome}{suffix}",
            relay.label()
        )
    }
}

// A blocked journal must not delay retrying or serving an admitted link.
const GUEST_QUEUE: usize = 4;
pub(super) struct GuestDiagnostics(SyncSender<(GuestStage, RelayHealth, bool)>);

impl GuestDiagnostics {
    pub(super) fn start() -> Self {
        let (send, receive) = sync_channel::<(GuestStage, RelayHealth, bool)>(GUEST_QUEUE);
        let _ = thread::Builder::new()
            .name("hydra-diagnostics".into())
            .spawn(move || {
                let stderr = std::io::stderr();
                for (stage, relay, timed_out) in receive {
                    if writeln!(stderr.lock(), "{}", stage.line(relay, timed_out)).is_err() {
                        break;
                    }
                }
            });
        Self(send)
    }

    pub(super) fn note(&self, stage: GuestStage, relay: RelayHealth, timed_out: bool) {
        let _ = self.0.try_send((stage, relay, timed_out));
    }
}

#[derive(Clone, Copy)]
pub(super) enum Event {
    Retry,
    RetryFailed,
    HandshakeFull,
    HandshakeFailed,
    HandshakeComplete,
    HelloFull,
    HelloFailed,
    ClaimFailed,
    AckFailed,
    AckSent,
}

const EVENTS: [(Event, &str); 10] = [
    (Event::Retry, "retry_sent"),
    (Event::RetryFailed, "retry_failed"),
    (Event::HandshakeFull, "handshake_full"),
    (Event::HandshakeFailed, "handshake_failed"),
    (Event::HandshakeComplete, "handshake_complete"),
    (Event::HelloFull, "hello_full"),
    (Event::HelloFailed, "hello_failed"),
    (Event::ClaimFailed, "claim_failed"),
    (Event::AckFailed, "ack_failed"),
    (Event::AckSent, "ack_sent"),
];

#[derive(Default)]
pub(super) struct ParentDiagnostics([AtomicU64; EVENTS.len()]);

impl ParentDiagnostics {
    pub(super) fn note(&self, event: Event) {
        self.0[event as usize].fetch_add(1, Relaxed);
    }

    pub(super) fn report(&self, relay: RelayHealth) -> String {
        let mut report = format!("relay={}\n", relay.label());
        for (event, name) in EVENTS {
            writeln!(report, "{name}={}", self.0[event as usize].load(Relaxed)).unwrap();
        }
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_or_closed_journal_does_not_block_link() {
        let (send, receive) = sync_channel(GUEST_QUEUE);
        let log = GuestDiagnostics(send);
        for _ in 0..GUEST_QUEUE + 1 {
            log.note(GuestStage::Paired, RelayHealth::Ready, false);
        }
        assert_eq!(receive.try_iter().count(), GUEST_QUEUE);
        drop(receive);
        log.note(GuestStage::Connect, RelayHealth::Pending, true);
    }
}
