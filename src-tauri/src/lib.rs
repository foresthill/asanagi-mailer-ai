mod external_links;
mod sidecar;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::Manager;

/// Buffers incoming `mailto:` URLs until the webview has loaded. On a cold start
/// (the app is launched BY a mailto click) the deep-link event fires before the
/// bundled Node server is up and the window has navigated, so we queue the URL
/// and flush it once the UI is ready. Managed as Tauri state.
#[derive(Default)]
struct MailtoQueue {
    ready: AtomicBool,
    pending: Mutex<Vec<String>>,
}

/// JS injected into the web UI to hand it a mailto URL. Sets a global (read on
/// mount — covers the listener-not-yet-mounted case) AND dispatches an event
/// (covers the app-already-running case). The web side parses it into a compose
/// tab (see src/components/mail/MailApp.tsx). The URL is serde-escaped, so it
/// cannot break out of the string literal.
const MAILTO_JS: &str = r#"(function(){
  var url = __URL__;
  try { window.__ASANAGI_PENDING_MAILTO__ = url; } catch(e){}
  try { window.dispatchEvent(new CustomEvent('asanagi:mailto', { detail: url })); } catch(e){}
})();"#;

/// Deliver a mailto URL to the web UI, or queue it if the UI isn't ready yet.
/// Only `mailto:` is accepted (other deep links are ignored).
fn deliver_mailto(handle: &tauri::AppHandle, url: String) {
    if !url.trim_start().to_ascii_lowercase().starts_with("mailto:") {
        return;
    }
    let state = handle.state::<MailtoQueue>();
    if state.ready.load(Ordering::SeqCst) {
        eval_mailto(handle, &url);
    } else if let Ok(mut q) = state.pending.lock() {
        log::info!("mailto queued (UI not ready yet)");
        q.push(url);
    }
}

/// Inject one mailto URL into the loaded web UI via `win.eval`.
fn eval_mailto(handle: &tauri::AppHandle, url: &str) {
    match handle.get_webview_window("main") {
        Some(win) => {
            let json = serde_json::to_string(url).unwrap_or_else(|_| "\"\"".into());
            let js = MAILTO_JS.replace("__URL__", &json);
            let _ = win.eval(&js);
            log::info!("mailto delivered to web UI");
        }
        None => log::warn!("mailto: no main window to deliver to"),
    }
}

/// Mark the UI ready and flush any mailto URLs that arrived during startup.
fn flush_mailto(handle: &tauri::AppHandle) {
    let state = handle.state::<MailtoQueue>();
    state.ready.store(true, Ordering::SeqCst);
    // Drain into an owned Vec so the mutex guard is released before we eval
    // (which reborrows `handle`), avoiding holding the lock across delivery.
    let urls: Vec<String> = match state.pending.lock() {
        Ok(mut q) => q.drain(..).collect(),
        Err(_) => return,
    };
    for u in urls {
        eval_mailto(handle, &u);
    }
}

/// Open a file or folder with the OS default handler (file manager / text
/// viewer). Used by the Help menu so users can reach logs from the GUI instead
/// of `cat` — and it works even when the Next.js server never started.
fn open_in_os(path: &Path) {
    #[cfg(target_os = "linux")]
    let prog = "xdg-open";
    #[cfg(target_os = "macos")]
    let prog = "open";
    #[cfg(target_os = "windows")]
    let prog = "explorer";
    if let Err(e) = std::process::Command::new(prog).arg(path).spawn() {
        log::error!("open_in_os failed for {}: {e}", path.display());
    }
}

/// Read the last ~`max` bytes of a log file for display (whole file if smaller).
/// Returns a placeholder line when the file is missing/unreadable so the error
/// page always shows *something* rather than a blank.
fn read_log_tail(path: &Path, max: u64) -> String {
    match std::fs::read(path) {
        Ok(bytes) => {
            let start = bytes.len().saturating_sub(max as usize);
            String::from_utf8_lossy(&bytes[start..]).into_owned()
        }
        Err(e) => format!("(読み込めません: {} — {e})", path.display()),
    }
}

/// Release builds run the bundled Next.js standalone server with a **bundled
/// Node runtime** and point the window at it; dev builds use `devUrl` (next dev
/// on :3100).
///
/// The standalone bundle (`.next-standalone/standalone`) ships as the resource
/// `server/`, and the Node binary ships as the resource `node` (see
/// tauri.conf.json `bundle.resources`; the binary is fetched in CI). The machine
/// no longer needs Node installed — we copy the bundled binary to a writable app
/// dir (the resource dir can be read-only, e.g. an AppImage mount), mark it
/// executable, and run it. If the bundled binary can't run on this machine
/// (glibc/arch mismatch), we fall back to a system `node` on PATH.

/// Pick a free localhost port instead of a hard-coded one — a fixed port
/// (3100) collides with dev servers / other apps and makes the server die with
/// EADDRINUSE. Falls back to 3100 if the probe fails.
fn free_port() -> u16 {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(3100)
}

/// Can we bind this exact port right now? (Immediately released — the Node
/// server grabs it moments later. A single-user desktop app won't race itself.)
fn port_is_free(p: u16) -> bool {
    p != 0 && std::net::TcpListener::bind(("127.0.0.1", p)).is_ok()
}

/// A port that STAYS THE SAME across launches. The webview loads
/// http://127.0.0.1:{port}, and browser storage (localStorage / IndexedDB) is
/// keyed by origin — so a different port each launch means an empty store every
/// time, i.e. "settings aren't retained". We persist the chosen port under the
/// app-data dir and reuse it; only when none is saved, the saved value is
/// invalid, or that port is currently taken do we pick (and save) a new free one.
fn stable_port(data_dir: Option<&Path>) -> u16 {
    let saved_path = data_dir.map(|d| d.join("server-port"));
    if let Some(p) = saved_path.as_ref() {
        if let Ok(s) = std::fs::read_to_string(p) {
            if let Ok(saved) = s.trim().parse::<u16>() {
                if port_is_free(saved) {
                    return saved;
                }
            }
        }
    }
    let port = free_port();
    if let Some(p) = saved_path.as_ref() {
        let _ = std::fs::write(p, port.to_string());
    }
    port
}

