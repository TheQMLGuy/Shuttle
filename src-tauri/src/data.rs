//! Each project's database: one SQLite file, private to this computer (~/.spool/data/<slug>.db, never
//! published). The Data page reads and edits it here; experiments reach the same file from Python through
//! the `spool` helper (pandas: `table("name")`, `save(df, "name")`), which finds it in SPOOL_DB.
use crate::util::*;
use rusqlite::{types::ValueRef, Connection};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_ROWS: i64 = 1000; // most rows one call sends to the page

pub fn db_path(slug: &str) -> R<PathBuf> {
    if slug.is_empty() || slug.contains(['/', '\\']) || slug.contains("..") {
        return Err(format!("Not a project: {slug}"));
    }
    Ok(data_dir().join("data").join(format!("{slug}.db")))
}
fn open(slug: &str) -> R<Connection> {
    let p = db_path(slug)?;
    ensure_dir(p.parent().unwrap())?;
    let c = Connection::open(&p).s()?;
    c.busy_timeout(std::time::Duration::from_secs(5)).s()?; // an experiment may be writing
    Ok(c)
}
/// A name as SQL sees it: always quoted, so any table or column name is safe.
fn q(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
fn cell(v: ValueRef) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => json!(i),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
        ValueRef::Blob(b) => json!(format!("<{} bytes>", b.len())),
    }
}
fn table_names(c: &Connection) -> R<Vec<String>> {
    let mut st = c.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name COLLATE NOCASE").s()?;
    let names = st.query_map([], |r| r.get::<_, String>(0)).s()?.flatten().collect();
    Ok(names)
}
fn columns(c: &Connection, table: &str) -> R<Vec<Value>> {
    let mut st = c.prepare(&format!("PRAGMA table_info({})", q(table))).s()?;
    let cols = st
        .query_map([], |r| Ok(json!({ "name": r.get::<_, String>(1)?, "type": r.get::<_, String>(2).unwrap_or_default() })))
        .s()?
        .flatten()
        .collect();
    Ok(cols)
}
fn must_exist(c: &Connection, table: &str) -> R<()> {
    if table_names(c)?.iter().any(|t| t == table) {
        Ok(())
    } else {
        Err(format!("There is no table “{table}” in this project's database."))
    }
}

/// The project's tables, each with its columns and how many rows it has.
pub fn tables(slug: &str) -> R<Value> {
    if !db_path(slug)?.exists() {
        return Ok(json!([]));
    }
    let c = open(slug)?;
    let mut out = vec![];
    for t in table_names(&c)? {
        let rows: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {}", q(&t)), [], |r| r.get(0)).unwrap_or(0);
        out.push(json!({ "name": t, "rows": rows, "columns": columns(&c, &t)? }));
    }
    Ok(Value::Array(out))
}

/// A page of a table's rows. Each row starts with its rowid, so a reference can point at it.
pub fn rows(slug: &str, table: &str, offset: i64, limit: i64) -> R<Value> {
    let c = open(slug)?;
    must_exist(&c, table)?;
    let total: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {}", q(table)), [], |r| r.get(0)).s()?;
    let cols = columns(&c, table)?;
    let limit = limit.clamp(1, MAX_ROWS);
    let mut st = c.prepare(&format!("SELECT rowid, * FROM {} ORDER BY rowid LIMIT ?1 OFFSET ?2", q(table))).s()?;
    let n = st.column_count();
    let rows: Vec<Value> = st
        .query_map([limit, offset.max(0)], |r| Ok(Value::Array((0..n).map(|i| cell(r.get_ref(i).unwrap_or(ValueRef::Null))).collect())))
        .s()?
        .flatten()
        .collect();
    Ok(json!({ "columns": cols, "rows": rows, "total": total, "offset": offset.max(0) }))
}

