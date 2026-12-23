// Experiments: something you asked Claude or Indus to test, the Python it wrote, what that printed when
// Shuttle ran it, and what you make of it. One folder per experiment, published with the project:
//   <siteRepo>/projects/<slug>/experiments/<id>/experiment.md   title, question, last run; body = your inference
//   <siteRepo>/projects/<slug>/experiments/<id>/main.py         the code
//   <siteRepo>/projects/<slug>/experiments/<id>/output.txt      what the last run printed
// Files the code writes (a saved plot, a CSV) land in the same folder and are shown with the result.
use crate::store::{self, parse_frontmatter, serialize_frontmatter};
use crate::util::*;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};
use tauri::AppHandle;

static LOCK: Mutex<()> = parking_lot::const_mutex(());
static RUNNING: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default); // "slug/id" -> pid
static STOPPED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
const MAX_OUTPUT: usize = 200_000;
const IMAGES: &[&str] = &["png", "jpg", "jpeg", "gif", "svg", "webp"];

fn root(slug: &str) -> R<PathBuf> {
    Ok(store::project_dir(slug)?.join("experiments"))
}
fn folder(slug: &str, id: &str) -> R<PathBuf> {
    if id.is_empty() || id.contains(['/', '\\']) || id.contains("..") {
        return Err(format!("Not an experiment id: {id}"));
    }
    Ok(root(slug)?.join(id))
}
fn read_meta(slug: &str, id: &str) -> R<(Map<String, Value>, String)> {
    let text = fs::read_to_string(folder(slug, id)?.join("experiment.md")).map_err(|_| format!("No experiment {id}"))?;
    Ok(parse_frontmatter(&text))
}
fn write_meta(slug: &str, id: &str, data: &Map<String, Value>, body: &str) -> R<()> {
    fs::write(folder(slug, id)?.join("experiment.md"), serialize_frontmatter(data, body)).s()
}
fn text(data: &Map<String, Value>, k: &str) -> String {
    data.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

pub fn count(slug: &str) -> usize {
    root(slug).ok().and_then(|d| fs::read_dir(d).ok()).map(|e| e.flatten().filter(|x| x.path().join("experiment.md").exists()).count()).unwrap_or(0)
}

pub fn list(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let Ok(entries) = fs::read_dir(root(slug)?) else { return Ok(json!([])) };
    let mut out: Vec<Value> = vec![];
    for e in entries.flatten() {
        let id = e.file_name().to_string_lossy().to_string();
        let Ok(t) = fs::read_to_string(e.path().join("experiment.md")) else { continue };
        let (data, body) = parse_frontmatter(&t);
        let inference: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(220).collect();
        out.push(json!({
            "id": id,
            "title": text(&data, "title"),
            "question": text(&data, "question"),
            "run": data.get("run").cloned().unwrap_or(Value::Null),
            "created": text(&data, "created"),
            "updated": text(&data, "updated"),
            "inference": inference,
            "running": RUNNING.lock().contains_key(&format!("{slug}/{id}")),
        }));
    }
    out.sort_by(|a, b| str_of(b, "id").cmp(&str_of(a, "id"))); // newest first
    Ok(Value::Array(out))
}

/// Images the code saved in its folder, newest first.
fn is_image(name: &str) -> bool {
    !name.contains(['/', '\\']) && name.rsplit_once('.').is_some_and(|(_, x)| IMAGES.contains(&x.to_ascii_lowercase().as_str()))
}
/// Names of the pictures in the folder written at or after `since` (by the run that started then), newest first.
fn images_since(dir: &std::path::Path, since: std::time::SystemTime) -> Vec<String> {
    let mut v: Vec<(std::time::SystemTime, String)> = fs::read_dir(dir)
        .map(|e| {
            e.flatten()
                .filter_map(|f| {
                    let name = f.file_name().to_string_lossy().to_string();
                    let t = f.metadata().and_then(|m| m.modified()).ok()?;
                    (is_image(&name) && t >= since).then_some((t, name))
                })
                .collect()
        })
        .unwrap_or_default();
    v.sort_by(|a, b| b.0.cmp(&a.0));
    v.into_iter().map(|(_, n)| n).collect()
}
/// The pictures the last run made (its record lists them), as full paths for the page.
fn run_images(dir: &std::path::Path, run: Option<&Value>) -> Vec<Value> {
    run.and_then(|r| r["images"].as_array())
        .map(|a| a.iter().filter_map(Value::as_str).filter(|n| is_image(n) && dir.join(n).exists()).map(|n| json!(path_str(&dir.join(n)))).collect())
        .unwrap_or_default()
}

pub fn read(slug: &str, id: &str) -> R<Value> {
    let _g = LOCK.lock();
    let (data, body) = read_meta(slug, id)?;
    let dir = folder(slug, id)?;
    Ok(json!({
        "id": id,
        "title": text(&data, "title"),
        "question": text(&data, "question"),
        "inference": body,
        "code": fs::read_to_string(dir.join("main.py")).unwrap_or_default(),
        "output": fs::read_to_string(dir.join("output.txt")).unwrap_or_default(),
        "run": data.get("run").cloned().unwrap_or(Value::Null),
        "created": text(&data, "created"),
        "updated": text(&data, "updated"),
        "images": run_images(&dir, data.get("run")),
        "folder": path_str(&dir),
        "running": RUNNING.lock().contains_key(&format!("{slug}/{id}")),
    }))
}

/// A new experiment: E-001, E-002, ... `init` may carry title, question and code.
pub fn create(slug: &str, init: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let r = root(slug)?;
    ensure_dir(&r)?;
    let n = fs::read_dir(&r)
        .map(|e| e.flatten().filter_map(|x| x.file_name().to_string_lossy().trim_start_matches("E-").parse::<u64>().ok()).max().unwrap_or(0))
        .unwrap_or(0)
        + 1;
    let id = format!("E-{n:03}");
    let dir = r.join(&id);
    ensure_dir(&dir)?;
    let code = str_of(init, "code");
    let title = Some(str_of(init, "title")).filter(|t| !t.is_empty()).unwrap_or_else(|| title_from_code(&code));
    let t = now();
    let mut data = Map::new();
    data.insert("title".into(), json!(title));
    data.insert("question".into(), json!(str_of(init, "question")));
    data.insert("created".into(), json!(t));
    data.insert("updated".into(), json!(t));
    data.insert("run".into(), Value::Null);
    write_meta(slug, &id, &data, "")?;
    fs::write(dir.join("main.py"), code).s()?;
    Ok(json!(id))
}

/// Saves whichever of title, question, inference and code the page sends.
pub fn save(slug: &str, id: &str, d: &Value) -> R<()> {
    let _g = LOCK.lock();
    let (mut data, mut body) = read_meta(slug, id)?;
    for k in ["title", "question"] {
        if let Some(v) = d.get(k).and_then(Value::as_str) {
            data.insert(k.into(), json!(v));
        }
    }
    if let Some(v) = d.get("inference").and_then(Value::as_str) {
        body = v.to_string();
    }
    data.insert("updated".into(), json!(now()));
    write_meta(slug, id, &data, &body)?;
    if let Some(code) = d.get("code").and_then(Value::as_str) {
        fs::write(folder(slug, id)?.join("main.py"), code).s()?;
    }
    Ok(())
}

pub fn delete(slug: &str, id: &str) -> R<()> {
    let _g = LOCK.lock();
    if RUNNING.lock().contains_key(&format!("{slug}/{id}")) {
        return Err("Stop the run first.".into());
    }
    let dir = folder(slug, id)?;
    if dir.exists() {
        fs::remove_dir_all(dir).s()?;
    }
    Ok(())
}

/// A title from the code's opening comment or docstring ("# Does attention fade with distance?").
fn title_from_code(code: &str) -> String {
    for line in code.lines().map(str::trim).filter(|l| !l.is_empty()).take(3) {
        let t = line.trim_start_matches('#').trim_start_matches("\"\"\"").trim_start_matches("'''").trim_end_matches("\"\"\"").trim();
        if (line.starts_with('#') || line.starts_with("\"\"\"") || line.starts_with("'''")) && t.len() > 3 && !t.starts_with('!') && !t.contains("coding") {
            return t.chars().take(90).collect();
        }
    }
    String::new()
}

static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:```|#|//)?\s*(?:python|py)3?\s*:?$").unwrap());

/// Copied text whose first line is a python tag ("# python", "```python", "python"): the code below it.
pub fn tagged_python(copied: &str) -> Option<String> {
    let t = copied.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut lines: Vec<&str> = t.lines().skip_while(|l| l.trim().is_empty()).collect();
    let first = lines.first()?.trim();
    if !TAG.is_match(first) {
        return None;
    }
    let fenced = first.starts_with("```");
    lines.remove(0);
    if fenced {
        while lines.last().is_some_and(|l| l.trim().is_empty()) {
            lines.pop();
        }
        if lines.last().is_some_and(|l| l.trim().starts_with("```")) {
            lines.pop();
        }
    }
    let code = lines.join("\n");
    let code = code.trim_matches('\n');
    (!code.trim().is_empty()).then(|| format!("{code}\n"))
}

// ---------- running ----------

pub fn running() -> Value {
    json!(RUNNING.lock().keys().cloned().collect::<Vec<_>>())
}

/// Runs main.py with Python in the experiment's folder. Output streams to the page as "exp:output";
/// "exp:done" brings the run's record once it ends (finished, failed, stopped or timed out).
pub fn start(app: AppHandle, slug: String, id: String, code: Option<String>) -> R<()> {
    let key = format!("{slug}/{id}");
    // Check and claim in one step: two Run requests arriving together must not start two Pythons.
    {
        let mut running = RUNNING.lock();
        if running.contains_key(&key) {
            return Err("This experiment is already running.".into());
        }
        running.insert(key.clone(), 0); // 0 = starting; the real pid replaces it below
        STOPPED.lock().remove(&key);
    }
    let settings = store::get_settings();
    let python = Some(str_of(&settings, "pythonPath")).filter(|p| !p.trim().is_empty()).unwrap_or_else(|| "python".into());
    let limit = settings["experimentTimeout"].as_u64().filter(|s| *s > 0).unwrap_or(600);
    let started = Instant::now(); // from before Python starts: its start-up is part of the run
    let started_at = std::time::SystemTime::now();
    let spawned = (|| -> R<std::process::Child> {
        if let Some(code) = code {
            save(&slug, &id, &json!({ "code": code }))?;
        }
        command(&python)
            .args(["-u", "main.py"])
            .current_dir(folder(&slug, &id)?)
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .env("MPLBACKEND", "Agg") // plots never open a window; save them with plt.savefig
            // the project's database, for `from shuttle import table, save` (pandas)
            .env("SPOOL_DB", crate::data::db_path(&slug)?)
            .env("PYTHONPATH", python_path()?)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not start Python ({python}): {e}. Set the Python path in Settings."))
    })();
    let mut child = match spawned {
        Ok(c) => c,
        Err(e) => {
            RUNNING.lock().remove(&key);
            return Err(e);
        }
    };
    let pid = child.id();
    RUNNING.lock().insert(key.clone(), pid);
    crate::panes::emit_ui(&app, "exp:start", json!({ "key": key }));

    let output = Arc::new(Mutex::new(String::new()));
    let mut readers = vec![];
    for (stream, pipe) in [("out", child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>)), ("err", child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>))] {
        let Some(mut pipe) = pipe else { continue };
        let (app, key, output) = (app.clone(), key.clone(), output.clone());
        readers.push(std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut carry: Vec<u8> = vec![];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                carry.extend_from_slice(&buf[..n]);
                // send whole characters only: a chunk can end inside a multi-byte one
                let cut = match std::str::from_utf8(&carry) {
                    Ok(_) => carry.len(),
                    Err(e) if e.error_len().is_none() => e.valid_up_to(),
                    Err(_) => carry.len(),
                };
                let piece = String::from_utf8_lossy(&carry[..cut]).to_string();
                carry.drain(..cut);
                // past the cap the code keeps running, but its printing is no longer kept or shown
                let keep = {
                    let mut o = output.lock();
                    let keep = o.len() < MAX_OUTPUT;
                    if keep {
                        o.push_str(&piece);
                    }
                    keep
                };
                if keep {
                    crate::panes::emit_ui(&app, "exp:output", json!({ "key": key, "stream": stream, "text": piece }));
                }
            }
        }));
    }
    let key2 = key.clone();
    std::thread::spawn(move || {
        let mut timed_out = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) => {}
                Err(_) => break None,
            }
            if !timed_out && started.elapsed() > Duration::from_secs(limit) {
                timed_out = true;
                run_kill(child.id());
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        for r in readers {
            let _ = r.join();
        }
        let ms = started.elapsed().as_millis() as u64;
        // stopped only if the stop is what ended it: code that finished before the kill landed just finished
        let stopped = STOPPED.lock().remove(&key) && !status.is_some_and(|s| s.success());
        let dir = folder(&slug, &id).ok();
        let made = dir.as_deref().map(|d| images_since(d, started_at)).unwrap_or_default();
        let mut out = output.lock().clone();
        if out.len() >= MAX_OUTPUT {
            out.push_str("\n… output cut at 200 KB\n");
        }
        let record = json!({
            "exitCode": status.and_then(|s| s.code()),
            "ms": ms,
            "at": now(),
            "timedOut": timed_out,
            "stopped": stopped,
            "limit": limit,
            "images": made, // the pictures this run saved: the result shows these and nothing older
        });
        let saved = (|| -> R<()> {
            let _g = LOCK.lock();
            let dir = folder(&slug, &id)?;
            fs::write(dir.join("output.txt"), &out).s()?;
            let (mut data, body) = read_meta(&slug, &id)?;
            // pictures the previous run saved that this run did not save again came from older code: removed,
            // so they are neither shown nor published (pictures no run made, such as inputs, are kept)
            if let Some(old) = data.get("run").and_then(|r| r["images"].as_array()) {
                for n in old.iter().filter_map(Value::as_str).filter(|n| is_image(n) && !made.iter().any(|m| m == n)) {
                    let _ = fs::remove_file(dir.join(n));
                }
            }
            data.insert("run".into(), record.clone());
            write_meta(&slug, &id, &data, &body)
        })();
        RUNNING.lock().remove(&key);
        let images = dir.as_deref().map(|d| run_images(d, Some(&record))).unwrap_or_default();
        crate::panes::emit_ui(&app, "exp:done", json!({ "key": key, "run": record, "images": images, "error": saved.err() }));
    });
    if STOPPED.lock().contains(&key2) {
        run_kill(pid); // Stop was pressed while Python was starting
    }
    Ok(())
}

