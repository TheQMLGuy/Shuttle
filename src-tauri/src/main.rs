// Shuttle: research threads -> feature store -> versions built by Claude, each feature with a teaching film.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod data;
mod chat;
mod docs;
mod experiments;
mod files;
mod jobs;
mod notionapp;
mod panes;
mod reader;
mod publish;
mod refs;
mod store;
mod util;

use jobs::Jobs;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WindowEvent};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_opener::OpenerExt;
use util::*;

static QUITTING: AtomicBool = AtomicBool::new(false);
static SAVE_PENDING: AtomicBool = AtomicBool::new(false);

fn jobs(app: &AppHandle) -> Arc<Jobs> {
    app.state::<Arc<Jobs>>().inner().clone()
}

// ---------- the page's API (same channel names as the Electron build) ----------
/// Milliseconds since the last key press or mouse move anywhere (Windows); 0 elsewhere.
fn system_idle_ms() -> u64 {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::SystemInformation::GetTickCount;
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
        let mut li = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if GetLastInputInfo(&mut li).as_bool() {
            return GetTickCount().wrapping_sub(li.dwTime) as u64;
        }
    }
    0
}

#[tauri::command]
async fn spool_call(app: AppHandle, webview: tauri::Webview, name: String, args: Vec<Value>) -> Result<Value, String> {
    if webview.label() != panes::UI {
        return Err("Only Shuttle's own page may call Shuttle.".into());
    }
    tauri::async_runtime::spawn_blocking(move || call(&app, &name, &args)).await.s()?
}

#[tauri::command]
async fn pane(app: AppHandle, webview: tauri::Webview, op: String, label: String, args: Option<Value>) -> Result<Value, String> {
    if webview.label() != panes::UI {
        return Err("Only Shuttle's own page may move panes.".into());
    }
    panes::op(app, op, label, args.unwrap_or(Value::Null)).await
}

fn codebase_info(dir: &str) -> Value {
    if dir.is_empty() {
        return json!({ "set": false });
    }
    let d = Path::new(dir);
    if !d.exists() {
        return json!({ "set": true, "exists": false, "path": dir });
    }
    // a folder inside another repository (your home folder can be one) gets its own: never the one around it
    if !is_own_repo(d) {
        return json!({ "set": true, "exists": true, "isGit": false, "path": dir });
    }
    let branch = git(d, &["rev-parse", "--abbrev-ref", "HEAD"]).out;
    let log = git(d, &["log", "--pretty=format:%h\u{1f}%s\u{1f}%cr", "-12"]).out;
    let remote = git(d, &["remote", "get-url", "origin"]);
    let dirty = git(d, &["status", "--porcelain"]).out;
    let tags = git(d, &["tag", "--sort=-creatordate"]).out;
    json!({
        "set": true, "exists": true, "isGit": true, "path": dir,
        "branch": branch,
        "remote": if remote.ok { remote.out } else { String::new() },
        "dirty": if dirty.is_empty() { 0 } else { dirty.lines().count() },
        "tags": tags.lines().filter(|l| !l.is_empty()).take(10).collect::<Vec<_>>(),
        "log": log.lines().filter(|l| !l.is_empty()).map(|l| {
            let p: Vec<&str> = l.split('\u{1f}').collect();
            json!({ "hash": p.first(), "subject": p.get(1), "when": p.get(2) })
        }).collect::<Vec<_>>(),
    })
}

/// Lets the page play films from the films folder and the site's media folder, and nothing else on disk.
fn allow_media(app: &AppHandle) {
    let s = store::get_settings();
    let scope = app.asset_protocol_scope();
    let films = str_of(&s, "filmsRoot");
    if !films.is_empty() {
        let _ = scope.allow_directory(&films, true);
    }
    if let Ok(site) = store::site_repo() {
        let _ = scope.allow_directory(site.join("public").join("projects"), true);
        // plots and images an experiment's code saved next to it
        let _ = scope.allow_directory(site.join("projects"), true);
    }
}