/// Bundled Node binary name (Windows needs the .exe extension to be executable).
#[cfg(windows)]
const NODE_BIN: &str = "node.exe";
#[cfg(not(windows))]
const NODE_BIN: &str = "node";
/// Name of the writable copy in the app-data dir.
#[cfg(windows)]
const RUNTIME_NODE: &str = "runtime-node.exe";
#[cfg(not(windows))]
const RUNTIME_NODE: &str = "runtime-node";

/// Resolve a runnable Node: the bundled binary lives in the (possibly read-only)
/// resource dir, so copy it once into the writable app-data dir and set +x.
/// Returns the resource copy as a fallback if no writable dir is available.
fn ensure_node(resource_dir: &Path, data_dir: Option<&Path>) -> PathBuf {
    let bundled = resource_dir.join(NODE_BIN);
    let Some(d) = data_dir else { return bundled };
    let dest = d.join(RUNTIME_NODE);
    // Copy when missing or a size mismatch (cheap freshness check across upgrades).
    let need_copy = match (std::fs::metadata(&dest), std::fs::metadata(&bundled)) {
        (Ok(a), Ok(b)) => a.len() != b.len(),
        _ => true,
    };
    if need_copy {
        if let Err(e) = std::fs::copy(&bundled, &dest) {
            log::error!("copy bundled node failed ({}): {e}", bundled.display());
            return bundled; // try the resource copy directly (may still be +x)
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o755));
    }
    dest
}

/// On Windows the app binary is a GUI ("windows") subsystem process with no
/// console (see main.rs), so spawning a console-subsystem child (node.exe) makes
/// Windows allocate and show a new console window — the stray "next-server" window
/// users were seeing. CREATE_NO_WINDOW suppresses it. No-op on macOS/Linux.
fn hide_console(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = cmd;
}

/// Does this `node` binary actually run here? Runs `node --version` and logs the
/// result — turns a silent "server never started" into a diagnosable line
/// (e.g. a GLIBC/arch error on stderr) in the app log.
fn node_works(bin: &Path) -> bool {
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--version");
    hide_console(&mut cmd); // don't flash a console window on Windows
    match cmd.output() {
        Ok(o) if o.status.success() => {
            log::info!(
                "node OK: {} {}",
                bin.display(),
                String::from_utf8_lossy(&o.stdout).trim()
            );
            true
        }
        Ok(o) => {
            log::error!(
                "node --version failed for {}: status={} stderr={}",
                bin.display(),
                o.status,
                String::from_utf8_lossy(&o.stderr).trim()
            );
            false
        }
        Err(e) => {
            log::error!("node not executable ({}): {e}", bin.display());
            false
        }
    }
}

/// A system Node on PATH / common locations, used only if the bundled one can't
/// run (glibc/arch mismatch). Must satisfy node:sqlite (Node ≥ 22.5).
fn system_node() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = vec![PathBuf::from(NODE_BIN)]; // PATH lookup
    #[cfg(not(windows))]
    for p in [
        "/usr/local/bin/node",
        "/usr/bin/node",
        "/opt/homebrew/bin/node",
        "/snap/bin/node",
    ] {
        cands.push(PathBuf::from(p));
    }
    cands.into_iter().find(|p| node_works(p))
}

/// Resolve the Node to run: bundled first, else a system fallback.
fn resolve_node(resource_dir: &Path, data_dir: Option<&Path>) -> PathBuf {
    let bundled = ensure_node(resource_dir, data_dir);
    if node_works(&bundled) {
        return bundled;
    }
    log::warn!("bundled node unusable on this machine; trying a system node");
    system_node().unwrap_or(bundled)
}

