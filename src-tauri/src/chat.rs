// Claude Code from your own computer, as a chat inside Shuttle (the AI pane's third choice, "Code"), and
// the comment-to-code key of Shuttle's code editors (Shift+Enter on a comment line).
//
// The chat runs the Claude Code CLI headless (`claude -p --output-format stream-json`) in the project's
// folder, so it can read and change your notes and experiments, and run them; the project's codebase is
// added too. Each message is one run; the next one resumes the same Claude Code session (--resume), so
// the conversation carries on. Replies stream into the page as they are written.
//
// Each thread has its own chat, as it has its own claude.ai chat:
//   ~/.spool/chats/<project>/<thread>.json    { session, messages: [{ role, text, tools, at, cost, error }] }
// It is yours only: it lives in Shuttle's data folder, never in the published project.
use crate::jobs::{claude_cli, claude_command, model_id, plain_claude_error};
use crate::store;
use crate::util::*;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

static RUNNING: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default); // "slug/key" -> pid
static STOPPED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
static LOCK: Mutex<()> = parking_lot::const_mutex(());

const SYSTEM: &str = r#"You are Claude Code running inside Shuttle, the user's research-to-app desktop app, as the chat beside their notes. They talk to you from Shuttle's own window; they see your replies as you write them, and the names of the tools you use.

