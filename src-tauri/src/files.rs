// The workbench's door to a project's codebase (the folder chosen on the Codebase page): list its files,
// read one, write one, delete one. Every path comes from the page, so each is checked before it touches
// the disk: relative, no "..", no drive or root, never inside .git, and still inside the folder once
// links and junctions are followed.
use crate::store;
use crate::util::*;
use serde_json::{json, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const NOT_SET: &str = "Set this project’s codebase folder first (Codebase page).";
const TEXT_ONLY: &str = "Shuttle's workbench opens text files only.";
const MAX_FILES: usize = 5000;
const MAX_TEXT: u64 = 2 * 1024 * 1024;
/// Folders the walk skips when the codebase is not a git repository (in one, .gitignore decides).
const SKIP: &[&str] = &[".git", "node_modules", "target", "dist", ".venv", "__pycache__"];

/// The project's codebase folder.
fn codebase(slug: &str) -> R<PathBuf> {
    let projects = store::list_projects();
    let dir = projects.as_array().and_then(|a| a.iter().find(|p| str_of(p, "slug") == slug)).map(|p| str_of(p, "codebase")).unwrap_or_default();
    let dir = dir.trim();
    if dir.is_empty() {
        return Err(NOT_SET.into());
    }
    let dir = PathBuf::from(dir);
    if !dir.is_dir() {
        return Err(format!("The codebase folder {} is missing. Choose it again on the Codebase page.", dir.display()));
    }
    Ok(dir)
}

fn is_git_dir(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    // GIT~1 is the short name Windows gives .git
    n == ".git" || n.strip_prefix("git~").is_some_and(|d| !d.is_empty() && d.chars().all(|c| c.is_ascii_digit()))
}
fn is_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt")) && stem.len() == 4 && stem.as_bytes()[3].is_ascii_digit())
}

/// A path from the page as a clean relative path with forward slashes, or why it is refused.
pub fn clean(path: &str) -> R<String> {
    let p = path.replace('\\', "/");
    if p.trim().is_empty() {
        return Err("No file path given.".into());
    }
    let refuse = |why: &str| Err(format!("{why}: {path}"));
    if p.len() > 1024 {
        return refuse("That path is too long");
    }
    if p.starts_with('/') || p.contains(':') {
        return refuse("Give a path inside the codebase folder, like src/main.py, not a drive or an absolute path");
    }
    if p.chars().any(|c| c.is_control() || matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
        return refuse("A file name cannot contain < > \" | ? * or control characters");
    }
    let mut parts: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => continue,
            ".." => return refuse("A path cannot go up with \"..\""),
            _ => {}
        }
        // Windows drops a trailing dot or space, so "x." would be "x" (and ".git." would be .git)
        if seg.ends_with('.') || seg.ends_with(' ') {
            return refuse("A name cannot end with a dot or a space");
        }
        if is_git_dir(seg) {
            return refuse("Shuttle does not touch the .git folder");
        }
        if is_reserved(seg) {
            return refuse("Windows reserves that name");
        }
        parts.push(seg);
    }
    if parts.is_empty() {
        return Err("No file path given.".into());
    }
    Ok(parts.join("/"))
}

/// `real` (a canonical path) inside `base` (canonical too), and not in a .git folder.
fn inside(base: &Path, real: &Path) -> bool {
    real.strip_prefix(base).is_ok_and(|rest| !rest.components().any(|c| is_git_dir(&c.as_os_str().to_string_lossy())))
}

/// Where a clean relative path lives under `root`. Refused when what already exists of it, with links and
/// junctions followed, leads out of the folder or into .git.
fn place(root: &Path, rel: &str) -> R<PathBuf> {
    let base = fs::canonicalize(root).map_err(|e| format!("Cannot open the codebase folder {}: {e}", root.display()))?;
    // one component at a time: canonical paths on Windows (\\?\C:\...) take no forward slashes
    let mut target = base.clone();
    for seg in rel.split('/') {
        target.push(seg);
    }
    let mut probe = target.clone();
    let real = loop {
        if let Ok(r) = fs::canonicalize(&probe) {
            break r;
        }
        if probe == base || !probe.pop() {
            return Err(format!("Cannot open {rel}"));
        }
    };
    if !inside(&base, &real) {
        return Err(format!("{rel} leads outside the codebase folder (or into .git), so Shuttle leaves it alone."));
    }
    Ok(target)
}

