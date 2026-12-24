// Boots the packaged standalone server the way the desktop app does (stdin held
// open by a parent process), kills that parent with SIGKILL, and asserts that
//   1. the port is released right away (next launch reuses the same origin),
//   2. a request that was already running still completes,
//   3. the server process is gone afterwards.
// Usage: node scripts/check-sidecar-exit.mjs   (after npm run build:standalone)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 3124;
const server = path.resolve(".next-standalone/standalone/server.js");
const dataDir = mkdtempSync(path.join(tmpdir(), "asanagi-sidecar-"));

const parentCode = `
  const c = require("node:child_process").spawn(process.execPath, [${JSON.stringify(server)}],
    { stdio: ["pipe", "ignore", "inherit"] });
  console.log(c.pid);
  setInterval(() => {}, 1000);`;
const parent = spawn(process.execPath, ["-e", parentCode], {
  stdio: ["ignore", "pipe", "inherit"],
  env: {
    ...process.env,
    PORT: String(PORT),
    HOSTNAME: "127.0.0.1",
    ASANAGI_DATA_DIR: dataDir,
    ASANAGI_EXIT_WITH_PARENT: "1",
  },
});
const pid = Number(await new Promise((r) => parent.stdout.once("data", (d) => r(String(d)))));

const alive = () => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (what, seconds, ok) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100))
    if (await ok()) return console.log(`✓ ${what}`);
  throw new Error(`timed out: ${what}`);
};
const portFree = () =>
  new Promise((r) => {
    const s = net.createServer();
    s.once("error", () => r(false));
    s.listen(PORT, "127.0.0.1", () => s.close(() => r(true)));
  });

try {
  await until("server is up", 40, () =>
    fetch(`http://127.0.0.1:${PORT}/api/ai/status`).then((r) => r.ok, () => false),
  );
  await sleep(1000);
  if (!alive()) throw new Error("server exited while its parent was alive");

  // A request whose body is only half sent = work in progress.
  const body = JSON.stringify({ text: "架空の自己紹介" });
  const bytes = Buffer.from(body);
  const sock = net.connect(PORT, "127.0.0.1");
  let reply = "";
  sock.on("data", (d) => (reply += d));
  sock.on("error", (e) => (reply += `socket error: ${e.message}`));
  sock.write(
    `POST /api/ai/self-profile HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nContent-Type: application/json\r\nContent-Length: ${bytes.length}\r\nConnection: close\r\n\r\n`,
  );
  sock.write(bytes.subarray(0, 5));
  await sleep(500);

  parent.kill("SIGKILL");
  await until("port is released", 5, portFree);
  if (!alive()) throw new Error("server dropped a running request");
  sock.write(bytes.subarray(5));
  await until("running request completed", 10, () => reply.startsWith("HTTP/1.1 200"));
  await until("server process is gone", 10, () => !alive());
} finally {
  parent.kill("SIGKILL");
  if (alive()) process.kill(pid, "SIGKILL");
  rmSync(dataDir, { recursive: true, force: true });
}
