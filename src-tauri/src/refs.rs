// Background references: what Claude Code found for each block of your notes, per project, in
// ~/.spool/refs/<project>.json as { blocks: { <key>: { refs: [...], dismissed: [urls], at } } }.
// A block's key comes from its words (renderer/refs-core.js), so the same paragraph keeps its
// references in any thread and an edited one is a new block. Every change is made here, under one
// lock, so a run that finishes while you dismiss something cannot overwrite either.
use crate::util::*;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::Duration;

static LOCK: Mutex<()> = parking_lot::const_mutex(());

fn file(slug: &str) -> R<PathBuf> {
    if slug.is_empty() || slug.starts_with('.') || slug.contains(['/', '\\', ':']) || slug.contains("..") {
        return Err(format!("Not a project: {slug}"));
    }
    Ok(data_dir().join("refs").join(format!("{slug}.json")))
}

fn read(slug: &str) -> R<Value> {
    let mut v = read_json(&file(slug)?, json!({ "blocks": {} }));
    if !v["blocks"].is_object() {
        v = json!({ "blocks": {} });
    }
    // The reference store: every reference ever found for the project, kept when the block it was found
    // for changes or goes. A file from before the store had only the blocks: they fill it.
    if !v["store"].is_array() {
        v["store"] = json!([]);
        let found: Vec<(Value, String)> = v["blocks"]
            .as_object()
            .unwrap()
            .values()
            .flat_map(|b| {
                let at = str_of(b, "at");
                b["refs"].as_array().cloned().unwrap_or_default().into_iter().map(move |r| (r, at.clone()))
            })
            .collect();
        for (r, at) in found {
            add_to_store(&mut v, &r, "", &at, false);
        }
    }
    if !v["removed"].is_array() {
        v["removed"] = json!([]);
    }
    Ok(v)
}

/// Puts a reference in the store, or, when it is there already (the same link, or the same paper under
/// another link), notes one more page it was found for: what many pages lead to is central to the project.
fn add_to_store(data: &mut Value, r: &Value, page: &str, at: &str, explored: bool) -> bool {
    let url = str_of(r, "url");
    if data["removed"].as_array().is_some_and(|a| a.iter().any(|x| x == &json!(url))) {
        return false;
    }
    let store = data["store"].as_array_mut().unwrap();
    if let Some(e) = store.iter_mut().find(|e| e["url"] == r["url"] || (e["src"] == "paper" && r["src"] == "paper" && same_title(e, r))) {
        if !page.is_empty() && !e["pages"].as_array().is_some_and(|a| a.iter().any(|p| p == &json!(page))) {
            if !e["pages"].is_array() {
                e["pages"] = json!([]);
            }
            e["pages"].as_array_mut().unwrap().push(json!(page));
        }
        e["hits"] = json!(e["hits"].as_u64().unwrap_or(1) + 1);
        return false;
    }
    let mut e = json!({
        "src": r["src"], "venue": r["venue"], "title": r["title"], "url": r["url"], "why": r["why"], "by": r["by"], "thumb": r["thumb"],
        "found": if at.is_empty() { now() } else { at.to_string() },
        "pages": if page.is_empty() { json!([]) } else { json!([page]) },
        "hits": 1,
    });
    if explored {
        e["explored"] = json!(true);
        e["about"] = r["about"].clone();
    }
    store.push(e);
    true
}

/// What a run gave, as Shuttle keeps it: the link brought to its one form, the title, why, who.
fn shape(r: &Value) -> Option<Value> {
    let mut l = clean(&str_of(r, "url"))?;
    if l.src == "youtube" && str_of(r, "source") == "course" {
        l.src = "course"; // one lecture of a course
        l.venue = "YouTube";
    }
    let title = str_of(r, "title");
    Some(json!({
        "src": l.src,
        "venue": l.venue,
        "title": if title.is_empty() { l.url.clone() } else { title },
        "url": l.url,
        "why": str_of(r, "why"),
        "by": if matches!(l.src, "paper" | "youtube" | "course") { str_of(r, "by") } else { String::new() },
        "about": str_of(r, "about"),
    }))
}

/// The sites' own word on GitHub and YouTube links, all at once and before any lock (it takes the
/// network): a repository or video that does not exist goes; one that does gets its real name and owner.
fn verify(lists: &mut [&mut Vec<Value>]) {
    let mut to_check: Vec<(String, String)> = lists.iter().flat_map(|l| l.iter()).filter(|r| matches!(str_of(r, "src").as_str(), "github" | "youtube" | "course")).map(|r| (str_of(r, "src"), str_of(r, "url"))).collect();
    to_check.sort();
    to_check.dedup();
    let seen: HashMap<String, Seen> = std::thread::scope(|s| {
        let running: Vec<_> = to_check.iter().map(|(src, url)| (url.clone(), s.spawn(move || check(src, url)))).collect();
        running.into_iter().map(|(u, h)| (u, h.join().unwrap_or_default())).collect()
    });
    for refs in lists.iter_mut() {
        refs.retain(|r| !seen.get(&str_of(r, "url")).is_some_and(|s| s.gone));
        for r in refs.iter_mut() {
            if let Some(s) = seen.get(&str_of(r, "url")) {
                if let Some(u) = &s.url {
                    r["url"] = json!(u);
                }
                if let Some(t) = &s.title {
                    r["title"] = json!(t);
                }
                if let Some(b) = &s.by {
                    r["by"] = json!(b);
                }
                if let Some(t) = &s.thumb {
                    r["thumb"] = json!(t);
                }
            }
        }
    }
}