/// Where a row sits in its table (its place when sorted by rowid), so the page can scroll to it.
pub fn row_place(slug: &str, table: &str, rowid: i64) -> R<Value> {
    let c = open(slug)?;
    must_exist(&c, table)?;
    let exists: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {} WHERE rowid = ?1", q(table)), [rowid], |r| r.get(0)).s()?;
    if exists == 0 {
        return Ok(Value::Null);
    }
    let before: i64 = c.query_row(&format!("SELECT COUNT(*) FROM {} WHERE rowid < ?1", q(table)), [rowid], |r| r.get(0)).s()?;
    Ok(json!(before))
}

/// Rows whose text contains `find` in any column (all rows when it is empty): for picking one to refer to.
pub fn search(slug: &str, table: &str, find: &str, limit: i64) -> R<Value> {
    let c = open(slug)?;
    must_exist(&c, table)?;
    let cols = columns(&c, table)?;
    let names: Vec<String> = cols.iter().map(|x| str_of(x, "name")).collect();
    let filter = if find.trim().is_empty() || names.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", names.iter().map(|n| format!("CAST({} AS TEXT) LIKE ?1", q(n))).collect::<Vec<_>>().join(" OR "))
    };
    let sql = format!("SELECT rowid, * FROM {}{filter} ORDER BY rowid LIMIT {}", q(table), limit.clamp(1, 200));
    let mut st = c.prepare(&sql).s()?;
    let n = st.column_count();
    let map = |r: &rusqlite::Row| Ok(Value::Array((0..n).map(|i| cell(r.get_ref(i).unwrap_or(ValueRef::Null))).collect()));
    let rows: Vec<Value> = if filter.is_empty() {
        st.query_map([], map).s()?.flatten().collect()
    } else {
        st.query_map([format!("%{}%", find.trim())], map).s()?.flatten().collect()
    };
    Ok(json!({ "columns": cols, "rows": rows }))
}

/// Runs SQL you typed. A query that returns rows sends them back (at most MAX_ROWS); anything else
/// (CREATE, INSERT, UPDATE, DELETE, several statements) runs and reports what changed.
pub fn query(slug: &str, sql: &str) -> R<Value> {
    let sql = sql.trim();
    if sql.is_empty() {
        return Err("Write some SQL first.".into());
    }
    let c = open(slug)?;
    let prepared = c.prepare(sql);
    let mut st = match prepared {
        Ok(st) => st,
        Err(rusqlite::Error::MultipleStatement) => {
            let before = c.total_changes();
            c.execute_batch(sql).s()?;
            return Ok(json!({ "changes": c.total_changes() - before }));
        }
        Err(e) => return Err(e.to_string()),
    };
    let n = st.column_count();
    if n == 0 {
        let changes = st.execute([]).s()?;
        return Ok(json!({ "changes": changes }));
    }
    let names: Vec<Value> = st.column_names().iter().map(|x| json!({ "name": x })).collect();
    let mut rows = vec![];
    let mut it = st.query([]).s()?;
    let mut more = false;
    while let Some(r) = it.next().s()? {
        if rows.len() as i64 >= MAX_ROWS {
            more = true;
            break;
        }
        rows.push(Value::Array((0..n).map(|i| cell(r.get_ref(i).unwrap_or(ValueRef::Null))).collect()));
    }
    Ok(json!({ "columns": names, "rows": rows, "more": more }))
}

