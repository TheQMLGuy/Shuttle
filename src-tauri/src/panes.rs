// The Claude pane and the web pane are real WebView2 webviews (children of the main window), laid over
// placeholders the page reserves for them. The page tells us where they go; we tell the page what they
// are showing. Every webview, the page included, gets a WebView2 accelerator hook, so Shuttle's shortcuts
// work wherever the focus is, and a capture knows which pane the selection came from.
use crate::util::*;
use serde_json::{json, Value};
use std::sync::LazyLock;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, Webview, WebviewUrl};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

pub const UI: &str = "ui";

fn webview_dir() -> std::path::PathBuf {
    data_dir().join("webview")
}

/// Sign-in popups (Google, Apple, Microsoft...) must stay real popups that keep their opener.
static AUTH_HOSTS: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)(accounts\.google\.com|appleid\.apple\.com|login\.microsoftonline\.com|github\.com/login|auth0\.com|okta\.com|login\.live\.com)").unwrap()
});

pub fn emit_ui(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit_to(tauri::EventTarget::webview(UI), event, payload);
}

/// The page itself: Shuttle's UI, filling the window. Links never navigate it away; they open outside.
pub fn ui_builder(app: &AppHandle) -> WebviewBuilder<tauri::Wry> {
    let a = app.clone();
    let b = app.clone();
    WebviewBuilder::new(UI, WebviewUrl::App("index.html".into()))
        .data_directory(webview_dir())
        .background_color(tauri::window::Color(255, 255, 255, 255))
        .auto_resize()
        .on_navigation(move |url| {
            let local = matches!(url.scheme(), "tauri" | "asset") || url.host_str().is_some_and(|h| h.ends_with("localhost"));
            if !local && matches!(url.scheme(), "http" | "https") {
                let _ = a.opener().open_url(url.as_str(), None::<&str>);
            }
            local
        })
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = b.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
}