fn write(slug: &str, v: &Value) -> R<()> {
    let f = file(slug)?;
    ensure_dir(f.parent().unwrap())?;
    write_json(&f, v)
}

pub fn load(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    read(slug)
}

// ---------- links ----------
// Four kinds of reference: a Wikipedia article, a paper (arXiv or the venue that published it, all one
// kind; `venue` says which site), a GitHub repository and a YouTube video. Each link is brought to one
// form (a PDF to its abstract page, youtu.be to a watch link) so the same thing is never kept twice, and
// a link to anywhere else is dropped.

#[derive(Debug, PartialEq)]
pub struct Link {
    pub url: String,
    pub src: &'static str,
    pub venue: &'static str,
}

fn parts(url: &str) -> Option<(String, String, String)> {
    let u = url.trim();
    let rest = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://"))?;
    let rest = rest.split('#').next().unwrap_or("");
    let (hp, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (host, path) = match hp.find('/') {
        Some(i) => (&hp[..i], &hp[i..]),
        None => (hp, "/"),
    };
    if host.is_empty() || path.contains(char::is_whitespace) {
        return None;
    }
    Some((host.to_ascii_lowercase(), path.to_string(), query.to_string()))
}

fn param(query: &str, name: &str) -> Option<String> {
    query.split('&').find_map(|kv| kv.split_once('=').filter(|(k, _)| *k == name).map(|(_, v)| v.to_string())).filter(|v| !v.is_empty())
}

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap()
}

fn wikipedia(host: &str, path: &str) -> Option<String> {
    if host != "en.wikipedia.org" && host != "en.m.wikipedia.org" {
        return None;
    }
    let article = path.strip_prefix("/wiki/")?;
    if article.is_empty() || article.starts_with("Special:") {
        return None;
    }
    Some(format!("https://en.wikipedia.org/wiki/{article}"))
}

fn arxiv(host: &str, path: &str) -> Option<String> {
    if !matches!(host, "arxiv.org" | "www.arxiv.org" | "export.arxiv.org") {
        return None;
    }
    let id = path.strip_prefix("/abs/").or_else(|| path.strip_prefix("/pdf/"))?;
    let id = id.trim_end_matches('/').trim_end_matches(".pdf");
    let id = match id.rfind('v') {
        Some(i) if i > 0 && !id[i + 1..].is_empty() && id[i + 1..].chars().all(|c| c.is_ascii_digit()) => &id[..i],
        _ => id,
    };
    if id.is_empty() {
        return None;
    }
    Some(format!("https://arxiv.org/abs/{id}"))
}

const GITHUB_PAGES: &[&str] = &[
    "about", "apps", "blog", "codespaces", "collections", "contact", "customer-stories", "enterprise", "events", "explore",
    "features", "issues", "join", "login", "marketplace", "new", "notifications", "organizations", "orgs", "pricing",
    "pulls", "readme", "resources", "search", "security", "settings", "signup", "site", "solutions", "sponsors", "team",
    "topics", "trending", "users",
];

fn github(host: &str, path: &str) -> Option<String> {
    static OWNER: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}$"));
    static REPO: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9._-]{1,100}$"));
    if host != "github.com" && host != "www.github.com" {
        return None;
    }
    let segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segs.len() < 2 {
        return None;
    }
    let (owner, repo) = (segs[0], segs[1].trim_end_matches(".git"));
    if GITHUB_PAGES.contains(&owner.to_ascii_lowercase().as_str()) || !OWNER.is_match(owner) || !REPO.is_match(repo) || repo.chars().all(|c| c == '.') {
        return None;
    }
    // a folder or file in it stays (the code the block is about); anything else is the repository itself
    let rest = if segs.len() >= 4 && (segs[2] == "tree" || segs[2] == "blob") { format!("/{}", segs[2..].join("/")) } else { String::new() };
    Some(format!("https://github.com/{owner}/{repo}{rest}"))
}

/// "754", "754s", "12m34s", "1h2m3s" → seconds.
fn seconds(t: &str) -> Option<u64> {
    if let Ok(n) = t.trim_end_matches('s').parse::<u64>() {
        return Some(n);
    }
    let (mut total, mut num) = (0u64, String::new());
    for c in t.chars() {
        if c.is_ascii_digit() {
            num.push(c);
            continue;
        }
        let n: u64 = num.parse().ok()?;
        num.clear();
        total += n * match c {
            'h' => 3600,
            'm' => 60,
            's' => 1,
            _ => return None,
        };
    }
    Some(total + num.parse::<u64>().unwrap_or(0))
}