fn start_server(handle: &tauri::AppHandle) {
    let resource_dir = match handle.path().resource_dir() {
        Ok(d) => d,
        Err(e) => {
            log::error!("resource_dir unavailable: {e}");
            return;
        }
    };
    log::info!("resource_dir = {}", resource_dir.display());
    let server_js = resource_dir.join("server").join("server.js");
    let server_root = server_js
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| resource_dir.clone());
    if !server_js.exists() {
        log::error!("server.js missing at {}", server_js.display());
    }

    // .data（トークン・SQLite・設定）は設置先(読み取り専用のことがある)ではなく
    // OSのユーザーアプリデータ領域へ書く。Nodeサーバは ASANAGI_DATA_DIR を尊重する。
    let data_dir = handle.path().app_data_dir().ok();
    if let Some(ref d) = data_dir {
        let _ = std::fs::create_dir_all(d);
    }

    // 起動ごとにポートが変わると WebView のオリジンが変わり localStorage 等が
    // 毎回まっさらになる（＝設定が保持されない）。保存済みポートを再利用して固定する。
    let port = stable_port(data_dir.as_deref());
    log::info!("chosen server port = {port}");
    let node_bin = resolve_node(&resource_dir, data_dir.as_deref());
    let mut cmd = std::process::Command::new(&node_bin);
    cmd.arg(&server_js)
        .env("PORT", port.to_string())
        .env("HOSTNAME", "127.0.0.1")
        .current_dir(&server_root);
    if let Some(ref d) = data_dir {
        cmd.env("ASANAGI_DATA_DIR", d);
        log::info!("ASANAGI_DATA_DIR = {}", d.display());
    }

    // Capture the bundled Node server's stdout/stderr to a log the user can
    // inspect, so a startup crash is diagnosable instead of a silent hang.
    if let Some(ref d) = data_dir {
        if let Ok(f) = std::fs::File::create(d.join("server.log")) {
            if let Ok(f2) = f.try_clone() {
                cmd.stdout(std::process::Stdio::from(f));
                cmd.stderr(std::process::Stdio::from(f2));
            }
        }
    }

    // Windows: suppress the console window the spawned node.exe would otherwise
    // pop up (the app itself is a GUI subsystem with no console to inherit).
    hide_console(&mut cmd);

    match handle.state::<sidecar::Sidecar>().spawn(&mut cmd) {
        Ok(pid) => log::info!(
            "spawned standalone server (pid {pid}): {} {}",
            node_bin.display(),
            server_js.display()
        ),
        Err(e) => log::error!(
            "failed to spawn server (node={}, server={}): {e}",
            node_bin.display(),
            server_js.display()
        ),
    }

    let handle = handle.clone();
    let data_dir_for_thread = data_dir.clone();
    std::thread::spawn(move || {
        // Wait (up to ~20s) for the server to accept connections, then load it.
        let mut up = false;
        for _ in 0..80 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                up = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
        if let Some(win) = handle.get_webview_window("main") {
            if up {
                // Navigate to 127.0.0.1, NOT "localhost": the Next server binds
                // HOSTNAME=127.0.0.1 (IPv4) and the readiness probe above also
                // hits 127.0.0.1, but on many Linux boxes "localhost" resolves to
                // IPv6 ::1 first — where nothing listens — so a localhost load
                // fails with a webview connection error ("通信エラー") even though
                // the server is up. Matching the bound host removes that mismatch.
                log::info!("server up on {port}; navigating window to 127.0.0.1");
                match format!("http://127.0.0.1:{port}").parse() {
                    Ok(url) => {
                        let _ = win.navigate(url);
                    }
                    Err(e) => log::error!("bad server url: {e}"),
                }
                // UI is loading — release any mailto URL received during startup
                // (cold start where the app was launched by a mailto click).
                flush_mailto(&handle);
            } else {
                // The server never came up — show an actionable error with the
                // actual logs embedded (+ a Copy button), so the user doesn't
                // need a terminal / `cat`. The Help menu opens the same logs.
                log::error!("server did not start within timeout (port {port})");
                let app_log = handle
                    .path()
                    .app_log_dir()
                    .ok()
                    .map(|d| d.join("asanagi.log"));
                let server_log = data_dir_for_thread.as_ref().map(|d| d.join("server.log"));
                let combined = format!(
                    "=== logs/asanagi.log（起動処理） ===\n{}\n\n=== server.log（Node サーバ） ===\n{}",
                    app_log
                        .as_deref()
                        .map(|p| read_log_tail(p, 16 * 1024))
                        .unwrap_or_else(|| "(ログの場所を特定できません)".into()),
                    server_log
                        .as_deref()
                        .map(|p| read_log_tail(p, 16 * 1024))
                        .unwrap_or_else(|| "(ログの場所を特定できません)".into()),
                );
                // Embed the log text as a JSON string literal (serde handles all
                // escaping), then set it via textContent to dodge HTML/JS injection.
                let txt = serde_json::to_string(&combined)
                    .unwrap_or_else(|_| "\"(ログを表示できません)\"".into());
                let js = ERROR_PAGE_JS.replace("__LOG_TEXT__", &txt);
                let _ = win.eval(&js);
            }
        }
    });
}

/// The error page shown when the local server never comes up. `__LOG_TEXT__` is
/// replaced with a JSON string of the log tail; the page renders it read-only
/// with a Copy button and points at the Help menu for the log folder.
const ERROR_PAGE_JS: &str = r#"(function(){
  var txt = __LOG_TEXT__;
  document.documentElement.innerHTML =
    '<div style="font-family:system-ui,sans-serif;max-width:52rem;margin:2.5rem auto;padding:0 1.5rem;line-height:1.7;color:#222">'
    + '<h2 style="margin:0 0 .5rem">ローカルサーバを起動できませんでした</h2>'
    + '<p style="margin:.3rem 0">Node ランタイムはアプリに同梱されているため通常インストールは不要です。何度か再起動しても直らない場合は、下のログを開発者にお知らせください。</p>'
    + '<p style="margin:.3rem 0;color:#555">メニューバーの <b>ヘルプ → ログフォルダを開く</b> からも同じログを開けます。</p>'
    + '<div style="display:flex;gap:.5rem;margin:.8rem 0"><button id="asanagi-copy" style="padding:.4rem .9rem;border:1px solid #888;border-radius:.4rem;background:#f5f5f5;cursor:pointer;font-size:.9rem">ログをコピー</button></div>'
    + '<pre id="asanagi-log" style="background:#111;color:#eee;padding:1rem;border-radius:.5rem;max-height:24rem;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:.8rem;line-height:1.5"></pre>'
    + '</div>';
  document.getElementById('asanagi-log').textContent = txt;
  document.getElementById('asanagi-copy').onclick = function(){
    navigator.clipboard.writeText(txt).then(function(){ document.getElementById('asanagi-copy').textContent='コピーしました'; });
  };
})();"#;

/// Show a transient toast in the loaded web UI. Used by the manual "check for
/// update" flow so the user gets feedback (checking / up-to-date / downloaded)
/// without adding a dialog-plugin dependency. The message is injected via
/// textContent (serde-escaped), so it can't break out into HTML/JS.
fn notify_web(handle: &tauri::AppHandle, msg: &str) {
    let Some(win) = handle.get_webview_window("main") else {
        return;
    };
    let txt = serde_json::to_string(msg).unwrap_or_else(|_| "\"\"".into());
    let js = TOAST_JS.replace("__MSG__", &txt);
    let _ = win.eval(&js);
}

/// Toast element injected by `notify_web`. Reuses a single element so repeated
/// calls (checking → downloading → done) replace the text rather than stack.
const TOAST_JS: &str = r#"(function(){
  var msg = __MSG__;
  var id = 'asanagi-toast';
  var el = document.getElementById(id);
  if(!el){
    el = document.createElement('div');
    el.id = id;
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;max-width:90vw;padding:.7rem 1.1rem;border-radius:.6rem;background:rgba(20,20,20,.92);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3);white-space:pre-wrap;word-break:break-word';
    (document.body||document.documentElement).appendChild(el);
  }
  el.textContent = msg;
  if(el._t) clearTimeout(el._t);
  el._t = setTimeout(function(){ if(el&&el.parentNode) el.parentNode.removeChild(el); }, 9000);
})();"#;