/// A CSV file becomes a new table. Each column gets the type its values share (whole numbers, numbers,
/// or text); empty cells are NULL. The name is made free if a table already has it.
pub fn import_csv(slug: &str, path: &str, name: &str) -> R<Value> {
    let file = Path::new(path);
    let mut rd = csv::ReaderBuilder::new().flexible(true).from_path(file).s()?;
    let mut headers: Vec<String> = rd.headers().s()?.iter().map(|h| h.trim().trim_start_matches('\u{feff}').to_string()).collect();
    // every column needs a name, and a different one
    for i in 0..headers.len() {
        if headers[i].is_empty() {
            headers[i] = format!("column{}", i + 1);
        }
        let base = headers[i].clone();
        let mut k = 2;
        while headers[..i].contains(&headers[i]) {
            headers[i] = format!("{base}_{k}");
            k += 1;
        }
    }
    let records: Vec<Vec<String>> = rd.records().flatten().map(|r| r.iter().map(|x| x.to_string()).collect()).collect();
    let kind = |i: usize| {
        let vals = records.iter().filter_map(|r| r.get(i)).map(|v| v.trim()).filter(|v| !v.is_empty());
        let (mut int, mut num, mut any) = (true, true, false);
        for v in vals {
            any = true;
            int &= v.parse::<i64>().is_ok();
            num &= v.parse::<f64>().is_ok();
        }
        if !any {
            "TEXT"
        } else if int {
            "INTEGER"
        } else if num {
            "REAL"
        } else {
            "TEXT"
        }
    };
    let types: Vec<&str> = (0..headers.len()).map(kind).collect();

    let mut c = open(slug)?;
    let taken = table_names(&c)?;
    let base = {
        let n = if name.trim().is_empty() { file.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "table".into()) } else { name.trim().to_string() };
        n.chars().map(|ch| if ch.is_alphanumeric() || ch == '_' { ch } else { '_' }).collect::<String>().trim_matches('_').to_string()
    };
    let base = if base.is_empty() { "table".to_string() } else { base };
    let mut table = base.clone();
    let mut k = 2;
    while taken.iter().any(|t| t.eq_ignore_ascii_case(&table)) {
        table = format!("{base}_{k}");
        k += 1;
    }
    let tx = c.transaction().s()?;
    let defs: Vec<String> = headers.iter().zip(&types).map(|(h, t)| format!("{} {t}", q(h))).collect();
    tx.execute(&format!("CREATE TABLE {} ({})", q(&table), defs.join(", ")), []).s()?;
    {
        let marks = vec!["?"; headers.len()].join(", ");
        let mut ins = tx.prepare(&format!("INSERT INTO {} VALUES ({marks})", q(&table))).s()?;
        for r in &records {
            let vals: Vec<rusqlite::types::Value> = (0..headers.len())
                .map(|i| {
                    let v = r.get(i).map(|x| x.trim()).unwrap_or("");
                    match (v.is_empty(), types[i]) {
                        (true, _) => rusqlite::types::Value::Null,
                        (_, "INTEGER") => v.parse::<i64>().map(rusqlite::types::Value::Integer).unwrap_or(rusqlite::types::Value::Text(v.into())),
                        (_, "REAL") => v.parse::<f64>().map(rusqlite::types::Value::Real).unwrap_or(rusqlite::types::Value::Text(v.into())),
                        _ => rusqlite::types::Value::Text(v.into()),
                    }
                })
                .collect();
            ins.execute(rusqlite::params_from_iter(vals)).s()?;
        }
    }
    tx.commit().s()?;
    Ok(json!({ "table": table, "rows": records.len() }))
}

pub fn drop_table(slug: &str, table: &str) -> R<()> {
    let c = open(slug)?;
    must_exist(&c, table)?;
    c.execute(&format!("DROP TABLE {}", q(table)), []).s()?;
    Ok(())
}

/// The project's database goes with the project.
pub fn delete_db(slug: &str) {
    if let Ok(p) = db_path(slug) {
        for ext in ["", "-wal", "-shm", "-journal"] {
            let _ = fs::remove_file(PathBuf::from(format!("{}{ext}", p.display())));
        }
    }
}

/// The Python side: experiments import this as `shuttle` (or `spool`, its name before the rename, so older
/// experiments keep working). Written before every run, so it stays current.
pub const PY_HELPER: &str = r#""""Shuttle's helpers for experiments: this project's database, as pandas tables.

    from shuttle import table, save, query, tables, run

    df = table("papers")                      # a whole table as a DataFrame
    df = query("SELECT * FROM papers WHERE year > ?", 2020)
    save(df, "papers_recent")                 # a DataFrame back as a table (replaces it)
    save(df, "papers_recent", replace=False)  # ...or adds its rows
    run("DELETE FROM papers WHERE year IS NULL")
    tables()                                  # the table names

