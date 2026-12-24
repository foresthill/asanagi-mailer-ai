/**
 * Exit when the desktop app that launched this server goes away.
 *
 * The app keeps the other end of our stdin open for as long as it lives. The OS
 * closes it however the app ends (quit, update, crash, force quit), so EOF here
 * is a reliable "parent is gone" signal on every platform, with no polling.
 *
 * Without this, old servers stayed behind after every quit/update (~150MB each)
 * and kept holding the saved port, which changed the UI's origin on next launch.
 */

/** Long enough for a mail that is being sent, short enough not to linger. */
const GRACE_MS = 60_000;

export function exitWithParent(): void {
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    setTimeout(() => process.exit(0), GRACE_MS).unref();
    // Next's own SIGTERM handler stops listening and lets running requests
    // finish. emit() rather than kill(): on Windows kill() ends us mid-request.
    if (!process.emit("SIGTERM", "SIGTERM")) process.exit(0);
  };
  process.stdin.on("end", stop);
  process.stdin.on("close", stop);
  process.stdin.on("error", stop);
  process.stdin.resume();
}
