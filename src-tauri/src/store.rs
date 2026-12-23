// Shuttle's data layer. Everything is plain files:
//   <siteRepo>/projects/<slug>/project.json      what the project is (published)
//   <siteRepo>/projects/<slug>/threads/<id>.md   one thread = one Markdown page (published)
//   <siteRepo>/projects/<slug>/features.json     the feature store (published)
//   <siteRepo>/projects/<slug>/versions.json     versions the AI planned and built (published)
//   <siteRepo>/projects/<slug>/experiments/<id>/ question, Python, its output, your inference (published)
//   <siteRepo>/public/projects/<slug>/videos/    one film per feature (published)
//   ~/.spool/settings.json                       local settings, never published
//   ~/.spool/state.json                          per-thread Claude chat + open tabs, never published
//
// The page, the job threads and the window all write here, so every public function takes one
// re-entrant lock: read-modify-write never interleaves, and functions may call each other.
use crate::util::*;
use parking_lot::ReentrantMutex;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

static LOCK: ReentrantMutex<()> = parking_lot::const_reentrant_mutex(());

fn settings_file() -> PathBuf {
    data_dir().join("settings.json")
}
fn state_file() -> PathBuf {
    data_dir().join("state.json")
}

pub const DEFAULT_ALLOWED_TOOLS: &str = "Read Edit Write Glob Grep Skill TodoWrite WebFetch WebSearch \
Bash(git:*) Bash(npm:*) Bash(npx:*) Bash(node:*) Bash(python:*) Bash(py:*) Bash(pip:*) \
Bash(pytest:*) Bash(manim:*) Bash(ffmpeg:*) Bash(ffprobe:*) Bash(powershell:*) Bash(pwsh:*) \
Bash(ls:*) Bash(mkdir:*) Bash(cp:*) Bash(mv:*) Bash(cat:*) Bash(head:*) Bash(tail:*) Bash(find:*) Bash(grep:*)";

fn default_settings() -> Value {
    let home = home();
    json!({
        // your GitHub Pages repo (a local clone) and its address: chosen on first use, nobody's by default
        "siteRepo": "",
        "siteUrl": "",
        "claudeUrl": "https://claude.ai/new",
        "indusUrl": "https://indus.sarvam.ai/",
        "pythonPath": "python",
        "experimentTimeout": 600,
        "webHome": "https://www.google.com",
        "searchUrl": "https://www.google.com/search?q=",
        "bookSearchUrl": "",
        "notionUrl": "https://www.notion.so/",
        // Team pages: the Notion desktop app ("app", when installed) or Notion on the web ("web")
        "notionApp": "app",
        "notionAppPath": "",
        "bgRefs": "on",
        "bgRefsIdle": 60,
        "refsModel": "sonnet",
        "chatModel": "",
        "commentModel": "haiku",
        "claudeCli": "",
        "model": "",
        "permissionMode": "acceptEdits",
        "allowedTools": DEFAULT_ALLOWED_TOOLS,
        "makeVideos": true,
        "videoMinutes": 6,
        "filmsRoot": path_str(&home.join("Videos").join("Shuttle")),
        "pushAfterRelease": true,
        "runConnectors": false,
        "runHooks": false,
        "projects": {},
        "prompts": {},
    })
}

fn merge(into: &mut Value, patch: &Value) {
    if let (Some(a), Some(b)) = (into.as_object_mut(), patch.as_object()) {
        for (k, v) in b {
            a.insert(k.clone(), v.clone());
        }
    }
}