/// Python you copy inside Shuttle whose first line is a python tag ("# python") goes to the experiments.
/// Only copies made while Shuttle is in front count: what is on the clipboard when you switch to Shuttle is not new.
fn watch_copies(app: AppHandle) {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    std::thread::spawn(move || {
        let mut last: Option<String> = None;
        let mut in_front = false;
        let mut seen = 0u32;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(500));
            if QUITTING.load(Ordering::SeqCst) {
                return;
            }
            let front = app.get_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false);
            if !front {
                in_front = false;
                continue;
            }
            // Windows counts clipboard changes: read the clipboard only when that count moved
            #[cfg(windows)]
            {
                let n = unsafe { windows::Win32::System::DataExchange::GetClipboardSequenceNumber() };
                if in_front && n == seen {
                    continue;
                }
                seen = n;
            }
            let now = app.clipboard().read_text().ok();
            if !in_front {
                in_front = true;
                last = now;
                continue;
            }
            if now != last {
                if let Some(code) = now.as_deref().and_then(experiments::tagged_python) {
                    panes::emit_ui(&app, "exp:clip", json!({ "code": code }));
                }
                last = now;
            }
        }
    });
}

fn call(app: &AppHandle, name: &str, a: &[Value]) -> R<Value> {
    let s = |i: usize| a.get(i).and_then(Value::as_str).unwrap_or("").to_string();
    let v = |i: usize| a.get(i).cloned().unwrap_or(Value::Null);
    let n = |i: usize| a.get(i).and_then(Value::as_i64).unwrap_or(0);
    let ok = |_: ()| Value::Null;
    Ok(match name {
        "settings:get" => {
            let mut st = store::get_settings();
            st["defaultPrompts"] = jobs::default_prompts();
            st
        }
        "settings:set" => {
            let mut patch = v(0);
            if let Some(m) = patch.as_object_mut() {
                m.remove("defaultPrompts");
            }
            let r = store::set_settings(&patch)?;
            allow_media(app);
            r
        }
        "state:get" => store::get_state(),
        "state:ui" => {
            let patch = v(0);
            store::patch_state(|st| {
                if let (Some(ui), Some(p)) = (st["ui"].as_object_mut(), patch.as_object()) {
                    for (k, val) in p {
                        ui.insert(k.clone(), val.clone());
                    }
                }
            })?["ui"]
                .clone()
        }

        "projects:list" => store::list_projects(),
        "projects:create" => store::create_project(&v(0))?,
        "projects:update" => store::update_project(&s(0), &v(1))?,
        "projects:setCodebase" => store::set_codebase(&s(0), &s(1)).map(ok)?,
        "projects:setLocal" => store::set_project_local(&s(0), &v(1)).map(ok)?,
        "projects:delete" => {
            let slug = s(0);
            if jobs(app).running().iter().any(|j| str_of(j, "project") == slug) {
                return Err("A Claude run for this project is still working. Stop it in Runs first.".into());
            }
            if experiments::running().as_array().is_some_and(|r| r.iter().filter_map(Value::as_str).any(|k| k.split('/').next() == Some(slug.as_str()))) {
                return Err("An experiment in this project is still running. Stop it first.".into());
            }
            store::delete_project(&slug)?;
            data::delete_db(&slug);
            ok(())
        }

        "threads:list" => store::list_threads(&s(0))?,
        "threads:read" => store::read_thread(&s(0), &s(1))?,
        "threads:create" => store::create_thread(&s(0), &s(1), &s(2))?,
        "threads:save" => store::save_thread(&s(0), &s(1), &v(2))?,
        "threads:delete" => store::delete_thread(&s(0), &s(1)).map(ok)?,
        "threads:addSource" => store::add_source(&s(0), &s(1), &v(2))?,
        "threads:setLocal" => store::set_thread_local(&s(0), &s(1), &v(2)).map(ok)?,

        "features:list" => store::read_features(&s(0))?,
        "features:add" => store::add_feature(&s(0), &v(1))?,
        "features:update" => store::update_feature(&s(0), &s(1), &v(2))?,
        "features:delete" => store::delete_feature(&s(0), &s(1)).map(ok)?,
        "features:addNote" => store::add_feature_note(&s(0), &s(1), &v(2))?,
        "features:deleteNote" => store::delete_feature_note(&s(0), &s(1), &s(2))?,
        "versions:list" => store::read_versions(&s(0))?,

        "experiments:list" => experiments::list(&s(0))?,
        "experiments:read" => experiments::read(&s(0), &s(1))?,
        "experiments:create" => experiments::create(&s(0), &v(1))?,
        "experiments:save" => experiments::save(&s(0), &s(1), &v(2)).map(ok)?,
        "experiments:delete" => experiments::delete(&s(0), &s(1)).map(ok)?,
        "experiments:run" => experiments::start(app.clone(), s(0), s(1), v(2).as_str().map(String::from)).map(ok)?,
        "experiments:stop" => {
            experiments::stop(&s(0), &s(1));
            Value::Null
        }
        "experiments:running" => experiments::running(),
        "experiments:python" => experiments::python_version(),

        "codebase:info" => codebase_info(&s(0)),
        "app:info" => json!({ "test": util::test_home().is_some() }),
        "notionapp:status" => notionapp::status(),
        // for background references: is Shuttle in front, and how long since any key or mouse input
        "app:idle" => json!({
            "focused": app.get_window("main").and_then(|w| w.is_focused().ok()).unwrap_or(false),
            "idleMs": system_idle_ms(),
        }),
        "data:tables" => data::tables(&s(0))?,
        "data:rows" => data::rows(&s(0), &s(1), n(2), n(3))?,
        "data:rowPlace" => data::row_place(&s(0), &s(1), n(2))?,
        "data:search" => data::search(&s(0), &s(1), &s(2), n(3))?,
        "data:query" => data::query(&s(0), &s(1))?,
        "data:pickCsv" => {
            let picked = app.dialog().file().set_title("Import a CSV file as a table").add_filter("CSV", &["csv", "tsv", "txt"]).blocking_pick_file();
            picked.and_then(|p| p.into_path().ok()).map(|p| json!(path_str(&p))).unwrap_or(Value::Null)
        }
        "data:import" => data::import_csv(&s(0), &s(1), &s(2))?,
        "data:drop" => data::drop_table(&s(0), &s(1)).map(ok)?,
        "downloads:list" => data::downloads_list(),
        "downloads:find" => data::download_for(&s(0)),
        "codebase:pick" => {
            let picked = app.dialog().file().set_title("Choose the codebase folder").blocking_pick_folder();
            picked.and_then(|p| p.into_path().ok()).map(|p| json!(path_str(&p))).unwrap_or(Value::Null)
        }
        "codebase:init" => {
            let (dir, name) = (PathBuf::from(s(0)), s(1));
            ensure_dir(&dir)?;
            if !is_own_repo(&dir) {
                git(&dir, &["init", "-b", "main"]);
            }
            let readme = dir.join("README.md");
            if !readme.exists() {
                std::fs::write(&readme, format!("# {name}\n\nBuilt version by version with Shuttle: threads -> feature store -> versions, a teaching film for every feature.\n")).s()?;
            }
            if !git(&dir, &["log", "-1"]).ok {
                git(&dir, &["add", "-A"]);
                git(&dir, &["commit", "-m", "Start the project"]);
            }
            codebase_info(&s(0))
        }
        "codebase:github" => {
            let (dir, name) = (s(0), s(1));
            let vis = if s(2) == "public" { "--public" } else { "--private" };
            let r = run("gh", &["repo", "create", &name, vis, "--source", &dir, "--remote", "origin", "--push"], Some(Path::new(&dir)));
            if !r.ok {
                return Err(if r.err.is_empty() { r.out } else { r.err });
            }
            codebase_info(&dir)
        }
        "codebase:vscode" => {
            run("cmd", &["/c", "code", &s(0)], None);
            Value::Null
        }

        "jobs:list" => jobs(app).list(),
        "jobs:log" => jobs(app).log(&s(0)),
        "jobs:cancel" => {
            jobs(app).cancel(&s(0));
            Value::Null
        }
        "jobs:plan" => json!(jobs(app).plan(&s(0))?),
        "jobs:build" => json!(jobs(app).build(&s(0), &v(1))?),
        // the first version of an app: Claude thinks it all through, builds a complete v0, and films it
        "jobs:v0" => json!(jobs(app).version_zero(&s(0), &v(1))?),
        // Claude Code as a chat in the AI pane ("Code"), and Shift+Enter on a comment in a code editor
        "chat:read" => chat::read(&s(0), &s(1))?,
        "chat:send" => chat::send(app.clone(), s(0), s(1), s(2), v(3)).map(ok)?,
        "chat:stop" => {
            chat::stop(&s(0), &s(1));
            Value::Null
        }
        "chat:clear" => chat::clear(&s(0), &s(1)).map(ok)?,
        "code:complete" => chat::complete(&v(0))?,
        "code:cancel" => {
            chat::cancel_complete(&s(0));
            Value::Null
        }
        // pages in your own words: a project's description, your understanding of each version
        "description:read" => docs::description_read(&s(0))?,
        "description:save" => docs::description_save(&s(0), &s(1)).map(ok)?,
        "description:delete" => docs::description_delete(&s(0)).map(ok)?,
        "understanding:read" => docs::understanding_read(&s(0), &s(1))?,
        "understanding:save" => docs::understanding_save(&s(0), &s(1), &s(2)).map(ok)?,
        "understanding:delete" => docs::understanding_delete(&s(0), &s(1)).map(ok)?,
        // the workbench: the codebase's files, which you write comment by comment
        "files:list" => files::list(&s(0))?,
        "files:read" => files::read(&s(0), &s(1))?,
        "files:write" => files::write(&s(0), &s(1), &s(2)).map(ok)?,
        "files:delete" => files::delete(&s(0), &s(1)).map(ok)?,
        "refs:find" => json!(jobs(app).refs(&s(0), &v(1))?),
        "refs:load" => refs::load(&s(0))?,
        "refs:dismiss" => refs::dismiss(&s(0), &s(1), &s(2))?,
        "refs:prune" => json!(refs::prune(&s(0), &v(1))?),
        "refs:explore" => json!(jobs(app).explore(&s(0), &v(1))?),
        "refs:store" => refs::store(&s(0))?,
        "refs:keep" => refs::keep(&s(0), &s(1), v(2) == json!(true)).map(ok)?,
        "refs:remove" => refs::remove(&s(0), &s(1)).map(ok)?,

        "publish:status" => publish::status(),
        "publish:run" => publish::publish(&s(0), &|_| {})?,

        "shell:open" => {
            let t = s(0);
            if t.starts_with("http://") || t.starts_with("https://") {
                app.opener().open_url(&t, None::<&str>).s()?;
            } else {
                app.opener().open_path(&t, None::<&str>).s()?;
            }
            Value::Null
        }
        "clipboard:read" => json!(app.clipboard().read_text().unwrap_or_default()),
        "clipboard:write" => {
            app.clipboard().write_text(s(0)).s()?;
            Value::Null
        }

        "window:minimize" => {
            main_window(app)?.minimize().s()?;
            Value::Null
        }
        "window:toggleMaximize" => {
            let w = main_window(app)?;
            if w.is_maximized().s()? { w.unmaximize().s()? } else { w.maximize().s()? }
            json!(w.is_maximized().s()?)
        }
        "window:isMaximized" => json!(main_window(app)?.is_maximized().s()?),
        "window:close" => {
            main_window(app)?.close().s()?;
            Value::Null
        }
        // The page saved what it had open; now Shuttle may really close.
        "app:quit" => {
            quit(app);
            Value::Null
        }
        _ => return Err(format!("Unknown call {name}")),
    })
}

