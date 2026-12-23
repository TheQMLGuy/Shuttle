// The Notion desktop app in the middle column of a Team project's pages, in place of Notion on the web.
// Shuttle does not draw Notion here: it takes the app's own window and makes it a child of Shuttle's window,
// laid over the middle column like the other panes (panes.rs). What you see and type is the app itself,
// signed in with its own account and keeping its own offline copy. When Shuttle closes, or the page lets
// the view go, the window is given back to the desktop as it was.
// No debugging port is opened on the app: that would let any program on this computer drive your Notion.
// Without one, Shuttle cannot read the app's address, so "Use this page" asks the app for its link
// (Ctrl+L, Notion's "copy link to this page") and reads it from the clipboard.
use crate::panes::emit_ui;
use crate::util::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::AppHandle;

/// The address the Notion app opens for a page of Notion on the web: notion://www.notion.so/...
pub fn app_url(url: &str) -> String {
    let u = url.trim();
    if let Some(rest) = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")) {
        return format!("notion://{rest}");
    }
    if u.starts_with("notion://") {
        u.to_string()
    } else {
        "notion://www.notion.so/".into()
    }
}

/// Where the Notion app is: the path in Settings if you set one, else where its installer puts it.
pub fn exe() -> Option<PathBuf> {
    let custom = str_of(&crate::store::get_settings(), "notionAppPath");
    let p = if custom.trim().is_empty() {
        PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join("Programs").join("Notion").join("Notion.exe")
    } else {
        PathBuf::from(custom.trim())
    };
    p.is_file().then_some(p)
}

/// This run, the app would not open: the web view stands in until Shuttle starts again.
static FAILED: AtomicBool = AtomicBool::new(false);

/// Team pages use the app unless Settings say "web", it is not installed, or it would not open this run.
pub fn wanted() -> bool {
    cfg!(windows) && str_of(&crate::store::get_settings(), "notionApp") != "web" && !FAILED.load(Ordering::SeqCst) && exe().is_some()
}

/// What Settings and the page show: is the app there, and is it the one in use?
pub fn status() -> Value {
    json!({ "installed": exe().is_some(), "path": exe().map(|p| path_str(&p)), "inUse": held().is_some(), "failed": FAILED.load(Ordering::SeqCst) })
}

/// The window Shuttle holds, and how it was before, to give it back that way.
#[derive(Clone, Copy)]
struct Held {
    hwnd: isize,
    style: isize,
    ex: isize,
    rect: (i32, i32, i32, i32),
}
static HELD: Mutex<Option<Held>> = Mutex::new(None);
/// Bumped whenever the held window changes, so an old title watcher stops.
static WATCH: AtomicU64 = AtomicU64::new(0);

fn held() -> Option<Held> {
    *HELD.lock().unwrap_or_else(|e| e.into_inner())
}

/// The page's request for the "notion" view, when the app serves it. None: the web view serves it.
pub async fn op(app: &AppHandle, op: &str, args: &Value) -> R<Option<Value>> {
    #[cfg(not(windows))]
    {
        let _ = (app, op, args);
        return Ok(None);
    }
    #[cfg(windows)]
    {
        if op == "open" {
            if !wanted() {
                return Ok(None);
            }
            let (a, args) = (app.clone(), args.clone());
            let r = tauri::async_runtime::spawn_blocking(move || win::open(&a, &args)).await.s()?;
            return match r {
                Ok(()) => Ok(Some(json!({ "app": true }))),
                Err(e) => {
                    FAILED.store(true, Ordering::SeqCst);
                    emit_ui(app, "pane:state", json!({ "label": "notion", "fallback": e }));
                    Ok(None)
                }
            };
        }
        let Some(h) = held() else { return Ok(None) };
        match op {
            "bounds" => win::bounds(app, h, args),
            "show" => win::show(h, true),
            "hide" => win::show(h, false),
            "navigate" => win::navigate(&str_of(args, "url")),
            "back" => {
                win::keys(app, h, &[win::CTRL, win::VK_OEM_4]);
            }
            "forward" => {
                win::keys(app, h, &[win::CTRL, win::VK_OEM_6]);
            }
            "reload" => {
                win::keys(app, h, &[win::CTRL, win::VK_R]);
            }
            "focus" => {
                win::keys(app, h, &[]);
            }
            "close" => release(),
            "pageurl" => return Ok(Some(json!(win::page_url(app, h).await))),
            _ => {}
        }
        Ok(Some(Value::Null))
    }
}

