// Pages in the user's own words, published with the project:
//   <siteRepo>/projects/<slug>/description.md              what the project is now: for whom, what works,
//                                                          what comes next (front matter: updated). Claude Code
//                                                          reads it for every plan, build and chat.
//   <siteRepo>/projects/<slug>/understanding/<version>.md  the user's understanding of one version, written
//                                                          before building on it (front matter: version, updated)
use crate::store::{self, parse_frontmatter, serialize_frontmatter};
use crate::util::*;
use parking_lot::Mutex;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;

static LOCK: Mutex<()> = parking_lot::const_mutex(());

/// A project's folder name as it may reach a path: one plain name, never one that climbs out of projects/.
fn valid_slug(slug: &str) -> bool {
    !slug.is_empty() && !slug.starts_with('.') && !slug.contains(['/', '\\', ':']) && !slug.contains("..")
}

/// A version as a file name: letters, digits, ".", "_" and "-", at most 40, no "..", nothing Windows keeps
/// for itself (CON, NUL, COM1...).
pub fn valid_version(v: &str) -> bool {
    if v.is_empty() || v.len() > 40 || v.starts_with('.') || v.ends_with('.') || v.contains("..") {
        return false;
    }
    if !v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        return false;
    }
    let stem = v.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit());
    !reserved
}

/// The project's folder; it must exist (nothing is created for a project that is not there).
fn project_folder(slug: &str) -> R<PathBuf> {
    if !valid_slug(slug) {
        return Err(format!("Not a project: {slug}"));
    }
    let dir = store::project_dir(slug)?;
    if !dir.join("project.json").is_file() {
        return Err(format!("No project {slug}"));
    }
    Ok(dir)
}

pub(crate) fn description_file(slug: &str) -> R<PathBuf> {
    Ok(project_folder(slug)?.join("description.md"))
}
fn understanding_file(slug: &str, version: &str) -> R<PathBuf> {
    if !valid_version(version) {
        return Err(format!("Not a version: {version}"));
    }
    Ok(project_folder(slug)?.join("understanding").join(format!("{version}.md")))
}

/// Front matter and body of a page; the body without the blank line the front matter leaves.
fn read_page(file: &std::path::Path) -> Option<(Map<String, Value>, String)> {
    let text = fs::read_to_string(file).ok()?;
    let (data, body) = parse_frontmatter(text.trim_start_matches('\u{feff}'));
    Some((data, body.trim_start_matches(['\r', '\n']).to_string()))
}
fn write_page(file: &std::path::Path, mut data: Map<String, Value>, body: &str) -> R<()> {
    data.insert("updated".into(), json!(now()));
    if let Some(dir) = file.parent() {
        ensure_dir(dir)?;
    }
    let text = serialize_frontmatter(&data, body);
    let text = if text.ends_with('\n') { text } else { text + "\n" };
    fs::write(file, text).s()
}
fn remove(file: &std::path::Path) -> R<()> {
    match fs::remove_file(file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

// ---------- the description ----------
/// { body, updated, seeded }. With no description yet, the summary the project was created with, and seeded.
pub fn description_read(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let file = description_file(slug)?;
    if let Some((data, body)) = read_page(&file) {
        return Ok(json!({ "body": body, "updated": data.get("updated").cloned().unwrap_or(Value::Null), "seeded": false }));
    }
    let summary = store::list_projects().as_array().and_then(|a| a.iter().find(|p| str_of(p, "slug") == slug).map(|p| str_of(p, "summary"))).unwrap_or_default();
    Ok(json!({ "body": summary, "updated": null, "seeded": true }))
}
pub fn description_save(slug: &str, body: &str) -> R<()> {
    let _g = LOCK.lock();
    let file = description_file(slug)?;
    // keys someone else put in the front matter (Claude Code, an editor) stay
    let data = read_page(&file).map(|(d, _)| d).unwrap_or_default();
    write_page(&file, data, body)
}
pub fn description_delete(slug: &str) -> R<()> {
    let _g = LOCK.lock();
    remove(&description_file(slug)?)
}

// ---------- your understanding of a version ----------
/// { version, body, updated }; an empty body (and no date) when nothing is written yet.
pub fn understanding_read(slug: &str, version: &str) -> R<Value> {
    let _g = LOCK.lock();
    let file = understanding_file(slug, version)?;
    let (data, body) = read_page(&file).unwrap_or_default();
    Ok(json!({ "version": version, "body": body, "updated": data.get("updated").cloned().unwrap_or(Value::Null) }))
}
pub fn understanding_save(slug: &str, version: &str, body: &str) -> R<()> {
    let _g = LOCK.lock();
    let file = understanding_file(slug, version)?;
    let mut data = read_page(&file).map(|(d, _)| d).unwrap_or_default();
    data.insert("version".into(), json!(version));
    write_page(&file, data, body)
}
pub fn understanding_delete(slug: &str, version: &str) -> R<()> {
    let _g = LOCK.lock();
    remove(&understanding_file(slug, version)?)
}

#[cfg(test)]
mod tests {
    use super::{valid_slug, valid_version};

    #[test]
    fn versions() {
        for ok in ["v0", "v0.1.0", "V1", "1.2.3-beta_2", "release-2026", "a"] {
            assert!(valid_version(ok), "{ok} should be a version");
        }
        let long = "v".repeat(41);
        for bad in ["", "..", "../v0", "v0/..", "v0\\x", "a/b", ".v0", "v0.", "v0..1", "v 1", "v0:1", "con", "NUL", "com1", "LPT9.x", long.as_str()] {
            assert!(!valid_version(bad), "{bad:?} should not be a version");
        }
        assert!(valid_version(&"v".repeat(40)));
        assert!(valid_version("console")); // only the bare device names are Windows'
    }

    #[test]
    fn slugs() {
        assert!(valid_slug("my-app"));
        assert!(valid_slug("spool2"));
        for bad in ["", ".", "..", ".hidden", "a/b", "a\\b", "c:x", "x..y"] {
            assert!(!valid_slug(bad), "{bad:?} should not be a slug");
        }
    }
}