/// The selection as Markdown, so what you send keeps its shape: tables stay tables (a row or two picked out
/// of one too), lists stay lists, code blocks, headings, bold, links, and math as its TeX. Empty when the
/// selection is plain text (then the plain text is used). Shared by the bar and the shortcut's selection.
const MD_JS: &str = r#"
  const spoolMd = (sel) => {
    try {
      if (!sel || !sel.rangeCount || sel.isCollapsed) return '';
      const box = document.createElement('div');
      for (let i = 0; i < sel.rangeCount; i++) box.appendChild(sel.getRangeAt(i).cloneContents());
      if (!box.querySelector('*')) return '';
      const SKIP = /^(SCRIPT|STYLE|BUTTON|NOSCRIPT|TEMPLATE|SVG|svg|INPUT|SELECT|TEXTAREA)$/;
      const BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|ASIDE|NAV|FIGURE|FIGCAPTION|DETAILS|SUMMARY|H[1-6]|UL|OL|LI|TABLE|THEAD|TBODY|TFOOT|TR|PRE|BLOCKQUOTE|HR|DL|DT|DD)$/;
      const isEl = (n) => n && n.nodeType === 1;
      const cls = (n, c) => isEl(n) && n.classList && n.classList.contains(c);
      const tex = (n) => { const a = n.querySelector('annotation[encoding="application/x-tex"]'); return a ? a.textContent.trim() : ''; };
      const inl = (n) => {
        if (n.nodeType === 3) return n.nodeValue.replace(/\s+/g, ' ');
        if (!isEl(n) || SKIP.test(n.tagName)) return '';
        if (cls(n, 'katex')) { const t = tex(n); return t ? '$' + t + '$' : n.textContent; }
        const kids = () => [...n.childNodes].map(inl).join('');
        switch (n.tagName) {
          case 'BR': return '\n';
          case 'STRONG': case 'B': { const k = kids(); return k.trim() ? k.replace(/^(\s*)(.*?)(\s*)$/s, '$1**$2**$3') : k; }
          case 'EM': case 'I': { const k = kids(); return k.trim() ? k.replace(/^(\s*)(.*?)(\s*)$/s, '$1*$2*$3') : k; }
          case 'CODE': { const k = n.textContent; return k ? (k.includes('`') ? '`` ' + k + ' ``' : '`' + k + '`') : ''; }
          case 'A': { const k = kids(); return k.trim() && /^https?:/i.test(n.href || '') ? '[' + k.trim() + '](' + n.href + ')' : k; }
          case 'IMG': return '';
          default: return kids();
        }
      };
      const cell = (c) => { const o = []; blocks(c, o); return o.join(' ').replace(/\n+/g, ' ').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim(); };
      const table = (rows, out) => {
        const grid = rows.map((tr) => [...tr.children].filter((c) => /^T[DH]$/.test(c.tagName)).map(cell)).filter((r) => r.length);
        if (!grid.length) return;
        const w = Math.max(...grid.map((r) => r.length));
        const line = (r) => '| ' + [...r, ...Array(w - r.length).fill('')].join(' | ') + ' |';
        out.push([line(grid[0]), '| ' + Array(w).fill('---').join(' | ') + ' |', ...grid.slice(1).map(line)].join('\n'));
      };
      const list = (items, ordered, indent, start) => {
        const lines = [];
        let n = start || 1;
        for (const li of items) {
          let text = '';
          const subs = [];
          const bullet = ordered ? n++ + '.' : '-';
          const inner = indent + ' '.repeat(bullet.length + 1);
          for (const c of li.childNodes) {
            if (isEl(c) && (c.tagName === 'UL' || c.tagName === 'OL')) subs.push(list([...c.children].filter((x) => x.tagName === 'LI'), c.tagName === 'OL', inner, +c.getAttribute('start') || 1));
            else if (isEl(c) && BLOCK.test(c.tagName)) { const o = []; block(c, o); text += (text ? ' ' : '') + o.join(' '); }
            else text += inl(c);
          }
          lines.push(indent + bullet + ' ' + text.replace(/\s+/g, ' ').trim(), ...subs);
        }
        return lines.join('\n');
      };
      const block = (e, out) => {
        const t = e.tagName;
        if (SKIP.test(t)) return;
        if (cls(e, 'katex-display')) { const x = tex(e); if (x) out.push('$$\n' + x + '\n$$'); return; }
        if (/^H[1-6]$/.test(t)) { const s = [...e.childNodes].map(inl).join('').trim(); if (s) out.push('#'.repeat(Math.min(+t[1] + 1, 4)) + ' ' + s); return; }
        if (t === 'HR') return out.push('---');
        if (t === 'PRE') {
          const lang = ((e.querySelector('code') || e).className.match(/language-([\w+-]+)/) || [])[1] || '';
          return out.push('```' + lang + '\n' + e.textContent.replace(/\n$/, '') + '\n```');
        }
        if (t === 'UL' || t === 'OL') return out.push(list([...e.children].filter((x) => x.tagName === 'LI'), t === 'OL', '', +e.getAttribute('start') || 1));
        if (t === 'TABLE') return table([...e.querySelectorAll('tr')], out);
        if (t === 'BLOCKQUOTE') { const o = []; blocks(e, o); if (o.length) out.push(o.join('\n\n').split('\n').map((l) => '> ' + l).join('\n')); return; }
        blocks(e, out);
      };
      // a container's children: runs of inline content become paragraphs; runs of table rows (a part
      // of a table was selected) become one table; runs of list items one list
      const blocks = (n, out) => {
        let line = '';
        const flush = () => { const s = line.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim(); if (s) out.push(s); line = ''; };
        const kids = [...n.childNodes];
        for (let i = 0; i < kids.length; i++) {
          const c = kids[i];
          if (isEl(c) && /^(THEAD|TBODY|TFOOT|TR)$/.test(c.tagName)) {
            flush();
            const rows = [];
            for (; i < kids.length && (!isEl(kids[i]) || /^(THEAD|TBODY|TFOOT|TR)$/.test(kids[i].tagName)); i++) if (isEl(kids[i])) rows.push(...(kids[i].tagName === 'TR' ? [kids[i]] : kids[i].querySelectorAll('tr')));
            i--;
            table(rows, out);
          } else if (isEl(c) && c.tagName === 'LI') {
            flush();
            const items = [];
            for (; i < kids.length && (!isEl(kids[i]) || kids[i].tagName === 'LI'); i++) if (isEl(kids[i])) items.push(kids[i]);
            i--;
            out.push(list(items, false, '', 1));
          } else if (isEl(c) && (BLOCK.test(c.tagName) || cls(c, 'katex-display'))) { flush(); block(c, out); }
          else line += inl(c);
        }
        flush();
      };
      const out = [];
      blocks(box, out);
      return out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
    } catch (e) { return ''; }
  };
"#;

/// Runs in every page of the AI and web panes: selecting text shows a small bar that sends it on. A pane
/// page gets no access to Shuttle: the bar hands the text over by asking for a popup at a reserved address
/// (spool.invalid never resolves) carrying a key only this script knows, and Shuttle refuses the popup.
const SELECT_JS: &str = r#"(() => {
  if (window.top !== window) return;
  const KEY = '__KEY__', KIND = '__KIND__';
  // A PDF in Edge's own viewer keeps its text away from page scripts, so nothing here could see what you
  // select. It opens in Shuttle's reader instead (reader.rs), where its text is real text. #spool-native opts out.
  if (KIND === 'web' && document.contentType === 'application/pdf' && /^(https?|file):$/.test(location.protocol) && !/spool-native/.test(location.hash)) {
    location.replace('__READER__' + encodeURIComponent(location.href));
    return;
  }
  // In the reader, what you select belongs to the PDF it shows (its address, and its lines joined again).
  const READER = location.origin === '__ORIGIN__';
  const pageUrl = () => (READER && new URLSearchParams(location.search).get('url')) || location.href;
  const unwrap = (t) => t.replace(/(\p{L})-\s*\n\s*(?=\p{Ll})/gu, '$1').replace(/\s*\n\s*/g, ' ').trim();