The database is the one on the project's Data page (Shuttle sets SPOOL_DB to it).
"""
import contextlib, os, sqlite3

DB = os.environ.get("SPOOL_DB", "")


def connect():
    if not DB:
        raise RuntimeError("Run this from Shuttle: it tells Python where the project's database is (SPOOL_DB).")
    os.makedirs(os.path.dirname(DB), exist_ok=True)
    return contextlib.closing(sqlite3.connect(DB, timeout=10))


def tables():
    with connect() as c:
        return [r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]


def table(name):
    import pandas as pd
    with connect() as c:
        return pd.read_sql_query('SELECT * FROM "%s"' % name.replace('"', '""'), c)


def query(sql, *params):
    import pandas as pd
    with connect() as c:
        return pd.read_sql_query(sql, c, params=params or None)


def save(df, name, replace=True):
    with connect() as c:
        df.to_sql(name, c, if_exists="replace" if replace else "append", index=False)
        c.commit()
    return name


def run(sql, *params):
    with connect() as c:
        n = c.execute(sql, params).rowcount
        c.commit()
        return n
"#;

/// Folder holding shuttle.py (and spool.py, the same module under its old name), put on PYTHONPATH for experiments.
pub fn py_dir() -> R<PathBuf> {
    let d = data_dir().join("python");
    ensure_dir(&d)?;
    for name in ["shuttle.py", "spool.py"] {
        let f = d.join(name);
        if fs::read_to_string(&f).ok().as_deref() != Some(PY_HELPER) {
            fs::write(&f, PY_HELPER).s()?;
        }
    }
    Ok(d)
}

// ---------- downloads ----------
// Files you download in the web or AI pane are kept in ~/.spool/downloads, with an index of where each
// came from, so a link to that address in your notes opens your saved copy.
pub fn downloads_dir() -> PathBuf {
    data_dir().join("downloads")
}
fn downloads_index() -> PathBuf {
    downloads_dir().join("index.json")
}
/// Where a download goes: its own name made safe for Windows, numbered if the name is taken.
pub fn download_target(suggested: &str) -> PathBuf {
    let dir = downloads_dir();
    let _ = fs::create_dir_all(&dir);
    let clean: String = suggested.chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c }).collect();
    let clean = clean.trim().trim_matches('.').to_string();
    let clean = if clean.is_empty() { "download".to_string() } else { clean };
    let (stem, ext) = match clean.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && e.len() <= 8 => (s.to_string(), format!(".{e}")),
        _ => (clean.clone(), String::new()),
    };
    let mut p = dir.join(&clean);
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    // WebView2 wants one kind of slash in the path it saves to
    if cfg!(windows) {
        p = PathBuf::from(p.to_string_lossy().replace('/', "\\"));
    }
    p
}
pub fn record_download(url: &str, path: &Path) {
    let mut list = read_json(&downloads_index(), json!([]));
    if !list.is_array() {
        list = json!([]);
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    list.as_array_mut().unwrap().push(json!({ "name": name, "path": path_str(path), "url": url, "at": now() }));
    let _ = write_json(&downloads_index(), &list);
}
/// Saved downloads whose file is still there, newest first.
pub fn downloads_list() -> Value {
    let list = read_json(&downloads_index(), json!([]));
    let mut out: Vec<Value> = list.as_array().cloned().unwrap_or_default().into_iter().filter(|d| Path::new(&str_of(d, "path")).exists()).collect();
    out.reverse();
    Value::Array(out)
}
/// Your saved copy of what came from this address, if you downloaded it.
pub fn download_for(url: &str) -> Value {
    downloads_list().as_array().and_then(|l| l.iter().find(|d| str_of(d, "url") == url).map(|d| json!(str_of(d, "path")))).unwrap_or(Value::Null)
}