// ---------- settings & local state ----------
pub fn get_settings() -> Value {
    let _g = LOCK.lock();
    let mut s = default_settings();
    merge(&mut s, &read_json(&settings_file(), json!({})));
    for k in ["projects", "prompts"] {
        if !s[k].is_object() {
            s[k] = json!({});
        }
    }
    s
}
pub fn set_settings(patch: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let mut s = get_settings();
    merge(&mut s, patch);
    // a site repo named <you>.github.io says where it is published, so its address need not be typed
    if patch.get("siteRepo").is_some() && str_of(&s, "siteUrl").is_empty() {
        if let Some(url) = pages_url(&str_of(&s, "siteRepo")) {
            s["siteUrl"] = json!(url);
        }
    }
    write_json(&settings_file(), &s)?;
    Ok(s)
}

/// `C:\...\Someone.github.io` -> `https://someone.github.io` (GitHub Pages user sites); anything else: none.
fn pages_url(repo: &str) -> Option<String> {
    let name = std::path::Path::new(repo.trim_end_matches(['\\', '/'])).file_name()?.to_str()?.to_lowercase();
    (name.ends_with(".github.io") && name.len() > ".github.io".len()).then(|| format!("https://{name}"))
}
pub fn get_state() -> Value {
    let _g = LOCK.lock();
    let mut st = read_json(&state_file(), json!({}));
    if !st.is_object() {
        st = json!({});
    }
    for k in ["threads", "ui"] {
        if !st[k].is_object() {
            st[k] = json!({});
        }
    }
    st
}
pub fn patch_state(f: impl FnOnce(&mut Value)) -> R<Value> {
    let _g = LOCK.lock();
    let mut st = get_state();
    f(&mut st);
    write_json(&state_file(), &st)?;
    Ok(st)
}

// ---------- paths ----------
pub fn site_repo() -> R<PathBuf> {
    let s = str_of(&get_settings(), "siteRepo");
    if s.is_empty() {
        return Err("Set your site repo folder in Settings first.".into());
    }
    Ok(PathBuf::from(s))
}
pub fn projects_root() -> R<PathBuf> {
    Ok(site_repo()?.join("projects"))
}
pub fn project_dir(slug: &str) -> R<PathBuf> {
    Ok(projects_root()?.join(slug))
}
pub fn threads_dir(slug: &str) -> R<PathBuf> {
    Ok(project_dir(slug)?.join("threads"))
}
pub fn media_dir(slug: &str) -> R<PathBuf> {
    Ok(site_repo()?.join("public").join("projects").join(slug))
}

pub fn slugify(s: &str, max: usize) -> String {
    use unicode_normalization::UnicodeNormalization;
    let folded: String = s.to_lowercase().nfkd().filter(|c| !('\u{300}'..='\u{36f}').contains(c)).collect();
    let mut out = String::new();
    for c in folded.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let cut: String = out.trim_matches('-').chars().take(max).collect();
    let cut = cut.trim_end_matches('-');
    if cut.is_empty() { "untitled".into() } else { cut.into() }
}
fn unique_name(dir: &Path, base: &str, ext: &str) -> String {
    let mut name = base.to_string();
    let mut n = 2;
    while dir.join(format!("{name}{ext}")).exists() {
        name = format!("{base}-{n}");
        n += 1;
    }
    name
}

// ---------- frontmatter ----------
// Values are written as JSON, which is valid YAML, so Astro reads them unchanged.
static FRONT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^---\r?\n((?s).*?)\r?\n---\r?\n?").unwrap());

pub fn parse_frontmatter(text: &str) -> (Map<String, Value>, String) {
    let mut data = Map::new();
    let Some(m) = FRONT.captures(text) else { return (data, text.to_string()) };
    for line in m[1].lines() {
        let Some(i) = line.find(':') else { continue };
        if i < 1 {
            continue;
        }
        let key = line[..i].trim().to_string();
        let raw = line[i + 1..].trim();
        let v = serde_json::from_str(raw).unwrap_or_else(|_| {
            let t = raw.strip_prefix(['"', '\'']).unwrap_or(raw);
            Value::String(t.strip_suffix(['"', '\'']).unwrap_or(t).to_string())
        });
        data.insert(key, v);
    }
    (data, text[m.get(0).unwrap().end()..].to_string())
}
pub fn serialize_frontmatter(data: &Map<String, Value>, body: &str) -> String {
    let lines: Vec<String> = data.iter().map(|(k, v)| format!("{k}: {}", serde_json::to_string(v).unwrap_or_default())).collect();
    format!("---\n{}\n---\n\n{}", lines.join("\n"), body.trim_start())
}