fn youtube(host: &str, path: &str, query: &str) -> Option<String> {
    static ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{11}$"));
    let id = match host.trim_start_matches("www.").trim_start_matches("m.") {
        "youtu.be" => path.trim_start_matches('/').split('/').next().unwrap_or("").to_string(),
        "youtube.com" | "youtube-nocookie.com" => {
            if path == "/watch" {
                param(query, "v")?
            } else {
                let mut s = path.trim_start_matches('/').split('/');
                match (s.next(), s.next()) {
                    (Some("shorts" | "embed" | "live" | "v"), Some(id)) => id.to_string(),
                    _ => return None,
                }
            }
        }
        _ => return None,
    };
    if !ID.is_match(&id) {
        return None;
    }
    // where to start: the part of a long lecture the block is about
    Some(match param(query, "t").or_else(|| param(query, "start")).and_then(|t| seconds(&t)).filter(|&n| n > 0) {
        Some(n) => format!("https://www.youtube.com/watch?v={id}&t={n}s"),
        None => format!("https://www.youtube.com/watch?v={id}"),
    })
}

// ---------- courses ----------
// A course that teaches the subject: the lectures of a university on YouTube (a playlist; MIT
// OpenCourseWare, NPTEL, Harvard, Stanford...) or the course's page on the university's own site.

/// A YouTube playlist, as https://www.youtube.com/playlist?list=<id> (a lecture video opened from a
/// playlist is that video: see youtube()).
fn playlist(host: &str, path: &str, query: &str) -> Option<String> {
    static LIST: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{10,64}$"));
    if !matches!(host.trim_start_matches("www.").trim_start_matches("m."), "youtube.com") || path != "/playlist" {
        return None;
    }
    let id = param(query, "list")?;
    LIST.is_match(&id).then(|| format!("https://www.youtube.com/playlist?list={id}"))
}

/// Course sites, and the name shown for each.
const COURSE_SITES: &[(&str, &str)] = &[
    ("ocw.mit.edu", "MIT OpenCourseWare"),
    ("nptel.ac.in", "NPTEL"),
    ("onlinecourses.nptel.ac.in", "NPTEL"),
    ("archive.nptel.ac.in", "NPTEL"),
    ("swayam.gov.in", "SWAYAM"),
    ("onlinecourses.swayam2.ac.in", "SWAYAM"),
    ("cs50.harvard.edu", "Harvard CS50"),
    ("pll.harvard.edu", "Harvard"),
    ("online-learning.harvard.edu", "Harvard"),
    ("online.stanford.edu", "Stanford Online"),
    ("see.stanford.edu", "Stanford Engineering Everywhere"),
    ("oyc.yale.edu", "Open Yale Courses"),
    ("ocw.tudelft.nl", "TU Delft OpenCourseWare"),
    ("coursera.org", "Coursera"),
    ("edx.org", "edX"),
];

/// A course page: on a course site, or a university's own (.edu, .ac.<country>, .edu.<country>) under
/// a path that says it is a course or a class. The address without its query.
fn course_page(host: &str, path: &str) -> Option<(String, &'static str)> {
    let h = host.trim_start_matches("www.");
    let p = path.trim_end_matches('/');
    if p.is_empty() {
        return None; // a site's home page is not a course
    }
    if let Some((_, name)) = COURSE_SITES.iter().find(|(site, _)| h == *site) {
        let ok = match h {
            "coursera.org" => p.starts_with("/learn/") || p.starts_with("/specializations/") || p.starts_with("/professional-certificates/"),
            "edx.org" => p.starts_with("/learn/") || p.starts_with("/course/"),
            _ => true,
        };
        return ok.then(|| (format!("https://{host}{path}"), *name));
    }
    static UNI: LazyLock<Regex> = LazyLock::new(|| re(r"(\.edu|\.ac\.[a-z]{2}|\.edu\.[a-z]{2})$"));
    static CLASS: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)/(courses?|class(es)?|teaching|lectures?|syllabus)(/|$|[-_])"));
    if UNI.is_match(h) && CLASS.is_match(path) {
        return Some((format!("https://{host}{path}"), "University"));
    }
    None
}

