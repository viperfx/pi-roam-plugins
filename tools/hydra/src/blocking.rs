//! A parent filesystem lane owns one worker. Exactly one job can be submitted
//! (including one in progress). Dropping an async waiter does not return the
//! worker's lease; a syscall cannot be cancelled by dropping a future.
use anyhow::{Context, Result};
use std::{
    sync::{Arc, mpsc},
    thread,
};
use tokio::sync::{Semaphore, oneshot};

type Job = Box<dyn FnOnce() + Send>;

pub(super) struct Lane {
    ready: Arc<Semaphore>,
    tx: mpsc::SyncSender<Job>,
}

impl Lane {
    pub(super) fn start(name: &str) -> Result<Self> {
        let (tx, rx) = mpsc::sync_channel::<Job>(1);
        thread::Builder::new()
            .name(format!("hydra-{name}"))
            .spawn(move || {
                for run in rx {
                    run();
                }
            })?;
        Ok(Self {
            ready: Arc::new(Semaphore::new(1)),
            tx,
        })
    }

    pub(super) async fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T> {
        let lease = self.ready.clone().acquire_owned().await?;
        let (done, result) = oneshot::channel();
        self.tx
            .try_send(Box::new(move || {
                let value = (!done.is_closed()).then(work);
                drop(lease);
                if let Some(value) = value {
                    let _ = done.send(value);
                }
            }))
            .ok()
            .context("filesystem worker unavailable")?;
        Ok(result.await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        future::Future,
        task::{Context, Poll, Waker},
    };

    #[tokio::test]
    async fn cancellation_keeps_lane_charged_until_work_finishes() -> Result<()> {
        let lane = Lane::start("fixture")?;
        let watch = Lane::start("fixture-watch")?;
        let (started, observed) = oneshot::channel();
        let (release, stalled) = mpsc::sync_channel(0);
        let mut running = Box::pin(lane.run(move || {
            started.send(()).unwrap();
            let _ = stalled.recv();
        }));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(running.as_mut().poll(&mut cx).is_pending());
        observed.await?;
        drop(running);

        let mut waiting = Box::pin(lane.run(|| panic!("cancelled waiter ran")));
        assert!(matches!(waiting.as_mut().poll(&mut cx), Poll::Pending));
        drop(waiting);
        assert_eq!(watch.run(|| 42).await?, 42);
        release.send(())?;
        assert_eq!(lane.run(|| 7).await?, 7);
        Ok(())
    }
}
