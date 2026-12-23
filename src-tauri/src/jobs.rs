// Runs Claude Code headless (`claude -p --output-format stream-json`) for the AI jobs:
//   plan   - Claude reads the feature store and decides what goes into the next version
//   build  - for every feature in that version: implement it, then make its teaching film
//            (story-film skill, which reads teaching_prompt.md), then tag and release the version
// Each run's log is kept in ~/.spool/runs/<id>.jsonl and streamed to the window.
use crate::publish;
use crate::store;
use crate::util::*;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use tauri::{AppHandle, Emitter};

// ---------- default prompts (each can be overridden in Settings) ----------
pub const PROMPT_PLAN: &str = r#"You are the release planner for the project "{project}".
{projectSummary}

The codebase is the current folder. Skim it first (README, CHANGELOG, the main source folders, `git log --oneline -15`) so you know what exists.

Versions so far:
{versions}

The feature store (features not shipped yet), as JSON:
{features}

Decide the NEXT version only. Pick a coherent set of features that belong together, can be built on what exists now, and give the user something they can try. Usually 1 to 4 features; prefer fewer, finished features over many half-done ones. Order them so each builds on the previous. Name the version with semantic versioning after {lastVersion}.
For every feature you leave out, say in one line why it waits.
Do not change any files. Answer only with the structured result."#;

pub const PROMPT_IMPLEMENT: &str = r###"You are implementing one feature of the project "{project}" for version {version} ("{versionTitle}").

Feature {featureId}: {featureTitle}
{featureBody}
{featureSource}
{threadContext}
Other features in this version, in build order: {otherFeatures}

Implement this feature completely in this codebase. Keep the existing style and structure. If the project has tests, add or update tests for this feature and run them until they pass. Add a line under "## {version}" in CHANGELOG.md (create the file or the heading if missing).
When it works, commit everything with the message: "feat({version}): {featureTitle} [{featureId}]". Do not push.
Nobody can answer questions during this run: decide and keep going. End with a short paragraph saying what you built and how to try it."###;

pub const PROMPT_VIDEO: &str = r#"Use the story-film skill. Read ~/.claude/skills/story-film/SKILL.md and its references/teaching_prompt.md first, and apply ALL of the teaching prompt.

Make ONE standalone teaching film about this feature of the project "{project}" (version {version}):

Feature {featureId}: {featureTitle}
{featureBody}

The code that implements it is in {codebase}. Read the commit {commit} (`git -C "{codebase}" show {commit}`) to see exactly what was built, and teach the idea behind it: the problem it solves, felt first, then the invention, then the name.
Target length: about {minutes} minutes.

This folder is the film workspace for the whole project: set up the story-film toolkit here if it is missing, and reuse what is already here (world, cast, voices) so the project's films feel like one series.
Nobody can answer questions during this run: decide and keep going.
When you are done, the final rendered film MUST be at:
{output}"#;

pub const PROMPT_REFS: &str = r#"You find references for a researcher's notes in Shuttle, for the project "{project}".
{projectSummary}

Below, as JSON, are blocks of their notes: each has a key, the page it is on, and its text. For every block, find what a careful research assistant would attach to it, from five kinds of source:
- Wikipedia: up to 3 English Wikipedia articles on the concepts the block names or relies on.
- Papers: up to 3 papers that study what the block claims, asks or describes. Search arXiv and the venues that publish research together (NeurIPS; ICML and the other PMLR proceedings; ICLR and the others on OpenReview; the ACL Anthology; CVF for CVPR and ICCV; JMLR; AAAI; IJCAI; ACM; IEEE; Nature; Science; PubMed; Semantic Scholar; a DOI) and pick the best, wherever it is. A paper published at a venue gets the venue's page; one that is only a preprint gets its arXiv abstract. Never the same paper twice.
- GitHub: up to 2 repositories whose code implements or demonstrates what the block describes, the authors' own code first.
- YouTube: up to 2 videos that explain the idea well: lectures, the authors' talks, careful explainers. No news, reactions or ads.
- Courses: up to 2 university courses that teach the subject the block is about: the course's lectures on a university's YouTube channel (MIT OpenCourseWare, NPTEL, Harvard, Stanford, CMU and the like; the playlist, or the one lecture that matters) or the course's own page on the university's site (ocw.mit.edu, nptel.ac.in, cs50.harvard.edu, a .edu class page...). Only when the block is about a subject a course teaches.

Rules:
- Only links you have seen in a search result or on a page you opened, copied exactly. Never write a URL, a video id or a repository name from memory: Shuttle checks every GitHub and YouTube link with the site and drops the ones that do not exist.
- Link forms: https://en.wikipedia.org/wiki/<Article>; https://arxiv.org/abs/<id> (no version, no PDF); a venue's abstract page for the paper rather than its PDF where it has one; https://github.com/<owner>/<repo>; https://www.youtube.com/watch?v=<id>, with &t=<seconds>s when one part of a long video is what matters; a course playlist as https://www.youtube.com/playlist?list=<id>; a course page as the university shows it. Shuttle also checks that course pages exist.
- Relevant to that block's own words, not just to the project's topic. Fewer and right beats many and loose: an empty list is the right answer for a block with nothing to look up (a to-do, a feeling, a note about dinner).
- why: a few words on what in the block the reference speaks to.
- by: for a paper, the first author's surname, "et al." if there are more, then the venue and year, e.g. "Vaswani et al. · NeurIPS 2017" or "Liu et al. · arXiv 2023". For a video, the channel. For a course, the university and the course's code and term, e.g. "MIT 18.06 · Spring 2010". Empty for Wikipedia and GitHub.
- notThese, when a block has it: links the researcher said were not relevant. Do not give them again.
- Do not read or change any files.

Answer only with the structured result: one entry per block key, in any order.

Blocks:
{blocks}"#;

pub const PROMPT_EXPLORE: &str = r#"You grow the reference store of a researcher's project in Shuttle, "{project}", while they are away.
{projectSummary}

Every block of their notes already has its references. Your job is to go further: read the project as a whole (its pages, below) and the references it already has, then find what a brilliant research assistant would add next. Look for:
- the foundations: the papers and ideas the project's references build on, that the store does not have yet;
- what came after: newer work that answers, extends or refutes them;
- code: repositories that implement what the project is building or studying;
- lectures and talks that teach the hardest ideas in it, and university courses that teach its subjects (on a university's YouTube channel, such as MIT OpenCourseWare, NPTEL, Harvard or Stanford, or on the university's own site);
- next to the notes: ideas, methods or results the pages do not mention but should know about.

Same five kinds of source as always: English Wikipedia articles; papers (arXiv or the venue that published them: the venue's page when there is one, the arXiv abstract otherwise); GitHub repositories; YouTube videos (lectures, authors' talks, careful explainers; no news or reactions); courses (a university course's playlist, https://www.youtube.com/playlist?list=<id>, or its page on the university's site).

Rules:
- Up to 8 references, each one new: never one of the links or papers listed under "Already in the store", nor the same paper under another link.
- Only links you have seen in a search result or on a page you opened, copied exactly. Never a URL, video id or repository name from memory: Shuttle checks every GitHub and YouTube link and drops the ones that do not exist.
- Link forms: https://en.wikipedia.org/wiki/<Article>; https://arxiv.org/abs/<id> (no version, no PDF); a venue's abstract page rather than its PDF; https://github.com/<owner>/<repo>; https://www.youtube.com/watch?v=<id>.
- Worth the researcher's time: fewer and profound beats many and loose. Fewer than 8, or none, is a fine answer.
- about: the page or idea of the project it extends, in a few words.
- why: one sentence on what it adds that the project does not have yet.
- by: for a paper, "Surname et al. · Venue Year"; for a video, the channel; for a course, the university, code and term; empty otherwise.
- Do not read or change any files.

Answer only with the structured result.

Pages:
{pages}

Already in the store (title | link):
{known}"#;

pub const PROMPT_V0: &str = r###"ultrathink. You are building version 0 of the project "{project}": its first version, called "{title}", thought through whole and complete in itself.

What the project is:
{projectSummary}