/// The sites that publish papers, besides arXiv, and the name shown for each.
const VENUES: &[(&str, &str)] = &[
    ("proceedings.neurips.cc", "NeurIPS"),
    ("papers.nips.cc", "NeurIPS"),
    ("papers.neurips.cc", "NeurIPS"),
    ("openreview.net", "OpenReview"),
    ("aclanthology.org", "ACL Anthology"),
    ("aclweb.org", "ACL Anthology"),
    ("proceedings.mlr.press", "PMLR"),
    ("openaccess.thecvf.com", "CVF"),
    ("ecva.net", "ECCV"),
    ("jmlr.org", "JMLR"),
    ("ojs.aaai.org", "AAAI"),
    ("ijcai.org", "IJCAI"),
    ("proceedings.mlsys.org", "MLSys"),
    ("dl.acm.org", "ACM"),
    ("ieeexplore.ieee.org", "IEEE"),
    ("link.springer.com", "Springer"),
    ("nature.com", "Nature"),
    ("science.org", "Science"),
    ("sciencedirect.com", "ScienceDirect"),
    ("pubmed.ncbi.nlm.nih.gov", "PubMed"),
    ("semanticscholar.org", "Semantic Scholar"),
    ("doi.org", "DOI"),
    ("dx.doi.org", "DOI"),
    ("distill.pub", "Distill"),
];

fn venue_of(host: &str) -> Option<&'static str> {
    let bare = host.trim_start_matches("www.");
    VENUES.iter().find(|(h, _)| *h == bare).map(|(_, v)| *v)
}

/// A paper's page at its venue: the abstract page rather than the PDF, where the site has one.
fn paper(host: &str, path: &str, query: &str) -> Option<String> {
    static ACL: LazyLock<Regex> = LazyLock::new(|| re(r"^(\d{4}\.[a-z0-9-]+\.\d+|[A-Z]\d{2}-\d{4})$"));
    static PMLR: LazyLock<Regex> = LazyLock::new(|| re(r"^/(v\d+)/([A-Za-z0-9_-]+?)(?:\.html|\.pdf|/[A-Za-z0-9_-]+\.pdf)$"));
    static JMLR: LazyLock<Regex> = LazyLock::new(|| re(r"^/papers/volume(\d+)/([^/]+)/[^/]+\.pdf$"));
    static DOI_PATH: LazyLock<Regex> = LazyLock::new(|| re(r"^/doi/(?:pdf/|abs/|full/|epdf/)?(10\.\d+/.+)$"));
    static IEEE: LazyLock<Regex> = LazyLock::new(|| re(r"/document/(\d+)"));
    let bare = host.trim_start_matches("www.");
    let u = match bare {
        "proceedings.neurips.cc" | "papers.nips.cc" | "papers.neurips.cc" => {
            let mut p = path.to_string();
            if p.contains("/file/") && p.ends_with(".pdf") {
                p = p.replace("/file/", "/hash/").replacen("-Paper", "-Abstract", 1).replacen("-Supplemental", "-Abstract", 1);
                p = format!("{}.html", p.trim_end_matches(".pdf"));
            }
            if !p.contains("/paper") {
                return None;
            }
            format!("https://proceedings.neurips.cc{p}")
        }
        "openreview.net" => {
            let id = param(query, "id")?;
            if path != "/forum" && path != "/pdf" {
                return None;
            }
            format!("https://openreview.net/forum?id={id}")
        }
        "aclanthology.org" | "aclweb.org" => {
            let p = path.strip_prefix("/anthology").unwrap_or(path);
            let id = p.trim_start_matches('/').split('/').next().unwrap_or("").trim_end_matches(".pdf");
            if !ACL.is_match(id) {
                return None;
            }
            format!("https://aclanthology.org/{id}/")
        }
        "proceedings.mlr.press" => {
            let c = PMLR.captures(path)?;
            format!("https://proceedings.mlr.press/{}/{}.html", &c[1], &c[2])
        }
        "openaccess.thecvf.com" => {
            if !path.starts_with("/content") {
                return None;
            }
            let p = match path.strip_suffix("_paper.pdf") {
                Some(stem) => format!("{}_paper.html", stem.replace("/papers/", "/html/")),
                None => path.to_string(),
            };
            format!("https://openaccess.thecvf.com{p}")
        }
        "jmlr.org" => match JMLR.captures(path) {
            Some(c) => format!("https://jmlr.org/papers/v{}/{}.html", &c[1], &c[2]),
            None if path.len() > 1 => format!("https://jmlr.org{path}"),
            None => return None,
        },
        "dl.acm.org" => format!("https://dl.acm.org/doi/{}", &DOI_PATH.captures(path)?[1]),
        "science.org" => format!("https://www.science.org/doi/{}", &DOI_PATH.captures(path)?[1]),
        "ieeexplore.ieee.org" => format!("https://ieeexplore.ieee.org/document/{}", &IEEE.captures(path)?[1]),
        "doi.org" | "dx.doi.org" => {
            let d = path.trim_start_matches('/');
            if !d.starts_with("10.") || !d.contains('/') {
                return None;
            }
            format!("https://doi.org/{d}")
        }
        _ if path.len() > 1 => format!("https://{host}{path}"),
        _ => return None,
    };
    Some(u)
}