__MD__
  const openWin = window.open.bind(window);
  const ACTIONS = KIND === 'ai'
    ? [['notes', 'To notes', 'Ctrl+Shift+Q'], ['feature', 'To a feature', '']]
    : KIND === 'notion'
    ? [['ask', 'Ask AI', 'Ctrl+Shift+A'], ['feature', 'To a feature', '']]
    : [['ask', 'Ask AI', 'Ctrl+Shift+A'], ['notes', 'To notes', 'Ctrl+Shift+Q'], ['both', 'AI + notes', 'Ctrl+Shift+B'], ['feature', 'To a feature', '']];
  // then "Search:" with a choice of where
  ACTIONS.push(['|', 'Search:', ''], ['search', 'Web', 'Ctrl+Shift+E'], ['wiki', 'Wikipedia', ''], ['paper', 'Paper', ''], ['github', 'GitHub', ''], ['youtube', 'YouTube', ''], ['books', 'Books', '']);
  const CSS = `
    .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 2px; padding: 4px; background: #fff; border-radius: 8px; max-width: calc(100vw - 24px); box-sizing: border-box;
      box-shadow: rgba(15,15,15,.05) 0 0 0 1px, rgba(15,15,15,.1) 0 3px 6px, rgba(15,15,15,.2) 0 9px 24px;
      font: 13px/1.2 'Segoe UI Variable Text', 'Segoe UI', system-ui, sans-serif; color: #37352f; }
    button { all: unset; cursor: pointer; padding: 6px 10px; border-radius: 5px; white-space: nowrap; }
    button:hover { background: rgba(55,53,47,.08); }
    button + button { box-shadow: -1px 0 0 #ebebea; }
    .lbl { padding: 6px 2px 6px 10px; color: #91918e; border-left: 1px solid #ebebea; margin-left: 2px; white-space: nowrap; }
    .lbl + button { box-shadow: none; }`;
  let host = null;
  const build = () => {
    host = document.createElement('spool-select');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:0;top:0;display:none;';
    const root = host.attachShadow({ mode: 'closed' });
    try { const sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); root.adoptedStyleSheets = [sheet]; } catch (e) {}
    const bar = document.createElement('div');
    bar.className = 'bar';
    for (const [kind, label, keys] of ACTIONS) {
      if (kind === '|') {
        const l = document.createElement('span');
        l.className = 'lbl';
        l.textContent = label;
        bar.appendChild(l);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.title = keys ? label + ' (' + keys + ')' : label;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); send(kind); });
      bar.appendChild(b);
    }
    root.appendChild(bar);
  };
  const selected = () => { const s = getSelection(); return s && !s.isCollapsed && s.rangeCount ? s : null; };
  const inField = (n) => {
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return !!(el && el.closest && el.closest('input, textarea, [contenteditable]:not([contenteditable="false"])'));
  };
  const hide = () => { if (host) host.style.display = 'none'; };
  const show = () => {
    const s = selected();
    const text = s ? String(s).trim() : '';
    if (!text || inField(s.anchorNode)) return hide();
    const r = s.getRangeAt(s.rangeCount - 1).getBoundingClientRect();
    if (!r.width && !r.height) return hide();
    if (!host) build();
    if (!host.isConnected) document.documentElement.appendChild(host);
    host.style.display = 'block';
    const w = host.offsetWidth, h = host.offsetHeight;
    let y = r.bottom + 8;
    if (y + h > innerHeight - 6) y = r.top - h - 8;
    host.style.left = Math.max(6, Math.min(innerWidth - w - 6, r.left + r.width / 2 - w / 2)) + 'px';
    host.style.top = Math.max(6, y) + 'px';
  };
  const send = (kind) => {
    const s = selected();
    let text = s ? String(s).trim() : '';
    hide();
    if (!text) return;
    let md = spoolMd(s);
    if (READER) { text = unwrap(text); md = ''; }
    const q = new URLSearchParams({ key: KEY, kind, text: text.slice(0, 20000), md: md.length <= 60000 ? md : '', title: document.title.slice(0, 300), url: pageUrl().slice(0, 2000) });
    openWin('https://spool.invalid/send?' + q, '_blank');
  };
  const ours = (e) => !!host && e.composedPath().includes(host);
  document.addEventListener('mousedown', (e) => { if (!ours(e)) hide(); }, true);
  document.addEventListener('mouseup', (e) => { if (!ours(e)) setTimeout(show, 0); }, true);
  document.addEventListener('keyup', (e) => { if (e.key === 'Shift') setTimeout(show, 0); }, true);
  document.addEventListener('selectionchange', () => { if (!selected()) hide(); });
  addEventListener('scroll', hide, true);
  addEventListener('resize', hide);
  addEventListener('blur', hide);
})()"#;