Before you write any code, read everything and think the whole app through.
1. The research threads: open and read EVERY *.md file in {threads} (one file per thread; they are the owner's own thinking, the reason this app exists). All of them, not a sample.
2. The feature store: the features the owner wants, as JSON (it may be empty):
{features}
3. The existing codebase: the current folder, {codebase} (README, any code already here, `git log --oneline -15`). It may be empty.

Then think it through as a whole, deeply: who it is for and the problem they have; what the app must do so that problem is really solved; what it can leave for later; how it works inside (architecture, data, the main flows); what can go wrong. Decide the smallest app that is complete in itself: version 0 does one coherent thing fully, not many things partly.

Then build it here, as a complete, self-contained, runnable version 0:
- Not a skeleton, a mock-up or a plan: everything it shows or promises works, end to end. No TODOs, no dead buttons, no placeholder data posing as real.
- Pick a stack that fits the project and runs on this Windows computer with what is installed; keep dependencies few.
- Write tests for what matters and run them until they pass. Run the app itself (or its main entry point) at least once and see it work.
- A README.md that says what it is, who it is for, how to install and run it, and how to try its main flow in a few minutes.
- A CHANGELOG.md with a "## v0" heading and a few lines on what version 0 does.
- Commit everything with the message: "v0: {title}". Do not push.

Nobody can answer questions during this run: when something is unclear, decide sensibly, note the decision in the README, and keep going.
End with one short paragraph: what version 0 is, and how to try it."###;

pub const PROMPT_V0_FILM: &str = r#"Use the {skill} skill. Read ~/.claude/skills/{skill}/SKILL.md (and the references it points to) first, and apply ALL of it.

Make ONE standalone film that explains version 0 of the project "{project}" ("{title}"): the first version of the app, complete in itself.

What the project is:
{projectSummary}

The code is in {codebase}. Read the commit {commit} (`git -C "{codebase}" show --stat {commit}`, then the README and the code itself) to see exactly what was built.

The film: what the app is; the problem it solves, felt first, through someone who has it; then how version 0 solves it, and how it works inside: the ideas behind its design, invented on screen before they are named.
Target length: about {minutes} minutes.

This folder is the film workspace for the whole project: set up the skill's toolkit here if it is missing, and reuse what is already here (world, cast, voices) so the project's films feel like one series.
Nobody can answer questions during this run: decide and keep going.
When you are done, the final rendered film MUST be at:
{output}"#;

pub fn default_prompts() -> Value {
    json!({ "plan": PROMPT_PLAN, "implement": PROMPT_IMPLEMENT, "video": PROMPT_VIDEO, "refs": PROMPT_REFS, "explore": PROMPT_EXPLORE, "v0": PROMPT_V0, "v0Film": PROMPT_V0_FILM })
}

/// What the project is, for the prompts: the body of its Description page (description.md) when it has
/// one, else the summary it was created with.
fn project_summary(slug: &str, project: &Value) -> String {
    let page = crate::docs::description_file(slug).ok().and_then(|f| fs::read_to_string(f).ok()).map(|t| description_body(&t)).unwrap_or_default();
    if page.is_empty() { str_of(project, "summary") } else { page }
}
/// A description page's text without its front matter, trimmed, and cut at about 6000 characters.
fn description_body(text: &str) -> String {
    const MAX: usize = 6000;
    let (_, body) = store::parse_frontmatter(text.trim_start_matches('\u{feff}'));
    let body = body.trim();
    if body.chars().count() <= MAX {
        return body.to_string();
    }
    let cut: String = body.chars().take(MAX).collect();
    format!("{}\n…", cut.trim_end())
}

/// Where Claude Code keeps your skills: ~/.claude/skills (or CLAUDE_CONFIG_DIR/skills). Not Shuttle's own
/// home, which a test run moves elsewhere.
fn skills_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d).join("skills");
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    home.join(".claude").join("skills")
}
const FILM_SKILLS: [&str; 2] = ["story-film", "story-film-fable"];

/// What version 0 is asked to be (the Codebase page's "Build version 0…").
struct V0 {
    title: String,
    skill: String,
    minutes: String,
    film: bool,
    push: bool,
}
impl V0 {
    fn from(opts: &Value) -> Self {
        let title = Some(str_of(opts, "title").trim().to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| "First version".into());
        let skill = Some(str_of(opts, "skill")).filter(|s| FILM_SKILLS.contains(&s.as_str())).unwrap_or_else(|| FILM_SKILLS[0].into());
        let minutes = opts["minutes"]
            .as_f64()
            .or_else(|| str_of(opts, "minutes").trim().parse().ok())
            .or_else(|| store::get_settings()["videoMinutes"].as_f64())
            .filter(|m| *m > 0.0)
            .unwrap_or(6.0);
        Self { title, skill, minutes: minutes.to_string(), film: opts["film"].as_bool().unwrap_or(true), push: opts["push"].as_bool().unwrap_or(false) }
    }
}

/// The commit HEAD points at, or "" in a repository with no commits yet.
fn head(codebase: &Path) -> String {
    let r = git(codebase, &["rev-parse", "HEAD"]);
    if r.ok { r.out } else { String::new() }
}

static VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{(\w+)\}").unwrap());
fn fill(tpl: &str, vars: &HashMap<&str, String>) -> String {
    VAR.replace_all(tpl, |c: &regex::Captures| vars.get(&c[1]).cloned().unwrap_or_else(|| c[0].to_string())).into_owned()
}
fn prompt(name: &str) -> String {
    let s = store::get_settings();
    let custom = s["prompts"][name].as_str().unwrap_or("").trim().to_string();
    if !custom.is_empty() {
        return custom;
    }
    default_prompts()[name].as_str().unwrap_or("").to_string()
}

fn plan_schema() -> Value {
    let item = json!({ "type": "object", "properties": { "id": { "type": "string" }, "why": { "type": "string" } }, "required": ["id", "why"] });
    json!({
        "type": "object",
        "properties": {
            "version": { "type": "string", "description": "semantic version, e.g. v0.2.0" },
            "title": { "type": "string", "description": "a short name for this version" },
            "rationale": { "type": "string", "description": "why these features, together, now" },
            "features": { "type": "array", "items": item },
            "deferred": { "type": "array", "items": item },
        },
        "required": ["version", "title", "rationale", "features"],
    })
}

fn refs_schema() -> Value {
    let reference = json!({
        "type": "object",
        "properties": {
            "source": { "type": "string", "enum": ["wikipedia", "paper", "github", "youtube", "course"], "description": "paper: arXiv or any venue that published it" },
            "title": { "type": "string" },
            "url": { "type": "string", "description": "copied from a search result or a page you opened, never from memory" },
            "why": { "type": "string", "description": "a few words: what in the block it speaks to" },
            "by": { "type": "string", "description": "paper: surname et al. · venue year; video: the channel; course: university, code and term; otherwise empty" },
        },
        "required": ["source", "title", "url", "why"],
    });
    json!({
        "type": "object",
        "properties": {
            "blocks": {
                "type": "array",
                "items": { "type": "object", "properties": { "key": { "type": "string" }, "refs": { "type": "array", "items": reference } }, "required": ["key", "refs"] },
            },
        },
        "required": ["blocks"],
    })
}

fn explore_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "refs": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "source": { "type": "string", "enum": ["wikipedia", "paper", "github", "youtube", "course"] },
                        "title": { "type": "string" },
                        "url": { "type": "string", "description": "copied from a search result or a page you opened, never from memory" },
                        "about": { "type": "string", "description": "the page or idea of the project it extends" },
                        "why": { "type": "string", "description": "one sentence: what it adds that the project does not have yet" },
                        "by": { "type": "string", "description": "paper: surname et al. · venue year; video: the channel; course: university, code and term; otherwise empty" },
                    },
                    "required": ["source", "title", "url", "about", "why"],
                },
            },
        },
        "required": ["refs"],
    })
}

/// The model to ask Claude Code for. An older Claude Code takes "sonnet", "opus" and "haiku" to models that
/// have since been retired (2.1.22 asks for claude-sonnet-4-5 and is told "model not found" over and over),
/// so Shuttle names the current one of each itself. A full model id goes as it is.
pub(crate) fn model_id(name: &str) -> String {
    match name.trim().to_ascii_lowercase().as_str() {
        "sonnet" => "claude-sonnet-5-5".into(),
        "opus" => "claude-opus-5-5".into(),
        "haiku" => "claude-haiku-5-5".into(),
        _ => name.trim().to_string(),
    }
}
static MISSING_MODEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"model: ?([A-Za-z0-9._:\-\[\]]+)"#).unwrap());

