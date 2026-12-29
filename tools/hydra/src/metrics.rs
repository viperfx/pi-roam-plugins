//! Persistent round-robin counters per enrolled machine. Only the previous
//! connection counters stay in RAM. The file is local to the pinned slot.
use crate::{Link, MAX_STREAMS, Parent};
use std::{
    fmt::Write,
    fs::File,
    io,
    os::unix::fs::FileExt,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::Instant;

// Number of buckets, seconds per bucket. Slots are reused at the next wrap.
const WINDOWS: [(usize, u64); 3] = [(60, 60), (96, 900), (168, 3600)];
const WORDS: usize = 14;
const SIZE: usize = WORDS * 8;
const FILE_SIZE: u64 = ((WINDOWS[0].0 + WINDOWS[1].0 + WINDOWS[2].0) * SIZE) as u64;
const RATE_FIELDS: std::ops::Range<usize> = 2..7;

#[derive(Default)]
pub(super) struct History {
    previous: Option<(Instant, [u64; 5])>,
}

// timestamp of bucket, last observation, peer inode, path, number of
// observations, number of rate observations, eight sums (fixed point).
type Bucket = [u64; WORDS];
fn offset(level: usize, bucket: u64) -> u64 {
    let base: usize = WINDOWS[..level].iter().map(|w| w.0).sum();
    (base as u64 + bucket % WINDOWS[level].0 as u64) * SIZE as u64
}
fn read(file: &File, pos: u64) -> io::Result<Bucket> {
    let mut bytes = [0; SIZE];
    file.read_exact_at(&mut bytes, pos)?;
    Ok(std::array::from_fn(|i| {
        u64::from_le_bytes(bytes[i * 8..i * 8 + 8].try_into().unwrap())
    }))
}
fn record(
    file: &File,
    inode: u64,
    time: u64,
    direct: bool,
    values: [u64; 8],
    rates: bool,
) -> io::Result<()> {
    for (level, (_, step)) in WINDOWS.iter().enumerate() {
        let tick = time / step;
        let pos = offset(level, tick);
        let mut row = read(file, pos)?;
        if row[0] != tick || row[2] != inode || row[1] > time {
            row = [0; WORDS];
        }
        row[0] = tick;
        row[1] = time;
        row[2] = inode;
        row[3] = direct.into();
        row[4] = row[4].saturating_add(1);
        row[5] = row[5].saturating_add(u64::from(rates));
        for (i, value) in values.iter().enumerate() {
            if rates || !RATE_FIELDS.contains(&i) {
                row[i + 6] = row[i + 6].saturating_add(*value);
            }
        }
        let mut bytes = [0; SIZE];
        for (word, chunk) in row.iter().zip(bytes.as_chunks_mut::<8>().0) {
            chunk.copy_from_slice(&word.to_le_bytes());
        }
        file.write_all_at(&bytes, pos)?;
    }
    Ok(())
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn history(file: &File, inode: u64, time: u64, level: usize, out: &mut String) -> io::Result<()> {
    let (count, step) = WINDOWS[level];
    let last = time / step;
    for tick in last.saturating_sub(count as u64 - 1)..=last {
        let row = read(file, offset(level, tick))?;
        if row[0] != tick
            || row[1] / step != tick
            || row[1] > time
            || row[2] != inode
            || row[4] == 0
        {
            continue;
        }
        write!(
            out,
            "{} {} {}",
            tick * step,
            row[1],
            if row[3] == 1 { "direct" } else { "relay" }
        )
        .unwrap();
        for (i, total) in row[6..].iter().enumerate() {
            let samples = if RATE_FIELDS.contains(&i) {
                row[5]
            } else {
                row[4]
            };
            match total.checked_div(samples) {
                Some(n) => write!(out, " {n}").unwrap(),
                None => out.push_str(" -"),
            }
        }
        out.push('\n');
    }
    Ok(())
}

impl Link {
    fn sample(&self, state: &crate::state::State, id: &str, time: u64) -> anyhow::Result<()> {
        let paths = self.conn.paths();
        let Some(path) = crate::current_path(&paths) else {
            self.history.lock().unwrap().previous = None;
            return Ok(());
        };
        let stats = self.conn.stats();
        let counters = [
            stats.udp_rx.bytes,
            stats.udp_tx.bytes,
            stats.udp_rx.datagrams,
            stats.udp_tx.datagrams,
            stats.lost_packets,
        ];
        let stamp = Instant::now();
        let previous = self
            .history
            .lock()
            .unwrap()
            .previous
            .replace((stamp, counters));
        let mut values = [0; 8];
        values[0] = path.rtt().as_micros() as u64;
        values[1] = (MAX_STREAMS - self.streams.available_permits()) as u64 * 1000;
        values[7] = path.stats().cwnd.saturating_mul(1000);
        let mut rates = false;
        if let Some((then, old)) = previous {
            let dt = stamp.duration_since(then);
            if dt >= Duration::from_secs(1)
                && dt <= Duration::from_secs(23)
                && counters.iter().zip(old).all(|(n, o)| *n >= o)
            {
                rates = true;
                for i in 0..5 {
                    values[2 + i] =
                        ((counters[i] - old[i]) as f64 * 1000.0 / dt.as_secs_f64()).round() as u64;
                }
            }
        }
        // Open under the same lock as revoke. Once the fd is open, a
        // concurrent unlink leaves this write on the retired inode only.
        let (file, inode) = {
            let Some(_txn) = state.try_transaction()? else {
                return Ok(());
            };
            if self.pin.check(state, id).is_err() {
                return Ok(());
            }
            self.pin.metrics(FILE_SIZE)?
        };
        record(&file, inode, time, path.is_ip(), values, rates)?;
        Ok(())
    }
}

impl Parent {
    // Run separately from the grant watchdog. Never hold the link map lock
    // during I/O. A full or unavailable disk cannot suspend revocation.
    pub(super) fn sample_links(&self) {
        let links = self.links.lock().unwrap().clone();
        let time = now();
        let mut errors = 0;
        for (id, link) in links {
            if self.check(&id, &link) && link.sample(&self.state, &id, time).is_err() {
                errors += 1;
            }
        }
        if errors > 0 {
            eprintln!("Hydra: cannot persist {errors} link histories");
        }
    }

    pub(super) fn report(&self, id: &str, query: u8) -> anyhow::Result<String> {
        let level = match query {
            b'H' => 0,
            b'T' => 1,
            b'W' => 2,
            _ => anyhow::bail!("unknown history window"),
        };
        let mut result = String::from_utf8(self.path(id).to_vec())?;
        let Some((file, inode)) = self.state.metrics(id)? else {
            return Ok(result);
        };
        history(&file, inode, now(), level, &mut result)?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::TestDir;
    #[test]
    fn rolling_windows_survive_reopen_expire_and_do_not_mix_pins() -> io::Result<()> {
        let tmp = TestDir::new();
        let path = tmp.0.join("history");
        let file = File::create_new(&path)?;
        file.set_len(FILE_SIZE)?;
        let start = 1800000000;
        record(&file, 4, start, true, [1000; 8], false)?;
        record(&file, 4, start + 30, false, [3000; 8], true)?;
        drop(file);
        let file = File::options().read(true).write(true).open(path)?;
        for (level, (count, step)) in WINDOWS.iter().copied().enumerate() {
            let mut out = String::new();
            history(&file, 4, start + 31, level, &mut out)?;
            assert!(out.contains("relay 2000 2000 3000 3000 3000 3000 3000 2000"));
            out.clear();
            history(&file, 5, start + 31, level, &mut out)?;
            assert!(out.is_empty());
            history(&file, 4, start + count as u64 * step, level, &mut out)?;
            assert!(out.is_empty());
        }
        for n in 1..=200 {
            record(&file, 4, start + n * 3600, true, [123; 8], false)?;
        }
        let mut out = String::new();
        history(&file, 4, start + 200 * 3600, 2, &mut out)?;
        assert_eq!(out.lines().count(), 168);
        assert!(out.contains(" - - - - - "));
        assert_eq!(file.metadata()?.len(), FILE_SIZE);
        Ok(())
    }
}
