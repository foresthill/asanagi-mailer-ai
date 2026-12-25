//! Keeps external pages out of the app window: any navigation to another site
//! is cancelled and opened in the OS browser instead.
//!
//! Why this lives in Rust: HTML mail is shown in a sandboxed iframe without
//! `allow-scripts`, and WebKit (macOS) never fires event listeners inside such a
//! frame — not even ones the parent page attached. The web UI therefore cannot
//! see clicks on mail links there; the frame navigated itself to the link and
//! turned blank. The navigation callback sees every frame, so it is the reliable
//! place on macOS. Chromium (Windows) does fire the listener, so the web UI
//! handles the click first and nothing reaches this point.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Url, Wry};

/// Connecting Gmail navigates the whole window: local start route → Google →
/// local callback. The callback only gives us a URL (no frame), so that trip is
/// recognised by where it starts.
const SIGN_IN_START: &str = "/api/auth/google";

#[derive(Debug, PartialEq)]
enum Action {
    Allow,
    OpenInBrowser,
}

#[derive(Default)]
struct NavigationGuard {
    signing_in: AtomicBool,
}

impl NavigationGuard {
    fn decide(&self, url: &Url) -> Action {
        // about:srcdoc, blob:, data:, tauri: … never leave the app.
        if !matches!(url.scheme(), "http" | "https") {
            return Action::Allow;
        }
        if is_local(url) {
            // Any other local page means the sign-in finished or was abandoned.
            self.signing_in
                .store(url.path() == SIGN_IN_START, Ordering::SeqCst);
            return Action::Allow;
        }
        if self.signing_in.load(Ordering::SeqCst) {
            Action::Allow
        } else {
            Action::OpenInBrowser
        }
    }
}

/// The bundled server (127.0.0.1), the dev server, and Tauri's own pages
/// (`tauri.localhost` on Windows).
fn is_local(url: &Url) -> bool {
    matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "tauri.localhost")
    )
}

pub fn init() -> TauriPlugin<Wry> {
    let guard = NavigationGuard::default();
    Builder::new("external-links")
        .on_navigation(move |webview, url| {
            if guard.decide(url) == Action::Allow {
                return true;
            }
            if crate::open_external(url.to_string()).is_err() {
                crate::notify_web(webview.app_handle(), "ブラウザで開けませんでした。");
            }
            false
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decide(guard: &NavigationGuard, url: &str) -> Action {
        guard.decide(&url.parse().unwrap())
    }

    #[test]
    fn mail_links_open_in_the_browser() {
        let guard = NavigationGuard::default();
        assert_eq!(decide(&guard, "http://127.0.0.1:61000/"), Action::Allow);
        assert_eq!(decide(&guard, "https://example.com/a?b=c"), Action::OpenInBrowser);
        assert_eq!(decide(&guard, "http://example.com/"), Action::OpenInBrowser);
        // Look-alike hosts are not ours.
        assert_eq!(decide(&guard, "https://127.0.0.1.example.com/"), Action::OpenInBrowser);
    }

    #[test]
    fn app_pages_stay_in_the_window() {
        let guard = NavigationGuard::default();
        for url in [
            "about:srcdoc",
            "about:blank",
            "blob:http://127.0.0.1:61000/0b1c",
            "tauri://localhost/",
            "http://tauri.localhost/",
            "http://localhost:3100/",
        ] {
            assert_eq!(decide(&guard, url), Action::Allow, "{url}");
        }
    }

    #[test]
    fn gmail_sign_in_stays_in_the_window_until_it_returns() {
        let guard = NavigationGuard::default();
        decide(&guard, "http://127.0.0.1:61000/api/auth/google?accountId=x");
        assert_eq!(decide(&guard, "https://accounts.google.com/o/oauth2/v2/auth"), Action::Allow);
        // Company sign-in pages on other domains are part of the same trip.
        assert_eq!(decide(&guard, "https://sso.example.com/login"), Action::Allow);
        decide(&guard, "http://127.0.0.1:61000/api/auth/google/callback?code=x");
        assert_eq!(decide(&guard, "https://example.com/"), Action::OpenInBrowser);
    }

    #[test]
    fn abandoned_sign_in_does_not_leave_the_guard_open() {
        let guard = NavigationGuard::default();
        decide(&guard, "http://127.0.0.1:61000/api/auth/google");
        decide(&guard, "http://127.0.0.1:61000/");
        assert_eq!(decide(&guard, "https://example.com/"), Action::OpenInBrowser);
    }
}