fn main_window(app: &AppHandle) -> R<tauri::Window> {
    app.get_window("main").ok_or_else(|| "no window".to_string())
}

fn quit(app: &AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    // a Notion window Shuttle holds goes back to the desktop first: closing its parent would close it
    notionapp::release();
    save_bounds(app);
    app.exit(0);
}

/// Asks the page to save the open thread, then quits (or quits anyway if the page does not answer).
fn close_gracefully(app: &AppHandle) {
    let _ = app.emit_to(tauri::EventTarget::webview(panes::UI), "app:flush", ());
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(2500));
        quit(&app);
    });
}

fn save_bounds(app: &AppHandle) {
    let Some(w) = app.get_window("main") else { return };
    let (Ok(max), Ok(min), Ok(pos), Ok(size), Ok(scale)) = (w.is_maximized(), w.is_minimized(), w.outer_position(), w.inner_size(), w.scale_factor()) else { return };
    let _ = store::patch_state(|st| {
        st["ui"]["maximized"] = json!(max);
        if !max && !min {
            let p = pos.to_logical::<f64>(scale);
            let s = size.to_logical::<f64>(scale);
            st["ui"]["bounds"] = json!({ "x": p.x, "y": p.y, "width": s.width, "height": s.height });
        }
    });
}

fn create_window(app: &AppHandle) -> tauri::Result<()> {
    let st = store::get_state();
    let b = &st["ui"]["bounds"];
    let (w, h) = (b["width"].as_f64().unwrap_or(1600.0).max(900.0), b["height"].as_f64().unwrap_or(980.0).max(600.0));
    let mut wb = tauri::window::WindowBuilder::new(app, "main")
        // a copy on throwaway data (tests) says so in its title, on the taskbar too
        .title(if util::test_home().is_some() { "Shuttle (test copy, throwaway data)" } else { "Shuttle" })
        .inner_size(w, h)
        .min_inner_size(900.0, 600.0)
        .decorations(false)
        .shadow(true)
        .visible(false)
        .background_color(tauri::window::Color(255, 255, 255, 255));
    wb = match (b["x"].as_f64(), b["y"].as_f64()) {
        (Some(x), Some(y)) if x > -50.0 && y > -50.0 => wb.position(x, y),
        _ => wb.center(),
    };
    if let Some(icon) = app.default_window_icon() {
        wb = wb.icon(icon.clone())?;
    }
    let window = wb.build()?;
    let scale = window.scale_factor()?;
    let size = window.inner_size()?.to_logical::<f64>(scale);
    let ui = window.add_child(panes::ui_builder(app), LogicalPosition::new(0.0, 0.0), LogicalSize::new(size.width, size.height))?;
    panes::native::install(app, &ui);
    if st["ui"]["maximized"] == json!(true) {
        window.maximize()?;
    }
    window.show()?;
    let _ = ui.set_focus();
    Ok(())
}

