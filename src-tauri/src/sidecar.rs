//! Lifetime of the bundled Node server.
//!
//! The server watches its stdin (src/lib/exit-with-parent.ts) and exits on EOF.
//! We hold the write end here, so the OS closes it even if this app crashes or
//! is force-quit. `stop` closes it on purpose and waits briefly, so that the
//! next launch finds the saved port free.

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// The server stops listening at once; this only waits for running requests.
/// Past it we return WITHOUT killing: a mail may be on its way out, and the
/// server ends itself after its own grace period.
const STOP_WAIT: Duration = Duration::from_secs(3);

#[derive(Default)]
pub struct Sidecar(Mutex<Option<Child>>);

impl Sidecar {
    pub fn spawn(&self, cmd: &mut Command) -> std::io::Result<u32> {
        let child = cmd
            .env("ASANAGI_EXIT_WITH_PARENT", "1")
            .stdin(Stdio::piped())
            .spawn()?;
        let pid = child.id();
        *self.lock() = Some(child);
        Ok(pid)
    }

    /// Safe to call more than once.
    pub fn stop(&self) {
        self.stop_within(STOP_WAIT);
    }

    fn stop_within(&self, limit: Duration) -> bool {
        let Some(mut child) = self.lock().take() else {
            return true;
        };
        drop(child.stdin.take());
        let start = Instant::now();
        while start.elapsed() < limit {
            if !matches!(child.try_wait(), Ok(None)) {
                log::info!("server {} stopped", child.id());
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        log::warn!("server {} is finishing its last requests", child.id());
        false
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Child>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn sh(script: &str) -> Command {
        let mut c = Command::new("sh");
        c.args(["-c", script]);
        c
    }

    #[test]
    fn stop_ends_a_child_that_watches_stdin() {
        let s = Sidecar::default();
        s.spawn(&mut sh("cat >/dev/null")).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        assert!(matches!(s.lock().as_mut().unwrap().try_wait(), Ok(None)));
        assert!(s.stop_within(Duration::from_secs(3)));
        assert!(s.stop_within(Duration::ZERO)); // second call is a no-op
    }

    #[test]
    fn stop_does_not_kill_a_child_that_is_still_working() {
        let s = Sidecar::default();
        let pid = s.spawn(&mut sh("exec sleep 2")).unwrap();
        assert!(!s.stop_within(Duration::from_millis(200)));
        let alive = Command::new("kill").args(["-0", &pid.to_string()]).status();
        assert!(alive.unwrap().success());
    }
}