/// Update-download progress toast with a real bar (the "seekbar" users asked
/// for): a labeled track whose fill width follows the download percent. Reuses
/// one element (id `asanagi-update-progress`), separate from the plain toast, so
/// repeated calls animate the same bar instead of stacking. `pct` is 0..=100.
fn notify_web_progress(handle: &tauri::AppHandle, label: &str, pct: u8) {
    let Some(win) = handle.get_webview_window("main") else {
        return;
    };
    let txt = serde_json::to_string(label).unwrap_or_else(|_| "\"\"".into());
    let js = PROGRESS_JS
        .replace("__LABEL__", &txt)
        .replace("__PCT__", &pct.min(100).to_string());
    let _ = win.eval(&js);
}

/// Remove the progress bar (download finished or failed). Safe if absent.
fn clear_web_progress(handle: &tauri::AppHandle) {
    if let Some(win) = handle.get_webview_window("main") {
        let _ = win.eval(
            "(function(){var e=document.getElementById('asanagi-update-progress');if(e&&e.parentNode)e.parentNode.removeChild(e);})();",
        );
    }
}

/// Progress toast injected by `notify_web_progress`: a label line above a track
/// with a fill whose width = percent. Reuses the element so updates animate.
const PROGRESS_JS: &str = r#"(function(){
  var label = __LABEL__;
  var pct = __PCT__;
  var id = 'asanagi-update-progress';
  var el = document.getElementById(id);
  if(!el){
    el = document.createElement('div');
    el.id = id;
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;width:min(90vw,360px);padding:.7rem 1.1rem;border-radius:.6rem;background:rgba(20,20,20,.92);color:#fff;font:14px/1.5 system-ui,-apple-system,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3)';
    var t = document.createElement('div'); t.className='asanagi-up-label'; t.style.cssText='margin-bottom:.5rem;white-space:pre-wrap;word-break:break-word';
    var track = document.createElement('div'); track.style.cssText='height:6px;border-radius:999px;background:rgba(255,255,255,.2);overflow:hidden';
    var fill = document.createElement('div'); fill.className='asanagi-up-fill'; fill.style.cssText='height:100%;width:0%;border-radius:999px;background:#4da3ff;transition:width .2s ease';
    track.appendChild(fill); el.appendChild(t); el.appendChild(track);
    (document.body||document.documentElement).appendChild(el);
  }
  el.querySelector('.asanagi-up-label').textContent = label;
  el.querySelector('.asanagi-up-fill').style.width = pct + '%';
})();"#;

/// Native OS dialog for update *results* — unlike `notify_web` (a toast injected
/// into the web UI), this is visible even when the web UI failed to load (the
/// exact case the user hit while updating FROM a broken build). Non-blocking.
fn notify_native(handle: &tauri::AppHandle, title: &str, msg: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    handle
        .dialog()
        .message(msg.to_string())
        .title(title.to_string())
        .kind(MessageDialogKind::Info)
        .show(|_| {});
}

/// After a manual update finishes downloading, offer「再起動」/「あとで」instead of
/// telling the user to quit and reopen. 「再起動」relaunches the app so the staged
/// update applies immediately (Tauri `AppHandle::restart` re-resolves the bundle on
/// macOS); 「あとで」leaves it to apply on the next normal launch. Non-blocking.
fn prompt_restart(handle: tauri::AppHandle, newv: String) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let msg =
        format!("バージョン {newv} をダウンロードしました。\n今すぐ再起動して適用しますか？");
    let h = handle.clone();
    handle
        .dialog()
        .message(msg)
        .title("アップデート完了")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "再起動".to_string(),
            "あとで".to_string(),
        ))
        .show(move |restart| {
            if restart {
                log::info!("manual update: restarting to apply");
                // On the main thread restart() skips RunEvent::Exit, so stop here.
                h.state::<sidecar::Sidecar>().stop();
                h.restart();
            } else {
                log::info!("manual update: apply deferred to next launch");
                notify_web(&h, "次回アプリを起動したときに適用されます。");
            }
        });
}

/// Manual update check from the Help menu. Reports progress via `notify_web`.
/// Unlike the silent startup check, this always tells the user the result —
/// including "already up to date" — because they explicitly asked.
async fn check_update_interactive(handle: tauri::AppHandle) {
    use tauri_plugin_updater::UpdaterExt;
    notify_web(&handle, "アップデートを確認しています…");
    let updater = match handle.updater() {
        Ok(u) => u,
        Err(e) => {
            log::warn!("updater unavailable: {e}");
            notify_web(&handle, "アップデート機能を利用できません。");
            notify_native(&handle, "アップデート", "アップデート機能を利用できません。");
            return;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            let newv = update.version.clone();
            let curv = update.current_version.clone();
            log::info!("manual check: update {curv} -> {newv}");
            // Show current vs latest and let the user confirm before downloading.
            // Non-blocking: the dialog's callback drives the download, so this
            // async fn returns while the dialog is open.
            confirm_and_install(handle.clone(), update, curv, newv);
        }
        Ok(None) => {
            let cur = handle.package_info().version.to_string();
            log::info!("manual check: up to date (v{cur})");
            let m = format!("最新版です（v{cur}）。");
            notify_web(&handle, &m);
            notify_native(&handle, "アップデート", &m);
        }
        Err(e) => {
            log::warn!("manual update check failed: {e}");
            // Split the former catch-all ("offline の可能性") into cause-specific
            // messages. The non-obvious case is TargetNotFound: the latest
            // release exists but carries no bundle for this OS/CPU — e.g. a
            // desktop build whose macOS job was cancelled, so latest.json ships
            // without the darwin target. That is NOT an offline problem, and the
            // old wording misled the user. Only genuine network errors keep the
            // offline wording.
            use tauri_plugin_updater::Error as UpErr;
            let m = match &e {
                UpErr::TargetNotFound(_) | UpErr::TargetsNotFound(_) => {
                    "最新リリースにこの環境（OS / CPU）向けの配布が見つかりませんでした。配信側のビルドが未完了の可能性があります。"
                }
                UpErr::Reqwest(_) | UpErr::Network(_) => {
                    "更新サーバに接続できませんでした（オフラインの可能性があります）。"
                }
                UpErr::ReleaseNotFound => {
                    "最新リリース情報が見つかりませんでした（配信側が準備中の可能性があります）。"
                }
                UpErr::Serialization(_) | UpErr::Semver(_) | UpErr::UrlParse(_) => {
                    "更新情報の形式が正しくありませんでした。"
                }
                UpErr::UnsupportedOs | UpErr::UnsupportedArch => {
                    "この OS / CPU は自動更新に対応していません。"
                }
                _ => "更新を確認できませんでした。",
            };
            notify_web(&handle, m);
            notify_native(&handle, "アップデート", m);
        }
    }
}