fn run_kill(pid: u32) {
    // the whole tree: the code may start processes of its own
    run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
}

pub fn stop(slug: &str, id: &str) {
    let key = format!("{slug}/{id}");
    if let Some(pid) = RUNNING.lock().get(&key).copied() {
        STOPPED.lock().insert(key);
        if pid != 0 {
            run_kill(pid); // 0: still starting, and start() kills it as soon as it has a pid
        }
    }
}

pub fn python_version() -> Value {
    let settings = store::get_settings();
    let python = Some(str_of(&settings, "pythonPath")).filter(|p| !p.trim().is_empty()).unwrap_or_else(|| "python".into());
    let o = run(&python, &["--version"], None);
    json!({ "ok": o.ok, "python": python, "version": if o.ok { o.out } else { o.err } })
}

#[cfg(test)]
mod tests {
    use super::tagged_python;
    #[test]
    fn tags() {
        assert_eq!(tagged_python("# python\nprint(1)\n").as_deref(), Some("print(1)\n"));
        assert_eq!(tagged_python("\n```python\nx = 2\nprint(x)\n```\n").as_deref(), Some("x = 2\nprint(x)\n"));
        assert_eq!(tagged_python("Python\r\nimport numpy as np\r\n").as_deref(), Some("import numpy as np\n"));
        assert_eq!(tagged_python("#!/usr/bin/env python\nprint(1)"), None);
        assert_eq!(tagged_python("# python is great\nprint(1)"), None);
        assert_eq!(tagged_python("print(1)"), None);
        assert_eq!(tagged_python("# python\n\n"), None);
    }
}

/// Shuttle's helper module first, then whatever PYTHONPATH you had.
fn python_path() -> R<String> {
    let mine = path_str(&crate::data::py_dir()?);
    Ok(match std::env::var("PYTHONPATH") {
        Ok(v) if !v.trim().is_empty() => format!("{mine};{v}"),
        _ => mine,
    })
}