/// Claude Code's own error, said plainly with what to do, when it is one Shuttle recognises; None otherwise.
/// A newer model needs a newer Claude Code: the API refuses an old CLI with "claude_code_version_too_old".
pub(crate) fn plain_claude_error(text: &str) -> Option<String> {
    if !(text.contains("claude_code_version_too_old") || text.contains("does not support this model")) {
        return None;
    }
    static VERSIONS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Claude Code ([\d.]+) does not support this model; version ([\d.]+) or newer").unwrap());
    let versions = VERSIONS.captures(text).map_or(String::new(), |c| format!(" (you have {}; this model needs {} or newer)", &c[1], &c[2]));
    Some(format!(
        "Your Claude Code is too old for this model{versions}. Update it: close any Claude Code you have open in a terminal, run `winget upgrade Anthropic.ClaudeCode` (or `claude update`), then try again."
    ))
}

pub(crate) fn claude_cli() -> String {
    static CACHED: LazyLock<String> = LazyLock::new(|| {
        let r = run("where", &["claude"], None);
        let lines: Vec<&str> = r.out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        lines.iter().find(|l| l.to_lowercase().ends_with(".exe")).or(lines.first()).map(|s| s.to_string()).unwrap_or_else(|| "claude".into())
    });
    let s = str_of(&store::get_settings(), "claudeCli");
    if s.is_empty() { CACHED.clone() } else { s }
}

/// The Claude Code CLI as a command. A run started from inside another Claude Code session must not think
/// it is nested, nor use that session's own connection (its ANTHROPIC_BASE_URL is the host app's, and
/// refuses the CLI's login with "Invalid API key"): it runs as `claude` would from your own terminal.
/// Extra Claude Code settings for Shuttle's runs, read with --settings (see claude_command).
const RUN_SETTINGS: &str = "{ \"disableAllHooks\": true }\n";

pub(crate) fn claude_command(cli: &str) -> std::process::Command {
    let mut cmd = command(cli);
    // Without this, every run carries the tools of all the connectors on your claude.ai account (Canva,
    // Gmail, Notion, Zapier…): about 400k tokens before it reads a word, several dollars a run on Opus,
    // and no Shuttle run uses them. Settings → "Connectors in runs" puts them back.
    let s = store::get_settings();
    if s["runConnectors"].as_bool() != Some(true) {
        cmd.arg("--strict-mcp-config");
    }
    // Your Claude Code hooks (most come with plugins) start a dozen checks before each run and wait on
    // more after it: about 75 seconds a run, against 3 without them, and Shift+Enter has to finish in 120.
    // Shuttle's runs are headless and limited by their tools and permissions, so they skip them unless
    // Settings → "Hooks in runs" says otherwise. The setting goes in a file: as an argument, JSON's quotes
    // would not survive a CLI started through a .cmd wrapper.
    if s["runHooks"].as_bool() != Some(true) {
        let f = data_dir().join("claude-run-settings.json");
        if fs::read_to_string(&f).ok().as_deref() != Some(RUN_SETTINGS) {
            let _ = fs::create_dir_all(data_dir());
            let _ = fs::write(&f, RUN_SETTINGS);
        }
        if f.exists() {
            cmd.arg("--settings").arg(&f);
        }
    }
    for k in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "ELECTRON_RUN_AS_NODE"] {
        cmd.env_remove(k);
    }
    if std::env::var_os("CLAUDE_CODE_SESSION_ID").is_some() || std::env::var_os("CLAUDE_CODE_HOST_SESSION_ID").is_some() {
        for (k, _) in std::env::vars_os() {
            let k = k.to_string_lossy().to_string();
            if (k.starts_with("CLAUDE") && k != "CLAUDE_CONFIG_DIR") || k == "ANTHROPIC_BASE_URL" {
                cmd.env_remove(&k);
            }
        }
    }
    cmd
}

pub(crate) fn summarize_tool(name: &str, input: &Value) -> String {
    let s = |k: &str| str_of(input, k);
    match name {
        "Bash" => s("command"),
        "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => Some(s("file_path")).filter(|x| !x.is_empty()).unwrap_or_else(|| s("notebook_path")),
        "Glob" | "Grep" => s("pattern"),
        "WebFetch" => s("url"),
        "WebSearch" => s("query"),
        "Skill" => Some(s("skill")).filter(|x| !x.is_empty()).unwrap_or_else(|| s("command")),
        "TodoWrite" => format!("{} todos", input["todos"].as_array().map_or(0, Vec::len)),
        "Task" | "Agent" => s("description"),
        _ => input.to_string().chars().take(160).collect(),
    }
}

struct ClaudeResult {
    text: String,
    structured: Option<Value>,
}

// ---------- the job manager ----------
pub struct Jobs {
    app: AppHandle,
    jobs: Mutex<Map<String, Value>>,
    pids: Mutex<HashMap<String, u32>>,
    cancelled: Mutex<HashSet<String>>,
}

fn runs_dir() -> PathBuf {
    data_dir().join("runs")
}