/// Confirmation step for the manual update flow: show the current and latest
/// versions with an「アップデート」/「あとで」choice, and only download when the
/// user confirms. The native dialog is non-blocking — its `FnOnce(bool)`
/// callback (true = user pressed「アップデート」) spawns the download, which is
/// staged and applied on the next launch.
fn confirm_and_install(
    handle: tauri::AppHandle,
    update: tauri_plugin_updater::Update,
    cur: String,
    new: String,
) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let msg = format!(
        "現在のバージョン: v{cur}\n最新のバージョン: v{new}\n\nアップデートしますか？\n（ダウンロード後に再起動で適用できます）"
    );
    let h = handle.clone();
    handle
        .dialog()
        .message(msg)
        .title("アップデートがあります")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "アップデート".to_string(),
            "あとで".to_string(),
        ))
        .show(move |ok| {
            if !ok {
                log::info!("manual update: user chose 'later'");
                notify_web(&h, "アップデートをキャンセルしました。");
                return;
            }
            let h2 = h.clone();
            let newv = new.clone();
            tauri::async_runtime::spawn(async move {
                // Show the bar at 0% up front so the user sees it start even
                // before the first chunk lands (the download used to look stuck
                // because progress was discarded and only a static toast showed).
                notify_web_progress(
                    &h2,
                    &format!("新しいバージョン {newv} をダウンロード中… 0%"),
                    0,
                );
                // Accumulate bytes across chunks and update the bar, but only when
                // the integer percent changes (≤100 evals total — no spamming the
                // WebView). content_length is None for a chunked/unknown response:
                // then we show downloaded MB without a percent and leave the bar.
                let hp = h2.clone();
                let newvp = newv.clone();
                let mut downloaded: u64 = 0;
                let mut last_pct: i32 = -1;
                let on_chunk = move |chunk: usize, total: Option<u64>| {
                    downloaded += chunk as u64;
                    let mb_d = downloaded as f64 / 1_048_576.0;
                    match total {
                        Some(total) if total > 0 => {
                            let pct = ((downloaded.saturating_mul(100)) / total).min(100) as i32;
                            if pct != last_pct {
                                last_pct = pct;
                                let mb_t = total as f64 / 1_048_576.0;
                                notify_web_progress(
                                    &hp,
                                    &format!(
                                        "新しいバージョン {newvp} をダウンロード中… {pct}%（{mb_d:.1}/{mb_t:.1} MB）"
                                    ),
                                    pct as u8,
                                );
                            }
                        }
                        _ => {
                            // Unknown total: update the label text with MB only.
                            notify_web_progress(
                                &hp,
                                &format!("新しいバージョン {newvp} をダウンロード中…（{mb_d:.1} MB）"),
                                0,
                            );
                        }
                    }
                };
                match update.download_and_install(on_chunk, || {}).await {
                    Ok(_) => {
                        log::info!("manual update installed; prompting restart");
                        clear_web_progress(&h2);
                        notify_web(
                            &h2,
                            &format!("バージョン {newv} をダウンロードしました。"),
                        );
                        // 「開き直してください」ではなく、再起動ボタンで即適用できるようにする。
                        prompt_restart(h2.clone(), newv.clone());
                    }
                    Err(e) => {
                        log::warn!("manual update install failed: {e}");
                        clear_web_progress(&h2);
                        let m = "更新のダウンロードに失敗しました。時間をおいて再度お試しください。";
                        notify_web(&h2, m);
                        notify_native(&h2, "アップデート", m);
                    }
                }
            });
        });
}

/// Localized labels for the native menu. Predefined roles (About/Services/
/// Copy/Paste/…) were previously left `None`, on the assumption macOS would
/// localize them by system language — but our bundle ships no `.lproj`, so AppKit
/// fell back to the development region (English) and the menu showed English
/// roles next to our Japanese custom items. We now give every item an explicit
/// label so the whole menu follows the in-app language (see `rebuild_menu`). The
/// role (behavior) is preserved regardless of the label we pass.
struct MenuStrings {
    file: &'static str,
    close_window: &'static str,
    edit: &'static str,
    view: &'static str,
    window: &'static str,
    help: &'static str,
    open_log_dir: &'static str,
    open_app_log: &'static str,
    open_server_log: &'static str,
    check_update: &'static str,
    quit: &'static str,
    // Predefined roles — labels only; macOS keeps each item's built-in behavior.
    about: &'static str,
    services: &'static str,
    hide: &'static str,
    hide_others: &'static str,
    show_all: &'static str,
    undo: &'static str,
    redo: &'static str,
    cut: &'static str,
    copy: &'static str,
    paste: &'static str,
    select_all: &'static str,
    // Passing a static label drops the macOS auto Enter/Exit toggle, but keeping
    // it `None` would leave this one item in English amid the localized menu.
    fullscreen: &'static str,
    minimize: &'static str,
    zoom: &'static str,
}