// ---------- projects ----------
pub fn list_projects() -> Value {
    let _g = LOCK.lock();
    let Ok(root) = projects_root() else { return json!([]) };
    let Ok(entries) = fs::read_dir(&root) else { return json!([]) };
    let settings = get_settings();
    let mut out: Vec<Value> = vec![];
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let dir = root.join(&name);
        if !dir.is_dir() || !dir.join("project.json").exists() {
            continue;
        }
        let mut p = read_json(&dir.join("project.json"), json!({}));
        if !p.is_object() {
            p = json!({});
        }
        let threads = fs::read_dir(dir.join("threads"))
            .map(|r| r.flatten().filter(|f| f.file_name().to_string_lossy().ends_with(".md")).count())
            .unwrap_or(0);
        let features = read_json(&dir.join("features.json"), json!([]));
        let features = features.as_array().cloned().unwrap_or_default();
        let versions = read_json(&dir.join("versions.json"), json!([]));
        let latest = versions
            .as_array()
            .and_then(|v| v.iter().rev().find(|x| str_of(x, "status") == "released"))
            .map(|v| v["version"].clone())
            .unwrap_or(Value::Null);
        let m = p.as_object_mut().unwrap();
        m.insert("slug".into(), json!(name));
        m.insert("threadCount".into(), json!(threads));
        m.insert("featureCount".into(), json!(features.len()));
        m.insert("experimentCount".into(), json!(crate::experiments::count(&name)));
        m.insert("openFeatures".into(), json!(features.iter().filter(|f| str_of(f, "status") != "shipped").count()));
        m.insert("latestVersion".into(), latest);
        m.insert("codebase".into(), json!(settings["projects"][&name]["codebase"].as_str().unwrap_or("")));
        // Solo (your notes, in Shuttle) or Team (the team's Notion pages): yours to choose, never published
        m.insert("notes".into(), json!(if settings["projects"][&name]["notes"] == json!("team") { "team" } else { "solo" }));
        out.push(p);
    }
    out.sort_by(|a, b| str_of(a, "created").cmp(&str_of(b, "created")));
    Value::Array(out)
}
pub fn create_project(p: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let name = str_of(p, "name");
    let root = projects_root()?;
    ensure_dir(&root)?;
    let slug = unique_name(&root, &slugify(&name, 40), "");
    ensure_dir(&threads_dir(&slug)?)?;
    let dir = project_dir(&slug)?;
    write_json(&dir.join("project.json"), &json!({ "name": name, "summary": str_of(p, "summary"), "created": now(), "repo": "" }))?;
    write_json(&dir.join("features.json"), &json!([]))?;
    write_json(&dir.join("versions.json"), &json!([]))?;
    Ok(json!(slug))
}
pub fn update_project(slug: &str, patch: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let file = project_dir(slug)?.join("project.json");
    let mut next = read_json(&file, json!({}));
    merge(&mut next, patch);
    write_json(&file, &next)?;
    Ok(next)
}
/// Deletes a project from the site folder: its threads, feature store, versions, experiments and films.
/// Its codebase folder and the films workspace hold the user's work elsewhere: they are only unlinked.
/// Once the deletion is published, the project lives on in the site repo's git history.
pub fn delete_project(slug: &str) -> R<()> {
    let _g = LOCK.lock();
    // never a path that could reach past one project's own folder
    if slug.is_empty() || slug.starts_with('.') || slug.contains(['/', '\\', ':']) || slug.contains("..") {
        return Err(format!("Not a project: {slug}"));
    }
    let dir = project_dir(slug)?;
    if !dir.join("project.json").is_file() {
        return Err(format!("No project {slug}"));
    }
    fs::remove_dir_all(&dir).s()?;
    crate::refs::forget(slug);
    let media = media_dir(slug)?;
    if media.is_dir() {
        fs::remove_dir_all(media).s()?;
    }
    let mut projects = get_settings()["projects"].clone();
    if let Some(m) = projects.as_object_mut() {
        m.remove(slug);
    }
    set_settings(&json!({ "projects": projects }))?;
    Ok(())
}
pub fn set_codebase(slug: &str, codebase: &str) -> R<()> {
    set_project_local(slug, &json!({ "codebase": codebase }))
}
/// What only this computer knows about a project (its codebase folder, Solo or Team): in settings.json,
/// never in the published project.json.
pub fn set_project_local(slug: &str, patch: &Value) -> R<()> {
    let _g = LOCK.lock();
    let mut projects = get_settings()["projects"].clone();
    let mut entry = projects[slug].clone();
    if !entry.is_object() {
        entry = json!({});
    }
    for (k, v) in patch.as_object().into_iter().flatten() {
        if matches!(k.as_str(), "codebase" | "notes") {
            entry[k] = v.clone();
        }
    }
    projects[slug] = entry;
    set_settings(&json!({ "projects": projects }))?;
    Ok(())
}