/// A key for this run of Shuttle: the selection bar's hand-offs carry it, so a page cannot fake one.
static KEY: LazyLock<String> = LazyLock::new(|| {
    use std::hash::{BuildHasher, Hasher};
    (0..2u8)
        .map(|i| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) + i as u128);
            format!("{:016x}", h.finish())
        })
        .collect()
});

fn select_script(label: &str) -> String {
    let kind = match pane_kind(label) {
        "web" => "web",
        "notion" => "notion",
        _ => "ai",
    };
    SELECT_JS
        .replace("__MD__", MD_JS)
        .replace("__KEY__", &KEY)
        .replace("__KIND__", kind)
        .replace("__READER__", &format!("{}/view?url=", crate::reader::ORIGIN))
        .replace("__ORIGIN__", crate::reader::ORIGIN)
}

/// The selection bar in a pane sent its text on: to notes (a quote), to the AI, or to a web search.
fn sent_from_bar(app: &AppHandle, label: &str, url: &tauri::Url) {
    let q: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
    if q.get("key").map(String::as_str) != Some(KEY.as_str()) {
        return; // not Shuttle's bar
    }
    let kind = match q.get("kind").map(String::as_str) {
        Some("notes") => "quote",
        Some("ask") => "ask",
        Some("both") => "both",
        Some("search") => "search",
        Some("wiki") => "wiki",
        Some("paper" | "arxiv") => "paper",
        Some("github") => "github",
        Some("youtube") => "youtube",
        Some("books") => "books",
        Some("feature") => "featurenote",
        _ => return,
    };
    let get = |k: &str| q.get(k).cloned().unwrap_or_default();
    emit_ui(app, "capture", json!({ "kind": kind, "text": get("text").trim(), "md": get("md").trim(), "url": real_url(&get("url")), "title": get("title"), "from": pane_kind(label) }));
}

/// The address a page stands for: the reader's own address stands for the PDF it shows.
pub fn real_url(url: &str) -> String {
    let prefix = format!("{}/view?", crate::reader::ORIGIN);
    if let Some(q) = url.strip_prefix(&prefix) {
        if let Some((_, v)) = tauri::Url::parse(&format!("http://x/?{q}")).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == "url").map(|(k, v)| (k.into_owned(), v.into_owned()))) {
            return v;
        }
    }
    url.to_string()
}

/// Puts text at the end of the chat page's message box (claude.ai's editor, or any text box), without
/// sending it: the question is yours to add. Says "ok", or "none" while the page has no box yet.
const INSERT_JS: &str = r#"((text) => {
  const shown = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 60 && r.height > 12 && cs.visibility !== 'hidden' && cs.display !== 'none'; };
  let el = null;
  for (const q of ['div.ProseMirror[contenteditable="true"]', '[contenteditable="true"][role="textbox"]', 'textarea', '[contenteditable="true"]']) {
    const all = [...document.querySelectorAll(q)].filter(shown);
    if (all.length) { el = all[all.length - 1]; break; }
  }
  if (!el) return 'none';
  el.focus();
  if (el.tagName === 'TEXTAREA') {
    const v = el.value;
    const add = (v.trim() ? (v.endsWith('\n\n') ? '' : v.endsWith('\n') ? '\n' : '\n\n') : '') + text;
    el.setSelectionRange(v.length, v.length);
    if (!document.execCommand('insertText', false, add)) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v + add);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return 'ok';
  }
  const s = getSelection();
  s.selectAllChildren(el);
  s.collapseToEnd();
  const add = (el.innerText.trim() ? '\n\n' : '') + text;
  const dt = new DataTransfer();
  dt.setData('text/plain', add);
  // a paste keeps the lines as lines; an editor that takes it cancels the event
  if (el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))) document.execCommand('insertText', false, add);
  return 'ok';
})"#;

