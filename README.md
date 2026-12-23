# Shuttle

A desktop app for building apps the way you do research: read and think in **threads**, catch ideas
into a **feature store**, then let **Claude Code** build them **version by version** — and write your own
understanding of each version as you go.

Shuttle is built with [Tauri v2](https://tauri.app) (Rust + WebView2) and plain JavaScript.

## What it does

- **Projects and threads.** Each thread is a Markdown note with Claude (your own claude.ai login) and the
  web side by side. `/` links to other threads, features and references.
- **Feature store.** Copy something while reading a paper and press `Ctrl+Alt+F`: it becomes a feature.
- **References.** Leave a thread for a minute and Claude Code finds Wikipedia articles, papers (arXiv and
  conference venues), GitHub repositories and videos for what you wrote. Links are checked before they are shown.
- **Codebase.** Claude Code plans a version from the open features and builds it in your project's git
  repository. *Version 0* builds a small, complete first version. Each feature can get a teaching film
  (needs a film-making Claude Code skill; without one, versions are built without films).
- **Workbench.** Edit the codebase's files. Write a comment and press `Shift+Enter`: Claude writes the code
  that does what the comment says, right below it.
- **Code chat.** A Claude Code chat that runs in the project folder, beside your notes.
- **Experiments and data.** Write a Python experiment, run it, and keep the code, what it printed and your
  inference. Each project has a SQLite database, readable from experiments with `from shuttle import table, save`.
- **Description and understanding pages.** What the project is now, and your own words on each version.
- **PDF reader.** PDF links open in Shuttle's own reader, so you can select text and send it to a thread.
- **Team mode.** A project's pages can live in your team's Notion instead (the Notion desktop app is shown
  inside Shuttle; Notion on the web is the fallback).
- **Publish.** Threads, features, versions and films are written to `projects/<name>/` in your GitHub Pages
  site repo (`<you>.github.io`), with Astro pages from `site-template/`. Publishing is one commit and push,
  and only after you choose a site repo in Settings.

## Your data stays on your computer

Settings, chats, run logs, references, downloads and the logins of the built-in panes are kept in
`~/.shuttle` (on Windows `C:\Users\<you>\.shuttle`). Nothing is sent anywhere except to Claude (through your
own claude.ai login and Claude Code), the sites you open, and your own GitHub repository when you publish.

## Build it

Built and tested on Windows 11. You need:

- [Node.js](https://nodejs.org) (a current LTS release) and [Rust](https://rustup.rs) (stable)
- The Tauri CLI: `cargo install tauri-cli --version "^2"`
- [Claude Code](https://docs.claude.com/en/docs/claude-code), logged in once from a terminal (`claude`, then `/login`) —
  Shuttle's Claude Code features use that login
- Python 3, for experiments

```
npm install
cd src-tauri
cargo tauri build
```

The installer is written to `src-tauri/target/release/bundle/nsis/`. For development, `cargo tauri dev` in `src-tauri`.

Run a copy on throwaway data (for testing) by setting `SHUTTLE_HOME` to an empty folder first.

## A note on names

Shuttle was called *Spool* while it was being built, so a few internal names still use the old name
(the page's `window.spool` API, the `spoolpdf.localhost` reader address, `SPOOL_DB` for experiments).
They are not visible in the app.

## License

MIT — see [LICENSE](LICENSE).