fn menu_strings(lang: &str) -> MenuStrings {
    match lang {
        "en" => MenuStrings {
            file: "File",
            close_window: "Close Window",
            edit: "Edit",
            view: "View",
            window: "Window",
            help: "Help",
            open_log_dir: "Open Log Folder",
            open_app_log: "Show App Log (asanagi.log)",
            open_server_log: "Show Server Log (server.log)",
            check_update: "Check for Updates…",
            quit: "Quit Asanagi",
            about: "About Asanagi",
            services: "Services",
            hide: "Hide Asanagi",
            hide_others: "Hide Others",
            show_all: "Show All",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            fullscreen: "Enter Full Screen",
            minimize: "Minimize",
            zoom: "Zoom",
        },
        "fr" => MenuStrings {
            file: "Fichier",
            close_window: "Fermer la fenêtre",
            edit: "Édition",
            view: "Présentation",
            window: "Fenêtre",
            help: "Aide",
            open_log_dir: "Ouvrir le dossier des journaux",
            open_app_log: "Afficher le journal de l’app (asanagi.log)",
            open_server_log: "Afficher le journal du serveur (server.log)",
            check_update: "Rechercher les mises à jour…",
            quit: "Quitter Asanagi",
            about: "À propos d’Asanagi",
            services: "Services",
            hide: "Masquer Asanagi",
            hide_others: "Masquer les autres",
            show_all: "Tout afficher",
            undo: "Annuler",
            redo: "Rétablir",
            cut: "Couper",
            copy: "Copier",
            paste: "Coller",
            select_all: "Tout sélectionner",
            fullscreen: "Activer le mode plein écran",
            minimize: "Réduire",
            zoom: "Zoom",
        },
        "zh" => MenuStrings {
            file: "文件",
            close_window: "关闭窗口",
            edit: "编辑",
            view: "显示",
            window: "窗口",
            help: "帮助",
            open_log_dir: "打开日志文件夹",
            open_app_log: "查看应用日志 (asanagi.log)",
            open_server_log: "查看服务器日志 (server.log)",
            check_update: "检查更新…",
            quit: "退出 Asanagi",
            about: "关于 Asanagi",
            services: "服务",
            hide: "隐藏 Asanagi",
            hide_others: "隐藏其他",
            show_all: "全部显示",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "拷贝",
            paste: "粘贴",
            select_all: "全选",
            fullscreen: "进入全屏幕",
            minimize: "最小化",
            zoom: "缩放",
        },
        // 既定（ja）。未知の lang もここに落とす。
        _ => MenuStrings {
            file: "ファイル",
            close_window: "ウィンドウを閉じる",
            edit: "編集",
            view: "表示",
            window: "ウィンドウ",
            help: "ヘルプ",
            open_log_dir: "ログフォルダを開く",
            open_app_log: "アプリログを表示 (asanagi.log)",
            open_server_log: "サーバログを表示 (server.log)",
            check_update: "アップデートを確認…",
            quit: "終了する",
            about: "Asanagi について",
            services: "サービス",
            hide: "Asanagi を隠す",
            hide_others: "ほかを隠す",
            show_all: "すべてを表示",
            undo: "取り消す",
            redo: "やり直す",
            cut: "カット",
            copy: "コピー",
            paste: "ペースト",
            select_all: "すべてを選択",
            fullscreen: "フルスクリーンにする",
            minimize: "しまう",
            zoom: "拡大/縮小",
        },
    }
}

/// Build the native menu with labels for `lang`. Generic over App/AppHandle so
/// both `install_menu` (startup) and `rebuild_menu` (command) share it. Menu
/// item ids are identical across languages, so the `on_menu_event` handler
/// registered once at startup keeps working after a rebuild.
fn build_menu<R: tauri::Runtime, M: tauri::Manager<R>>(
    m: &M,
    lang: &str,
) -> tauri::Result<tauri::menu::Menu<R>> {
    let s = menu_strings(lang);
    let open_dir = MenuItemBuilder::with_id("open_log_dir", s.open_log_dir).build(m)?;
    let open_app_log = MenuItemBuilder::with_id("open_app_log", s.open_app_log).build(m)?;
    let open_server_log =
        MenuItemBuilder::with_id("open_server_log", s.open_server_log).build(m)?;
    let check_update = MenuItemBuilder::with_id("check_update", s.check_update).build(m)?;

    // アプリメニュー（macOS は先頭サブメニュー＝アプリ名のメニュー）。
    // 「アップデートを確認…」は macOS 慣習に合わせ About の近く（アプリメニュー）に置く。
    let app_menu = SubmenuBuilder::new(m, &m.package_info().name)
        .items(&[
            &PredefinedMenuItem::about(m, Some(s.about), None)?,
            &PredefinedMenuItem::separator(m)?,
            &check_update,
            &PredefinedMenuItem::separator(m)?,
            &PredefinedMenuItem::services(m, Some(s.services))?,
            &PredefinedMenuItem::separator(m)?,
            &PredefinedMenuItem::hide(m, Some(s.hide))?,
            &PredefinedMenuItem::hide_others(m, Some(s.hide_others))?,
            &PredefinedMenuItem::show_all(m, Some(s.show_all))?,
            &PredefinedMenuItem::separator(m)?,
            &PredefinedMenuItem::quit(m, Some(s.quit))?,
        ])
        .build()?;
    // ファイル（ウィンドウを閉じる。終了はアプリメニューの慣習に合わせ移動）。
    let file = SubmenuBuilder::new(m, s.file)
        .items(&[&PredefinedMenuItem::close_window(m, Some(s.close_window))?])
        .build()?;
    // 編集: これが無いと macOS の WebView で ⌘C/⌘V/⌘X/⌘A が効かない（ペースト
    // できない不具合の原因）。Predefined ロールで OS 標準の挙動になる。
    let edit = SubmenuBuilder::new(m, s.edit)
        .items(&[
            &PredefinedMenuItem::undo(m, Some(s.undo))?,
            &PredefinedMenuItem::redo(m, Some(s.redo))?,
            &PredefinedMenuItem::separator(m)?,
            &PredefinedMenuItem::cut(m, Some(s.cut))?,
            &PredefinedMenuItem::copy(m, Some(s.copy))?,
            &PredefinedMenuItem::paste(m, Some(s.paste))?,
            &PredefinedMenuItem::select_all(m, Some(s.select_all))?,
        ])
        .build()?;
    // 表示
    let view = SubmenuBuilder::new(m, s.view)
        .items(&[&PredefinedMenuItem::fullscreen(m, Some(s.fullscreen))?])
        .build()?;
    // ウィンドウ
    let window = SubmenuBuilder::new(m, s.window)
        .items(&[
            &PredefinedMenuItem::minimize(m, Some(s.minimize))?,
            &PredefinedMenuItem::maximize(m, Some(s.zoom))?,
        ])
        .build()?;
    let help = SubmenuBuilder::new(m, s.help)
        .items(&[&open_dir, &open_app_log, &open_server_log])
        .build()?;
    MenuBuilder::new(m)
        .items(&[&app_menu, &file, &edit, &view, &window, &help])
        .build()
}