pub fn clean(url: &str) -> Option<Link> {
    let (host, path, query) = parts(url)?;
    let link = |url: String, src: &'static str, venue: &'static str| Some(Link { url, src, venue });
    if let Some(u) = wikipedia(&host, &path) {
        return link(u, "wikipedia", "");
    }
    if let Some(u) = arxiv(&host, &path) {
        return link(u, "paper", "arXiv");
    }
    if let Some(u) = github(&host, &path) {
        return link(u, "github", "");
    }
    if let Some(u) = youtube(&host, &path, &query) {
        return link(u, "youtube", "");
    }
    if let Some(u) = playlist(&host, &path, &query) {
        return link(u, "course", "YouTube");
    }
    if let Some((u, name)) = course_page(&host, &path) {
        return link(u, "course", name);
    }
    let venue = venue_of(&host)?;
    link(paper(&host, &path, &query)?, "paper", venue)
}

// ---------- checked with the site ----------
// A repository or video named from memory may not exist. Before a GitHub or YouTube link is kept, the
// site is asked about it (GitHub's API, YouTube's oEmbed): one that is not there is dropped, and what the
// site says is shown with it (stars and language; the video's own title and its channel). Only the link
// goes out, nothing from your notes. If the site cannot be reached or says "too many requests", the link
// is kept as Claude Code gave it.

#[derive(Default)]
struct Seen {
    gone: bool,
    url: Option<String>,
    title: Option<String>,
    by: Option<String>,
    thumb: Option<String>,
}

/// Does the page exist? Its address after redirects, or the status that says it does not.
fn exists(url: &str) -> Result<String, u16> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(8)).user_agent("Mozilla/5.0 (Shuttle reference check)").build();
    match agent.get(url).set("Accept", "text/html").call() {
        Ok(r) => Ok(r.get_url().to_string()),
        Err(ureq::Error::Status(code, _)) => Err(code),
        Err(_) => Err(0),
    }
}

fn ask(url: &str, accept: &str) -> Result<Value, u16> {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(8)).user_agent("Shuttle (reference check)").build();
    match agent.get(url).set("Accept", accept).call() {
        Ok(r) => r.into_string().ok().and_then(|s| serde_json::from_str(&s).ok()).ok_or(0),
        Err(ureq::Error::Status(code, _)) => Err(code),
        Err(_) => Err(0),
    }
}

fn short(n: u64) -> String {
    match n {
        0..=999 => n.to_string(),
        1000..=9999 => format!("{:.1}k", n as f64 / 1000.0).replace(".0k", "k"),
        10_000..=999_999 => format!("{}k", n / 1000),
        _ => format!("{:.1}M", n as f64 / 1e6).replace(".0M", "M"),
    }
}

fn check(src: &str, url: &str) -> Seen {
    let src = if src == "course" && url.starts_with("https://www.youtube.com/") { "youtube" } else { src };
    match src {
        // a course's own page: it must be there (a course code from memory often is not)
        "course" => match exists(url) {
            Ok(at) if at != url && !at.is_empty() => Seen { url: Some(at), ..Default::default() },
            Ok(_) => Seen::default(),
            Err(404 | 410) => Seen { gone: true, ..Default::default() },
            Err(_) => Seen::default(),
        },
        "youtube" => {
            let watch = url.split('&').next().unwrap_or(url);
            let enc = watch.replace(':', "%3A").replace('/', "%2F").replace('?', "%3F").replace('=', "%3D");
            match ask(&format!("https://www.youtube.com/oembed?format=json&url={enc}"), "application/json") {
                Ok(v) => Seen {
                    title: Some(str_of(&v, "title")).filter(|t| !t.is_empty()),
                    by: Some(str_of(&v, "author_name")).filter(|t| !t.is_empty()),
                    thumb: Some(str_of(&v, "thumbnail_url")).filter(|t| t.starts_with("https://") && url.contains("/playlist?")),
                    ..Default::default()
                },
                Err(400 | 404) => Seen { gone: true, ..Default::default() },
                Err(_) => Seen::default(),
            }
        }
        "github" => {
            let segs: Vec<&str> = url.trim_start_matches("https://github.com/").splitn(3, '/').collect();
            let (Some(owner), Some(repo)) = (segs.first(), segs.get(1)) else { return Seen::default() };
            match ask(&format!("https://api.github.com/repos/{owner}/{repo}"), "application/vnd.github+json") {
                Ok(v) => {
                    let full = str_of(&v, "full_name");
                    let mut by = vec![format!("★ {}", short(v["stargazers_count"].as_u64().unwrap_or(0)))];
                    let lang = str_of(&v, "language");
                    if !lang.is_empty() {
                        by.push(lang);
                    }
                    if v["archived"].as_bool() == Some(true) {
                        by.push("archived".into());
                    }
                    // a renamed or moved repository: its link as it is now
                    let rest = segs.get(2).map(|r| format!("/{r}")).unwrap_or_default();
                    Seen { url: (!full.is_empty()).then(|| format!("https://github.com/{full}{rest}")), by: Some(by.join(" · ")), ..Default::default() }
                }
                Err(404 | 451) => Seen { gone: true, ..Default::default() },
                Err(_) => Seen::default(),
            }
        }
        _ => Seen::default(),
    }
}

