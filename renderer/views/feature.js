// One feature as a full page: what it is (title, status, description in the page editor) and the notes
// gathered for it. A note is a passage you selected in the web pane, the AI or one of your pages and sent
// with "To a feature", or one you type here; each keeps where it came from.
import { h, icon, iconBtn, clear, toast, confirmBox, menu, domainOf, ago, fileUrl, mdLite, STATUSES } from '../ui.js';
import { app, api } from '../app.js';
import { loadRefs, refsFor, openRefs, closeRefs } from '../refs.js';
import { panes } from '../panes.js';
import { createEditor } from '../editor.js';
import { openHref, threadHref } from '../links.js';

const AI_NAMES = { claude: 'Claude', indus: 'Indus' };

export async function renderFeature(center, { slug, id }) {
  let f = (await api.features.list(slug)).find((x) => x.id === id);
  if (!f) {
    center.append(h('div.empty', `${id} is not in the feature store.`));
    return;
  }
  const threads = app.threads[slug] || [];

  // ---------- saving: fields save as you change them ----------
  let pending = {};
  let timer = null;
  const flush = async () => {
    clearTimeout(timer);
    timer = null;
    if (!Object.keys(pending).length) return;
    const patch = pending;
    pending = {};
    try {
      f = await api.features.update(slug, id, patch);
      app.emit('features', slug);
      app.loadPublish();
    } catch (e) {
      toast(e.message || String(e), { kind: 'error' });
    }
  };
  const save = (patch, now = false) => {
    Object.assign(pending, patch);
    clearTimeout(timer);
    if (now) return flush();
    timer = setTimeout(flush, 700);
  };

  // ---------- the top: what the feature is ----------
  const badge = h(`span.badge.s-${f.status}`, f.status);
  const title = h('h1.page-title', { contenteditable: 'plaintext-only', spellcheck: 'true', 'data-placeholder': 'What should the app be able to do?' }, f.title || '');
  title.addEventListener('input', () => save({ title: title.textContent.trim() || 'Untitled feature' }));
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      title.blur();
    }
  });
  const statusIn = h('select.input', { onchange: () => { save({ status: statusIn.value }, true); badge.className = `badge s-${statusIn.value}`; badge.textContent = statusIn.value; } }, STATUSES.map((s) => h('option', { value: s.key, selected: s.key === f.status }, s.label)));
  const prioIn = h('select.input', { onchange: () => save({ priority: prioIn.value }, true) }, ['low', 'normal', 'high'].map((p) => h('option', { value: p, selected: p === (f.priority || 'normal') }, p)));
  const threadIn = h(
    'select.input',
    { onchange: () => save({ thread: threadIn.value || null }, true) },
    h('option', { value: '' }, '— no thread —'),
    threads.map((t) => h('option', { value: t.id, selected: t.id === f.thread }, t.title || 'Untitled'))
  );
  const sourceBox = h('div.source-box');
  const drawSource = () => {
    clear(sourceBox);
    const src = f.source;
    if (!src || !src.url) return sourceBox.append(h('span.muted', 'No source'));
    sourceBox.append(
      h('img.chip-fav', { src: `https://www.google.com/s2/favicons?sz=32&domain=${domainOf(src.url)}`, onerror: (e) => e.target.remove() }),
      h('a.link', { href: '#', onclick: (e) => (e.preventDefault(), openHref(src.url)) }, src.title || src.url),
      iconBtn('x', 'Remove the source', () => { f.source = null; save({ source: null }, true); drawSource(); })
    );
  };
  drawSource();

  const extra = [];
  if (f.version) extra.push(h('div.kv', h('span', 'Version'), h('b', f.version)));
  if (f.commit) extra.push(h('div.kv', h('span', 'Commit'), h('code', f.commit)));
  if (f.videoLocal) extra.push(h('video.feature-video', { controls: true, preload: 'metadata', src: fileUrl(f.videoLocal) }));
  if (f.summary) extra.push(h('details.summary', h('summary', 'What Claude built'), h('p', f.summary)));

  // ---------- notes ----------
  const notesBox = h('div.feature-notes');
  const notesLabel = h('div.section-label');
  const fromLabel = (n) => {
    if (AI_NAMES[n.from]) return n.url ? h('a.link', { href: '#', onclick: (e) => (e.preventDefault(), openHref(n.url)) }, AI_NAMES[n.from]) : h('span', AI_NAMES[n.from]);
    if (n.from === 'notes' || n.thread) {
      const t = threads.find((x) => x.id === n.thread);
      return t ? h('a.link', { href: '#', onclick: (e) => (e.preventDefault(), openHref(threadHref(slug, t.id))) }, `my notes: ${t.title || 'Untitled'}`) : h('span', 'my notes');
    }
    if (n.url) return h('a.link', { href: '#', title: n.url, onclick: (e) => (e.preventDefault(), openHref(n.url)) }, n.title || domainOf(n.url));
    return h('span', n.from === 'me' ? 'written here' : n.from || 'a note');
  };
  const drawNotes = () => {
    const notes = f.notes || [];
    clear(notesLabel).append(icon('quote', 14), notes.length ? `Notes (${notes.length})` : 'Notes');
    clear(notesBox);
    if (!notes.length) notesBox.append(h('p.muted.small.feature-notes-empty', 'Select text in the web pane, the AI or a page and choose “To a feature”: it lands here, with where it came from.'));
    for (const n of notes) {
      notesBox.append(
        h(
          'div.note-card',
          h('blockquote.note-text', mdLite(n.text, { onLink: (u) => openHref(u) })),
          h(
            'div.note-foot',
            fromLabel(n),
            h('span.muted', '·'),
            h('span.muted', { title: n.at }, ago(n.at)),
            h('span.grow'),
            iconBtn('more', 'More', (e) =>
              menu(e.clientX, e.clientY, [
                { label: 'Copy', icon: 'page', run: () => api.clipboard.write(n.text).then(() => toast('Copied', { ms: 1200 })) },
                {
                  label: 'Delete the note',
                  icon: 'trash',
                  danger: true,
                  run: async () => {
                    f = await api.features.deleteNote(slug, id, n.id);
                    drawNotes();
                    app.emit('features', slug);
                  },
                },
              ])
            )
          )
        )
      );
    }
  };
  const noteIn = h('textarea.input.note-input', { rows: 2, placeholder: 'Write a note… (Ctrl+Enter adds it)' });
  const addTyped = async () => {
    const text = noteIn.value.trim();
    if (!text) return noteIn.focus();
    f = await api.features.addNote(slug, id, { text, from: 'me' });
    noteIn.value = '';
    drawNotes();
    app.emit('features', slug);
  };
  noteIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      addTyped();
    }
  });
  drawNotes();

  // ---------- the page ----------
  const editorRoot = h('div.editor-root.feature-editor');
  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page',
        h('div.page-top-gap'),
        h(
          'div.feature-kicker',
          icon('bulb', 15),
          h('span.feature-id', f.id),
          badge,
          f.version ? h('span.muted', f.version) : null,
          h('span.grow'),
          iconBtn('more', 'More', (e) =>
            menu(e.clientX, e.clientY, [
              { label: 'Copy its reference', icon: 'link', run: () => api.clipboard.write(`[${f.id}](/projects/${slug}/#${f.id})`).then(() => toast('Reference copied: paste it into a page.', { ms: 2000 })) },
              '-',
              {
                label: `Delete ${f.id}`,
                icon: 'trash',
                danger: true,
                run: async () => {
                  if (!(await confirmBox(`Delete ${f.id} “${f.title}” and its notes?`, { ok: 'Delete', danger: true }))) return;
                  pending = {};
                  await api.features.delete(slug, id);
                  await app.loadProjects();
                  app.emit('features', slug);
                  app.go({ view: 'features', slug });
                },
              },
            ])
          )
        ),
        title,
        h('div.feature-fields', h('label', 'Status', statusIn), h('label', 'Priority', prioIn), h('label.span2', 'Thread', threadIn)),
        h('div.form-row', h('span.form-label', 'Source'), sourceBox),
        extra,
        h('div.section-label', icon('page', 14), 'Description'),
        editorRoot,
        notesLabel,
        notesBox,
        h('div.note-add', noteIn, h('button.btn', { type: 'button', onclick: addTyped }, icon('plus', 14), 'Add note')),
        h('div.page-bottom-gap')
      )
    )
  );
  const editor = await createEditor(editorRoot, f.body || '', {
    onChange: (md) => save({ body: md.trim() }),
    placeholder: 'Why it matters, how it could work, what made you think of it…',
    refs: { lookup: (text) => refsFor(slug, text), open: (text, chip) => openRefs(slug, text, chip, () => `${f.id} ${f.title}`) },
  });
  loadRefs(slug).then(() => editor.refreshRefs());

  // a note sent here from a selection while this page is open shows up at once
  const off = app.on((what, data) => {
    if (what === 'featureNote' && data && data.slug === slug && data.id === id) {
      f = data.feature;
      drawNotes();
    }
    if (what === 'refs' && data && data.slug === slug) editor.refreshRefs();
  });
  return async () => {
    off();
    closeRefs();
    await flush();
    editor.destroy();
  };
}