/// Rebuild the native menu in `lang` (ja|en|fr|zh). Called by the web UI on
/// startup and whenever the user switches the in-app language, so the macOS menu
/// bar follows the app language rather than only the system language.
#[tauri::command]
fn rebuild_menu(app: tauri::AppHandle, lang: String) -> Result<(), String> {
    let menu = build_menu(&app, &lang).map_err(|e| e.to_string())?;
    app.set_menu(menu).map_err(|e| e.to_string())?;
    // リモートオリジンからの invoke 許可漏れ等で「無反応」になった時に切り分け
    // できるよう、適用言語をログに残す（頻度は低い＝言語切替と起動時のみ）。
    log::info!("native menu rebuilt in lang = {lang}");
    Ok(())
}

/// Native Help menu → open the log folder / individual log files with the OS
/// default app, plus manual update-check and quit. Native so it works even when
/// the web UI failed to load (update-check feedback needs the UI, though). Built
/// in ja by default; the web UI calls `rebuild_menu` with the real locale on
/// load.
fn install_menu(app: &tauri::App) {
    match build_menu(app, "ja") {
        Ok(menu) => {
            if let Err(e) = app.set_menu(menu) {
                log::error!("install_menu set_menu failed: {e}");
            }
        }
        Err(e) => {
            log::error!("install_menu build failed: {e}");
            return;
        }
    }
    app.on_menu_event(move |app, event| {
        let log_dir = app.path().app_log_dir().ok();
        let data_dir = app.path().app_data_dir().ok();
        match event.id().as_ref() {
            "open_log_dir" => {
                // Prefer the log dir; fall back to the data dir (server.log lives there).
                if let Some(d) = log_dir.or(data_dir) {
                    open_in_os(&d);
                }
            }
            "open_app_log" => {
                if let Some(d) = log_dir {
                    open_in_os(&d.join("asanagi.log"));
                }
            }
            "open_server_log" => {
                if let Some(d) = data_dir {
                    open_in_os(&d.join("server.log"));
                }
            }
            "check_update" => {
                tauri::async_runtime::spawn(check_update_interactive(app.clone()));
            }
            _ => {}
        }
    });
}

/// tauri-plugin-log configured to also write a file in the app log dir, so a
/// release build's startup diagnostics (node path/version, chosen port, spawn
/// result, server up/timeout) are captured for troubleshooting — not just debug.
fn log_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_log::{Target, TargetKind};
    tauri_plugin_log::Builder::default()
        .level(log::LevelFilter::Info)
        .targets([
            Target::new(TargetKind::Stdout),
            Target::new(TargetKind::LogDir {
                file_name: Some("asanagi".into()),
            }),
        ])
        .build()
}

/// Check for a newer release and, if found, download+install it in the
/// background. We do NOT force a restart (the user is reading mail): the new
/// bundle is staged and takes effect on the next launch. Non-technical users
/// get updates automatically just by reopening the app. Failures (offline, no
/// latest.json yet, signature mismatch) are logged, never fatal.
/// Note: this covers macOS (.app) and Linux AppImage. .deb/.rpm are managed by
/// the system package manager and are not auto-updated here.
async fn check_for_update(handle: tauri::AppHandle) {
    use tauri_plugin_updater::UpdaterExt;
    let updater = match handle.updater() {
        Ok(u) => u,
        Err(e) => {
            log::warn!("updater unavailable: {e}");
            return;
        }
    };
    match updater.check().await {
        Ok(Some(update)) => {
            log::info!(
                "update available: {} -> {} (downloading in background)",
                update.current_version,
                update.version
            );
            match update.download_and_install(|_chunk, _total| {}, || {}).await {
                Ok(_) => log::info!("update installed; applies on next launch"),
                Err(e) => log::warn!("update install failed: {e}"),
            }
        }
        Ok(None) => log::info!("no update available (up to date)"),
        Err(e) => log::warn!("update check failed: {e}"),
    }
}

/// Save attachment bytes to a user-chosen path via the native Save dialog.
/// Needed because the desktop WebView (WKWebView) ignores blob `<a download>`
/// clicks unless a download handler is registered, so AttachmentList's browser
/// save path silently no-ops in the app. The web UI fetches the bytes
/// (local-first: never cached) and hands them here; we seed a Save dialog with
/// the filename and write the file. Returns true if saved, false if cancelled.
#[tauri::command]
async fn save_file_dialog(
    app: tauri::AppHandle,
    filename: String,
    bytes: Vec<u8>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    // blocking_* is safe here: async commands run off the main thread.
    let picked = app
        .dialog()
        .file()
        .set_file_name(&filename)
        .blocking_save_file();
    match picked {
        // Return the ACTUAL saved path so the UI can report the real filename
        // (the user may have renamed it in the dialog) and offer to open it.
        Some(fp) => {
            let path = fp.into_path().map_err(|e| e.to_string())?;
            std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
            Ok(Some(path.to_string_lossy().into_owned()))
        }
        // None = user cancelled the Save dialog — not an error.
        None => Ok(None),
    }
}