The current folder is the Shuttle project "{project}":
- threads/<id>.md: their research notes, one page per thread (Markdown with a front matter block; keep that block as it is).
- experiments/<id>/: one experiment each: main.py (the code), experiment.md (title, question; its body is the user's own inference: never write there unless asked), output.txt (what the last run printed). Files the code writes (plots, CSVs) belong in the same folder.
- features.json: the feature store; versions.json: the versions built so far.
- description.md: the project's current description (what it is, for whom, where it stands); understanding/<version>.md: the user's own understanding of each version, in their words (never write there unless asked).
{codebase}
When the user asks for an experiment, write it in the experiment's main.py (an existing one they are on, or a new folder experiments/E<n>/ with experiment.md and main.py like the others), then run it with Python from that folder if they want results, and say what it printed. Shuttle shows the new code on its page as soon as you finish.
Keep replies short and plain: what you did, what came out, what it means. Ask only when you truly cannot decide."#;

fn key_of(slug: &str, key: &str) -> String {
    format!("{slug}/{key}")
}
fn file(slug: &str, key: &str) -> R<PathBuf> {
    let bad = |s: &str| s.is_empty() || s.contains(['/', '\\', ':']) || s.contains("..");
    if bad(slug) || bad(key) {
        return Err("Not a chat".into());
    }
    Ok(data_dir().join("chats").join(slug).join(format!("{key}.json")))
}

pub fn read(slug: &str, key: &str) -> R<Value> {
    let mut v = read_json(&file(slug, key)?, json!({ "session": null, "messages": [] }));
    v["running"] = json!(RUNNING.lock().contains_key(&key_of(slug, key)));
    Ok(v)
}
fn write(slug: &str, key: &str, f: impl FnOnce(&mut Value)) -> R<()> {
    let _g = LOCK.lock();
    let path = file(slug, key)?;
    let mut v = read_json(&path, json!({ "session": null, "messages": [] }));
    if !v["messages"].is_array() {
        v["messages"] = json!([]);
    }
    f(&mut v);
    ensure_dir(path.parent().unwrap())?;
    write_json(&path, &v)
}

/// A new chat: the conversation is deleted, and the next message starts a fresh Claude Code session.
pub fn clear(slug: &str, key: &str) -> R<()> {
    stop(slug, key);
    let path = file(slug, key)?;
    if path.exists() {
        fs::remove_file(&path).s()?;
    }
    Ok(())
}

pub fn stop(slug: &str, key: &str) {
    let k = key_of(slug, key);
    if let Some(pid) = RUNNING.lock().get(&k).copied() {
        STOPPED.lock().insert(k);
        run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
    }
}

/// Where the user is, said at the top of their message so Claude knows what "this" means.
fn where_they_are(slug: &str, page: &Value) -> String {
    let id = str_of(page, "id");
    let title = str_of(page, "title");
    let safe = !id.is_empty() && !id.contains(['/', '\\']) && !id.contains("..");
    match str_of(page, "view").as_str() {
        "thread" if safe => format!("[Shuttle: the user is on the thread \"{title}\", threads/{id}.md]"),
        "experiment" if safe => format!("[Shuttle: the user is on the experiment {id} \"{title}\", experiments/{id}/main.py]"),
        "experiments" => "[Shuttle: the user is on the list of experiments]".into(),
        "codebase" | "workbench" => "[Shuttle: the user is on the Codebase page]".into(),
        v if !v.is_empty() => format!("[Shuttle: the user is on the {v} page of {slug}]"),
        _ => String::new(),
    }
}

fn emit(app: &AppHandle, slug: &str, key: &str, kind: &str, extra: Value) {
    let mut e = json!({ "slug": slug, "key": key, "kind": kind });
    if let (Some(m), Some(x)) = (e.as_object_mut(), extra.as_object()) {
        for (k, v) in x {
            m.insert(k.clone(), v.clone());
        }
    }
    let _ = app.emit("chat:event", e);
}

/// Sends a message: the reply streams as "chat:event" events (start, delta, text, tool, done, error).
pub fn send(app: AppHandle, slug: String, key: String, text: String, page: Value) -> R<()> {
    if text.trim().is_empty() {
        return Err("Write a message first.".into());
    }
    let k = key_of(&slug, &key);
    if RUNNING.lock().contains_key(&k) {
        return Err("Claude Code is still answering. Stop it or wait.".into());
    }
    let project = store::list_projects().as_array().and_then(|a| a.iter().find(|p| str_of(p, "slug") == slug).cloned()).ok_or("No such project")?;
    let cwd = store::project_dir(&slug)?;
    write(&slug, &key, |v| {
        v["messages"].as_array_mut().unwrap().push(json!({ "role": "user", "text": text, "at": now() }));
    })?;
    RUNNING.lock().insert(k.clone(), 0);
    STOPPED.lock().remove(&k);
    std::thread::spawn(move || {
        let session = read(&slug, &key).ok().and_then(|v| v["session"].as_str().map(String::from));
        let mut r = turn(&app, &slug, &key, &project, &cwd, &text, &page, session.as_deref());
        // Claude Code forgets old sessions after a while: start again, saying so
        if let Err(e) = &r {
            if session.is_some() && e.contains("No conversation found") {
                emit(&app, &slug, &key, "info", json!({ "text": "Claude Code no longer had this conversation, so it starts afresh." }));
                r = turn(&app, &slug, &key, &project, &cwd, &text, &page, None);
            }
        }
        let stopped = STOPPED.lock().remove(&k);
        RUNNING.lock().remove(&k);
        let (reply, err) = match r {
            Ok(reply) => (reply, None),
            Err(e) => (Turn::default(), Some(if stopped { "Stopped by you.".to_string() } else { e })),
        };
        let _ = write(&slug, &key, |v| {
            if let Some(s) = &reply.session {
                v["session"] = json!(s);
            }
            v["messages"].as_array_mut().unwrap().push(json!({
                "role": "assistant", "text": reply.text, "tools": reply.tools, "at": now(), "cost": reply.cost, "error": err,
            }));
        });
        emit(&app, &slug, &key, "done", json!({ "text": reply.text, "error": err, "changed": reply.changed, "cost": reply.cost }));
    });
    Ok(())
}

#[derive(Default)]
struct Turn {
    text: String,
    tools: Vec<Value>,
    changed: Vec<String>,
    session: Option<String>,
    cost: f64,
}

#[allow(clippy::too_many_arguments)]
fn turn(app: &AppHandle, slug: &str, key: &str, project: &Value, cwd: &std::path::Path, text: &str, page: &Value, session: Option<&str>) -> R<Turn> {
    let s = store::get_settings();
    let codebase = PathBuf::from(str_of(project, "codebase"));
    let has_code = !codebase.as_os_str().is_empty() && codebase.exists();
    let perm = Some(str_of(&s, "permissionMode")).filter(|p| !p.is_empty()).unwrap_or_else(|| "acceptEdits".into());
    let mut args: Vec<String> = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", &perm].map(String::from).to_vec();
    let tools = str_of(&s, "allowedTools").trim().to_string();
    if !tools.is_empty() {
        args.extend(["--allowedTools".into(), tools]);
    }
    let model = Some(str_of(&s, "chatModel")).filter(|m| !m.trim().is_empty()).unwrap_or_else(|| str_of(&s, "model"));
    if !model.trim().is_empty() {
        args.extend(["--model".into(), model_id(&model)]);
    }
    if let Some(id) = session {
        args.extend(["--resume".into(), id.to_string()]);
    }
    if has_code {
        args.extend(["--add-dir".into(), path_str(&codebase)]);
    }
    let system = SYSTEM.replace("{project}", &str_of(project, "name")).replace(
        "{codebase}",
        &if has_code { format!("- The project's codebase (the app being built, a git repository) is {}.\n", codebase.display()) } else { String::new() },
    );
    // one line: a CLI started through a .cmd wrapper cannot take a line break in an argument
    args.extend(["--append-system-prompt".into(), system.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" ")]);

    let here = where_they_are(slug, page);
    let message = if here.is_empty() { text.to_string() } else { format!("{here}\n\n{text}") };

    let cli = claude_cli();
    let mut cmd = claude_command(&cli);
    cmd.args(&args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("Could not start Claude Code ({cli}): {e}"))?;
    let k = key_of(slug, key);
    RUNNING.lock().insert(k.clone(), child.id());
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(message.as_bytes());
        });
    }
    let stderr_buf = std::sync::Arc::new(Mutex::new(String::new()));
    if let Some(err) = child.stderr.take() {
        let buf = stderr_buf.clone();
        std::thread::spawn(move || {
            let mut s = String::new();
            let _ = BufReader::new(err).take(64_000).read_to_string(&mut s);
            *buf.lock() = s;
        });
    }
    emit(app, slug, key, "start", json!({}));

    let mut t = Turn::default();
    let mut texts: Vec<String> = Vec::new();
    let mut fin: Option<Value> = None;
    let mut logged_out = false;
    if let Some(out) = child.stdout.take() {
        let mut reader = BufReader::new(out);
        let mut raw = Vec::new();
        loop {
            raw.clear();
            match reader.read_until(b'\n', &mut raw) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            let line = String::from_utf8_lossy(&raw).trim().to_string();
            let Ok(ev) = serde_json::from_str::<Value>(&line) else { continue };
            match ev["type"].as_str().unwrap_or("") {
                "system" if ev["subtype"] == "init" => t.session = ev["session_id"].as_str().map(String::from),
                "stream_event" => {
                    let e = &ev["event"];
                    if e["type"] == "content_block_delta" && e["delta"]["type"] == "text_delta" {
                        emit(app, slug, key, "delta", json!({ "text": str_of(&e["delta"], "text") }));
                    }
                }
                "assistant" => {
                    for c in ev["message"]["content"].as_array().into_iter().flatten() {
                        match c["type"].as_str() {
                            Some("text") if !str_of(c, "text").trim().is_empty() => {
                                let x = str_of(c, "text");
                                if x.contains("Please run /login") || x.contains("Invalid API key") {
                                    logged_out = true;
                                    run("taskkill", &["/pid", &child.id().to_string(), "/T", "/F"], None);
                                }
                                emit(app, slug, key, "text", json!({ "text": x }));
                                texts.push(x);
                            }
                            Some("tool_use") => {
                                let name = str_of(c, "name");
                                let input = &c["input"];
                                let what = crate::jobs::summarize_tool(&name, input);
                                if matches!(name.as_str(), "Write" | "Edit" | "MultiEdit" | "NotebookEdit") {
                                    let p = Some(str_of(input, "file_path")).filter(|x| !x.is_empty()).unwrap_or_else(|| str_of(input, "notebook_path"));
                                    if !p.is_empty() {
                                        t.changed.push(p);
                                    }
                                }
                                emit(app, slug, key, "tool", json!({ "name": name, "text": what }));
                                t.tools.push(json!({ "name": name, "text": what }));
                            }
                            _ => {}
                        }
                    }
                }
                "result" => fin = Some(ev),
                _ => {}
            }
        }
    }
    let _ = child.wait();
    t.text = texts.join("\n\n");
    if logged_out {
        return Err("Claude Code is not logged in. Open a terminal, run `claude`, type /login and sign in; Shuttle's Claude Code chat uses that login.".into());
    }
    let Some(fin) = fin else {
        let tail: String = stderr_buf.lock().chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
        return Err(if tail.trim().is_empty() { "Claude Code stopped without an answer.".into() } else { tail.trim().to_string() });
    };
    t.cost = fin["total_cost_usd"].as_f64().unwrap_or(0.0);
    if t.session.is_none() {
        t.session = fin["session_id"].as_str().map(String::from);
    }
    if fin["is_error"] == json!(true) || fin["subtype"] != "success" {
        let msg = str_of(&fin, "result");
        if let Some(plain) = plain_claude_error(&msg) {
            return Err(plain);
        }
        return Err(if msg.is_empty() { str_of(&fin, "subtype") } else { msg });
    }
    if t.text.is_empty() {
        t.text = str_of(&fin, "result");
    }
    Ok(t)
}