fn main() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    unsafe {
        // One taskbar identity for the window, the pinned shortcut and the installer's Start menu entry:
        // the build's identifier (the installer gives its shortcuts the same one).
        let _ = windows::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(&windows::core::HSTRING::from(context.config().identifier.as_str()));
    }
    let capture = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyF);
    let mut builder = tauri::Builder::default();
    // One Shuttle per data folder: opening it again brings the open window forward. A copy started on
    // throwaway data (SPOOL_HOME, for tests) is a separate Shuttle and runs beside yours.
    if util::test_home().is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
    }
    // Shuttle's PDF reader, at http://spoolpdf.localhost (reader.rs)
    builder = reader::register(builder);
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, sc, ev| {
                    if *sc == capture && ev.state() == ShortcutState::Pressed {
                        panes::capture_clipboard(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            let handle = app.handle().clone();
            app.manage(Jobs::new(handle.clone()));
            allow_media(&handle);
            create_window(&handle)?;
            watch_copies(handle.clone());
            // From anywhere on the PC: put what you copied into the feature store.
            if let Err(e) = app.global_shortcut().register(capture) {
                eprintln!("Ctrl+Alt+F is taken by another app: {e}");
            }
            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if QUITTING.load(Ordering::SeqCst) {
                    return;
                }
                api.prevent_close();
                let app = window.app_handle().clone();
                let running = jobs(&app).running();
                if running.is_empty() {
                    close_gracefully(&app);
                    return;
                }
                let n = running.len();
                let detail: Vec<String> = running.iter().map(|j| format!("• {} ({})", str_of(j, "title"), str_of(j, "step"))).collect();
                let a2 = app.clone();
                app.dialog()
                    .message(detail.join("\n"))
                    .title(format!("{n} Claude run{} still working", if n > 1 { "s are" } else { " is" }))
                    .kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCancelCustom("Quit and stop them".into(), "Keep Shuttle open".into()))
                    .show(move |stop| {
                        if stop {
                            for j in jobs(&a2).running() {
                                jobs(&a2).cancel(&str_of(&j, "id"));
                            }
                            close_gracefully(&a2);
                        }
                    });
            }
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                // remember where the window was, at most every 600 ms
                if !SAVE_PENDING.swap(true, Ordering::SeqCst) {
                    let app = window.app_handle().clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(Duration::from_millis(600));
                        SAVE_PENDING.store(false, Ordering::SeqCst);
                        save_bounds(&app);
                        if let Some(w) = app.get_window("main") {
                            let _ = app.emit_to(tauri::EventTarget::webview(panes::UI), "window:maximized", w.is_maximized().unwrap_or(false));
                        }
                    });
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![spool_call, pane])
        .run(context)
        .expect("error while running Shuttle");
}
