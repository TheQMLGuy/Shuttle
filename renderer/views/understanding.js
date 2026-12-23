// Your understanding of a version, in your own words: what it does and how it works, written before you
// build on it. Claude's own account of the version (and its film) sit above it, folded, to compare with.
// Kept as understanding/<version>.md in the project's folder.
import { h, icon, iconBtn, debounce, toast, confirmBox, menu, modal, mdLite, ago } from '../ui.js';
import { native } from '../bridge.js';
import { app, api } from '../app.js';
import { createEditor } from '../editor.js';

const STATUS_CLASS = { released: 's-shipped', failed: 's-dropped', cancelled: 's-dropped' };

export async function renderUnderstanding(center, { slug, version }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));
  const back = () => app.go({ view: 'codebase', slug });

  let versions = [];
  let features = [];
  try {
    [versions, features] = await Promise.all([api.versions.list(slug), api.features.list(slug)]);
  } catch (e) {
    center.append(h('div.empty', `Could not read the versions: ${e.message}`));
    return;
  }
  const v = versions.find((x) => x.version === version);
  if (!v) {
    center.append(
      h(
        'div.page-scroll',
        h(
          'div.page',
          h(
            'div.empty-big',
            icon('pen', 36),
            h('h3', version ? `There is no version ${version} here` : 'Which version?'),
            h('p', 'Your understanding belongs to a version Claude built. Open one from the Codebase page.'),
            h('button.btn.primary', { type: 'button', onclick: back }, icon('code', 15), 'Back to Codebase')
          )
        )
      )
    );
    return;
  }

  let u;
  try {
    u = await api.understanding.read(slug, version);
  } catch (e) {
    center.append(h('div.empty', `Could not read your understanding: ${e.message}`));
    return;
  }

  let editor = null;
  let lastSaved = null;
  let deleted = false;
  let gone = false;
  const saved = h('span.save-state');
  const updated = h('span.muted', u.updated ? `Written ${ago(u.updated)}` : 'Not written yet');
  const editorRoot = h('div.editor-root.und-editor');

  const changed = () => !!editor && lastSaved !== null && editor.getMarkdown() !== lastSaved;
  const save = debounce(async () => {
    if (deleted || gone || !changed()) return;
    const body = editor.getMarkdown();
    try {
      await api.understanding.save(slug, version, body);
      lastSaved = body;
      saved.textContent = 'Saved';
      updated.textContent = 'Written just now';
      app.loadPublish();
    } catch (e) {
      saved.textContent = 'Not saved';
      toast(`Could not save: ${e.message}`, { kind: 'error' });
    }
  }, 700);
  const touch = () => {
    saved.textContent = 'Editing…';
    save();
  };

  async function remove() {
    if (!(await confirmBox(`Delete your understanding of ${version}? Once published, it stays in git history.`, { ok: 'Delete', danger: true }))) return;
    deleted = true;
    try {
      await api.understanding.delete(slug, version);
      app.loadPublish();
      back();
    } catch (e) {
      deleted = false;
      toast(e.message, { kind: 'error' });
    }
  }

  function playFilm(path, title) {
    modal({ title, width: 900, body: h('video.film-player', { controls: true, autoplay: true, src: native.fileSrc(path) }) });
  }

  // ----- what Claude built, to compare with -----
  const byId = new Map(features.map((f) => [f.id, f]));
  const feats = (v.features || []).map((id) => byId.get(id) || { id, title: '(deleted)' });
  const films = [
    v.videoLocal ? { path: v.videoLocal, label: 'Watch the film', title: `${v.version} · ${v.title || 'the film'}` } : null,
    ...feats.filter((f) => f.videoLocal).map((f) => ({ path: f.videoLocal, label: `${f.id} film`, title: `${f.id} · ${f.title}` })),
  ].filter(Boolean);
  // Claude's own account: the version's (version 0), else each feature's
  const account = v.summary
    ? h('div.und-account', mdLite(v.summary))
    : feats.some((f) => f.summary)
      ? h('div.und-account', feats.filter((f) => f.summary).map((f) => h('div.und-account-part', h('p.md-h', h('b', `${f.id} · ${f.title}`)), mdLite(f.summary))))
      : null;

  const status = v.status || 'building';
  const card = h(
    'div.version-card.und-version',
    h(
      'div.version-head',
      h('b.version-name', v.version),
      h('span.und-version-title', v.title || ''),
      h(`span.badge.${STATUS_CLASS[status] || 's-building'}`, status),
      h('span.grow'),
      h('span.muted', ago(v.released || v.started)),
      v.commit ? h('span.meta-chip', icon('check', 11), h('code', String(v.commit).slice(0, 7))) : null
    ),
    v.rationale ? h('p.muted', v.rationale) : null,
    films.length ? h('div.version-actions', films.map((f) => h('button.btn.small', { type: 'button', onclick: () => playFilm(f.path, f.title) }, icon('film', 13), f.label))) : null,
    feats.length
      ? h(
          'div.version-features',
          feats.map((f) => h('div.vf', h('span.feature-id', f.id), h('span.vf-title', f.title), h('span.grow'), f.commit ? h('span.meta-chip', icon('check', 11), h('code', String(f.commit).slice(0, 7))) : null))
        )
      : null,
    account ? h('details.summary.und-details', h('summary', 'What Claude says it built'), account) : null
  );

  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page.und-page',
        h(
          'div.db-header',
          h('div.db-title', icon('pen', 26), h('h1', `Your understanding of ${version}`)),
          h('p.db-sub', 'In your own words: what this version does and how it works. Write it before you build on it.')
        ),
        card,
        h(
          'div.page-meta.und-meta',
          h('span', 'In your words'),
          h('span.dot', '·'),
          updated,
          h('span.grow'),
          saved,
          h('button.btn.subtle.small', { type: 'button', title: 'Write code in this version yourself', onclick: () => app.go({ view: 'workbench', slug }) }, icon('pen', 13), 'Build it yourself'),
          iconBtn('more', 'More', (e) => menu(e.clientX, e.clientY, [{ label: 'Back to Codebase', icon: 'code', run: back }, '-', { label: 'Delete your understanding', icon: 'trash', danger: true, run: remove }]))
        ),
        editorRoot,
        h('div.page-bottom-gap')
      )
    )
  );

  const e = await createEditor(editorRoot, u.body || '', {
    onChange: touch,
    placeholder: 'What does this version do, for whom? How does it work inside? What would you change, and what do you not understand yet?',
  });
  editor = e;
  lastSaved = editor.getMarkdown(); // as Milkdown writes it, so opening the page is not an edit
  if (!u.body) editor.focus();

  // the window is closing: save what is typed (best effort, beside Shuttle's own save of the open thread)
  const offFlush = api.on.flush(() => {
    if (changed()) save.flush();
  });
  // closing the window: main.js waits for this save before Shuttle quits
  const page = { flush: async () => { if (!deleted && changed()) await save.flush(); } };
  app.docPage = page;

  return async () => {
    if (app.docPage === page) app.docPage = null;
    offFlush();
    try {
      if (!deleted && changed()) await save.flush();
    } finally {
      gone = true;
      editor && editor.destroy();
    }
  };
}