// ---------- Shift+Enter on a comment: Claude writes the code it describes ----------
const COMPLETE: &str = r#"Below is a source file ({lang}) the user is writing, with line numbers. Line {line} is a comment describing the code they want next:

{comment}

Write the code that does what that comment says, to go directly below it. Match the file's style, names and indentation (the comment's own indentation is "{indent}"). Use what the file already defines; do not repeat code that is already there. Write only that code: no explanation, no repeated comment line, in a single ``` code block.

The file:
{code}"#;

static COMPLETING: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default);

/// The code for a comment. `req`: { id, code, line (1-based), lang }. Blocking: the window waits on its
/// own promise, not on this thread.
pub fn complete(req: &Value) -> R<Value> {
    let code = str_of(req, "code");
    let lines: Vec<&str> = code.lines().collect();
    let line = req["line"].as_u64().unwrap_or(0) as usize;
    let Some(comment) = line.checked_sub(1).and_then(|i| lines.get(i)) else { return Err("No such line".into()) };
    let indent: String = comment.chars().take_while(|c| c.is_whitespace()).collect();
    let numbered: String = lines.iter().enumerate().map(|(i, l)| format!("{:>4}  {l}\n", i + 1)).collect();
    let lang = Some(str_of(req, "lang")).filter(|l| !l.is_empty()).unwrap_or_else(|| "Python".into());
    let prompt = COMPLETE
        .replace("{lang}", &lang)
        .replace("{line}", &line.to_string())
        .replace("{comment}", comment.trim())
        .replace("{indent}", &indent.replace('\t', "\\t"))
        .replace("{code}", &numbered);

    let s = store::get_settings();
    let model = Some(str_of(&s, "commentModel")).filter(|m| !m.trim().is_empty()).unwrap_or_else(|| "haiku".into());
    let args: Vec<String> = vec![
        "-p".into(), "--output-format".into(), "json".into(), "--model".into(), model_id(&model),
        "--tools".into(), String::new(), "--permission-mode".into(), "default".into(),
        "--append-system-prompt".into(), "You write code for a comment in the user's editor. Answer with only the code block.".into(),
    ];
    let cli = claude_cli();
    let mut cmd = claude_command(&cli);
    // a scratch folder: no project files to read, nothing to change
    let cwd = std::env::temp_dir();
    cmd.args(&args).current_dir(&cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("Could not start Claude Code ({cli}): {e}"))?;
    let id = str_of(req, "id");
    COMPLETING.lock().insert(id.clone(), child.id());
    if let Some(mut stdin) = child.stdin.take() {
        std::thread::spawn(move || {
            let _ = stdin.write_all(prompt.as_bytes());
        });
    }
    // two minutes at most
    let pid = child.id();
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let done = done.clone();
        std::thread::spawn(move || {
            for _ in 0..120 {
                std::thread::sleep(Duration::from_secs(1));
                if done.load(std::sync::atomic::Ordering::Relaxed) {
                    return;
                }
            }
            run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
        });
    }
    let mut out = String::new();
    let mut err = String::new();
    if let Some(o) = child.stdout.take() {
        let _ = BufReader::new(o).take(2_000_000).read_to_string(&mut out);
    }
    if let Some(e) = child.stderr.take() {
        let _ = BufReader::new(e).take(64_000).read_to_string(&mut err);
    }
    let _ = child.wait();
    done.store(true, std::sync::atomic::Ordering::Relaxed);
    let cancelled = COMPLETING.lock().remove(&id).is_none();
    if cancelled {
        return Err("cancelled".into());
    }
    let fin: Value = out.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok().filter(|v| v.get("result").is_some() || v.get("subtype").is_some())).ok_or_else(|| {
        let e = err.trim();
        if e.is_empty() { "Claude Code gave no answer.".to_string() } else { e.chars().take(600).collect() }
    })?;
    let text = str_of(&fin, "result");
    if text.contains("Please run /login") || text.contains("Invalid API key") {
        return Err("Claude Code is not logged in. Open a terminal, run `claude`, type /login and sign in.".into());
    }
    if fin["is_error"] == json!(true) {
        if let Some(plain) = plain_claude_error(&text) {
            return Err(plain);
        }
        return Err(if text.is_empty() { "Claude Code could not write it.".into() } else { text });
    }
    Ok(json!({ "code": code_block(&text, &indent), "cost": fin["total_cost_usd"] }))
}

pub fn cancel_complete(id: &str) {
    if let Some(pid) = COMPLETING.lock().remove(id) {
        run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
    }
}

/// The code inside the answer's first ``` block (or the whole answer), each line starting at least at the
/// comment's indentation, with no blank lines around it.
fn code_block(answer: &str, indent: &str) -> String {
    let body = match answer.find("```") {
        Some(start) => {
            let after = &answer[start + 3..];
            let after = after.split_once('\n').map_or("", |(_, rest)| rest);
            after.find("```").map_or(after, |end| &after[..end])
        }
        None => answer,
    };
    let lines: Vec<&str> = body.trim_matches('\n').lines().collect();
    // the model sometimes writes it flush left: put it under the comment
    let min = lines.iter().filter(|l| !l.trim().is_empty()).map(|l| l.len() - l.trim_start().len()).min().unwrap_or(0);
    let shift = min < indent.len();
    lines
        .iter()
        .map(|l| if l.trim().is_empty() { String::new() } else if shift { format!("{indent}{}", &l[min..]) } else { l.to_string() })
        .collect::<Vec<_>>()
        .join("\n")
        .trim_end()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn code_from_answers() {
        assert_eq!(code_block("```python\nx = 1\ny = 2\n```", ""), "x = 1\ny = 2");
        assert_eq!(code_block("Here:\n```\nfor i in r:\n    print(i)\n```\nDone", "    "), "    for i in r:\n        print(i)");
        assert_eq!(code_block("    a = b", "    "), "    a = b");
        assert_eq!(code_block("```py\n\nz = 3\n\n```", ""), "z = 3");
    }
    #[test]
    fn chat_files_stay_inside() {
        assert!(file("p", "../x").is_err());
        assert!(file("p/q", "t").is_err());
        assert!(file("p", "T1").is_ok());
    }
}