fn same_title(a: &Value, b: &Value) -> bool {
    let n = |v: &Value| str_of(v, "title").to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect::<String>();
    let (x, y) = (n(a), n(b));
    !x.is_empty() && x == y
}

/// A run's answer, kept: each asked-for block gets what was found for it (an empty list too, so it is
/// not asked again), minus anything you said was not relevant. At most 3 Wikipedia articles, 3 papers,
/// 2 repositories and 2 videos per block, and one link per paper (its arXiv copy and its published
/// version are the same paper).
pub fn merge(slug: &str, asked: &[Value], answer: &Value) -> R<usize> {
    let pages: HashMap<String, (String, String)> = asked.iter().map(|b| (str_of(b, "key"), (str_of(b, "page"), str_of(b, "text").chars().take(200).collect()))).collect();
    let wanted: Vec<&str> = asked.iter().map(|b| b["key"].as_str().unwrap_or("")).filter(|k| !k.is_empty()).collect();
    let mut found: HashMap<String, Vec<Value>> = HashMap::new();
    for b in answer["blocks"].as_array().into_iter().flatten() {
        let key = str_of(b, "key");
        if !pages.contains_key(&key) {
            continue;
        }
        found.entry(key).or_default().extend(b["refs"].as_array().into_iter().flatten().filter_map(shape).map(|mut r| {
            r.as_object_mut().unwrap().remove("about");
            r
        }));
    }
    {
        let mut lists: Vec<&mut Vec<Value>> = found.values_mut().collect();
        verify(&mut lists);
    }

    let _g = LOCK.lock();
    let mut data = read(slug)?;
    let removed: Vec<Value> = data["removed"].as_array().cloned().unwrap_or_default();
    let mut total = 0;
    let mut kept_all: Vec<(Value, String)> = vec![];
    let blocks = data["blocks"].as_object_mut().unwrap();
    for key in wanted {
        let prev = blocks.get(key).cloned().unwrap_or(json!({}));
        let dismissed: Vec<String> = prev["dismissed"].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
        let mut kept: Vec<Value> = Vec::new();
        for r in found.remove(key).unwrap_or_default() {
            let src = str_of(&r, "src");
            let cap = if src == "wikipedia" || src == "paper" { 3 } else { 2 }; // github, youtube, course: 2
            if dismissed.contains(&str_of(&r, "url"))
                || removed.contains(&r["url"])
                || kept.iter().any(|x| x["url"] == r["url"])
                || (src == "paper" && kept.iter().any(|x| x["src"] == "paper" && same_title(x, &r)))
                || kept.iter().filter(|x| x["src"] == json!(src)).count() >= cap
            {
                continue;
            }
            kept.push(r);
        }
        total += kept.len();
        let (page, snippet) = pages.get(key).cloned().unwrap_or_default();
        kept_all.extend(kept.iter().map(|r| (r.clone(), page.clone())));
        blocks.insert(key.to_string(), json!({ "refs": kept, "dismissed": dismissed, "at": now(), "page": page, "snippet": snippet }));
    }
    let at = now();
    for (r, page) in kept_all {
        add_to_store(&mut data, &r, &page, &at, false);
    }
    write(slug, &data)?;
    Ok(total)
}

/// A run that went further than the blocks (every block had its references): what it found goes straight
/// into the store, marked as found by going further, with the idea of the project it extends. At most 8.
pub fn merge_explore(slug: &str, answer: &Value) -> R<usize> {
    let mut found: Vec<Value> = answer["refs"].as_array().into_iter().flatten().filter_map(shape).take(12).collect();
    verify(&mut [&mut found]);
    let _g = LOCK.lock();
    let mut data = read(slug)?;
    let at = now();
    let mut added = 0;
    for r in found {
        if added >= 8 {
            break;
        }
        if add_to_store(&mut data, &r, "", &at, true) {
            added += 1;
        }
    }
    write(slug, &data)?;
    Ok(added)
}

/// The store, as the References page shows it.
pub fn store(slug: &str) -> R<Value> {
    let _g = LOCK.lock();
    let data = read(slug)?;
    Ok(json!({ "store": data["store"], "explored": data["explored"] }))
}

/// "Keep": a reference you want at hand stays at the top of the store.
pub fn keep(slug: &str, url: &str, on: bool) -> R<()> {
    let _g = LOCK.lock();
    let mut data = read(slug)?;
    for e in data["store"].as_array_mut().unwrap() {
        if str_of(e, "url") == url {
            e["kept"] = json!(on);
        }
    }
    write(slug, &data)
}