impl Jobs {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let dir = runs_dir();
        let _ = ensure_dir(&dir);
        let mut jobs = Map::new();
        // Earlier runs, so the Runs page survives a restart.
        let mut files: Vec<PathBuf> = fs::read_dir(&dir)
            .map(|r| r.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "json")).collect())
            .unwrap_or_default();
        files.sort();
        for f in files.iter().rev().take(40).rev() {
            let mut j = read_json(f, Value::Null);
            if !j.is_object() {
                continue;
            }
            let st = str_of(&j, "status");
            if st == "running" || st == "queued" {
                j["status"] = json!("interrupted");
            }
            jobs.insert(str_of(&j, "id"), j);
        }
        Arc::new(Self { app, jobs: Mutex::new(jobs), pids: Mutex::new(HashMap::new()), cancelled: Mutex::new(HashSet::new()) })
    }

    pub fn list(&self) -> Value {
        let mut v: Vec<Value> = self.jobs.lock().values().cloned().collect();
        v.sort_by(|a, b| str_of(b, "started").cmp(&str_of(a, "started")));
        Value::Array(v)
    }
    pub fn running(&self) -> Vec<Value> {
        self.jobs.lock().values().filter(|j| str_of(j, "status") == "running").cloned().collect()
    }
    pub fn log(&self, id: &str) -> Value {
        let text = fs::read_to_string(runs_dir().join(format!("{id}.jsonl"))).unwrap_or_default();
        Value::Array(text.lines().filter(|l| !l.is_empty()).map(|l| serde_json::from_str(l).unwrap_or_else(|_| json!({ "t": "info", "text": l }))).collect())
    }

    fn is_cancelled(&self, id: &str) -> bool {
        self.cancelled.lock().contains(id)
    }
    fn get(&self, id: &str) -> Value {
        self.jobs.lock().get(id).cloned().unwrap_or(Value::Null)
    }
    fn set(&self, id: &str, f: impl FnOnce(&mut Value)) {
        let snapshot = {
            let mut jobs = self.jobs.lock();
            let Some(j) = jobs.get_mut(id) else { return };
            f(j);
            j.clone()
        };
        let _ = write_json(&runs_dir().join(format!("{id}.json")), &snapshot);
        let _ = self.app.emit("jobs:update", snapshot);
    }
    fn create(&self, kind: &str, project: &str, title: &str) -> String {
        let id = format!("{}-{kind}", now().replace([':', '.'], "-"));
        let job = json!({ "id": id, "kind": kind, "project": project, "title": title, "status": "running", "step": "", "started": now(), "ended": null, "cost": 0, "result": null });
        self.jobs.lock().insert(id.clone(), job);
        self.set(&id, |_| {});
        id
    }
    fn push(&self, id: &str, entry: Value) {
        let mut e = json!({ "at": now() });
        if let (Some(m), Some(src)) = (e.as_object_mut(), entry.as_object()) {
            for (k, v) in src {
                m.insert(k.clone(), v.clone());
            }
        }
        if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(runs_dir().join(format!("{id}.jsonl"))) {
            let _ = writeln!(f, "{e}");
        }
        let _ = self.app.emit("jobs:log", json!({ "id": id, "entry": e }));
    }
    fn info(&self, id: &str, text: impl Into<String>) {
        self.push(id, json!({ "t": "info", "text": text.into() }));
    }
    fn error(&self, id: &str, text: impl Into<String>) {
        self.push(id, json!({ "t": "error", "text": text.into() }));
    }
    fn step(&self, id: &str, text: &str) {
        self.push(id, json!({ "t": "step", "text": text }));
        self.set(id, |j| j["step"] = json!(text));
    }
    fn finish(&self, id: &str, status: &str, result: Option<Value>) {
        self.set(id, |j| {
            j["status"] = json!(status);
            j["ended"] = json!(now());
            if let Some(r) = result {
                j["result"] = r;
            }
        });
    }
    pub fn cancel(&self, id: &str) {
        if str_of(&self.get(id), "status") != "running" {
            return;
        }
        self.cancelled.lock().insert(id.to_string());
        if let Some(pid) = self.pids.lock().get(id).copied() {
            // kill the whole tree (claude spawns shells, python, manim...)
            run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
        }
        self.error(id, "Cancelled by you.");
        self.finish(id, "cancelled", None);
    }

    /// One headless Claude Code run, with the tools and permission mode set in Settings.
    fn claude(&self, id: &str, cwd: &Path, prompt_text: &str, schema: Option<&Value>, add_dirs: &[PathBuf]) -> R<ClaudeResult> {
        self.claude_run(id, cwd, prompt_text, schema, add_dirs, None)
    }
    /// `only`: (tools, model) for a run that may use just those tools (permission mode "default", so
    /// anything else is refused, nobody being there to allow it); an empty model means the Settings one.
    fn claude_run(&self, id: &str, cwd: &Path, prompt_text: &str, schema: Option<&Value>, add_dirs: &[PathBuf], only: Option<(&str, &str)>) -> R<ClaudeResult> {
        self.claude_exec(id, cwd, prompt_text, schema, add_dirs, only, None)
    }
    /// A full run (the tools and permission mode set in Settings) with a model of its own, whatever
    /// Settings says: version 0 is thought through and built with opus.
    fn claude_with_model(&self, id: &str, cwd: &Path, prompt_text: &str, add_dirs: &[PathBuf], model: &str) -> R<ClaudeResult> {
        self.claude_exec(id, cwd, prompt_text, None, add_dirs, None, Some(model))
    }
    #[allow(clippy::too_many_arguments)]
    fn claude_exec(&self, id: &str, cwd: &Path, prompt_text: &str, schema: Option<&Value>, add_dirs: &[PathBuf], only: Option<(&str, &str)>, model_override: Option<&str>) -> R<ClaudeResult> {
        if self.is_cancelled(id) {
            return Err("cancelled".into());
        }
        let s = store::get_settings();
        let cli = claude_cli();
        let perm = match only {
            Some(_) => "default".to_string(),
            None => Some(str_of(&s, "permissionMode")).filter(|p| !p.is_empty()).unwrap_or_else(|| "acceptEdits".into()),
        };
        let mut args: Vec<String> = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", &perm].map(String::from).to_vec();
        let tools = match only {
            Some((t, _)) => t.to_string(),
            None => str_of(&s, "allowedTools").trim().to_string(),
        };
        if !tools.is_empty() {
            args.extend(["--allowedTools".into(), tools]);
        }
        if let Some((t, _)) = only {
            args.extend(["--disallowedTools".into(), "Bash Edit Write NotebookEdit".into()]);
            // load only those tools and no skills: a references run needs nothing else, and every other
            // tool's description is tens of thousands of tokens it would pay for (its structured answer
            // still works: Claude Code adds that tool itself)
            let list: Vec<&str> = t.split([' ', ',']).filter(|x| !x.is_empty()).collect();
            if !list.is_empty() {
                args.extend(["--tools".into(), list.join(","), "--disable-slash-commands".into()]);
            }
        }
        let model = match (model_override, only) {
            (Some(m), _) if !m.trim().is_empty() => m.to_string(),
            (_, Some((_, m))) if !m.is_empty() => m.to_string(),
            _ => str_of(&s, "model"),
        };
        if !model.is_empty() {
            args.extend(["--model".into(), model_id(&model)]);
        }
        if let Some(schema) = schema {
            args.extend(["--json-schema".into(), schema.to_string()]);
        }
        for d in add_dirs {
            args.extend(["--add-dir".into(), path_str(d)]);
        }
        args.extend([
            "--append-system-prompt".into(),
            "You are running headless inside Shuttle, a research-to-release app. Nobody can answer questions during this run: never ask, decide sensibly and keep going.".into(),
        ]);
        let shown: Vec<&str> = args.iter().filter(|a| !a.starts_with('{')).take(8).map(String::as_str).collect();
        self.info(id, format!("claude {} …  (in {})", shown.join(" "), cwd.display()));

        let mut cmd = claude_command(&cli);
        cmd.args(&args).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| format!("Could not start Claude Code ({cli}): {e}"))?;
        self.pids.lock().insert(id.to_string(), child.id());
        let kill = |pid: u32| {
            run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
        };
        // a background run (only some tools) gets 15 minutes; a stuck one must not block the next
        let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let timed_out = Arc::new(std::sync::atomic::AtomicBool::new(false));
        if only.is_some() {
            let (pid, finished, timed_out) = (child.id(), finished.clone(), timed_out.clone());
            std::thread::spawn(move || {
                for _ in 0..180 {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    if finished.load(std::sync::atomic::Ordering::Relaxed) {
                        return;
                    }
                }
                timed_out.store(true, std::sync::atomic::Ordering::Relaxed);
                run("taskkill", &["/pid", &pid.to_string(), "/T", "/F"], None);
            });
        }
        let mut logged_out = false;
        let mut missing_model: Option<String> = None;
        if let Some(mut stdin) = child.stdin.take() {
            let text = prompt_text.to_string();
            std::thread::spawn(move || {
                let _ = stdin.write_all(text.as_bytes());
            });
        }
        let stderr_buf = Arc::new(Mutex::new(String::new()));
        if let Some(err) = child.stderr.take() {
            let buf = stderr_buf.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    let mut b = buf.lock();
                    b.push_str(&line);
                    b.push('\n');
                    if b.len() > 8000 {
                        let cut = b.len() - 4000;
                        let cut = (cut..b.len()).find(|&i| b.is_char_boundary(i)).unwrap_or(0);
                        b.drain(..cut);
                    }
                }
            });
        }

        let mut last: Option<Value> = None;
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
                if line.is_empty() {
                    continue;
                }
                let Ok(ev) = serde_json::from_str::<Value>(&line) else {
                    self.info(id, line);
                    continue;
                };
                match ev["type"].as_str().unwrap_or("") {
                    "system" if ev["subtype"] == "init" => self.info(id, format!("session {} · {}", str_of(&ev, "session_id"), str_of(&ev, "model"))),
                    "assistant" => {
                        for c in ev["message"]["content"].as_array().into_iter().flatten() {
                            match c["type"].as_str() {
                                Some("text") if !str_of(c, "text").trim().is_empty() => {
                                    let t = str_of(c, "text");
                                    self.push(id, json!({ "t": "text", "text": t }));
                                    // the CLI retries this for many minutes; nothing will change until you log in
                                    if !logged_out && (t.contains("Please run /login") || t.contains("Invalid API key")) {
                                        logged_out = true;
                                        kill(child.id());
                                    }
                                    // and this too: a model your account cannot use is not going to appear
                                    if missing_model.is_none() && t.contains("not_found_error") {
                                        if let Some(c) = MISSING_MODEL.captures(&t) {
                                            missing_model = Some(c[1].to_string());
                                            kill(child.id());
                                        }
                                    }
                                }
                                Some("tool_use") => {
                                    let name = str_of(c, "name");
                                    let text = summarize_tool(&name, &c["input"]);
                                    self.push(id, json!({ "t": "tool", "name": name, "text": text }));
                                }
                                _ => {}
                            }
                        }
                    }
                    "user" => {
                        for c in ev["message"]["content"].as_array().into_iter().flatten() {
                            if c["type"] == "tool_result" && c["is_error"] == json!(true) {
                                let txt = match &c["content"] {
                                    Value::Array(a) => a.iter().map(|x| str_of(x, "text")).collect::<Vec<_>>().join(" "),
                                    Value::String(s) => s.clone(),
                                    other => other.to_string(),
                                };
                                self.error(id, txt.chars().take(600).collect::<String>());
                            }
                        }
                    }
                    "result" => last = Some(ev),
                    _ => {}
                }
            }
        }
        let status = child.wait();
        finished.store(true, std::sync::atomic::Ordering::Relaxed);
        self.pids.lock().remove(id);
        if self.is_cancelled(id) {
            return Err("cancelled".into());
        }
        if logged_out {
            return Err("Claude Code is not logged in. Open a terminal, run `claude`, type /login and sign in; Shuttle's runs use that login.".into());
        }
        if let Some(m) = missing_model {
            return Err(format!("Claude Code could not use the model {m}: your account cannot use it (it may have been retired). Pick another in Settings (Model, or Model for references), e.g. claude-sonnet-5-5, or update Claude Code."));
        }
        if timed_out.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("The run took over 15 minutes and was stopped.".into());
        }
        let Some(fin) = last else {
            let code = status.ok().and_then(|s| s.code()).map_or("?".into(), |c| c.to_string());
            let tail: String = stderr_buf.lock().chars().rev().take(800).collect::<Vec<_>>().into_iter().rev().collect();
            return Err(format!("Claude Code exited ({code}) without a result. {tail}"));
        };
        let cost = fin["total_cost_usd"].as_f64().unwrap_or(0.0);
        let text = str_of(&fin, "result");
        let is_error = fin["is_error"] == json!(true);
        self.set(id, |j| j["cost"] = json!(j["cost"].as_f64().unwrap_or(0.0) + cost));
        self.push(id, json!({ "t": "result", "text": text, "cost": cost, "turns": fin["num_turns"], "isError": is_error }));
        if is_error || fin["subtype"] != "success" {
            if let Some(plain) = plain_claude_error(&text) {
                return Err(plain);
            }
            return Err(if text.is_empty() { str_of(&fin, "subtype").chars().next().map_or("Claude run failed".into(), |_| str_of(&fin, "subtype")) } else { text });
        }
        let mut structured = fin.get("structured_output").filter(|v| v.is_object()).cloned();
        if structured.is_none() && schema.is_some() {
            static OBJ: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)\{.*\}").unwrap());
            structured = OBJ.find(&text).and_then(|m| serde_json::from_str(m.as_str()).ok());
        }
        Ok(ClaudeResult { text, structured })
    }

    // ---------- background references: Claude Code looks up blocks of your notes ----------
    /// `blocks`: [{ key, page, text, skip: [urls you dismissed] }], at most 12 a run. What it finds is
    /// kept per block by refs::merge; the job's result names the blocks, for the page to redraw them.
    pub fn refs(self: &Arc<Self>, slug: &str, blocks: &Value) -> R<String> {
        let list: Vec<Value> = blocks
            .as_array()
            .into_iter()
            .flatten()
            .filter(|b| !str_of(b, "key").is_empty() && !str_of(b, "text").trim().is_empty())
            .take(12)
            .cloned()
            .collect();
        if list.is_empty() {
            return Err("No blocks to look up.".into());
        }
        if self.jobs.lock().values().any(|j| str_of(j, "kind") == "refs" && str_of(j, "project") == slug && str_of(j, "status") == "running") {
            return Err("References are already being looked up for this project.".into());
        }
        let project = find_project(slug)?;
        let name = str_of(&project, "name");
        let n = list.len();
        let plural = if n == 1 { "" } else { "s" };
        let id = self.create("refs", slug, &format!("References for {name} · {n} block{plural}"));
        self.step(&id, &format!("Looking up {n} block{plural}: Wikipedia, papers, GitHub, YouTube and courses"));
        let asked: Vec<String> = list.iter().map(|b| str_of(b, "key")).collect();
        let slim: Vec<Value> = list
            .iter()
            .map(|b| {
                let text: String = str_of(b, "text").chars().take(1500).collect();
                let mut o = json!({ "key": b["key"], "page": b["page"], "text": text });
                if b["skip"].as_array().is_some_and(|a| !a.is_empty()) {
                    o["notThese"] = b["skip"].clone();
                }
                o
            })
            .collect();
        let vars: HashMap<&str, String> = HashMap::from([
            ("project", name),
            ("projectSummary", project_summary(slug, &project)),
            ("blocks", serde_json::to_string_pretty(&slim).unwrap_or_default()),
        ]);
        let text = fill(&prompt("refs"), &vars);
        let model = str_of(&store::get_settings(), "refsModel");
        // a folder of its own, with nothing in it to read or change
        let cwd = data_dir().join("refs");
        ensure_dir(&cwd)?;
        let me = self.clone();
        let jid = id.clone();
        let slug = slug.to_string();
        let list = list.clone();
        std::thread::spawn(move || {
            let r = me
                .claude_run(&jid, &cwd, &text, Some(&refs_schema()), &[], Some(("WebSearch WebFetch", &model)))
                .and_then(|r| r.structured.ok_or_else(|| "Claude did not return references.".to_string()))
                .and_then(|answer| crate::refs::merge(&slug, &list, &answer));
            match r {
                Ok(found) => {
                    me.info(&jid, format!("Kept {found} references for {} blocks.", asked.len()));
                    me.finish(&jid, "done", Some(json!({ "keys": asked, "found": found })));
                }
                Err(e) if !me.is_cancelled(&jid) => {
                    me.error(&jid, e.clone());
                    me.set(&jid, |j| j["error"] = json!(e));
                    me.finish(&jid, "failed", None);
                }
                Err(_) => {}
            }
        });
        Ok(id)
    }

    /// Going further: every block has its references, so Claude Code reads the project as a whole (its
    /// pages, given by the page as [{ title, text }], and the store so far) and brings what it still lacks:
    /// the foundations its references build on, newer work that follows them, code, lectures, and ideas
    /// next to the notes that they do not mention yet. Up to 8 new references, straight into the store.
    pub fn explore(self: &Arc<Self>, slug: &str, pages: &Value) -> R<String> {
        if self.jobs.lock().values().any(|j| matches!(str_of(j, "kind").as_str(), "refs" | "explore") && str_of(j, "project") == slug && str_of(j, "status") == "running") {
            return Err("References are already being looked up for this project.".into());
        }
        let project = find_project(slug)?;
        let name = str_of(&project, "name");
        let slim: Vec<Value> = pages
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| !str_of(p, "text").trim().is_empty())
            .take(40)
            .map(|p| json!({ "page": str_of(p, "title"), "text": str_of(p, "text").chars().take(1200).collect::<String>() }))
            .collect();
        if slim.is_empty() {
            return Err("The project has nothing written yet to go further from.".into());
        }
        let known = crate::refs::known(slug);
        let id = self.create("explore", slug, &format!("Going further for {name}"));
        self.step(&id, &format!("Reading {} page{} and {} references, looking for what the project still lacks", slim.len(), if slim.len() == 1 { "" } else { "s" }, known.len()));
        let vars: HashMap<&str, String> = HashMap::from([
            ("project", name),
            ("projectSummary", project_summary(slug, &project)),
            ("pages", serde_json::to_string_pretty(&slim).unwrap_or_default()),
            ("known", if known.is_empty() { "(none yet)".into() } else { known.join("\n") }),
        ]);
        let text = fill(&prompt("explore"), &vars);
        let model = str_of(&store::get_settings(), "refsModel");
        let cwd = data_dir().join("refs");
        ensure_dir(&cwd)?;
        let _ = crate::refs::explored(slug);
        let me = self.clone();
        let jid = id.clone();
        let slug = slug.to_string();
        std::thread::spawn(move || {
            let r = me
                .claude_run(&jid, &cwd, &text, Some(&explore_schema()), &[], Some(("WebSearch WebFetch", &model)))
                .and_then(|r| r.structured.ok_or_else(|| "Claude did not return references.".to_string()))
                .and_then(|answer| crate::refs::merge_explore(&slug, &answer));
            match r {
                Ok(added) => {
                    me.info(&jid, format!("Added {added} new reference{} to the store.", if added == 1 { "" } else { "s" }));
                    me.finish(&jid, "done", Some(json!({ "added": added })));
                }
                Err(e) if !me.is_cancelled(&jid) => {
                    me.error(&jid, e.clone());
                    me.set(&jid, |j| j["error"] = json!(e));
                    me.finish(&jid, "failed", None);
                }
                Err(_) => {}
            }
        });
        Ok(id)
    }

    // ---------- plan the next version ----------
    pub fn plan(self: &Arc<Self>, slug: &str) -> R<String> {
        let project = find_project(slug)?;
        let codebase = PathBuf::from(str_of(&project, "codebase"));
        let pdir = store::project_dir(slug)?;
        let cwd = if !codebase.as_os_str().is_empty() && codebase.exists() { codebase } else { pdir.clone() };
        let versions = store::read_versions(slug)?;
        let open: Vec<Value> = store::read_features(slug)?
            .as_array()
            .unwrap()
            .iter()
            .filter(|f| !matches!(str_of(f, "status").as_str(), "shipped" | "dropped"))
            .cloned()
            .collect();
        if open.is_empty() {
            return Err("The feature store has no open features yet.".into());
        }
        let vlist = versions.as_array().unwrap();
        let last = vlist.iter().rev().find(|v| str_of(v, "status") == "released");
        let name = str_of(&project, "name");
        let id = self.create("plan", slug, &format!("Plan the next version of {name}"));
        self.step(&id, &format!("Reading {} open features and the codebase", open.len()));
        let slim: Vec<Value> = open
            .iter()
            .map(|f| json!({ "id": f["id"], "title": f["title"], "body": f["body"], "priority": f["priority"], "thread": f["thread"], "source": f["source"]["url"] }))
            .collect();
        let vars: HashMap<&str, String> = HashMap::from([
            ("project", name),
            ("projectSummary", project_summary(slug, &project)),
            (
                "versions",
                if vlist.is_empty() {
                    "(none yet: this is the first version)".into()
                } else {
                    vlist
                        .iter()
                        .map(|v| {
                            let feats: Vec<String> = v["features"].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(String::from)).collect();
                            format!("- {} \"{}\" ({}): {}", str_of(v, "version"), str_of(v, "title"), str_of(v, "status"), feats.join(", "))
                        })
                        .collect::<Vec<_>>()
                        .join("\n")
                },
            ),
            ("features", serde_json::to_string_pretty(&slim).unwrap_or_default()),
            ("lastVersion", last.map(|v| str_of(v, "version")).unwrap_or_else(|| "v0.0.0 (so the first version is v0.1.0)".into())),
        ]);
        let text = fill(&prompt("plan"), &vars);
        let known: HashSet<String> = open.iter().map(|f| str_of(f, "id")).collect();
        let me = self.clone();
        let jid = id.clone();
        std::thread::spawn(move || {
            let r = me.claude(&jid, &cwd, &text, Some(&plan_schema()), &[pdir]).and_then(|r| r.structured.ok_or_else(|| "Claude did not return a plan.".to_string()));
            match r {
                Ok(mut plan) => {
                    let feats: Vec<Value> = plan["features"].as_array().into_iter().flatten().filter(|f| known.contains(&str_of(f, "id"))).cloned().collect();
                    plan["features"] = Value::Array(feats);
                    me.finish(&jid, "done", Some(plan));
                }
                Err(e) if !me.is_cancelled(&jid) => {
                    me.error(&jid, e);
                    me.finish(&jid, "failed", None);
                }
                Err(_) => {}
            }
        });
        Ok(id)
    }

    // ---------- version 0: the whole app thought through, built complete, and a film that explains it ----------
    /// `opts`: { title, skill: "story-film" | "story-film-fable", minutes, film (default true), push (default
    /// false) }. One Claude Code run (opus, thinking hard) reads every thread, the feature store, the
    /// description and the codebase, then builds, tests and commits a complete first version; a second run
    /// makes the film that explains it; then the version is tagged v0 and, when asked and there is a
    /// remote, pushed and published.
    pub fn version_zero(self: &Arc<Self>, slug: &str, opts: &Value) -> R<String> {
        let project = find_project(slug)?;
        let codebase = PathBuf::from(str_of(&project, "codebase"));
        if codebase.as_os_str().is_empty() || !codebase.exists() {
            return Err("Set this project’s codebase folder first (Codebase page).".into());
        }
        if !is_own_repo(&codebase) {
            return Err("The codebase folder is not a git repository of its own. Use \"Initialise\" on the Codebase page.".into());
        }
        // a v0 that is "building" with no run behind it was cut off (Shuttle closed): it may start again
        if self.jobs.lock().values().any(|j| matches!(str_of(j, "kind").as_str(), "build" | "v0") && str_of(j, "project") == slug && str_of(j, "status") == "running") {
            return Err("A version of this project is being built already (see Runs).".into());
        }
        let versions = store::read_versions(slug)?;
        if versions.as_array().into_iter().flatten().any(|v| str_of(v, "version") == "v0" && str_of(v, "status") == "released") {
            return Err("Version 0 is already built. Plan the next version instead.".into());
        }
        let o = V0::from(opts);
        let name = str_of(&project, "name");
        let id = self.create("v0", slug, &format!("Build version 0 of {name}"));
        let started = json!({
            "version": "v0",
            "title": o.title,
            "rationale": "The first version, thought through whole and complete in itself.",
            "features": [],
            "status": "building",
            "started": now(),
            "job": id,
            "error": null,
        });
        if let Err(e) = store::upsert_version(slug, &started) {
            self.error(&id, e.clone());
            self.finish(&id, "failed", None);
            return Err(e);
        }
        let me = self.clone();
        let (jid, slug) = (id.clone(), slug.to_string());
        std::thread::spawn(move || match me.v0_steps(&jid, &slug, &project, &codebase, &o) {
            Ok(()) => {
                me.step(&jid, "v0 released");
                me.finish(&jid, "done", Some(json!({ "version": "v0", "title": o.title })));
            }
            Err(_) if me.is_cancelled(&jid) => {
                let _ = store::upsert_version(&slug, &json!({ "version": "v0", "status": "cancelled" }));
            }
            Err(e) => {
                me.error(&jid, e.clone());
                me.set(&jid, |j| j["error"] = json!(e));
                let _ = store::upsert_version(&slug, &json!({ "version": "v0", "status": "failed", "error": e }));
                me.finish(&jid, "failed", None);
            }
        });
        Ok(id)
    }

    fn v0_steps(&self, id: &str, slug: &str, project: &Value, codebase: &Path, o: &V0) -> R<()> {
        let name = str_of(project, "name");
        let pdir = store::project_dir(slug)?;
        let threads = store::threads_dir(slug)?;
        let summary = project_summary(slug, project);
        let open: Vec<Value> = store::read_features(slug)?
            .as_array()
            .into_iter()
            .flatten()
            .filter(|f| !matches!(str_of(f, "status").as_str(), "shipped" | "dropped"))
            .map(|f| json!({ "id": f["id"], "title": f["title"], "body": f["body"], "priority": f["priority"], "thread": f["thread"], "source": f["source"]["url"] }))
            .collect();
        let n_threads = fs::read_dir(&threads).map(|r| r.flatten().filter(|e| e.path().extension().is_some_and(|x| x == "md")).count()).unwrap_or(0);
        let mut vars: HashMap<&'static str, String> = HashMap::from([
            ("project", name.clone()),
            ("projectSummary", if summary.trim().is_empty() { "(no description yet: work it out from the threads)".into() } else { summary }),
            ("title", o.title.clone()),
            ("threads", path_str(&threads)),
            ("features", if open.is_empty() { "[] (empty: the threads are the brief)".into() } else { serde_json::to_string_pretty(&open).unwrap_or_default() }),
            ("codebase", path_str(codebase)),
            ("skill", o.skill.clone()),
            ("minutes", o.minutes.clone()),
        ]);
        let plural = |n: usize| if n == 1 { "" } else { "s" };

        // 1. think the whole app through, then build it, with opus
        self.step(id, &format!("Thinking the whole app through ({n_threads} thread{}, {} open feature{}) and building version 0", plural(n_threads), open.len(), plural(open.len())));
        let before = head(codebase);
        let built = self.claude_with_model(id, codebase, &fill(&prompt("v0"), &vars), std::slice::from_ref(&pdir), &model_id("opus"))?;
        if !git(codebase, &["status", "--porcelain"]).out.is_empty() {
            git(codebase, &["add", "-A"]);
            let c = git(codebase, &["commit", "-m", &format!("v0: {}", o.title)]);
            if !c.ok {
                self.error(id, format!("git commit: {}", if c.err.is_empty() { c.out } else { c.err }));
            }
        }
        let after = head(codebase);
        if after.is_empty() || after == before {
            return Err("Claude Code finished without committing anything, so there is no version 0 to release. What it said last is in the log above.".into());
        }
        let commit: String = after.chars().take(10).collect();
        let said: String = built.text.chars().take(2000).collect();
        store::upsert_version(slug, &json!({ "version": "v0", "commit": commit, "summary": said }))?;
        vars.insert("commit", commit.clone());

        // 2. the film that explains it (a failed film leaves the built code as it is)
        let (mut video, mut video_local) = (Value::Null, Value::Null);
        if o.film {
            self.step(id, &format!("Making the film that explains version 0 ({} skill, about {} min)", o.skill, o.minutes));
            match self.v0_film(id, slug, codebase, &mut vars) {
                Ok((web, local)) => {
                    video = web;
                    video_local = json!(local);
                    store::upsert_version(slug, &json!({ "version": "v0", "video": video, "videoLocal": video_local }))?;
                }
                Err(e) => {
                    if self.is_cancelled(id) {
                        return Err(e);
                    }
                    self.error(id, format!("The film failed: {e}. Version 0 is built; its film can be made later."));
                }
            }
        }

        // 3. tag it; push and publish only when asked and there is somewhere to push to
        self.step(id, "Tagging v0");
        let tag = git(codebase, &["tag", "-a", "v0", "-m", &format!("v0: {}", o.title)]);
        if !tag.ok {
            self.error(id, format!("git tag: {}", tag.err));
        }
        let remote = git(codebase, &["remote", "get-url", "origin"]).out;
        let share = o.push && !remote.is_empty();
        if o.push && remote.is_empty() {
            self.info(id, "The codebase has no remote (origin) yet, so nothing was pushed or published. Create the GitHub repo on the Codebase page.");
        }
        if share {
            self.step(id, &format!("Pushing the codebase and v0 to {remote}"));
            let p = git(codebase, &["push", "origin", "HEAD", "--follow-tags"]);
            if p.ok {
                self.info(id, if !p.err.is_empty() { p.err } else if !p.out.is_empty() { p.out } else { "pushed".into() });
            } else {
                self.error(id, format!("git push: {}", p.err));
            }
        }
        store::upsert_version(
            slug,
            &json!({
                "version": "v0",
                "status": "released",
                "released": now(),
                "tag": if tag.ok { json!("v0") } else { Value::Null },
                "commit": commit,
                "video": video,
                "videoLocal": video_local,
                "summary": said,
                "repo": if remote.is_empty() { Value::Null } else { json!(remote) },
                "error": null,
            }),
        )?;
        if share {
            self.step(id, "Publishing to your site");
            match publish::publish(&format!("spool: {name} v0, {}", o.title), &|line| self.info(id, line)) {
                Ok(r) => self.push(id, json!({ "t": if r["ok"] == json!(true) { "info" } else { "error" }, "text": r["message"] })),
                Err(e) => self.error(id, format!("Publishing failed: {e}. Version 0 is released; publish again from the top bar.")),
            }
        }
        Ok(())
    }

    /// The explainer film for version 0, made with the chosen skill in the project's films folder.
    /// Returns (its path on the site or null, its local path).
    fn v0_film(&self, id: &str, slug: &str, codebase: &Path, vars: &mut HashMap<&'static str, String>) -> R<(Value, String)> {
        let skill = vars.get("skill").cloned().unwrap_or_default();
        let skill_file = skills_dir().join(&skill).join("SKILL.md");
        if !skill_file.is_file() {
            return Err(format!("the {skill} skill is not installed ({} is missing)", skill_file.display()));
        }
        let root = str_of(&store::get_settings(), "filmsRoot");
        if root.trim().is_empty() {
            return Err("set the films workspace in Settings first".into());
        }
        let film_dir = PathBuf::from(root).join(slug);
        let file = "v0-explainer.mp4";
        let output = film_dir.join("out").join("v0").join(file);
        ensure_dir(output.parent().unwrap())?;
        vars.insert("output", path_str(&output));
        let started = std::time::SystemTime::now();
        self.claude(id, &film_dir, &fill(&prompt("v0Film"), vars), None, &[codebase.to_path_buf()])?;
        // a film an earlier try left there is not this one
        if !fs::metadata(&output).and_then(|m| m.modified()).is_ok_and(|t| t >= started) {
            return Err(format!("no new film was found at {}", output.display()));
        }
        let web = self.place_video(id, slug, "v0", &output, file)?;
        Ok((web, path_str(&output)))
    }

    // ---------- build a version: implement + film each feature, then tag, release, publish ----------
    pub fn build(self: &Arc<Self>, slug: &str, plan: &Value) -> R<String> {
        let project = find_project(slug)?;
        let codebase = PathBuf::from(str_of(&project, "codebase"));
        if codebase.as_os_str().is_empty() || !codebase.exists() {
            return Err("Set this project’s codebase folder first (Codebase page).".into());
        }
        if !is_own_repo(&codebase) {
            return Err("The codebase folder is not a git repository of its own. Use \"Initialise\" on the Codebase page.".into());
        }
        let raw = str_of(plan, "version");
        let version = if raw.starts_with('v') { raw } else { format!("v{raw}") };
        let ids: Vec<String> = plan["features"].as_array().into_iter().flatten().map(|f| str_of(f, "id")).collect();
        let title = str_of(plan, "title");
        let name = str_of(&project, "name");
        let id = self.create("build", slug, &format!("Build {version} of {name}"));
        let why: Map<String, Value> = plan["features"].as_array().into_iter().flatten().map(|f| (str_of(f, "id"), f["why"].clone())).collect();
        store::upsert_version(slug, &json!({ "version": version, "title": title, "rationale": plan["rationale"], "features": ids, "why": why, "status": "building", "started": now(), "job": id }))?;
        for fid in &ids {
            store::update_feature(slug, fid, &json!({ "status": "building", "version": version }))?;
        }
        let me = self.clone();
        let (jid, slug) = (id.clone(), slug.to_string());
        std::thread::spawn(move || {
            let r = me.build_steps(&jid, &slug, &name, &codebase, &version, &title, &ids);
            match r {
                Ok(()) => {
                    me.step(&jid, &format!("{version} released"));
                    me.finish(&jid, "done", Some(json!({ "version": version })));
                }
                Err(_) if me.is_cancelled(&jid) => {}
                Err(e) => {
                    me.error(&jid, e);
                    let _ = store::upsert_version(&slug, &json!({ "version": version, "status": "failed" }));
                    for fid in &ids {
                        if store::find_feature(&slug, fid).is_some_and(|f| str_of(&f, "status") == "building") {
                            let _ = store::update_feature(&slug, fid, &json!({ "status": "next" }));
                        }
                    }
                    me.finish(&jid, "failed", None);
                }
            }
        });
        Ok(id)
    }

    #[allow(clippy::too_many_arguments)]
    fn build_steps(&self, id: &str, slug: &str, name: &str, codebase: &Path, version: &str, title: &str, ids: &[String]) -> R<()> {
        let settings = store::get_settings();
        let film_dir = PathBuf::from(str_of(&settings, "filmsRoot")).join(slug);
        let pdir = store::project_dir(slug)?;
        let make_videos = settings["makeVideos"].as_bool().unwrap_or(true);
        let push_after = settings["pushAfterRelease"].as_bool().unwrap_or(true);
        let minutes = settings["videoMinutes"].as_f64().map_or("6".into(), |m| m.to_string());
        for (i, fid) in ids.iter().enumerate() {
            let Some(f) = store::find_feature(slug, fid) else { continue };
            let ftitle = str_of(&f, "title");
            let mut thread_context = String::new();
            if let Some(t) = f["thread"].as_str() {
                let tfile = store::threads_dir(slug)?.join(format!("{t}.md"));
                if tfile.exists() {
                    thread_context = format!("The research thread that led to it is {}; read it for context.", tfile.display());
                }
            }
            let source = &f["source"];
            let others: Vec<String> = ids
                .iter()
                .filter(|x| *x != fid)
                .map(|x| format!("{x} {}", store::find_feature(slug, x).map(|y| str_of(&y, "title")).unwrap_or_default()))
                .collect();
            let mut vars: HashMap<&str, String> = HashMap::from([
                ("project", name.to_string()),
                ("version", version.to_string()),
                ("versionTitle", title.to_string()),
                ("featureId", fid.clone()),
                ("featureTitle", ftitle.clone()),
                ("featureBody", str_of(&f, "body")),
                ("featureSource", if str_of(source, "url").is_empty() { String::new() } else { format!("Source it came from: {} {}", str_of(source, "title"), str_of(source, "url")) }),
                ("threadContext", thread_context),
                ("otherFeatures", if others.is_empty() { "none".into() } else { others.join("; ") }),
                ("codebase", path_str(codebase)),
                ("minutes", minutes.clone()),
            ]);

            // 1. implement
            self.step(id, &format!("{}/{} · implementing {fid} {ftitle}", i + 1, ids.len()));
            let before = git(codebase, &["rev-parse", "HEAD"]).out;
            let imp = self.claude(id, codebase, &fill(&prompt("implement"), &vars), None, std::slice::from_ref(&pdir))?;
            let mut head = git(codebase, &["rev-parse", "HEAD"]).out;
            if !git(codebase, &["status", "--porcelain"]).out.is_empty() {
                git(codebase, &["add", "-A"]);
                git(codebase, &["commit", "-m", &format!("feat({version}): {ftitle} [{fid}]")]);
                head = git(codebase, &["rev-parse", "HEAD"]).out;
            }
            let commit = (!head.is_empty() && head != before).then(|| head.chars().take(10).collect::<String>());
            if commit.is_none() {
                self.error(id, format!("No commit was made for {fid}; continuing."));
            }
            store::update_feature(slug, fid, &json!({ "commit": commit, "summary": imp.text.chars().take(2000).collect::<String>() }))?;

            // 2. film
            if make_videos {
                self.step(id, &format!("{}/{} · making the film for {fid}", i + 1, ids.len()));
                let file = format!("{}-{}.mp4", fid.to_lowercase(), store::slugify(&ftitle, 40));
                let output = film_dir.join("out").join(version).join(&file);
                ensure_dir(output.parent().unwrap())?;
                vars.insert("commit", commit.clone().unwrap_or_else(|| "HEAD".into()));
                vars.insert("output", path_str(&output));
                let film = self
                    .claude(id, &film_dir, &fill(&prompt("video"), &vars), None, &[codebase.to_path_buf()])
                    .and_then(|_| self.place_video(id, slug, version, &output, &file));
                match film {
                    Ok(web) => {
                        store::update_feature(slug, fid, &json!({ "video": web, "videoLocal": path_str(&output) }))?;
                    }
                    Err(e) => {
                        if self.is_cancelled(id) {
                            return Err(e);
                        }
                        self.error(id, format!("Film for {fid} failed: {e}. The code is built; you can retry the film later."));
                    }
                }
            }
            store::update_feature(slug, fid, &json!({ "status": "shipped", "shipped": now() }))?;
        }

        // 3. tag the version in the codebase
        self.step(id, &format!("Tagging {version}"));
        let tag = git(codebase, &["tag", "-a", version, "-m", &format!("{version}: {title}")]);
        if !tag.ok {
            self.error(id, format!("git tag: {}", tag.err));
        }
        let remote = git(codebase, &["remote", "get-url", "origin"]).out;
        if !remote.is_empty() && push_after {
            self.step(id, &format!("Pushing the codebase and {version} to {remote}"));
            let p = git(codebase, &["push", "origin", "HEAD", "--follow-tags"]);
            if p.ok {
                self.info(id, if !p.err.is_empty() { p.err } else if !p.out.is_empty() { p.out } else { "pushed".into() });
            } else {
                self.error(id, format!("git push: {}", p.err));
            }
        }
        store::upsert_version(
            slug,
            &json!({ "version": version, "status": "released", "released": now(), "tag": if tag.ok { json!(version) } else { Value::Null }, "repo": if remote.is_empty() { Value::Null } else { json!(remote) } }),
        )?;

        // 4. publish the project page (threads, feature store, versions, films)
        if push_after {
            self.step(id, "Publishing to your site");
            let r = publish::publish(&format!("spool: {name} {version}, {title}"), &|line| self.info(id, line))?;
            self.push(id, json!({ "t": if r["ok"] == json!(true) { "info" } else { "error" }, "text": r["message"] }));
        }
        Ok(())
    }

    /// Copies the film into the site (public/projects/<slug>/videos/<version>/), shrinking it first when
    /// it is too big for a GitHub repo (100 MB per file). Returns the film's path on the site.
    fn place_video(&self, id: &str, slug: &str, version: &str, output: &Path, name: &str) -> R<Value> {
        if !output.exists() {
            return Err(format!("the film was not found at {}", output.display()));
        }
        let dest_dir = store::media_dir(slug)?.join("videos").join(version);
        ensure_dir(&dest_dir)?;
        let size = |p: &Path| fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let mut src = output.to_path_buf();
        if size(&src) > 90 * 1024 * 1024 {
            self.info(id, "The film is over 90 MB; making a 720p copy for the site with ffmpeg.");
            let small = output.with_extension("web.mp4");
            let small_s = path_str(&small);
            let src_s = path_str(&src);
            let r = run(
                "ffmpeg",
                &["-y", "-i", &src_s, "-vf", "scale=-2:720", "-c:v", "libx264", "-crf", "30", "-preset", "veryfast", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", &small_s],
                None,
            );
            if r.ok && small.exists() {
                src = small;
            }
        }
        if size(&src) > 95 * 1024 * 1024 {
            self.error(id, format!("The film is still over 95 MB, so it stays local: {}", output.display()));
            return Ok(Value::Null);
        }
        fs::copy(&src, dest_dir.join(name)).s()?;
        Ok(json!(format!("/projects/{slug}/videos/{version}/{name}")))
    }
}