/// Gives the app's window back to the desktop, where and how it was. Safe to call at any time.
pub fn release() {
    WATCH.fetch_add(1, Ordering::SeqCst);
    let Some(h) = HELD.lock().unwrap_or_else(|e| e.into_inner()).take() else { return };
    #[cfg(windows)]
    win::give_back(h);
}

#[cfg(windows)]
mod win {
    use super::*;
    use windows::core::{BOOL, HSTRING, PCWSTR, PWSTR};
    use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows::Win32::UI::Input::KeyboardAndMouse::{SendInput, SetFocus, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VIRTUAL_KEY};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::*;

    pub const CTRL: VIRTUAL_KEY = VIRTUAL_KEY(0x11);
    pub const VK_R: VIRTUAL_KEY = VIRTUAL_KEY(0x52);
    pub const VK_L: VIRTUAL_KEY = VIRTUAL_KEY(0x4C);
    pub const VK_OEM_4: VIRTUAL_KEY = VIRTUAL_KEY(0xDB); // [  (Notion: Ctrl+[ goes back)
    pub const VK_OEM_6: VIRTUAL_KEY = VIRTUAL_KEY(0xDD); // ]

    fn hwnd(v: isize) -> HWND {
        HWND(v as *mut core::ffi::c_void)
    }
    fn alive(v: isize) -> bool {
        unsafe { IsWindow(Some(hwnd(v))).as_bool() }
    }
    fn text(h: HWND, class: bool) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { if class { GetClassNameW(h, &mut buf) } else { GetWindowTextW(h, &mut buf) } };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
    /// The file name of the program that owns a window ("Notion.exe").
    fn exe_name(h: HWND) -> String {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(h, Some(&mut pid as *mut u32)) };
        let Ok(p) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }) else { return String::new() };
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = unsafe { QueryFullProcessImageNameW(p, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len) }.is_ok();
        unsafe {
            let _ = CloseHandle(p);
        }
        if !ok {
            return String::new();
        }
        let full = String::from_utf16_lossy(&buf[..len as usize]);
        full.rsplit(['\\', '/']).next().unwrap_or("").to_string()
    }

    unsafe extern "system" fn collect(h: HWND, l: LPARAM) -> BOOL {
        let found = unsafe { &mut *(l.0 as *mut Vec<(isize, i64)>) };
        let visible = unsafe { IsWindowVisible(h).as_bool() };
        let owned = unsafe { GetWindow(h, GW_OWNER) }.is_ok_and(|o| !o.is_invalid());
        if visible && !owned && text(h, true).starts_with("Chrome_WidgetWin") && !text(h, false).is_empty() && exe_name(h).eq_ignore_ascii_case("Notion.exe") {
            let mut r = RECT::default();
            let _ = unsafe { GetWindowRect(h, &mut r) };
            found.push((h.0 as isize, ((r.right - r.left) as i64) * ((r.bottom - r.top) as i64)));
        }
        BOOL(1)
    }
    /// The Notion app's main window on the desktop: its largest visible, unowned, titled window.
    fn find() -> Option<isize> {
        let mut found: Vec<(isize, i64)> = vec![];
        let _ = unsafe { EnumWindows(Some(collect), LPARAM(&mut found as *mut _ as isize)) };
        found.into_iter().max_by_key(|(_, area)| *area).map(|(h, _)| h)
    }

    fn main_hwnd(app: &AppHandle) -> Result<isize, String> {
        use tauri::Manager;
        let w = app.get_window("main").ok_or("no window")?;
        Ok(w.hwnd().map_err(|e| e.to_string())?.0 as isize)
    }

    /// Opens the app (starting it on `url` if it is not running), takes its window and lays it over the
    /// middle column.
    pub fn open(app: &AppHandle, args: &Value) -> Result<(), String> {
        let parent = main_hwnd(app)?;
        let url = app_url(&str_of(args, "url"));
        if let Some(h) = held().filter(|h| alive(h.hwnd)) {
            navigate(&url);
            bounds(app, h, args);
            show(h, args["visible"] == json!(true));
            return Ok(());
        }
        let mut win = find();
        if win.is_none() {
            let exe = exe().ok_or("The Notion app is not installed.")?;
            std::process::Command::new(&exe).arg(&url).spawn().map_err(|e| format!("The Notion app would not start: {e}"))?;
            for _ in 0..100 {
                std::thread::sleep(std::time::Duration::from_millis(250));
                if find().is_some() {
                    // a starting app can show a small window first: take the one that stays
                    std::thread::sleep(std::time::Duration::from_millis(1200));
                    win = find();
                    break;
                }
            }
        } else {
            navigate(&url);
        }
        let v = win.ok_or("The Notion app did not open a window within 25 seconds.")?;
        let h = take(v, parent)?;
        bounds(app, h, args);
        show(h, args["visible"] == json!(true));
        watch(app.clone(), h);
        Ok(())
    }

    /// Makes the app's window a child of Shuttle's, without its frame, remembering how it was.
    fn take(v: isize, parent: isize) -> Result<Held, String> {
        let h = hwnd(v);
        let style = unsafe { GetWindowLongPtrW(h, GWL_STYLE) };
        let ex = unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) };
        let mut r = RECT::default();
        let _ = unsafe { GetWindowRect(h, &mut r) };
        // a minimised window sits far off screen: give it back somewhere visible
        let rect = if r.left <= -30000 || r.right - r.left < 200 { (120, 120, 1200, 800) } else { (r.left, r.top, r.right - r.left, r.bottom - r.top) };
        let frame = (WS_POPUP | WS_CAPTION | WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_MAXIMIZE | WS_MINIMIZE).0 as isize;
        let child = ((style as u32 as isize) & !frame) | WS_CHILD.0 as isize;
        unsafe {
            // Hidden first, so the show that follows is a real change. A window that opened behind Shuttle was
            // marked covered (hidden) by Chromium, and once it is a child window Chromium never looks at it
            // again: without this the page stays "hidden" on screen (no frames, slowed timers), its loads time
            // out and Notion says it is offline.
            let _ = ShowWindow(h, SW_HIDE);
            SetWindowLongPtrW(h, GWL_STYLE, child);
            SetParent(h, Some(hwnd(parent))).map_err(|e| format!("Shuttle could not hold the Notion window: {e}"))?;
        }
        let held = Held { hwnd: v, style, ex, rect };
        *HELD.lock().unwrap_or_else(|e| e.into_inner()) = Some(held);
        Ok(held)
    }

    pub fn give_back(h: Held) {
        if !alive(h.hwnd) {
            return;
        }
        let w = hwnd(h.hwnd);
        unsafe {
            let _ = SetParent(w, None);
            SetWindowLongPtrW(w, GWL_STYLE, h.style);
            SetWindowLongPtrW(w, GWL_EXSTYLE, h.ex);
            let (x, y, cx, cy) = h.rect;
            let _ = SetWindowPos(w, Some(HWND_TOP), x, y, cx, cy, SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOACTIVATE);
        }
    }

    /// The page's rectangle (logical pixels in Shuttle's window) in the window's own pixels.
    pub fn bounds(app: &AppHandle, h: Held, args: &Value) {
        use tauri::Manager;
        let scale = app.get_window("main").and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
        let px = |k: &str| (args[k].as_f64().unwrap_or(0.0) * scale).round() as i32;
        let (x, y, cx, cy) = (px("x"), px("y"), px("w").max(1), px("h").max(1));
        // above Shuttle's page (a sibling child window), without taking the focus or waiting on the app
        let _ = unsafe { SetWindowPos(hwnd(h.hwnd), Some(HWND_TOP), x, y, cx, cy, SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS) };
    }

    pub fn show(h: Held, on: bool) {
        let w = hwnd(h.hwnd);
        unsafe {
            let _ = ShowWindow(w, if on { SW_SHOWNA } else { SW_HIDE });
            if on {
                let _ = SetWindowPos(w, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS);
            }
        }
    }

    /// Asks the app to open a page, through its notion:// address (the app takes it over).
    pub fn navigate(url: &str) {
        let target = HSTRING::from(app_url(url));
        let _ = unsafe { ShellExecuteW(None, &HSTRING::from("open"), &target, PCWSTR::null(), PCWSTR::null(), SW_SHOWNOACTIVATE) };
    }

    /// Puts the keyboard in the app's window, then presses `combo` there (nothing: focus only).
    /// Runs on the window's own thread, whose input the held window shares. Keys are pressed only while
    /// Shuttle is the window in front: pressed keys go to whatever window that is, never to another app.
    /// Returns whether they were pressed.
    pub fn keys(app: &AppHandle, h: Held, combo: &[VIRTUAL_KEY]) -> bool {
        let v = h.hwnd;
        let Ok(main) = main_hwnd(app) else { return false };
        if !combo.is_empty() && unsafe { GetForegroundWindow() }.0 as isize != main {
            return false;
        }
        let combo = combo.to_vec();
        let _ = app.run_on_main_thread(move || unsafe {
            let _ = SetFocus(Some(hwnd(v)));
            if combo.is_empty() {
                return;
            }
            let key = |vk: VIRTUAL_KEY, up: bool| INPUT {
                r#type: INPUT_KEYBOARD,
                Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: 0 } },
            };
            let mut seq: Vec<INPUT> = combo.iter().map(|k| key(*k, false)).collect();
            seq.extend(combo.iter().rev().map(|k| key(*k, true)));
            SendInput(&seq, std::mem::size_of::<INPUT>() as i32);
        });
        true
    }

    /// The link of the page the app shows: Ctrl+L copies it, then the clipboard you had comes back.
    pub async fn page_url(app: &AppHandle, h: Held) -> Option<String> {
        use tauri_plugin_clipboard_manager::ClipboardExt;
        let before = app.clipboard().read_text().ok();
        if !keys(app, h, &[CTRL, VK_L]) {
            return None;
        }
        let mut link = None;
        for _ in 0..20 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if let Ok(t) = app.clipboard().read_text() {
                let t = t.trim().to_string();
                if Some(&t) != before.as_ref() && t.contains("notion.") && t.starts_with("http") {
                    link = Some(t);
                    break;
                }
            }
        }
        if link.is_some() {
            if let Some(b) = before {
                let _ = app.clipboard().write_text(b);
            }
        }
        link
    }

    /// Tells the page the app's title as it changes, and notices when the app closes its window.
    fn watch(app: AppHandle, h: Held) {
        let me = WATCH.fetch_add(1, Ordering::SeqCst) + 1;
        std::thread::spawn(move || {
            let mut last = String::new();
            while WATCH.load(Ordering::SeqCst) == me {
                if !alive(h.hwnd) {
                    let mut g = HELD.lock().unwrap_or_else(|e| e.into_inner());
                    if g.is_some_and(|x| x.hwnd == h.hwnd) {
                        *g = None;
                    }
                    drop(g);
                    emit_ui(&app, "pane:state", json!({ "label": "notion", "gone": true }));
                    return;
                }
                let t = text(hwnd(h.hwnd), false);
                if t != last {
                    emit_ui(&app, "pane:state", json!({ "label": "notion", "title": t }));
                    last = t;
                }
                std::thread::sleep(std::time::Duration::from_millis(400));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn web_addresses_become_app_addresses() {
        assert_eq!(app_url("https://www.notion.so/team/Plan-0123456789abcdef0123456789abcdef"), "notion://www.notion.so/team/Plan-0123456789abcdef0123456789abcdef");
        assert_eq!(app_url("notion://www.notion.so/x"), "notion://www.notion.so/x");
        assert_eq!(app_url(""), "notion://www.notion.so/");
    }
}