/// The codebase's files, as git sees them (tracked, and new ones not ignored).
fn git_files(root: &Path) -> Option<Vec<String>> {
    let o = git(root, &["-c", "core.quotepath=off", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    o.ok.then(|| o.raw.split('\0').filter(|s| !s.is_empty()).map(String::from).collect())
}
/// Not a git repository: a bounded walk of the folder, skipping SKIP and links.
fn walk(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new(), 0usize)];
    let mut dirs = 0;
    while let Some((dir, rel, depth)) = stack.pop() {
        dirs += 1;
        if dirs > 20_000 {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(kind) = e.file_type() else { continue };
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if kind.is_dir() {
                if depth < 32 && !SKIP.iter().any(|s| s.eq_ignore_ascii_case(&name)) {
                    stack.push((e.path(), r, depth + 1));
                }
            } else if kind.is_file() {
                out.push(r);
                if out.len() >= MAX_FILES * 4 {
                    return out;
                }
            }
        }
    }
    out
}

fn on_disk(root: &Path, rel: &str) -> PathBuf {
    let mut p = root.to_path_buf();
    for seg in rel.split('/') {
        p.push(seg);
    }
    p
}

/// { root, files: [{ path, size }], truncated }: sorted, at most MAX_FILES.
pub fn list(slug: &str) -> R<Value> {
    let root = codebase(slug)?;
    let mut paths = git_files(&root).unwrap_or_else(|| walk(&root));
    // only what the workbench can open (git lists nothing under .git, the walk skips it)
    paths.retain(|p| clean(p).is_ok_and(|c| &c == p));
    paths.sort_by_cached_key(|p| (p.to_lowercase(), p.clone()));
    paths.dedup();
    let mut files = Vec::new();
    let mut truncated = false;
    for p in &paths {
        // git also lists files deleted since the last commit: only those still there
        let Ok(md) = fs::metadata(on_disk(&root, p)) else { continue };
        if !md.is_file() {
            continue;
        }
        if files.len() == MAX_FILES {
            truncated = true;
            break;
        }
        files.push(json!({ "path": p, "size": md.len() }));
    }
    Ok(json!({ "root": path_str(&root), "files": files, "truncated": truncated }))
}

/// { path, text, size } of one text file (UTF-8, at most 2 MB).
pub fn read(slug: &str, path: &str) -> R<Value> {
    let root = codebase(slug)?;
    let rel = clean(path)?;
    let file = place(&root, &rel)?;
    let md = fs::metadata(&file).map_err(|e| if e.kind() == ErrorKind::NotFound { format!("No such file: {rel}") } else { format!("Cannot open {rel}: {e}") })?;
    if !md.is_file() {
        return Err(format!("{rel} is a folder, not a file."));
    }
    if md.len() > MAX_TEXT {
        return Err(format!("{rel} is {:.1} MB. {TEXT_ONLY} (up to 2 MB)", md.len() as f64 / 1_048_576.0));
    }
    let bytes = fs::read(&file).map_err(|e| format!("Cannot open {rel}: {e}"))?;
    let text = String::from_utf8(bytes).map_err(|_| format!("{rel} is not text. {TEXT_ONLY}"))?;
    if text.contains('\0') {
        return Err(format!("{rel} is not text. {TEXT_ONLY}"));
    }
    Ok(json!({ "path": rel, "text": text, "size": md.len() }))
}