fn pane_builder(app: &AppHandle, label: &str, url: tauri::Url) -> WebviewBuilder<tauri::Wry> {
    let (a1, a2, a3, a4, a5) = (app.clone(), app.clone(), app.clone(), app.clone(), app.clone());
    let (l1, l5) = (label.to_string(), label.to_string());
    let web = pane_kind(label) == "web";
    // a web pane opened on a PDF opens on the reader
    let url = if web && crate::reader::is_pdf_address(&url) { crate::reader::view_url(url.as_str()).parse().unwrap_or(url) } else { url };
    WebviewBuilder::new(label, WebviewUrl::External(url))
        .data_directory(webview_dir())
        .focused(false)
        .zoom_hotkeys_enabled(true)
        .initialization_script(select_script(label))
        // A PDF opens in Shuttle's reader (reader.rs): there selecting its text shows the selection bar.
        .on_navigation(move |url| {
            if !web || !crate::reader::is_pdf_address(url) {
                return true;
            }
            let (app, label, to) = (a5.clone(), l5.clone(), crate::reader::view_url(url.as_str()));
            tauri::async_runtime::spawn(async move {
                if let (Some(wv), Ok(u)) = (app.get_webview(&label), to.parse()) {
                    let _ = wv.navigate(u);
                }
            });
            false
        })
        .on_new_window(move |url, features| {
            if url.host_str() == Some("spool.invalid") {
                sent_from_bar(&a1, &l1, &url);
                return NewWindowResponse::Deny;
            }
            if AUTH_HOSTS.is_match(url.as_str()) || features.size().is_some() {
                return NewWindowResponse::Allow;
            }
            // Everything else (links Claude cites, target=_blank links) opens as a tab in the web pane.
            emit_ui(&a1, "web:open", json!({ "url": url.as_str(), "from": l1 }));
            NewWindowResponse::Deny
        })
        // A file downloaded here is kept by Shuttle (~/.spool/downloads) and handed to the page, which puts a
        // link to it in your notes.
        .on_download(move |wv, ev| {
            match ev {
                tauri::webview::DownloadEvent::Requested { url, destination } => {
                    let suggested = destination
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .filter(|n| !n.is_empty())
                        .or_else(|| url.path_segments().and_then(|mut s| s.next_back().map(str::to_string)).filter(|n| !n.is_empty()))
                        .unwrap_or_else(|| "download".into());
                    *destination = crate::data::download_target(&suggested);
                    eprintln!("download: {} -> {}", url.as_str().chars().take(120).collect::<String>(), destination.display());
                }
                tauri::webview::DownloadEvent::Finished { url, path, success } => {
                    let p = path.unwrap_or_default();
                    eprintln!("download finished: ok={success} {}", p.display());
                    if success && p.exists() {
                        crate::data::record_download(url.as_str(), &p);
                    }
                    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                    emit_ui(&a4, "download", json!({ "url": url.as_str(), "path": crate::util::path_str(&p), "name": name, "ok": success && p.exists(), "from": pane_kind(wv.label()) }));
                }
                _ => {}
            }
            true
        })
        .on_document_title_changed(move |wv, title| {
            emit_ui(&a2, "pane:state", json!({ "label": wv.label(), "title": title }));
        })
        .on_page_load(move |wv, p| {
            let loading = matches!(p.event(), PageLoadEvent::Started);
            emit_ui(&a3, "pane:state", json!({ "label": wv.label(), "url": p.url().as_str(), "loading": loading }));
            // a PDF whose address did not say so: to the reader once it has loaded (if the page script could not)
            if !loading && web && matches!(p.url().scheme(), "http" | "https" | "file") && !p.url().fragment().is_some_and(|f| f.contains("spool-native")) {
                let to = crate::reader::view_url(p.url().as_str());
                let _ = wv.eval(format!("document.contentType === 'application/pdf' && location.replace({})", serde_json::to_string(&to).unwrap_or_default()));
            }
        })
}

fn arg_f(args: &Value, k: &str) -> f64 {
    args[k].as_f64().unwrap_or(0.0)
}
fn rect(args: &Value) -> Rect {
    Rect {
        position: LogicalPosition::new(arg_f(args, "x"), arg_f(args, "y")).into(),
        size: LogicalSize::new(arg_f(args, "w").max(1.0), arg_f(args, "h").max(1.0)).into(),
    }
}
fn get(app: &AppHandle, label: &str) -> R<Webview> {
    app.get_webview(label).ok_or_else(|| format!("no pane {label}"))
}