// ---------- threads ----------
fn thread_file(slug: &str, id: &str) -> R<PathBuf> {
    if id.is_empty() || id.contains(['/', '\\']) || id.contains("..") {
        return Err(format!("Not a thread id: {id}"));
    }
    Ok(threads_dir(slug)?.join(format!("{id}.md")))
}
pub fn list_threads(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let dir = threads_dir(slug)?;
    let Ok(entries) = fs::read_dir(&dir) else { return Ok(json!([])) };
    let mut out: Vec<Value> = vec![];
    for e in entries.flatten() {
        let f = e.file_name().to_string_lossy().to_string();
        let Some(id) = f.strip_suffix(".md") else { continue };
        let (data, _) = parse_frontmatter(&fs::read_to_string(dir.join(&f)).unwrap_or_default());
        out.push(json!({
            "id": id,
            "title": data.get("title").and_then(Value::as_str).unwrap_or(""),
            "created": data.get("created").and_then(Value::as_str).unwrap_or(""),
            "updated": data.get("updated").and_then(Value::as_str).unwrap_or(""),
            "parent": data.get("parent").and_then(Value::as_str).unwrap_or(""),
        }));
    }
    out.sort_by(|a, b| str_of(a, "created").cmp(&str_of(b, "created")));
    Ok(Value::Array(out))
}
pub fn read_thread(slug: &str, id: &str) -> R<Value> {
    let _g = LOCK.lock();
    let text = fs::read_to_string(thread_file(slug, id)?).s()?;
    let (data, body) = parse_frontmatter(&text);
    let local = get_state()["threads"][format!("{slug}/{id}")].clone();
    let mut t = json!({
        "id": id,
        "title": data.get("title").and_then(Value::as_str).unwrap_or(""),
        "sources": data.get("sources").cloned().unwrap_or(json!([])),
        "tags": data.get("tags").cloned().unwrap_or(json!([])),
        "body": body,
        "local": if local.is_object() { local } else { json!({}) },
    });
    for k in ["created", "updated"] {
        if let Some(v) = data.get(k) {
            t[k] = v.clone();
        }
    }
    Ok(t)
}
/// Subthreads keep their parent's id in `parent`. When a thread changes id (an untitled one takes its name
/// from its first title) or goes away, its children follow, and links to it in the project's threads too.
fn retarget_threads(dir: &std::path::Path, slug: &str, from: &str, to: Option<&str>, links: bool) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let (old_link, new_link) = (format!("/projects/{slug}/threads/{from}/"), to.map(|t| format!("/projects/{slug}/threads/{t}/")));
    for e in entries.flatten() {
        let path = e.path();
        if path.extension().and_then(|x| x.to_str()) != Some("md") {
            continue;
        }
        let Ok(text) = fs::read_to_string(&path) else { continue };
        let (mut data, mut body) = parse_frontmatter(&text);
        let mut changed = false;
        if data.get("parent").and_then(Value::as_str) == Some(from) {
            match to {
                Some(t) => data.insert("parent".into(), json!(t)),
                None => data.remove("parent"),
            };
            changed = true;
        }
        if let (true, Some(n)) = (links, &new_link) {
            if body.contains(&old_link) {
                body = body.replace(&old_link, n);
                changed = true;
            }
        }
        if changed {
            let _ = fs::write(&path, serialize_frontmatter(&data, &body));
        }
    }
}
pub fn create_thread(slug: &str, title: &str, parent: &str) -> R<Value> {
    let _g = LOCK.lock();
    let dir = threads_dir(slug)?;
    ensure_dir(&dir)?;
    let base = if title.is_empty() { format!("untitled-{}", base36(now_ms())) } else { slugify(title, 60) };
    let id = unique_name(&dir, &base, ".md");
    let t = now();
    let mut data = Map::new();
    data.insert("title".into(), json!(title));
    data.insert("created".into(), json!(t));
    data.insert("updated".into(), json!(t));
    data.insert("sources".into(), json!([]));
    data.insert("tags".into(), json!([]));
    if !parent.is_empty() && thread_file(slug, parent).is_ok_and(|f| f.exists()) {
        data.insert("parent".into(), json!(parent));
    }
    fs::write(dir.join(format!("{id}.md")), serialize_frontmatter(&data, "")).s()?;
    Ok(json!(id))
}
/// Saves a thread. An untitled thread takes its file name from its first title, so site URLs read well.
pub fn save_thread(slug: &str, id: &str, d: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let dir = threads_dir(slug)?;
    let mut file = thread_file(slug, id)?;
    let prev = fs::read_to_string(&file).map(|t| parse_frontmatter(&t).0).unwrap_or_default();
    let given = |k: &str| d.get(k).filter(|v| !v.is_null()).cloned();
    let title = given("title").and_then(|v| v.as_str().map(String::from));
    let mut new_id = id.to_string();
    if id.starts_with("untitled-") && title.as_deref().is_some_and(|t| !t.trim().is_empty()) {
        new_id = unique_name(&dir, &slugify(title.as_deref().unwrap(), 60), ".md");
        let old = file.clone();
        file = dir.join(format!("{new_id}.md"));
        if old.exists() {
            fs::rename(&old, &file).s()?;
        }
        retarget_threads(&dir, slug, id, Some(&new_id), true);
        let (from, to) = (format!("{slug}/{id}"), format!("{slug}/{new_id}"));
        patch_state(|st| {
            if let Some(threads) = st["threads"].as_object_mut() {
                if let Some(v) = threads.remove(&from) {
                    threads.insert(to, v);
                }
            }
        })?;
        // features that point at the old id follow the rename
        let mut feats = read_features(slug)?;
        let mut changed = false;
        for f in feats.as_array_mut().into_iter().flatten() {
            if f["thread"] == json!(id) {
                f["thread"] = json!(new_id);
                changed = true;
            }
        }
        if changed {
            write_features(slug, &feats)?;
        }
    }
    let mut data = Map::new();
    data.insert("title".into(), title.map(Value::String).or_else(|| prev.get("title").cloned()).unwrap_or(json!("")));
    data.insert("created".into(), prev.get("created").filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).cloned().unwrap_or(json!(now())));
    data.insert("updated".into(), json!(now()));
    data.insert("sources".into(), given("sources").or_else(|| prev.get("sources").cloned()).unwrap_or(json!([])));
    data.insert("tags".into(), given("tags").or_else(|| prev.get("tags").cloned()).unwrap_or(json!([])));
    if let Some(p) = given("parent").or_else(|| prev.get("parent").cloned()).filter(|v| v.as_str().is_some_and(|s| !s.is_empty() && s != new_id)) {
        data.insert("parent".into(), p);
    }
    let body = d.get("body").and_then(Value::as_str).unwrap_or("");
    fs::write(&file, serialize_frontmatter(&data, body)).s()?;
    Ok(json!(new_id))
}
pub fn delete_thread(slug: &str, id: &str) -> R<()> {
    let _g = LOCK.lock();
    let file = thread_file(slug, id)?;
    // its subthreads move up a level, under its own parent (or to the top)
    let parent = fs::read_to_string(&file).ok().and_then(|t| parse_frontmatter(&t).0.get("parent").and_then(Value::as_str).map(String::from)).filter(|p| !p.is_empty());
    if file.exists() {
        fs::remove_file(&file).s()?;
    }
    retarget_threads(&threads_dir(slug)?, slug, id, parent.as_deref(), false);
    let key = format!("{slug}/{id}");
    patch_state(|st| {
        if let Some(t) = st["threads"].as_object_mut() {
            t.remove(&key);
        }
    })?;
    Ok(())
}
pub fn add_source(slug: &str, id: &str, source: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let t = read_thread(slug, id)?;
    let url = str_of(source, "url");
    let mut sources = t["sources"].as_array().cloned().unwrap_or_default();
    if sources.iter().any(|s| str_of(s, "url") == url) {
        return Ok(Value::Array(sources));
    }
    let title = Some(str_of(source, "title")).filter(|s| !s.is_empty()).unwrap_or_else(|| url.clone());
    sources.push(json!({ "title": title, "url": url }));
    save_thread(slug, id, &json!({ "title": t["title"], "body": t["body"], "sources": sources, "tags": t["tags"] }))?;
    Ok(Value::Array(sources))
}
pub fn set_thread_local(slug: &str, id: &str, patch: &Value) -> R<()> {
    let _g = LOCK.lock();
    let key = format!("{slug}/{id}");
    patch_state(|st| {
        let mut cur = st["threads"][&key].clone();
        if !cur.is_object() {
            cur = json!({});
        }
        merge(&mut cur, patch);
        st["threads"][&key] = cur;
    })?;
    Ok(())
}