/// Open a file (or folder) with the OS default application. Used right after an
/// attachment is saved so the user can open it immediately. The path is one we
/// just wrote via the Save dialog / download folder — not arbitrary web input.
fn open_path_impl(path: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        // `start` needs an (empty) title arg first so a quoted path isn't taken as the title.
        std::process::Command::new("cmd")
            .args(["/C", "start", "", path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_path(path: String) -> Result<(), String> {
    open_path_impl(&path)
}

/// After an attachment is saved, show a native notice with the ACTUAL saved
/// filename and an「開く」/「閉じる」choice; 開く opens the file with the OS default
/// app. Non-blocking (like the updater dialogs) — the callback does the open.
#[tauri::command]
async fn notify_saved_with_open(handle: tauri::AppHandle, name: String, path: String) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let msg = format!("「{name}」を保存しました。");
    handle
        .dialog()
        .message(msg)
        .title("保存しました")
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "開く".to_string(),
            "閉じる".to_string(),
        ))
        .show(move |open| {
            if open {
                if let Err(e) = open_path_impl(&path) {
                    log::warn!("open saved file failed: {e}");
                }
            }
        });
}

/// Save attachment bytes directly into a folder (no dialog) — used when the user
/// turned off "ask every time". `dir` empty = the OS Downloads folder. Avoids
/// clobbering: if the name exists, append " (1)", " (2)", … Returns the path.
#[tauri::command]
async fn save_file_to_dir(
    app: tauri::AppHandle,
    dir: String,
    filename: String,
    bytes: Vec<u8>,
) -> Result<String, String> {
    use tauri::Manager;
    let base = if dir.trim().is_empty() {
        app.path().download_dir().map_err(|e| e.to_string())?
    } else {
        std::path::PathBuf::from(dir)
    };
    std::fs::create_dir_all(&base).map_err(|e| e.to_string())?;
    let target = unique_path(&base, &filename);
    std::fs::write(&target, &bytes).map_err(|e| e.to_string())?;
    Ok(target.to_string_lossy().into_owned())
}

/// Pick a folder (for the "default save location" setting). None = cancelled.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().blocking_pick_folder();
    match picked {
        Some(fp) => Ok(Some(
            fp.into_path()
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .into_owned(),
        )),
        None => Ok(None),
    }
}

/// A non-clobbering path inside `base` for `filename`: "doc.pdf" → "doc (1).pdf".
fn unique_path(base: &std::path::Path, filename: &str) -> std::path::PathBuf {
    let first = base.join(filename);
    if !first.exists() {
        return first;
    }
    let p = std::path::Path::new(filename);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(filename);
    let ext = p.extension().and_then(|s| s.to_str());
    for n in 1..10_000 {
        let name = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let cand = base.join(name);
        if !cand.exists() {
            return cand;
        }
    }
    first
}

/// Open an external http(s) URL in the OS default browser. The desktop WebView
/// does not open `target="_blank"` / external links itself (they silently do
/// nothing), so the frontend intercepts external-link clicks and routes them
/// here. Only http/https are allowed (no file://, javascript:, custom schemes).
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("https://") || u.starts_with("http://")) {
        return Err("unsupported url scheme".into());
    }
    // GUI アプリ（Finder/Dock 起動）は PATH が最小のことがあり、`open`/`xdg-open` を
    // 名前解決できず spawn が失敗する → 従来はフロントの .catch で握り潰され「リンクが
    // 開かない」になっていた。macOS は絶対パスで確実に起動する。失敗はログに残す。
    #[cfg(target_os = "linux")]
    let prog = "xdg-open";
    #[cfg(target_os = "macos")]
    let prog = "/usr/bin/open";
    #[cfg(target_os = "windows")]
    let prog = "explorer";
    // Log the host only: mail links often carry sign-in or reset tokens.
    let host = u
        .parse::<tauri::Url>()
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_owned))
        .unwrap_or_default();
    match std::process::Command::new(prog).arg(u).spawn() {
        Ok(_) => {
            log::info!("open_external: launched {prog} for {host}");
            Ok(())
        }
        Err(e) => {
            log::error!("open_external failed: {prog} {host}: {e}");
            Err(e.to_string())
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use tauri_plugin_deep_link::DeepLinkExt;
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(log_plugin())
        .plugin(external_links::init())
        .invoke_handler(tauri::generate_handler![
            save_file_dialog,
            save_file_to_dir,
            open_path,
            notify_saved_with_open,
            pick_folder,
            open_external,
            rebuild_menu
        ])
        .manage(MailtoQueue::default())
        .manage(sidecar::Sidecar::default())
        .setup(|app| {
            // Native Help menu (log access) — available in both dev and release.
            install_menu(app);
            // mailto: handler — the OS opens a `mailto:` URL (e.g. from "open in
            // email") and the deep-link plugin hands it here; forward to the web UI
            // (queued until the UI is ready; see deliver_mailto/flush_mailto).
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for u in event.urls() {
                    deliver_mailto(&handle, u.to_string());
                }
            });
            // Cold start: the launch URL may already be available.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for u in urls {
                    deliver_mailto(app.handle(), u.to_string());
                }
            }
            // Release: launch the bundled standalone server. Dev: use devUrl.
            if !cfg!(debug_assertions) {
                start_server(app.handle());
                // 起動時にバックグラウンドで更新確認（再起動は強制しない＝次回起動で適用）。
                let h = app.handle().clone();
                tauri::async_runtime::spawn(check_for_update(h));
            } else {
                // Dev loads devUrl immediately, so the mailto queue is ready now.
                app.state::<MailtoQueue>().ready.store(true, Ordering::SeqCst);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                handle.state::<sidecar::Sidecar>().stop();
            }
        });
}