/// "Remove": the reference leaves the store and every block, and is not brought back for this project.
pub fn remove(slug: &str, url: &str) -> R<()> {
    let _g = LOCK.lock();
    let mut data = read(slug)?;
    data["store"].as_array_mut().unwrap().retain(|e| str_of(e, "url") != url);
    for b in data["blocks"].as_object_mut().unwrap().values_mut() {
        if let Some(refs) = b["refs"].as_array_mut() {
            refs.retain(|r| str_of(r, "url") != url);
        }
    }
    data["removed"].as_array_mut().unwrap().push(json!(url));
    write(slug, &data)
}

/// The last time Shuttle went further for this project (the page shows it; runs are spaced by it).
pub fn explored(slug: &str) -> R<()> {
    let _g = LOCK.lock();
    let mut data = read(slug)?;
    data["explored"] = json!(now());
    write(slug, &data)
}

/// What the store already holds, for a run that goes further not to bring it again.
pub fn known(slug: &str) -> Vec<String> {
    let _g = LOCK.lock();
    read(slug).map(|d| d["store"].as_array().into_iter().flatten().map(|e| format!("{} | {}", str_of(e, "title"), str_of(e, "url"))).collect()).unwrap_or_default()
}

/// "Not relevant": the reference goes, and is not brought back for that block.
pub fn dismiss(slug: &str, key: &str, url: &str) -> R<Value> {
    let _g = LOCK.lock();
    let mut data = read(slug)?;
    if let Some(b) = data["blocks"].get_mut(key) {
        if let Some(refs) = b["refs"].as_array_mut() {
            refs.retain(|r| str_of(r, "url") != url);
        }
        if !b["dismissed"].is_array() {
            b["dismissed"] = json!([]);
        }
        b["dismissed"].as_array_mut().unwrap().push(json!(url));
    }
    let elsewhere = data["blocks"].as_object().unwrap().values().any(|b| b["refs"].as_array().is_some_and(|a| a.iter().any(|r| str_of(r, "url") == url)));
    if !elsewhere {
        data["store"].as_array_mut().unwrap().retain(|e| str_of(e, "url") != url || e["kept"] == json!(true));
    }
    write(slug, &data)?;
    Ok(data["blocks"][key].clone())
}

/// Blocks no page has any more (edited or deleted) are forgotten.
pub fn prune(slug: &str, live: &Value) -> R<usize> {
    let _g = LOCK.lock();
    let live: HashSet<&str> = live.as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    let mut data = read(slug)?;
    let blocks = data["blocks"].as_object_mut().unwrap();
    let before = blocks.len();
    blocks.retain(|k, _| live.contains(k.as_str()));
    let gone = before - blocks.len();
    if gone > 0 {
        write(slug, &data)?;
    }
    Ok(gone)
}

/// The project was deleted.
pub fn forget(slug: &str) {
    if let Ok(f) = file(slug) {
        let _ = std::fs::remove_file(f);
    }
}