/// Writes a file, making its folders.
pub fn write(slug: &str, path: &str, text: &str) -> R<()> {
    let root = codebase(slug)?;
    let rel = clean(path)?;
    let file = place(&root, &rel)?;
    if file.is_dir() {
        return Err(format!("{rel} is a folder, not a file."));
    }
    if let Some(dir) = file.parent() {
        if !dir.is_dir() {
            fs::create_dir_all(dir).map_err(|e| format!("Cannot make the folder for {rel}: {e}"))?;
            place(&root, &rel)?; // the folders made now: still inside
        }
    }
    fs::write(&file, text).map_err(|e| format!("Could not save {rel}: {e}"))
}

/// Deletes one file (never a folder).
pub fn delete(slug: &str, path: &str) -> R<()> {
    let root = codebase(slug)?;
    let rel = clean(path)?;
    let file = place(&root, &rel)?;
    let md = fs::symlink_metadata(&file).map_err(|_| format!("No such file: {rel}"))?;
    if md.is_dir() {
        return Err(format!("{rel} is a folder; the workbench deletes single files only."));
    }
    fs::remove_file(&file).map_err(|e| format!("Could not delete {rel}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clean_paths_pass() {
        assert_eq!(clean("src/main.py").unwrap(), "src/main.py");
        assert_eq!(clean("src\\app\\lib.rs").unwrap(), "src/app/lib.rs");
        assert_eq!(clean("./a//b/./c.txt").unwrap(), "a/b/c.txt");
        assert_eq!(clean(".gitignore").unwrap(), ".gitignore");
        assert_eq!(clean(".github/workflows/ci.yml").unwrap(), ".github/workflows/ci.yml");
        assert_eq!(clean("console.js").unwrap(), "console.js");
        assert_eq!(clean("com10.txt").unwrap(), "com10.txt");
        assert_eq!(clean("notes/Ünïcode file.md").unwrap(), "notes/Ünïcode file.md");
    }

    #[test]
    fn bad_paths_are_refused() {
        for bad in [
            "", "   ", "/", ".", "./", "../x", "a/../../x", "a/..", "a\\..\\b", "..\\x", "/etc/passwd", "\\Windows\\x", "\\\\server\\share\\f",
            "//server/share", "C:/Windows/win.ini", "C:x", "c:\\x", "a/b:stream", ".git", ".git/config", "src/.GIT/HEAD", ".git\\hooks\\pre-commit",
            "GIT~1/config", "x/con.txt", "nul", "AUX", "com1.py", "lpt9", "a./b", "name.", "name ", ".git.", ".git ", "...", "a\0b", "a?b", "a*b",
            "a<b", "a|b", "a\nb",
        ] {
            assert!(clean(bad).is_err(), "{bad:?} should be refused");
        }
    }

    #[test]
    fn places_stay_inside_the_folder() {
        let root = std::env::temp_dir().join(format!("spool-files-test-{}", now_ms()));
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src").join("a.py"), "x = 1\n").unwrap();
        let base = fs::canonicalize(&root).unwrap();
        assert!(place(&root, "src/a.py").unwrap().starts_with(&base));
        assert!(place(&root, "src/new/deeper/b.py").unwrap().starts_with(&base));
        assert!(place(&root, "top.txt").is_ok());
        assert!(inside(&base, &base.join("src")));
        assert!(!inside(&base, &base.join(".git").join("config")));
        assert!(!inside(&base.join("src"), &base));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_walk_skips_heavy_folders() {
        let root = std::env::temp_dir().join(format!("spool-files-walk-{}", now_ms()));
        fs::create_dir_all(root.join("node_modules").join("x")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("node_modules").join("x").join("i.js"), "").unwrap();
        fs::write(root.join("src").join("m.py"), "").unwrap();
        fs::write(root.join("README.md"), "").unwrap();
        let mut got = walk(&root);
        got.sort();
        assert_eq!(got, vec!["README.md".to_string(), "src/m.py".to_string()]);
        let _ = fs::remove_dir_all(&root);
    }
}
