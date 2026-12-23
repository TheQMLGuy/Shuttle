// One thread: a Notion-style page in the middle, Claude on the left, the web on the right.
import { h, icon, iconBtn, iconSvg, clear, debounce, toast, confirmBox, menu, modal, domainOf, ago, mdLite, fileUrl } from '../ui.js';
import { app, api } from '../app.js';
import { loadRefs, refsFor, openRefs, closeRefs } from '../refs.js';
import { panes } from '../panes.js';
import { createEditor } from '../editor.js';
import { openFeatureModal } from './features.js';
import { createSubthread, threadRow } from './pages.js';
import { openHref, threadHref, featureHref, dataHref } from '../links.js';
import { renderTeam } from './team.js';

const openFeatures = new Set(); // features whose content you unfolded (kept while Shuttle runs)
const mdText = (s) => String(s || '').replace(/([\[\]\\])/g, '\\$1'); // safe inside a Markdown link's [text]

export async function renderThread(center, { slug, id }) {
  let thread;
  try {
    thread = await api.threads.read(slug, id);
  } catch {
    center.append(h('div.empty', 'This thread no longer exists.'));
    return;
  }
  // a Team project writes its threads in Notion
  if (app.project(slug)?.notes === 'team') return renderTeam(center, { slug, id, thread });
  let currentId = id;
  let sources = thread.sources || [];
  let editor = null;
  let dirty = false;
  let deleted = false;
  // What is on disk. Milkdown reports edits ~200 ms late, so "is there anything to save?" compares the
  // page with this instead of waiting for that report (closing the window right after typing must not lose it).
  let lastSaved = { title: thread.title || '', body: null };
  const changed = () => !!editor && (title.textContent.trim() !== lastSaved.title || editor.getMarkdown() !== lastSaved.body);

  const title = h('div.page-title', { contenteditable: 'plaintext-only', 'data-placeholder': 'Untitled', spellcheck: 'true' }, thread.title);
  const sourcesRow = h('div.sources-row');
  const meta = h('div.page-meta');
  const featuresBox = h('div.thread-features');
  const parentRow = h('div.parent-row');
  const subBox = h('div.thread-subs');
  const editorRoot = h('div.editor-root');
  const saved = h('span.save-state');

  const save = debounce(async () => {
    if (!editor || deleted) return;
    const t = title.textContent.trim();
    const body = editor.getMarkdown();
    try {
      const newId = await api.threads.save(slug, currentId, { title: t, body });
      lastSaved = { title: t, body };
      dirty = false;
      saved.textContent = 'Saved';
      if (newId !== currentId) {
        currentId = newId;
        app.thread.id = newId;
        app.go({ view: 'thread', slug, id: newId }, { silent: true });
      }
      const list = app.threads[slug] || [];
      const item = list.find((x) => x.id === currentId || x.id === id);
      if (item && (item.title !== t || item.id !== currentId)) {
        await app.loadThreads(slug);
      }
      app.loadPublish();
    } catch (e) {
      saved.textContent = 'Not saved';
      toast(`Could not save: ${e.message}`, { kind: 'error' });
    }
  }, 700);
  const touch = () => {
    dirty = true;
    saved.textContent = 'Editing…';
    save();
  };

  title.addEventListener('input', touch);
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      editor && editor.focus();
    }
    if (e.key === 'Escape') title.blur(); // the arrow keys move between pages again
  });
  // Esc leaves the page text (a menu open in the editor takes Esc first), so the arrow keys move between pages.
  editorRoot.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && editorRoot.contains(document.activeElement)) document.activeElement.blur();
  });
  // A click on a link opens it: a thread, feature or table inside Shuttle; a web page or a document in the
  // web pane. (The link's own little toolbar, for editing it, still appears.)
  editorRoot.addEventListener(
    'click',
    (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a || !editorRoot.contains(a)) return;
      if (openHref(a.getAttribute('href') || '')) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true
  );

  // The thread this one grew from, above the title; its own subthreads, below the page.
  function renderFamily() {
    const list = app.threads[slug] || [];
    const me = list.find((t) => t.id === currentId);
    const parent = me && me.parent ? list.find((t) => t.id === me.parent) : null;
    clear(parentRow);
    if (parent) {
      parentRow.append(
        h('button.parent-link', { type: 'button', title: 'The thread this one grew from (←)', onclick: () => app.go({ view: 'thread', slug, id: parent.id }) }, icon('subthread', 13), h('span', 'from'), h('b', parent.title || 'Untitled'))
      );
    }
    const kids = list.filter((t) => t.parent === currentId);
    clear(subBox);
    if (!kids.length) return;
    subBox.append(
      h('div.section-label', icon('subthread', 14), `Subthreads (${kids.length})`, h('span.grow'), h('button.btn.subtle.small', { type: 'button', onclick: () => newSub(true) }, icon('plus', 13), 'New')),
      h('div.list', kids.map((t) => threadRow(slug, t)))
    );
  }
  const offFamily = app.on((what) => what === 'projects' && renderFamily());

  async function newSub(open) {
    await flush(); // an untitled page takes its name now, so the subthread points at its final id
    const made = await createSubthread(slug, currentId, { open });
    if (made && !open) renderFamily();
    return made;
  }

  // A small searchable list in a dialog; resolves to the picked item, or null if you close it.
  function pickFrom({ title, placeholder, search, row }) {
    return new Promise((resolve) => {
      let done = false;
      let ask = 0;
      const input = h('input.input.big', { placeholder, autofocus: true });
      const list = h('div.switch-list');
      const finish = (x) => {
        done = true;
        resolve(x);
        m.close();
      };
      const draw = async () => {
        const n = ++ask;
        const items = await search(input.value.trim());
        if (n !== ask) return;
        clear(list).append(items.length ? items.map((x) => h('button.switch-item', { type: 'button', onclick: () => finish(x) }, ...row(x))) : h('p.muted.pad', 'Nothing matches.'));
      };
      input.addEventListener('input', debounce(draw, 120));
      input.addEventListener('keydown', (e) => e.key === 'Enter' && list.querySelector('button')?.click());
      const m = modal({ title, body: h('div.switcher', input, list), width: 560, onClose: () => !done && resolve(null) });
      draw();
    });
  }
  // One row of a table, found by anything in it.
  async function pickRow(table) {
    const cols = table.columns.map((c) => c.name);
    const firstText = (r) => r.slice(1).find((v) => typeof v === 'string' && v.trim()) ?? r[1];
    const pick = await pickFrom({
      title: `A row of ${table.name}`,
      placeholder: `Find a row in ${table.name}…`,
      search: (q) => api.data.search(slug, table.name, q, 30).then((x) => x.rows).catch(() => []),
      row: (r) => [h('span.ref-rowid', '#' + r[0]), h('span.ref-cells', r.slice(1, 5).map((v, i) => `${cols[i]}: ${v ?? '∅'}`).join('  ·  '))],
    });
    if (!pick) return null;
    const hint = firstText(pick);
    const short = hint === undefined || hint === null ? '' : String(hint).slice(0, 40);
    return { text: `${table.name} row ${pick[0]}${short ? ` (${short})` : ''}`, href: dataHref(slug, table.name, { row: pick[0] }) };
  }

  // ---------- the "Reference" group of the "/" menu ----------
  // Type "/" at the start of a line, or after a space mid-sentence, and what you type next filters this
  // project's pages, features, tables, columns, saved documents and the open web page. The menu is drawn
  // without waiting, so features, tables and documents come from a cache refreshed in the background.
  const refCache = { at: 0, features: [], tables: [], docs: [] };
  function refreshRefs(force) {
    if (!force && Date.now() - refCache.at < 4000) return;
    refCache.at = Date.now();
    Promise.all([api.features.list(slug).catch(() => []), api.data.tables(slug).catch(() => []), api.downloads.list().catch(() => [])]).then(([features, tables, docs]) =>
      Object.assign(refCache, { features, tables, docs })
    );
  }
  refreshRefs(true);
  function references(filter, inline) {
    refreshRefs();
    const f = filter.trim();
    const some = (list, n) => (f ? list : list.slice(0, n)); // with nothing typed, a few of each
    const out = [];
    const threads = app.threadTree(slug).filter((t) => t.id !== currentId);
    const recent = f ? threads : [...threads].sort((a, b) => (b.updated || '').localeCompare(a.updated || '')).slice(0, 4);
    for (const t of recent) out.push({ key: `t:${t.id}`, label: t.title || 'Untitled', icon: iconSvg(t.depth ? 'subthread' : 'page'), text: t.title || 'Untitled', href: threadHref(slug, t.id) });
    for (const x of some(refCache.features, 3)) out.push({ key: `f:${x.id}`, label: `${x.id} ${x.title}`, icon: iconSvg('bulb'), text: x.id, href: featureHref(slug, x.id) });
    for (const tb of some(refCache.tables, 2)) {
      out.push({ key: `d:${tb.name}`, label: `Table ${tb.name}`, icon: iconSvg('database'), text: tb.name, href: dataHref(slug, tb.name) });
      if (f) for (const c of tb.columns) out.push({ key: `c:${tb.name}.${c.name}`, label: `Column ${tb.name}.${c.name}`, icon: iconSvg('columns'), text: `${tb.name}.${c.name}`, href: dataHref(slug, tb.name, { col: c.name }) });
      out.push({ key: `r:${tb.name}`, label: `Row of ${tb.name}…`, icon: iconSvg('rows'), pick: () => pickRow(tb) });
    }
    for (const d of some(refCache.docs, 2)) out.push({ key: `p:${d.path}`, label: `Document ${d.name}`, icon: iconSvg('file'), text: d.name, href: /^https?:/i.test(d.url) ? d.url : fileUrl(d.path) });
    const tab = panes.activeTab();
    if (tab && panes.isSourceUrl(tab.url)) {
      const name = tab.title || domainOf(tab.url);
      out.push({
        key: 'web',
        label: `Web page: ${name}`,
        icon: iconSvg('globe'),
        text: name,
        href: tab.url,
        after: () => !sources.some((s) => s.url === tab.url) && app.thread.addSource({ title: name, url: tab.url }),
      });
    }
    if (!inline) out.push({ key: 'quote', label: 'Quote from the web or AI', icon: iconSvg('quote'), block: quoteFromPanes });
    // "/Some idea" offers a new subthread by that name; "/subthread" asks for one
    const named = f && !/^(new )?sub(thread)?s?$/i.test(f);
    out.push({
      key: 'new',
      label: named ? `New subthread “${f}”` : 'New subthread…',
      icon: iconSvg('plus'),
      pick: async () => {
        await flush(); // an untitled page takes its name now, so the subthread points at its final id
        let made;
        if (named) {
          const id = await api.threads.create(slug, f, currentId);
          await app.loadThreads(slug);
          made = { id, title: f };
        } else made = await createSubthread(slug, currentId, { open: false });
        if (!made) return null;
        renderFamily();
        toast(`Subthread “${made.title}” made`, { kind: 'ok', action: { label: 'Open', run: () => app.go({ view: 'thread', slug, id: made.id }) } });
        return { text: made.title, href: threadHref(slug, made.id) };
      },
    });
    return out;
  }
  async function quoteFromPanes() {
    const sel = await panes.selectionFromPanes();
    const text = (sel.text || '').trim();
    if (!text) {
      toast('Select some text in the web or AI pane first.', { kind: 'error' });
      return null;
    }
    const ai = { claude: 'Claude', indus: 'Indus' }[sel.from];
    const label = mdText(ai || sel.title || domainOf(sel.url) || 'source');
    if (sel.from === 'web' && panes.isSourceUrl(sel.url) && !sources.some((s) => s.url === sel.url)) app.thread.addSource({ title: sel.title || domainOf(sel.url), url: sel.url });
    return text.split(/\r?\n/).map((l) => '> ' + l).join('\n') + (sel.url ? `\n>\n> — [${label}](${sel.url})` : '');
  }

  // Shuttle's blocks in the "/" menu, after the editor's own (text, headings, lists, quote, code, table, math...).
  const blocks = [
    { key: 'callout', label: 'Callout', icon: iconSvg('bulb'), run: (t) => t.insert('> 💡\u00a0') },
    { key: 'python', label: 'Python code', icon: iconSvg('code'), run: (t) => t.codeBlock('python') },
    {
      key: 'date',
      label: 'Today’s date',
      icon: iconSvg('calendar'),
      run: (t) => t.insert(new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }), true),
    },
  ];

  function renderSources() {
    clear(sourcesRow);
    if (!sources.length) return;
    sourcesRow.append(
      h('span.sources-label', icon('link', 13), `${sources.length} source${sources.length > 1 ? 's' : ''}`),
      sources.map((s) =>
        h(
          'button.source-chip',
          {
            type: 'button',
            title: `${s.title}\n${s.url}`,
            onclick: () => panes.openTab(s.url),
            oncontextmenu: (e) => {
              e.preventDefault();
              menu(e.clientX, e.clientY, [
                { label: 'Open in a web tab', icon: 'globe', run: () => panes.openTab(s.url) },
                { label: 'Open in your browser', icon: 'external', run: () => api.shell.open(s.url) },
                '-',
                { label: 'Remove source', icon: 'trash', danger: true, run: async () => { sources = sources.filter((x) => x.url !== s.url); await flush(); await api.threads.save(slug, currentId, { title: title.textContent.trim(), body: editor.getMarkdown(), sources }); renderSources(); } },
              ]);
            },
          },
          h('img.chip-fav', { src: `https://www.google.com/s2/favicons?sz=32&domain=${domainOf(s.url)}`, onerror: (e) => e.target.remove() }),
          h('span', s.title && s.title.length > 48 ? s.title.slice(0, 46) + '…' : s.title || domainOf(s.url))
        )
      )
    );
  }

  async function renderFeatures() {
    const feats = (await api.features.list(slug)).filter((f) => f.thread === currentId);
    clear(featuresBox);
    clear(meta).append(
      h('span', `Started ${ago(thread.created)}`),
      h('span.dot', '·'),
      h('span', `${feats.length} feature${feats.length === 1 ? '' : 's'} from this thread`),
      h('span.grow'),
      saved,
      h('button.btn.subtle', { type: 'button', onclick: () => openFeatureModal({ slug, initial: { thread: currentId }, onSaved: renderFeatures }) }, icon('bulb', 15), 'Add feature'),
      iconBtn('more', 'More', (e) =>
        menu(e.clientX, e.clientY, [
          { label: 'Open the published page', icon: 'globe', run: () => api.shell.open(`${app.settings.siteUrl}/projects/${slug}/threads/${currentId}/`) },
          { label: 'New subthread', icon: 'subthread', run: () => newSub(true) },
          { label: 'Copy as Markdown', icon: 'page', run: () => navigator.clipboard.writeText(`# ${title.textContent}\n\n${editor.getMarkdown()}`).then(() => toast('Copied')) },
          '-',
          { label: 'Delete thread', icon: 'trash', danger: true, run: remove },
        ])
      )
    );
    if (!feats.length) return;
    // Each feature folds open to show what it says; the pen opens it for editing.
    const detail = (f) =>
      h(
        'div.feature-detail',
        f.body && f.body.trim() ? h('div.feature-body', mdLite(f.body, { onLink: (u) => openHref(u) || panes.openTab(u) })) : h('p.muted', 'Nothing written yet.'),
        f.source && f.source.url
          ? h('button.meta-chip.feature-src', { type: 'button', title: f.source.url, onclick: () => panes.openTab(f.source.url) }, icon('link', 11), f.source.title || domainOf(f.source.url))
          : null
      );
    featuresBox.append(
      h('div.section-label', icon('bulb', 14), 'Features this thread gave'),
      feats.map((f) => {
        const item = h('div.feature-item');
        const caret = h('span.feature-caret');
        const toggle = () => {
          const open = !openFeatures.has(f.id);
          open ? openFeatures.add(f.id) : openFeatures.delete(f.id);
          paint(open);
        };
        const paint = (open) => {
          item.classList.toggle('open', open);
          clear(caret).append(icon(open ? 'chevronDown' : 'chevronRight', 14));
          row.setAttribute('aria-expanded', String(open));
          const d = item.querySelector('.feature-detail');
          if (open && !d) item.append(detail(f));
          if (!open && d) d.remove();
        };
        const row = h(
          'div.feature-row',
          { role: 'button', tabindex: '0', title: 'Show what it says', onclick: toggle, onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle()) },
          caret,
          h(`span.badge.s-${f.status}`, f.status),
          h('span.feature-id', f.id),
          h('span.feature-title', f.title),
          f.version ? h('span.muted', f.version) : null,
          iconBtn('pen', 'Open the feature page', (e) => {
            e.stopPropagation();
            app.go({ view: 'feature', slug, id: f.id });
          }, 'feature-edit')
        );
        item.append(row);
        paint(openFeatures.has(f.id));
        return item;
      })
    );
  }

  async function remove() {
    if (!(await confirmBox(`Delete “${title.textContent || 'Untitled'}”? It stays in git history once it has been published.`, { ok: 'Delete', danger: true }))) return;
    deleted = true;
    await api.threads.delete(slug, currentId);
    await app.loadThreads(slug);
    app.go({ view: 'threads', slug });
  }

  async function flush() {
    if (dirty || changed()) await save.flush();
  }

  center.append(
    h(
      'div.page-scroll',
      h('div.page', h('div.page-top-gap'), sourcesRow, parentRow, title, meta, editorRoot, subBox, featuresBox, h('div.page-bottom-gap'))
    )
  );
  renderSources();
  renderFeatures();
  renderFamily();

  editor = await createEditor(editorRoot, thread.body, {
    onChange: touch,
    blocks,
    references,
    refs: { lookup: (text) => refsFor(slug, text), open: (text, chip) => openRefs(slug, text, chip, () => title.textContent.trim()) },
  });
  loadRefs(slug).then(() => editor && editor.refreshRefs());
  const offRefs = app.on((what, d) => what === 'refs' && d && d.slug === slug && editor && editor.refreshRefs());
  lastSaved.body = editor.getMarkdown(); // as Milkdown writes it, so opening a page is not an edit
  if (!thread.title) title.focus();

  // what the capture shortcuts talk to
  app.thread = {
    slug,
    id: currentId,
    flush,
    title: () => title.textContent.trim(),
    appendQuote(md) {
      editor.append(md);
      touch();
      setTimeout(() => {
        const scroller = center.querySelector('.page-scroll');
        scroller && scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
      }, 50);
    },
    async addSource(src) {
      if (!src.url || sources.some((s) => s.url === src.url)) return false;
      await flush();
      sources = await api.threads.addSource(slug, currentId, src);
      renderSources();
      app.loadPublish();
      return true;
    },
    refreshFeatures: renderFeatures,
    refBlocks: () => editor.refBlocks(),
  };

  return () => {
    if (dirty || changed()) save.flush();
    offFamily();
    offRefs();
    closeRefs();
    editor && editor.destroy();
    app.thread = null;
  };
}