#[cfg(test)]
mod tests {
    use super::clean;
    fn c(u: &str) -> Option<(String, &'static str, &'static str)> {
        clean(u).map(|l| (l.url, l.src, l.venue))
    }
    fn url(u: &str) -> Option<String> {
        clean(u).map(|l| l.url)
    }
    #[test]
    fn wikipedia_and_arxiv() {
        assert_eq!(url("http://arxiv.org/abs/2307.03172v2").as_deref(), Some("https://arxiv.org/abs/2307.03172"));
        assert_eq!(url("https://arxiv.org/pdf/2307.03172v1.pdf").as_deref(), Some("https://arxiv.org/abs/2307.03172"));
        assert_eq!(url("https://arxiv.org/abs/hep-th/9901001").as_deref(), Some("https://arxiv.org/abs/hep-th/9901001"));
        assert_eq!(c("https://arxiv.org/abs/1706.03762").map(|x| (x.1, x.2)), Some(("paper", "arXiv")));
        assert_eq!(url("https://en.m.wikipedia.org/wiki/Bayes%27_theorem").as_deref(), Some("https://en.wikipedia.org/wiki/Bayes%27_theorem"));
        assert_eq!(url("https://en.wikipedia.org/wiki/Large_language_model#History").as_deref(), Some("https://en.wikipedia.org/wiki/Large_language_model"));
        assert_eq!(url("https://example.com/x"), None);
        assert_eq!(url("https://de.wikipedia.org/wiki/X"), None);
        assert_eq!(url("https://en.wikipedia.org/wiki/Special:Search"), None);
    }
    #[test]
    fn papers_at_venues() {
        assert_eq!(
            c("https://proceedings.neurips.cc/paper_files/paper/2017/file/3f5ee243547dee91fbd053c1c4a845aa-Paper.pdf"),
            Some(("https://proceedings.neurips.cc/paper_files/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html".into(), "paper", "NeurIPS"))
        );
        assert_eq!(url("https://papers.nips.cc/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html").as_deref(), Some("https://proceedings.neurips.cc/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html"));
        assert_eq!(url("https://openreview.net/pdf?id=YicbFdNTTy").as_deref(), Some("https://openreview.net/forum?id=YicbFdNTTy"));
        assert_eq!(url("https://openreview.net/group?id=ICLR.cc"), None);
        assert_eq!(url("https://aclanthology.org/2023.acl-long.1.pdf").as_deref(), Some("https://aclanthology.org/2023.acl-long.1/"));
        assert_eq!(url("https://www.aclweb.org/anthology/N19-1423/").as_deref(), Some("https://aclanthology.org/N19-1423/"));
        assert_eq!(url("https://aclanthology.org/events/acl-2023/"), None);
        assert_eq!(url("https://proceedings.mlr.press/v202/kirchenbauer23a/kirchenbauer23a.pdf").as_deref(), Some("https://proceedings.mlr.press/v202/kirchenbauer23a.html"));
        assert_eq!(url("https://openaccess.thecvf.com/content/CVPR2022/papers/Rombach_High-Resolution_CVPR_2022_paper.pdf").as_deref(), Some("https://openaccess.thecvf.com/content/CVPR2022/html/Rombach_High-Resolution_CVPR_2022_paper.html"));
        assert_eq!(url("https://jmlr.org/papers/volume21/20-074/20-074.pdf").as_deref(), Some("https://jmlr.org/papers/v21/20-074.html"));
        assert_eq!(url("https://dl.acm.org/doi/pdf/10.1145/3442188.3445922").as_deref(), Some("https://dl.acm.org/doi/10.1145/3442188.3445922"));
        assert_eq!(url("https://ieeexplore.ieee.org/abstract/document/726791/").as_deref(), Some("https://ieeexplore.ieee.org/document/726791"));
        assert_eq!(url("https://dx.doi.org/10.1038/nature14539").as_deref(), Some("https://doi.org/10.1038/nature14539"));
        assert_eq!(c("https://www.nature.com/articles/nature14539?x=1").map(|x| (x.0, x.2)), Some(("https://www.nature.com/articles/nature14539".into(), "Nature")));
        assert_eq!(url("https://www.nature.com/"), None);
    }
    #[test]
    fn github() {
        assert_eq!(c("https://github.com/nelson-liu/lost-in-the-middle.git"), Some(("https://github.com/nelson-liu/lost-in-the-middle".into(), "github", "")));
        assert_eq!(url("https://github.com/huggingface/transformers/issues/123").as_deref(), Some("https://github.com/huggingface/transformers"));
        assert_eq!(url("http://www.github.com/karpathy/nanoGPT/blob/master/model.py#L42").as_deref(), Some("https://github.com/karpathy/nanoGPT/blob/master/model.py"));
        assert_eq!(url("https://github.com/topics/transformers"), None);
        assert_eq!(url("https://github.com/karpathy"), None);
    }
    #[test]
    fn courses() {
        assert_eq!(c("https://www.youtube.com/playlist?list=PLE7DDD91010BC51F8&si=x"), Some(("https://www.youtube.com/playlist?list=PLE7DDD91010BC51F8".into(), "course", "YouTube")));
        assert_eq!(c("http://ocw.mit.edu/courses/18-06-linear-algebra-spring-2010/?utm=1#top"), Some(("https://ocw.mit.edu/courses/18-06-linear-algebra-spring-2010/".into(), "course", "MIT OpenCourseWare")));
        assert_eq!(c("https://nptel.ac.in/courses/106106184"), Some(("https://nptel.ac.in/courses/106106184".into(), "course", "NPTEL")));
        assert_eq!(c("https://web.stanford.edu/class/cs224n/"), Some(("https://web.stanford.edu/class/cs224n/".into(), "course", "University")));
        assert_eq!(c("https://www.coursera.org/learn/machine-learning"), Some(("https://www.coursera.org/learn/machine-learning".into(), "course", "Coursera")));
        assert_eq!(c("https://www.coursera.org/articles/what-is-ml"), None);
        assert_eq!(c("https://ocw.mit.edu/"), None);
        assert_eq!(c("https://www.stanford.edu/news/today"), None);
    }
    #[test]
    fn youtube() {
        assert_eq!(c("https://youtu.be/wjZofJX0v4M?t=754"), Some(("https://www.youtube.com/watch?v=wjZofJX0v4M&t=754s".into(), "youtube", "")));
        assert_eq!(url("https://m.youtube.com/watch?v=wjZofJX0v4M&list=PLx&t=1h2m3s").as_deref(), Some("https://www.youtube.com/watch?v=wjZofJX0v4M&t=3723s"));
        assert_eq!(url("https://www.youtube.com/embed/wjZofJX0v4M").as_deref(), Some("https://www.youtube.com/watch?v=wjZofJX0v4M"));
        assert_eq!(url("https://www.youtube.com/shorts/wjZofJX0v4M").as_deref(), Some("https://www.youtube.com/watch?v=wjZofJX0v4M"));
        assert_eq!(url("https://www.youtube.com/@3blue1brown"), None);
        assert_eq!(url("https://www.youtube.com/watch?v=tooShort"), None);
    }
}
