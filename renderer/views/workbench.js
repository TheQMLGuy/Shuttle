// The workbench: the files of a project's codebase, which you build your own way, comment by comment.
// Write a comment, press Shift+Enter, and Claude writes the code for it right below (code.js); Ctrl+Z
// takes it back. Files save as you type (and on Ctrl+S, on leaving the page, when the window loses
// focus); the last file you opened comes back next time (localStorage, per project).
import '../workbench.css';
import { h, icon, clear, modal, toast, confirmBox, promptBox } from '../ui.js';
import { app, api } from '../app.js';
import { createCodeEditor, commentMark } from '../code.js';

const LANGS = {
  py: 'Python', js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', rs: 'Rust', html: 'HTML', css: 'CSS', md: 'Markdown',
  sh: 'Shell', json: 'JSON', c: 'C', h: 'C', cpp: 'C++', java: 'Java', go: 'Go',
};
/** The language of a file, from its extension ('plain text' when unknown). */
export function langOf(path) {
  const m = /\.([^./]+)$/.exec(String(path || ''));
  return (m && LANGS[m[1].toLowerCase()]) || 'plain text';
}

const SUB = 'Build the app your own way, comment by comment: write a comment, press Shift+Enter, and Claude writes the code for it (Ctrl+Z takes it back). These are the files of the project’s codebase.';
const SAVE_MS = 800;