/// Everything the page asks of the panes.
pub async fn op(app: AppHandle, op: String, label: String, args: Value) -> R<Value> {
    if op == "prune" {
        // a page that no longer knows its Notion view lets the Notion app's window go too
        if !args["keep"].as_array().is_some_and(|k| k.iter().any(|l| l == "notion")) {
            crate::notionapp::release();
        }
        return Ok(prune(&app, &args));
    }
    if label == UI || label.is_empty() {
        return Err("not a pane".into());
    }
    // a Team page's Notion: the Notion app when it serves it (notionapp.rs), else the web view below
    if label == "notion" {
        if let Some(v) = crate::notionapp::op(&app, &op, &args).await? {
            return Ok(v);
        }
    }
    match op.as_str() {
        "open" => {
            if app.get_webview(&label).is_some() {
                return Ok(json!(false));
            }
            let url: tauri::Url = str_of(&args, "url").parse().s()?;
            let window = app.get_window("main").ok_or("no window")?;
            let r = rect(&args);
            let wv = window.add_child(pane_builder(&app, &label, url), r.position, r.size).s()?;
            if args["visible"] != json!(true) {
                wv.hide().s()?;
            }
            native::install(&app, &wv);
            Ok(json!(true))
        }
        "bounds" => {
            get(&app, &label)?.set_bounds(rect(&args)).s()?;
            Ok(Value::Null)
        }
        "show" => {
            get(&app, &label)?.show().s()?;
            Ok(Value::Null)
        }
        "hide" => {
            get(&app, &label)?.hide().s()?;
            Ok(Value::Null)
        }
        "navigate" => {
            get(&app, &label)?.navigate(str_of(&args, "url").parse().s()?).s()?;
            Ok(Value::Null)
        }
        "reload" => {
            get(&app, &label)?.reload().s()?;
            Ok(Value::Null)
        }
        "back" | "forward" => {
            native::history(&get(&app, &label)?, op == "back");
            Ok(Value::Null)
        }
        "focus" => {
            get(&app, &label)?.set_focus().s()?;
            Ok(Value::Null)
        }
        "close" => {
            if let Some(wv) = app.get_webview(&label) {
                wv.close().s()?;
            }
            Ok(Value::Null)
        }
        "devtools" => {
            get(&app, &label)?.open_devtools();
            Ok(Value::Null)
        }
        "selection" => Ok(selection(&app, &label).await),
        "insert" => {
            // the pane may have been opened a moment ago, and its page may still be loading
            let js = format!("{INSERT_JS}({})", serde_json::to_string(&str_of(&args, "text")).s()?);
            for _ in 0..40 {
                if let Some(wv) = app.get_webview(&label) {
                    if native::script(&wv, &js).await.as_deref() == Some("\"ok\"") {
                        let _ = wv.set_focus();
                        return Ok(json!(true));
                    }
                }
                tokio::time::sleep(Duration::from_millis(400)).await;
            }
            Ok(json!(false))
        }
        _ => Err(format!("unknown pane op {op}")),
    }
}

/// Closes the pane views in Shuttle's window that the page does not list in args.keep. A view outlives the
/// page that made it (a reload of the page forgets it), and a forgotten view would float over the page.
/// Only the main window's own views: sign-in popups are windows of their own and are left alone.
fn prune(app: &AppHandle, args: &Value) -> Value {
    let keep: Vec<&str> = args["keep"].as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
    let mut closed = vec![];
    if let Some(w) = app.get_window("main") {
        for wv in w.webviews() {
            let label = wv.label().to_string();
            if label != UI && !keep.contains(&label.as_str()) && wv.close().is_ok() {
                closed.push(label);
            }
        }
    }
    json!(closed)
}

/// What is selected in a pane, with its page's url and title. PDFs keep their selection out of reach of
/// page scripts, so when the page reports nothing we ask the page to copy and read the clipboard.
pub async fn selection(app: &AppHandle, label: &str) -> Value {
    let Some(wv) = app.get_webview(label) else { return json!({ "text": "", "url": "", "title": "" }) };
    let mut v = native::script(&wv, &native::SELECTION_JS.replace("__MD__", MD_JS)).await.and_then(|s| serde_json::from_str::<Value>(&s).ok()).unwrap_or(json!({}));
    if !v.is_object() {
        v = json!({});
    }
    if v["url"].as_str().unwrap_or("").is_empty() {
        v["url"] = json!(wv.url().map(|u| u.to_string()).unwrap_or_default());
    }
    if str_of(&v, "text").trim().is_empty() {
        let clip = app.clipboard();
        let saved = clip.read_text().unwrap_or_default();
        let _ = clip.write_text(String::new());
        native::copy(&wv);
        tokio::time::sleep(Duration::from_millis(260)).await;
        let copied = clip.read_text().unwrap_or_default();
        let _ = clip.write_text(saved);
        v["text"] = json!(copied.trim());
    }
    json!({ "text": str_of(&v, "text").trim(), "url": real_url(&str_of(&v, "url")), "title": str_of(&v, "title") })
}

