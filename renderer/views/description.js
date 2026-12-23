// The project's description: what it is now, for whom, what works, what comes next. It lives in
// description.md in the project's folder, and Claude Code reads it for every plan, build and chat. Until it
// is written, the page shows the summary the project was created with.
import { h, icon, iconBtn, clear, debounce, toast, confirmBox, menu, ago } from '../ui.js';
import { app, api } from '../app.js';
import { createEditor } from '../editor.js';
import { panes } from '../panes.js';

// What "Update with Claude Code" puts in the Code chat's message box (the chat runs in the project's folder).
const UPDATE_REQUEST = [
  'Rewrite description.md (in this project folder) as the project’s current description.',
  'Read first: every thread in threads/, features.json, versions.json, the pages in understanding/ (my own words on each version, if there are any) and the codebase.',
  'Then write, short and plain: what it is, who it is for, what works now, and what is next. A few headings, at most about a page.',
  'Keep the front matter block at the top of description.md if it has one, and change no other file.',
].join('\n');

export async function renderDescription(center, { slug }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));

  let d;
  try {
    d = await api.description.read(slug);
  } catch (e) {
    center.append(h('div.empty', `Could not read the description: ${e.message}`));
    return;
  }
  let editor = null;
  let lastSaved = null; // the Markdown as Milkdown wrote it when last loaded or saved
  let disk = d.body || ''; // the body as it was on disk then
  let busy = false; // clearing or reloading: no saves meanwhile
  let gone = false; // left the page

  const saved = h('span.save-state');
  const updated = h('span.muted');
  const seededNote = h(
    'div.callout.desc-seeded',
    h('p', 'Nothing written yet: this is the summary the project was created with. Write the description here, or let Claude Code draft it from your threads, features and code.')
  );
  const editorRoot = h('div.editor-root.desc-editor');

  const showMeta = () => {
    seededNote.hidden = !d.seeded;
    updated.textContent = d.updated ? `Updated ${ago(d.updated)}` : d.seeded ? 'Not written yet' : '';
    if (d.updated) updated.title = new Date(d.updated).toLocaleString();
  };

  const changed = () => !!editor && lastSaved !== null && editor.getMarkdown() !== lastSaved;
  const save = debounce(async () => {
    if (busy || gone || !changed()) return;
    const body = editor.getMarkdown();
    try {
      await api.description.save(slug, body);
      lastSaved = body;
      disk = body;
      d = { ...d, seeded: false, updated: new Date().toISOString() };
      saved.textContent = 'Saved';
      showMeta();
      app.loadPublish();
    } catch (e) {
      saved.textContent = 'Not saved';
      toast(`Could not save: ${e.message}`, { kind: 'error' });
    }
  }, 700);
  const touch = () => {
    if (busy) return;
    saved.textContent = 'Editing…';
    save();
  };
  const flush = () => (changed() ? save.flush() : Promise.resolve());

  // (Re)builds the editor on a body: the first time, and when the page changed on disk.
  async function mount(body) {
    if (editor) editor.destroy();
    editor = null;
    clear(editorRoot);
    const e = await createEditor(editorRoot, body, { onChange: touch, placeholder: 'What is this project now? Who is it for, what works, what comes next…' });
    if (gone) return e.destroy();
    editor = e;
    lastSaved = editor.getMarkdown(); // as Milkdown writes it, so opening the page is not an edit
  }

  // Claude Code (or anything else) may have rewritten description.md: show the new text, unless you are
  // in the middle of editing (your words win, and are saved in a moment).
  let refreshing = false; // one at a time: focus and the end of a chat can both ask at once
  async function refresh({ quiet = false } = {}) {
    if (busy || refreshing || gone || !editor || changed()) return;
    refreshing = true;
    try {
      await reload(quiet);
    } finally {
      refreshing = false;
    }
  }
  async function reload(quiet) {
    let fresh;
    try {
      fresh = await api.description.read(slug);
    } catch {
      return;
    }
    if (busy || gone || changed()) return;
    if ((fresh.body || '').trim() === disk.trim() && !!fresh.seeded === !!d.seeded) {
      d = { ...d, updated: fresh.updated };
      return showMeta();
    }
    busy = true;
    try {
      d = fresh;
      disk = fresh.body || '';
      await mount(disk);
      showMeta();
      saved.textContent = '';
      if (!quiet) toast('The description changed: showing the new one.', { kind: 'ok' });
    } finally {
      busy = false;
    }
  }

  function updateWithClaude() {
    flush().then(() => {
      panes.switchAI('code');
      panes.show('claude', true);
      panes.codeChat.insert(UPDATE_REQUEST);
      toast('The request is in Claude Code’s message box: send it when you are ready. This page shows the new description once Claude finishes.', { kind: 'ok', ms: 7000 });
    });
  }

  async function clearIt() {
    if (!(await confirmBox('Clear the description? The page goes back to the project’s one-line summary until it is written again. Once published, the old text stays in git history.', { ok: 'Clear', danger: true }))) return;
    busy = true;
    try {
      await api.description.delete(slug);
      d = await api.description.read(slug);
      disk = d.body || '';
      await mount(disk);
      showMeta();
      saved.textContent = '';
      app.loadPublish();
    } catch (e) {
      toast(e.message, { kind: 'error' });
    } finally {
      busy = false;
    }
  }

  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page.desc-page',
        h(
          'div.db-header',
          h('div.db-title', icon('page', 26), h('h1', 'Description')),
          h('p.db-sub', 'What this project is now: for whom, what works, what comes next. Claude Code reads it for every plan, build and chat.'),
          h(
            'div.db-toolbar',
            h('button.btn', { type: 'button', title: 'Opens Claude Code in the AI pane with a request to rewrite this page from your threads, features, versions and code. Nothing runs until you send it.', onclick: updateWithClaude }, icon('sparkles', 15), 'Update with Claude Code'),
            h('span.grow'),
            updated,
            saved,
            iconBtn('more', 'More', (e) =>
              menu(e.clientX, e.clientY, [
                { label: 'Show what is on disk now', icon: 'reload', run: () => (changed() ? toast('Your edits are being saved; try again in a moment.') : refresh({ quiet: true })) },
                '-',
                { label: 'Clear the description', icon: 'trash', danger: true, run: clearIt },
              ])
            )
          )
        ),
        seededNote,
        editorRoot,
        h('p.hint.desc-hint', 'After Claude Code finishes in the AI pane, the new description shows here on its own (or when you come back to this page).'),
        h('div.page-bottom-gap')
      )
    )
  );
  showMeta();
  await mount(disk);

  const onFocus = () => refresh();
  window.addEventListener('focus', onFocus);
  const offs = [
    // a Claude Code chat of this project finished: it may have rewritten the description
    api.on.chatEvent((e) => e && e.kind === 'done' && e.slug === slug && setTimeout(() => refresh(), 300)),
    // the window is closing: save what is typed (best effort, beside Shuttle's own save of the open thread)
    api.on.flush(() => {
      if (changed()) save.flush();
    }),
  ];
  // closing the window: main.js waits for this save before Shuttle quits
  const page = { flush: async () => { if (!busy && changed()) await save.flush(); } };
  app.docPage = page;

  return async () => {
    if (app.docPage === page) app.docPage = null;
    window.removeEventListener('focus', onFocus);
    offs.forEach((off) => off());
    try {
      if (!busy && changed()) await save.flush();
    } finally {
      gone = true;
      editor && editor.destroy();
    }
  };
}
