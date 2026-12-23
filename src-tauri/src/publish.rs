// Publishes projects to your GitHub Pages repo (the site repo set in Settings).
// Only Shuttle's own paths are ever staged or committed, so other work in the site repo is never swept in.
use crate::store;
use crate::util::*;
use regex::Regex;
use serde_json::{json, Value};
use std::fs;
use std::sync::LazyLock;

/// The Astro pages Shuttle adds to the site, compiled into the app.
const TEMPLATES: &[(&str, &str)] = &[
    ("src/lib/projects.ts", include_str!("../../site-template/src/lib/projects.ts")),
    ("src/pages/projects/index.astro", include_str!("../../site-template/src/pages/projects/index.astro")),
    ("src/pages/projects/[project]/index.astro", include_str!("../../site-template/src/pages/projects/[project]/index.astro")),
    ("src/pages/projects/[project]/threads/[thread].astro", include_str!("../../site-template/src/pages/projects/[project]/threads/[thread].astro")),
];
pub const OWN_PATHS: &[&str] = &["projects", "public/projects", "src/pages/projects", "src/lib/projects.ts", "src/components/actions.ts"];
const NAV_ACTION: &str = "  { verb: 'build', world: 'Projects', href: '/projects/', line: 'What I am building: threads, a feature store, and a film for every feature.', tone: 'pearl' },\n";

static MARK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"spool-template (\d+)").unwrap());
fn mark(text: &str) -> Option<u32> {
    MARK.captures(text).and_then(|c| c[1].parse().ok())
}

fn with_paths<'a>(head: &[&'a str]) -> Vec<&'a str> {
    let mut v = head.to_vec();
    v.push("--");
    v.extend_from_slice(OWN_PATHS);
    v
}

/// Copies the Astro pages into the site the first time, and updates them when the app ships a newer
/// template. A file that no longer carries the spool-template mark was edited by hand and is left alone.
pub fn ensure_site_pages() -> R<Vec<String>> {
    let site = store::site_repo()?;
    let mut written = vec![];
    for (rel, src) in TEMPLATES {
        let dest = site.join(rel);
        let want = mark(src).unwrap_or(0);
        if dest.exists() {
            match fs::read_to_string(&dest).ok().as_deref().and_then(mark) {
                Some(cur) if cur < want => {}
                _ => continue,
            }
        }
        if let Some(dir) = dest.parent() {
            ensure_dir(dir)?;
        }
        fs::write(&dest, src).s()?;
        written.push(rel.to_string());
    }
    // one new verb in the VerbNav (and a portal on the avatar): "build" -> /projects/
    let actions = site.join("src").join("components").join("actions.ts");
    if let Ok(src) = fs::read_to_string(&actions) {
        if !src.contains("href: '/projects/'") {
            if let Some(at) = src.rfind("];").filter(|&i| i > 0) {
                fs::write(&actions, format!("{}{}{}", &src[..at], NAV_ACTION, &src[at..])).s()?;
                written.push("src/components/actions.ts".into());
            }
        }
    }
    Ok(written)
}

pub fn status() -> Value {
    let site = match store::site_repo() {
        Ok(s) => s,
        Err(e) => return json!({ "ok": false, "message": e, "files": [] }),
    };
    if !site.join(".git").exists() {
        return json!({ "ok": false, "message": format!("{} is not a git repository.", site.display()), "files": [] });
    }
    // One git process for everything: starting git costs half a second to two on Windows (each start is
    // scanned), and this runs whenever the publish badge refreshes.
    let r = git(&site, &with_paths(&["--no-optional-locks", "-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "--untracked-files=all"]));
    let (mut branch, mut ahead, mut files) = (String::new(), 0u64, vec![]);
    for l in r.raw.lines() {
        if let Some(b) = l.strip_prefix("# branch.head ") {
            branch = b.to_string();
        } else if let Some(ab) = l.strip_prefix("# branch.ab ") {
            ahead = ab.split_whitespace().next().and_then(|a| a.trim_start_matches('+').parse().ok()).unwrap_or(0);
        } else if let Some(path) = l.strip_prefix("? ") {
            files.push(json!({ "code": "??", "file": path.trim_matches('"') }));
        } else if l.starts_with("1 ") || l.starts_with("2 ") || l.starts_with("u ") {
            // "1 XY sub mH mI mW hH hI path", "2 ... Xscore path<TAB>orig", "u XY sub m1 m2 m3 mW h1 h2 h3 path"
            let fields = match &l[..1] { "1" => 8, "2" => 9, _ => 10 };
            let mut parts = l.splitn(fields + 1, ' ');
            let xy = parts.nth(1).unwrap_or("").replace('.', " ");
            let path = parts.nth(fields - 2).unwrap_or("").split('\t').next().unwrap_or("");
            files.push(json!({ "code": xy.trim(), "file": path.trim_matches('"') }));
        }
    }
    json!({ "ok": true, "site": path_str(&site), "branch": branch, "files": files, "ahead": ahead })
}

pub fn publish(message: &str, on_line: &dyn Fn(String)) -> R<Value> {
    let site = store::site_repo()?;
    let pages = ensure_site_pages()?;
    if !pages.is_empty() {
        on_line(format!("Installed site pages: {}", pages.join(", ")));
    }
    git(&site, &with_paths(&["add", "-A"]));
    let staged = git(&site, &with_paths(&["diff", "--cached", "--name-only"])).out;
    if !staged.is_empty() {
        let msg = if message.trim().is_empty() { "spool: update projects" } else { message };
        let c = git(&site, &with_paths(&["commit", "-m", msg]));
        if !c.ok {
            return Ok(json!({ "ok": false, "message": format!("git commit failed: {}", if c.err.is_empty() { c.out } else { c.err }) }));
        }
        on_line(c.out.lines().next().unwrap_or("").to_string());
    }
    let branch = Some(git(&site, &["rev-parse", "--abbrev-ref", "HEAD"]).out).filter(|b| !b.is_empty()).unwrap_or_else(|| "main".into());
    let pull = git(&site, &["pull", "--rebase", "--autostash", "origin", &branch]);
    if !pull.ok {
        return Ok(json!({ "ok": false, "message": format!("git pull --rebase failed, so nothing was pushed: {}", pull.err) }));
    }
    let push = git(&site, &["push", "origin", &format!("HEAD:{branch}")]);
    if !push.ok {
        return Ok(json!({ "ok": false, "message": format!("git push failed: {}", push.err) }));
    }
    let url = str_of(&store::get_settings(), "siteUrl");
    Ok(json!({
        "ok": true,
        "message": if staged.is_empty() { "Nothing new to commit; the branch is pushed.".to_string() } else { format!("Pushed. GitHub Pages rebuilds {url}/projects/ in a minute or two.") },
    }))
}