// ---------- features ----------
fn features_file(slug: &str) -> R<PathBuf> {
    Ok(project_dir(slug)?.join("features.json"))
}
pub fn read_features(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let v = read_json(&features_file(slug)?, json!([]));
    Ok(if v.is_array() { v } else { json!([]) })
}
pub fn write_features(slug: &str, list: &Value) -> R<()> {
    let _g = LOCK.lock();
    write_json(&features_file(slug)?, list)
}
pub fn find_feature(slug: &str, id: &str) -> Option<Value> {
    read_features(slug).ok()?.as_array()?.iter().find(|f| str_of(f, "id") == id).cloned()
}
pub fn add_feature(slug: &str, f: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let mut list = read_features(slug)?;
    let n = list
        .as_array()
        .unwrap()
        .iter()
        .map(|x| {
            let digits: String = x["id"].as_str().unwrap_or("").chars().filter(char::is_ascii_digit).collect();
            digits.parse::<u64>().unwrap_or(0)
        })
        .max()
        .unwrap_or(0)
        + 1;
    let or = |k: &str, d: &str| Some(str_of(f, k)).filter(|s| !s.is_empty()).unwrap_or_else(|| d.to_string());
    let some = |k: &str| f.get(k).filter(|v| !v.is_null() && v.as_str() != Some("")).cloned().unwrap_or(Value::Null);
    let feature = json!({
        "id": format!("F-{n:03}"),
        "title": or("title", "Untitled feature"),
        "body": str_of(f, "body"),
        "source": some("source"),
        "thread": some("thread"),
        "status": or("status", "idea"),
        "priority": or("priority", "normal"),
        "version": null,
        "video": null,
        "commit": null,
        "created": now(),
    });
    list.as_array_mut().unwrap().push(feature.clone());
    write_features(slug, &list)?;
    Ok(feature)
}
pub fn update_feature(slug: &str, id: &str, patch: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let mut list = read_features(slug)?;
    let mut found = Value::Null;
    for f in list.as_array_mut().unwrap() {
        if str_of(f, "id") == id {
            merge(f, patch);
            found = f.clone();
        }
    }
    write_features(slug, &list)?;
    Ok(found)
}
/// A note on a feature: a passage you selected in the web pane, the AI or a page (or typed), with where
/// it came from. Newest last.
pub fn add_feature_note(slug: &str, id: &str, note: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let mut list = read_features(slug)?;
    let text = str_of(note, "text").trim().to_string();
    if text.is_empty() {
        return Err("The note is empty.".into());
    }
    let Some(f) = list.as_array_mut().unwrap().iter_mut().find(|f| str_of(f, "id") == id) else {
        return Err(format!("{id} is not in the feature store."));
    };
    let n = json!({
        "id": base36(now_ms()),
        "text": text,
        "from": str_of(note, "from"),
        "url": str_of(note, "url"),
        "title": str_of(note, "title"),
        "thread": str_of(note, "thread"),
        "at": now(),
    });
    if !f["notes"].is_array() {
        f["notes"] = json!([]);
    }
    f["notes"].as_array_mut().unwrap().push(n);
    f["updated"] = json!(now());
    let saved = f.clone();
    write_features(slug, &list)?;
    Ok(saved)
}
pub fn delete_feature_note(slug: &str, id: &str, note: &str) -> R<Value> {
    let _g = LOCK.lock();
    let mut list = read_features(slug)?;
    let Some(f) = list.as_array_mut().unwrap().iter_mut().find(|f| str_of(f, "id") == id) else {
        return Err(format!("{id} is not in the feature store."));
    };
    if let Some(notes) = f["notes"].as_array_mut() {
        notes.retain(|n| str_of(n, "id") != note);
    }
    let saved = f.clone();
    write_features(slug, &list)?;
    Ok(saved)
}
pub fn delete_feature(slug: &str, id: &str) -> R<()> {
    let _g = LOCK.lock();
    let list: Vec<Value> = read_features(slug)?.as_array().unwrap().iter().filter(|f| str_of(f, "id") != id).cloned().collect();
    write_features(slug, &Value::Array(list))
}

// ---------- versions ----------
fn versions_file(slug: &str) -> R<PathBuf> {
    Ok(project_dir(slug)?.join("versions.json"))
}
pub fn read_versions(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let v = read_json(&versions_file(slug)?, json!([]));
    Ok(if v.is_array() { v } else { json!([]) })
}
pub fn upsert_version(slug: &str, v: &Value) -> R<Value> {
    let _g = LOCK.lock();
    let mut list = read_versions(slug)?;
    let arr = list.as_array_mut().unwrap();
    match arr.iter_mut().find(|x| x["version"] == v["version"]) {
        Some(cur) => merge(cur, v),
        None => arr.push(v.clone()),
    }
    write_json(&versions_file(slug)?, &list)?;
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::pages_url;

    #[test]
    fn a_pages_repo_names_its_address() {
        assert_eq!(pages_url(r"C:\code\Someone.github.io").as_deref(), Some("https://someone.github.io"));
        assert_eq!(pages_url("/home/a/b/someone.github.io/").as_deref(), Some("https://someone.github.io"));
        assert_eq!(pages_url(r"C:\code\my-site"), None);
        assert_eq!(pages_url(".github.io"), None);
        assert_eq!(pages_url(""), None);
    }
}