const memoKey = (slug) => `spool.workbench.${slug}`;
function remembered(slug) {
  try {
    return localStorage.getItem(memoKey(slug)) || '';
  } catch {
    return '';
  }
}
function remember(slug, path) {
  try {
    if (path) localStorage.setItem(memoKey(slug), path);
    else localStorage.removeItem(memoKey(slug));
  } catch {}
}
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);
const dirName = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(); // Windows folders ignore case
const sizeText = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export async function renderWorkbench(center, { slug, file }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));
  const body = h('div.wb-body');
  const page = h('div.page.wb-page', h('div.db-header', h('div.db-title', icon('pen', 26), h('h1', 'Workbench')), h('p.db-sub', SUB)), body, h('div.wb-bottom-gap'));
  center.append(h('div.page-scroll', page));

  const toCodebase = () => h('button.btn.primary', { type: 'button', onclick: () => app.go({ view: 'codebase', slug }) }, icon('code', 15), 'Open the Codebase page');
  if (!p.codebase) {
    body.append(
      h(
        'div.callout',
        h('h3', 'Choose the codebase folder first'),
        h('p', 'The workbench edits the files of this project’s codebase, and the project has no codebase folder yet. Pick one (or start a fresh one) on the Codebase page, then come back.'),
        toCodebase()
      )
    );
    return;
  }
  let listing;
  try {
    listing = await api.files.list(slug);
  } catch (e) {
    body.append(h('div.callout.warn', h('h3', 'Shuttle cannot open the codebase'), h('p', e.message), toCodebase()));
    return;
  }

  let files = listing.files || [];
  let truncated = !!listing.truncated;
  const root = listing.root;
  let cur = null; // the open file: { path, eol, saved, queued, error }
  let editor = null;
  let gone = false;
  let timer = 0;
  let saving = Promise.resolve(); // writes run one after another
  let opening = 0;
  // still the page on screen (a route change while we waited for the disk must not be overruled)
  const here = () => !gone && page.isConnected && app.route.view === 'workbench' && app.route.slug === slug;

  const fileBtn = h('button.btn.wb-file', { type: 'button', title: 'Open a file (Ctrl+P)', onclick: () => chooseFile() });
  const delBtn = h('button.btn.subtle', { type: 'button', title: 'Delete this file', onclick: () => removeFile() }, icon('trash', 15), 'Delete file');
  const saveState = h('span.save-state.wb-state');
  const hint = h('div.wb-hint');
  const editorBox = h('div.wb-editor');
  body.append(
    h(
      'div.db-toolbar.wb-toolbar',
      fileBtn,
      h('button.btn', { type: 'button', title: 'Create a file in the codebase', onclick: () => newFile() }, icon('plus', 15), 'New file'),
      delBtn,
      h('span.grow'),
      saveState,
      h('button.btn.subtle', { type: 'button', title: root, onclick: () => api.shell.open(root) }, icon('folder', 15), 'Open folder')
    ),
    hint,
    editorBox
  );

  function setState(text) {
    saveState.textContent = text;
    saveState.classList.toggle('wb-unsaved', text === 'Unsaved' || text === 'Not saved');
  }
  function drawBar() {
    clear(fileBtn).append(icon('file', 15), h('span.wb-file-path', cur ? cur.path : 'Choose a file…'), icon('chevronDown', 14));
    delBtn.disabled = !cur;
    clear(hint);
    if (!cur) return;
    const lang = langOf(cur.path);
    hint.append(
      h('span', lang === 'plain text' ? 'Plain text' : lang),
      h('span.dot', '·'),
      h('span', 'Shift+Enter on a ', h('code', commentMark(lang)), ' comment line: Claude writes the code for it'),
      h('span.dot', '·'),
      h('span', 'Ctrl+Z takes it back'),
      h('span.dot', '·'),
      h('span', 'Ctrl+S saves')
    );
  }

  // ---------- saving ----------
  const dirty = () => !!(cur && editor && editor.get() !== cur.saved);
  function stateNow() {
    if (!cur || !editor) return '';
    if (editor.get() === cur.saved) return 'Saved';
    if (cur.queued !== undefined) return 'Saving…';
    return cur.error ? 'Not saved' : 'Unsaved';
  }
  function save() {
    clearTimeout(timer);
    if (!cur || !editor) return saving;
    const target = cur;
    const text = editor.get();
    if (text === (target.queued !== undefined ? target.queued : target.saved)) {
      setState(stateNow());
      return saving;
    }
    target.queued = text;
    setState('Saving…');
    const out = target.eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text; // the file keeps its line endings
    saving = saving.then(async () => {
      try {
        await api.files.write(slug, target.path, out);
        target.saved = text;
        target.error = false;
      } catch (e) {
        target.error = true;
        toast(`Could not save ${target.path}: ${e.message}`, { kind: 'error', ms: 6000 });
      }
      if (target.queued === text) target.queued = undefined;
      if (cur === target) setState(stateNow());
    });
    return saving;
  }
  const flush = () => (dirty() ? save() : saving);
  function changed() {
    setState(cur && cur.queued !== undefined ? 'Saving…' : 'Unsaved');
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_MS);
  }

  // ---------- the open file ----------
  function showFile(r) {
    editor && editor.destroy();
    editor = null;
    clear(editorBox);
    const eol = r.text.includes('\r\n') ? '\r\n' : '\n';
    const text = eol === '\r\n' ? r.text.replace(/\r\n/g, '\n') : r.text;
    const lang = langOf(r.path);
    cur = { path: r.path, eol, saved: text, queued: undefined, error: false };
    editor = createCodeEditor(editorBox, text, {
      comments: true,
      lang,
      onChange: changed,
      onSave: () => save(),
      placeholder: `Write a comment, like  ${commentMark(lang)} read data.csv and print its first rows  then press Shift+Enter.`,
    });
    cur.saved = editor.get(); // as the editor holds it, so opening a file is not an edit
    remember(slug, r.path);
    setState('Saved');
    drawBar();
    app.go({ view: 'workbench', slug, file: r.path }, { silent: true }); // the breadcrumb names the file
    editor.focus();
  }

  function showEmpty() {
    editor && editor.destroy();
    editor = null;
    cur = null;
    setState('');
    drawBar();
    clear(editorBox).append(
      h(
        'div.empty-big.wb-empty',
        icon('file', 36),
        h('h3', files.length ? 'Pick a file, or make a new one' : 'The codebase has no files yet'),
        h(
          'p',
          files.length
            ? `Open one of its ${files.length}${truncated ? '+' : ''} files (Ctrl+P), or create one. Then write a comment and press Shift+Enter.`
            : 'Create the first one, for example src/main.py, then write a comment and press Shift+Enter.'
        ),
        h(
          'div.row',
          files.length ? h('button.btn.primary', { type: 'button', onclick: () => chooseFile() }, icon('search', 15), 'Open a file') : null,
          h(`button.btn${files.length ? '' : '.primary'}`, { type: 'button', onclick: () => newFile() }, icon('plus', 15), 'New file')
        )
      )
    );
  }

  // Opens a file (saving the one open first). `quiet`: the remembered file, which may be gone: no error then.
  async function openFile(path, { quiet = false } = {}) {
    const token = ++opening;
    await flush();
    let r;
    try {
      r = await api.files.read(slug, path);
    } catch (e) {
      if (quiet) remember(slug, '');
      else toast(e.message, { kind: 'error', ms: 6000 });
      return false;
    }
    if (token !== opening || !here()) return false;
    showFile(r);
    return true;
  }

  async function refresh() {
    try {
      const l = await api.files.list(slug);
      files = l.files || [];
      truncated = !!l.truncated;
    } catch {}
  }

  // ---------- choosing a file: a filter and the list, from the keyboard ----------
  function chooseFile() {
    if (document.querySelector('.modal-back')) return;
    const input = h('input.input.big', { placeholder: 'Find a file by name or folder…', autofocus: true, spellcheck: 'false' });
    const list = h('div.switch-list.wb-pick-list');
    const foot = h('div.wb-pick-foot');
    let sel = 0;
    let shown = [];
    let open = true;
    const m = modal({ title: 'Open a file', body: h('div.switcher', input, list, foot), width: 640, onClose: () => (open = false) });
    const pick = (f) => {
      m.close();
      openFile(f.path);
    };
    const draw = () => {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
      const q = words.join(' ');
      shown = files.filter((f) => words.every((w) => f.path.toLowerCase().includes(w)));
      if (q) {
        // names that match first, then shorter paths
        const rank = (f) => (baseName(f.path).toLowerCase().startsWith(q) ? 0 : baseName(f.path).toLowerCase().includes(q) ? 1 : 2);
        shown.sort((a, b) => rank(a) - rank(b) || a.path.length - b.path.length);
      }
      const total = shown.length;
      shown = shown.slice(0, 300);
      sel = Math.max(0, Math.min(sel, shown.length - 1));
      clear(list).append(
        shown.length
          ? shown.map((f, i) =>
              h(
                `button.switch-item.wb-pick${i === sel ? '.on' : ''}${cur && same(cur.path, f.path) ? '.wb-pick-cur' : ''}`,
                { type: 'button', title: f.path, onclick: () => pick(f), onmousemove: () => i !== sel && ((sel = i), mark()) },
                icon('file', 15),
                h('span.wb-pick-text', h('span.wb-pick-name', baseName(f.path)), dirName(f.path) ? h('span.wb-pick-dir', dirName(f.path)) : null),
                h('span.muted.wb-pick-size', sizeText(f.size))
              )
            )
          : h('p.muted.pad', files.length ? 'No file matches.' : 'The codebase has no files yet. Close this and use “New file”.')
      );
      clear(foot).append(
        `${total === files.length ? `${files.length} files` : `${total} of ${files.length} files`}${total > shown.length ? `, the first ${shown.length} shown` : ''}${truncated ? ' (the codebase has more: Shuttle lists the first 5000)' : ''}`,
        h('span.grow'),
        h('kbd', '↑'),
        h('kbd', '↓'),
        ' pick · ',
        h('kbd', 'Enter'),
        ' open'
      );
      mark();
    };
    // moves the highlight without rebuilding the list
    const mark = () => {
      [...list.children].forEach((el, i) => el.classList.toggle('on', i === sel));
      const on = list.children[sel];
      on && on.scrollIntoView && on.scrollIntoView({ block: 'nearest' });
    };
    input.addEventListener('input', () => ((sel = 0), draw()));
    input.addEventListener('keydown', (e) => {
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: 10, PageUp: -10 }[e.key];
      if (step && shown.length) {
        e.preventDefault();
        sel = Math.max(0, Math.min(shown.length - 1, sel + step));
        mark();
      } else if (e.key === 'Enter' && shown[sel]) {
        e.preventDefault();
        pick(shown[sel]);
      }
    });
    draw();
    // files Claude Code or another editor made meanwhile
    refresh().then(() => open && draw());
  }

  // ---------- new and delete ----------
  async function newFile() {
    const dir = cur ? dirName(cur.path) : '';
    const ext = (cur && /\.[^./]+$/.exec(cur.path)?.[0]) || '.py';
    const typed = await promptBox('New file', { placeholder: dir ? `${dir}/new_file${ext}` : 'src/main.py', ok: 'Create' });
    if (!typed || !here()) return;
    const path = typed.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (!path || path.endsWith('/')) return toast('Give the file a name, for example src/main.py.', { kind: 'error' });
    // a file that is already there opens instead of being emptied
    const known = files.find((f) => same(f.path, path));
    if (known) {
      toast(`${known.path} already exists: here it is.`);
      return openFile(known.path);
    }
    try {
      await api.files.read(slug, path);
      toast(`${path} already exists: here it is.`);
      return openFile(path);
    } catch (e) {
      if (!/^No such file/.test(e.message)) return toast(e.message, { kind: 'error', ms: 6000 });
    }
    try {
      await flush();
      await api.files.write(slug, path, '');
    } catch (e) {
      return toast(e.message, { kind: 'error', ms: 6000 });
    }
    await refresh();
    if (await openFile(path)) toast(`Created ${cur ? cur.path : path}`, { kind: 'ok' });
  }

  async function removeFile() {
    if (!cur) return;
    const path = cur.path;
    if (!(await confirmBox(`Delete ${path} from the codebase folder? If it is committed, git still has that version; otherwise it is gone for good.`, { ok: 'Delete', danger: true }))) return;
    if (!cur || cur.path !== path || !here()) return;
    await flush();
    clearTimeout(timer);
    cur = null; // nothing saves into it any more
    editor && editor.destroy();
    editor = null;
    await saving;
    try {
      await api.files.delete(slug, path);
    } catch (e) {
      toast(`Could not delete ${path}: ${e.message}`, { kind: 'error', ms: 6000 });
      if (here()) (await openFile(path)) || showEmpty();
      return;
    }
    if (same(remembered(slug), path)) remember(slug, '');
    await refresh();
    toast(`Deleted ${path}`, { kind: 'ok' });
    if (!here()) return;
    showEmpty();
    app.go({ view: 'workbench', slug }, { silent: true });
  }

  // ---------- keys, focus, leaving ----------
  page.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'p') {
      e.preventDefault(); // not the print dialog
      chooseFile();
    } else if (k === 's' && !e.defaultPrevented) {
      e.preventDefault(); // the editor saves its own Ctrl+S; this is for the rest of the page
      save();
    }
  });
  const onBlur = () => dirty() && save();
  window.addEventListener('blur', onBlur);
  // closing the window: main.js awaits app.workbench.flush() if it knows it; this starts the save anyway
  const offFlush = api.on.flush(() => dirty() && save());
  const controller = { slug, flush };
  app.workbench = controller;

  drawBar();
  const want = file || remembered(slug);
  if (!want || !(await openFile(want, { quiet: !file }))) {
    if (!editor) showEmpty();
    if (file && !editor && here()) app.go({ view: 'workbench', slug }, { silent: true }); // the breadcrumb no longer names it
  }

  return async () => {
    gone = true;
    clearTimeout(timer);
    window.removeEventListener('blur', onBlur);
    offFlush();
    if (app.workbench === controller) app.workbench = null;
    try {
      await flush();
    } catch {}
    editor && editor.destroy();
    editor = null;
  };
}
