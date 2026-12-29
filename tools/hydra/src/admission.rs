//! Bounded admission after Iroh authenticates a peer. A pin is a scheduling
//! hint here, never a substitute for checking the slot on disk.
use anyhow::{Result, ensure};
use iroh::EndpointId;
use std::{
    collections::HashSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::time::Instant;

pub(super) const NEW_HELLO: Duration = Duration::from_secs(3);
pub(super) const CLAIM_WAIT: Duration = Duration::from_secs(1);
pub(super) const RETRY: Duration = Duration::from_millis(25);

#[derive(Default)]
pub(super) struct Pending(Mutex<PendingPeers>);

#[derive(Default)]
struct PendingPeers {
    peers: HashSet<EndpointId>,
    new: usize,
    paired: usize,
}

// A stalled hello cannot borrow from another class. QUIC handshakes must use a
// separate common budget: Incoming has no authenticated client ID yet.
const NEW: usize = 16;
const PAIRED: usize = 16;

impl Pending {
    pub(super) fn acquire(self: &Arc<Self>, peer: EndpointId, paired: bool) -> Option<Hello> {
        let mut state = self.0.lock().unwrap();
        if (if paired {
            state.paired == PAIRED
        } else {
            state.new == NEW
        }) || !state.peers.insert(peer)
        {
            return None;
        }
        if paired {
            state.paired += 1;
        } else {
            state.new += 1;
        }
        Some(Hello {
            pending: self.clone(),
            peer,
            paired,
        })
    }
}

pub(super) struct Hello {
    pending: Arc<Pending>,
    peer: EndpointId,
    paired: bool,
}

impl Drop for Hello {
    fn drop(&mut self) {
        let mut state = self.pending.0.lock().unwrap();
        state.peers.remove(&self.peer);
        if self.paired {
            state.paired -= 1;
        } else {
            state.new -= 1;
        }
    }
}

// Drop the waiting side even if a filesystem syscall has not returned yet.
// A worker checks again after preparatory I/O and at the pin commit point.
#[derive(Clone)]
pub(super) struct Attempt {
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
}

impl Attempt {
    pub(super) fn new(deadline: Instant) -> (Self, CancelOnDrop) {
        let cancelled = Arc::new(AtomicBool::new(false));
        (
            Self {
                deadline,
                cancelled: cancelled.clone(),
            },
            CancelOnDrop(cancelled),
        )
    }

    pub(super) fn check(&self) -> Result<()> {
        ensure!(Instant::now() < self.deadline, "admission deadline passed");
        ensure!(
            !self.cancelled.load(Ordering::Acquire),
            "admission cancelled"
        );
        Ok(())
    }
}

pub(super) struct CancelOnDrop(Arc<AtomicBool>);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use iroh::SecretKey;

    #[test]
    fn hello_caps_are_distinct_and_one_lease_per_authenticated_key() {
        let pending = Arc::new(Pending::default());
        let keys = || SecretKey::generate().public();
        let mut new: Vec<_> = (0..NEW)
            .map(|_| pending.acquire(keys(), false).unwrap())
            .collect();
        assert!(pending.acquire(keys(), false).is_none());
        assert!(pending.acquire(new[0].peer, true).is_none());
        let paired: Vec<_> = (0..PAIRED)
            .map(|_| pending.acquire(keys(), true).unwrap())
            .collect();
        assert!(pending.acquire(keys(), true).is_none());
        let peer = new.pop().unwrap().peer;
        assert!(pending.acquire(peer, false).is_some());
        drop(paired);
        assert!(pending.acquire(keys(), true).is_some());
    }
}