// ---------- shortcuts ----------
#[derive(Clone, Copy)]
enum Action {
    Cmd(&'static str),
    Capture(&'static str),
    Reload,
    Back,
    Forward,
    DevTools,
}

const VK_LEFT: u32 = 0x25;
const VK_RIGHT: u32 = 0x27;
const VK_F5: u32 = 0x74;
const VK_F12: u32 = 0x7B;
const VK_OEM_COMMA: u32 = 0xBC;
const VK_OEM_5: u32 = 0xDC; // backslash

fn lookup(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<Action> {
    use Action::*;
    let key = char::from_u32(vk).filter(|c| c.is_ascii_alphanumeric());
    match (ctrl, shift, alt) {
        (true, false, false) => match (key, vk) {
            (Some('N'), _) => Some(Cmd("new-thread")),
            (Some('K'), _) => Some(Cmd("switcher")),
            (Some('T'), _) => Some(Cmd("web-new-tab")),
            (Some('W'), _) => Some(Cmd("web-close-tab")),
            (Some('L'), _) => Some(Cmd("web-address")),
            (Some('R'), _) => Some(Reload),
            (_, VK_OEM_COMMA) => Some(Cmd("settings")),
            (_, VK_OEM_5) => Some(Cmd("toggle-sidebar")),
            _ => None,
        },
        (true, true, false) => match key {
            Some('P') => Some(Cmd("publish")),
            Some('F') => Some(Capture("feature")),
            Some('Q') => Some(Capture("quote")),
            Some('A') => Some(Capture("ask")),
            Some('B') => Some(Capture("both")),
            Some('E') => Some(Capture("search")),
            Some('S') => Some(Capture("source")),
            Some('1') => Some(Cmd("toggle-claude")),
            Some('2') => Some(Cmd("toggle-web")),
            Some('3') => Some(Cmd("toggle-note")),
            _ => None,
        },
        (false, false, true) => match vk {
            VK_LEFT => Some(Back),
            VK_RIGHT => Some(Forward),
            _ => None,
        },
        (false, false, false) => match vk {
            VK_F5 => Some(Reload),
            VK_F12 => Some(DevTools),
            _ => None,
        },
        _ => None,
    }
}

fn pane_kind(label: &str) -> &'static str {
    match label {
        "claude" => "claude",
        "indus" => "indus",
        "notion" => "notion",
        _ => "web",
    }
}

/// Runs a shortcut that was pressed while `label` had the focus.
fn dispatch(app: &AppHandle, label: &str, action: Action) {
    let in_pane = label != UI;
    let focus_ui = |app: &AppHandle| {
        if let Some(ui) = app.get_webview(UI) {
            let _ = ui.set_focus();
        }
    };
    match action {
        // Reload / history / devtools act on the pane you are in; from the page they mean the web pane.
        Action::Reload | Action::Back | Action::Forward if !in_pane => {
            let name = match action {
                Action::Reload => "reload-pane",
                Action::Back => "back",
                _ => "forward",
            };
            emit_ui(app, "cmd", json!(name));
        }
        Action::Reload => {
            if let Some(wv) = app.get_webview(label) {
                let _ = wv.reload();
            }
        }
        Action::Back | Action::Forward => {
            if let Some(wv) = app.get_webview(label) {
                native::history(&wv, matches!(action, Action::Back));
            }
        }
        Action::DevTools => {
            if let Some(wv) = app.get_webview(label) {
                wv.open_devtools();
            }
        }
        Action::Cmd(name) => {
            if in_pane {
                focus_ui(app);
            }
            emit_ui(app, "cmd", json!(name));
        }
        Action::Capture(kind) => {
            if !in_pane {
                emit_ui(app, "capture", json!({ "kind": kind, "text": "", "url": "", "title": "", "from": "app" }));
                return;
            }
            let (app, label) = (app.clone(), label.to_string());
            tauri::async_runtime::spawn(async move {
                let sel = if kind == "source" {
                    let wv = app.get_webview(&label);
                    let url = real_url(&wv.as_ref().and_then(|w| w.url().ok()).map(|u| u.to_string()).unwrap_or_default());
                    let title = match wv {
                        Some(w) => native::script(&w, "document.title").await.and_then(|s| serde_json::from_str::<String>(&s).ok()).unwrap_or_default(),
                        None => String::new(),
                    };
                    json!({ "text": "", "url": url, "title": title })
                } else {
                    selection(&app, &label).await
                };
                if kind == "feature" {
                    focus_ui(&app);
                }
                emit_ui(&app, "capture", json!({ "kind": kind, "text": sel["text"], "url": sel["url"], "title": sel["title"], "from": pane_kind(&label) }));
            });
        }
    }
}

/// From anywhere on the PC (Ctrl+Alt+F): put what you copied into the feature store.
pub fn capture_clipboard(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    if let Some(ui) = app.get_webview(UI) {
        let _ = ui.set_focus();
    }
    let text = app.clipboard().read_text().unwrap_or_default();
    emit_ui(app, "capture", json!({ "kind": "feature", "text": text.trim(), "url": "", "title": "", "from": "clipboard" }));
}

// ---------- WebView2 (COM) ----------
#[cfg(windows)]
pub mod native {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::*;
    use windows::core::HSTRING;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};

    /// The selected text of the page (or of a same-origin frame, or of a focused text field).
    pub const SELECTION_JS: &str = r#"(() => {
__MD__
      const pick = (w) => {
        try { const s = String(w.getSelection ? w.getSelection() : ''); if (s.trim()) return s; } catch (e) {}
        try { for (let i = 0; i < w.frames.length; i++) { const r = pick(w.frames[i]); if (r) return r; } } catch (e) {}
        return '';
      };
      let text = pick(window);
      const a = document.activeElement;
      if (!text && a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|url|email)$/.test(a.type)))) {
        try { text = a.value.slice(a.selectionStart, a.selectionEnd); } catch (e) {}
      }
      let md = '';
      try { const s = window.getSelection(); if (text && String(s) === text) md = spoolMd(s); } catch (e) {}
      // Shuttle's PDF reader: the PDF's lines joined again
      if (location.origin === 'http://spoolpdf.localhost') { text = text.replace(/(\p{L})-\s*\n\s*(?=\p{Ll})/gu, '$1').replace(/\s*\n\s*/g, ' ').trim(); md = ''; }
      return { text, md, url: location.href, title: document.title };
    })()"#;

    fn down(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(vk as i32) as u16 & 0x8000) != 0 }
    }

    /// Runs a script in the page and returns its JSON result.
    pub async fn script(wv: &Webview, js: &str) -> Option<String> {
        let js = HSTRING::from(js);
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        let tx = std::sync::Mutex::new(Some(tx));
        wv.with_webview(move |pw| unsafe {
            let Ok(core) = pw.controller().CoreWebView2() else { return };
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |_, res| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(res);
                }
                Ok(())
            }));
            let _ = core.ExecuteScript(&js, &handler);
        })
        .ok()?;
        tokio::time::timeout(Duration::from_millis(1500), rx).await.ok()?.ok()
    }

    /// Ctrl+C sent through the DevTools protocol, which reaches the PDF viewer too.
    pub fn copy(wv: &Webview) {
        let _ = wv.with_webview(|pw| unsafe {
            let Ok(core) = pw.controller().CoreWebView2() else { return };
            for kind in ["keyDown", "keyUp"] {
                let params = json!({ "type": kind, "modifiers": 2, "key": "c", "code": "KeyC", "windowsVirtualKeyCode": 67, "commands": if kind == "keyDown" { json!(["copy"]) } else { json!([]) } });
                let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
                let _ = core.CallDevToolsProtocolMethod(&HSTRING::from("Input.dispatchKeyEvent"), &HSTRING::from(params.to_string()), &done);
            }
        });
    }

    pub fn history(wv: &Webview, back: bool) {
        let _ = wv.with_webview(move |pw| unsafe {
            let Ok(core) = pw.controller().CoreWebView2() else { return };
            let _ = if back { core.GoBack() } else { core.GoForward() };
        });
    }

    /// Shortcuts for every webview; for the panes also the address (single-page apps like claude.ai
    /// change it without loading a page) and the favicon.
    pub fn install(app: &AppHandle, wv: &Webview) {
        let label = wv.label().to_string();
        let app = app.clone();
        let _ = wv.with_webview(move |pw| unsafe {
            let controller = pw.controller();
            let (a, l) = (app.clone(), label.clone());
            let keys = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let Some(action) = lookup(vk, down(VK_CONTROL.0), down(VK_SHIFT.0), down(VK_MENU.0)) else { return Ok(()) };
                args.SetHandled(true)?;
                let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                args.PhysicalKeyStatus(&mut status)?;
                if !status.WasKeyDown.as_bool() {
                    dispatch(&a, &l, action);
                }
                Ok(())
            }));
            let mut token = 0i64;
            let _ = controller.add_AcceleratorKeyPressed(&keys, &mut token);

            if label == UI {
                return;
            }
            let Ok(core) = controller.CoreWebView2() else { return };
            let (a, l) = (app.clone(), label.clone());
            let source = SourceChangedEventHandler::create(Box::new(move |sender, _| {
                if let Some(core) = sender {
                    let mut uri = windows::core::PWSTR::null();
                    if core.Source(&mut uri).is_ok() {
                        emit_ui(&a, "pane:state", json!({ "label": l, "url": take_pwstr(uri) }));
                    }
                }
                Ok(())
            }));
            let _ = core.add_SourceChanged(&source, &mut token);
            if let Ok(core15) = windows::core::Interface::cast::<ICoreWebView2_15>(&core) {
                let (a, l) = (app.clone(), label.clone());
                let fav = FaviconChangedEventHandler::create(Box::new(move |sender, _| {
                    if let Some(core) = sender.and_then(|s| windows::core::Interface::cast::<ICoreWebView2_15>(&s).ok()) {
                        let mut uri = windows::core::PWSTR::null();
                        if core.FaviconUri(&mut uri).is_ok() {
                            emit_ui(&a, "pane:state", json!({ "label": l, "favicon": take_pwstr(uri) }));
                        }
                    }
                    Ok(())
                }));
                let _ = core15.add_FaviconChanged(&fav, &mut token);
            }
        });
    }
}