fn find_project(slug: &str) -> R<Value> {
    store::list_projects().as_array().and_then(|a| a.iter().find(|p| str_of(p, "slug") == slug).cloned()).ok_or_else(|| "No such project".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn description_body_drops_front_matter() {
        assert_eq!(description_body("---\nupdated: \"2026-12-22T10:00:00.000Z\"\n---\n\n# Shuttle\n\nA notebook that ships.\n"), "# Shuttle\n\nA notebook that ships.");
        assert_eq!(description_body("\u{feff}---\r\nupdated: \"x\"\r\n---\r\nBody\r\n"), "Body");
        assert_eq!(description_body("No front matter at all.\n\n"), "No front matter at all.");
        assert_eq!(description_body("---\nupdated: \"x\"\n---\n\n   \n"), "");
        let long = format!("---\nupdated: \"x\"\n---\n{}", "é".repeat(7000));
        let cut = description_body(&long);
        assert!(cut.ends_with('…'));
        assert_eq!(cut.chars().filter(|c| *c == 'é').count(), 6000);
    }

    #[test]
    fn v0_options() {
        let o = V0::from(&json!({ "title": "  ", "skill": "something-else", "minutes": 4 }));
        assert_eq!((o.title.as_str(), o.skill.as_str(), o.minutes.as_str(), o.film, o.push), ("First version", "story-film", "4", true, false));
        let o = V0::from(&json!({ "title": "Tiny notes", "skill": "story-film-fable", "minutes": "7.5", "film": false, "push": true }));
        assert_eq!((o.title.as_str(), o.skill.as_str(), o.minutes.as_str(), o.film, o.push), ("Tiny notes", "story-film-fable", "7.5", false, true));
    }

    #[test]
    fn v0_prompts_fill() {
        assert!(PROMPT_V0.contains("ultrathink"));
        let vars: HashMap<&str, String> = HashMap::from([("project", "Shuttle".to_string()), ("title", "First version".to_string()), ("threads", "C:\\p\\threads".to_string())]);
        let text = fill(PROMPT_V0, &vars);
        assert!(text.contains("\"v0: First version\"") && text.contains("C:\\p\\threads") && text.contains("{features}"));
        assert_eq!(default_prompts()["v0Film"].as_str(), Some(PROMPT_V0_FILM));
    }

    #[test]
    fn an_old_claude_code_is_said_plainly() {
        let api = r#"API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Claude Code 2.1.22 does not support this model; version 2.1.280 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.","details":{"error_code":"claude_code_version_too_old"}}}"#;
        let plain = plain_claude_error(api).expect("recognised");
        assert!(plain.contains("you have 2.1.22; this model needs 2.1.280 or newer"), "{plain}");
        assert!(plain.contains("winget upgrade Anthropic.ClaudeCode"));
        assert_eq!(plain_claude_error("Some other failure"), None);
    }
}
