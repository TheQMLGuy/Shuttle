// Small shared helpers: where Shuttle keeps its files, JSON on disk, time, and running programs
// without flashing a console window (Shuttle is a GUI app, so every child process needs CREATE_NO_WINDOW).
use serde_json::Value;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

pub type R<T> = Result<T, String>;

/// `?` for any error type, turning it into the String errors the page shows.
pub trait Ctx<T> {
    fn s(self) -> R<T>;
}
impl<T, E: std::fmt::Display> Ctx<T> for Result<T, E> {
    fn s(self) -> R<T> {
        self.map_err(|e| e.to_string())
    }
}

/// The user's home folder. SPOOL_HOME overrides it, so a test run can use throwaway data.
pub fn home() -> PathBuf {
    test_home()
        .or_else(|| std::env::var_os("USERPROFILE"))
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}
/// A throwaway home for a test copy: SHUTTLE_HOME, or SPOOL_HOME from before the rename.
pub fn test_home() -> Option<std::ffi::OsString> {
    std::env::var_os("SHUTTLE_HOME").or_else(|| std::env::var_os("SPOOL_HOME"))
}
/// ~/.shuttle; a computer that ran Shuttle while it was still called Spool keeps its ~/.spool.
pub fn data_dir() -> PathBuf {
    let h = home();
    let old = h.join(".spool");
    if old.is_dir() && !h.join(".shuttle").exists() {
        return old;
    }
    h.join(".shuttle")
}

/// Same shape as JavaScript's `new Date().toISOString()`.
pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}
pub fn base36(mut n: u128) -> String {
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if n == 0 {
        return "0".into();
    }
    let mut out = Vec::new();
    while n > 0 {
        out.push(D[(n % 36) as usize]);
        n /= 36;
    }
    out.reverse();
    String::from_utf8(out).unwrap()
}

pub fn ensure_dir(d: &Path) -> R<()> {
    fs::create_dir_all(d).s()
}
pub fn read_json(file: &Path, fallback: Value) -> Value {
    fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str(s.trim_start_matches('\u{feff}')).ok())
        .unwrap_or(fallback)
}
/// Pretty JSON with a trailing newline, written atomically (temp file, then rename).
pub fn write_json(file: &Path, data: &Value) -> R<()> {
    if let Some(dir) = file.parent() {
        ensure_dir(dir)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp", file.display()));
    fs::write(&tmp, serde_json::to_string_pretty(data).s()? + "\n").s()?;
    fs::rename(&tmp, file).s()
}

pub fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}
pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

// ---------- running programs ----------
pub struct Out {
    pub ok: bool,
    pub out: String,
    pub raw: String,
    pub err: String,
}

pub fn command(program: impl AsRef<OsStr>) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

pub fn run<S: AsRef<OsStr>>(program: &str, args: &[S], cwd: Option<&Path>) -> Out {
    let mut c = command(program);
    c.args(args).stdin(Stdio::null()).env("GIT_TERMINAL_PROMPT", "0");
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    match c.output() {
        Ok(o) => {
            let raw = String::from_utf8_lossy(&o.stdout).to_string();
            Out { ok: o.status.success(), out: raw.trim().to_string(), raw, err: String::from_utf8_lossy(&o.stderr).trim().to_string() }
        }
        Err(e) => Out { ok: false, out: String::new(), raw: String::new(), err: format!("{program}: {e}") },
    }
}

pub fn git<S: AsRef<OsStr>>(cwd: &Path, args: &[S]) -> Out {
    run("git", args, Some(cwd))
}

/// Is `dir` the top folder of its own git repository? A folder inside another repository is not (your
/// home folder can be a repository): Shuttle must never stage or commit into the repository around it.
pub fn is_own_repo(dir: &Path) -> bool {
    let r = git(dir, &["rev-parse", "--show-toplevel"]);
    if !r.ok || r.out.trim().is_empty() {
        return false;
    }
    match (PathBuf::from(r.out.trim()).canonicalize(), dir.canonicalize()) {
        (Ok(top), Ok(here)) => top == here,
        _ => false,
    }
}
