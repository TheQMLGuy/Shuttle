// The feature store: ideas caught while reading, as a board (or table) per project.
import { h, icon, iconBtn, clear, modal, toast, confirmBox, menu, domainOf, ago, STATUSES } from '../ui.js';
import { native } from '../bridge.js';
import { app, api } from '../app.js';
import { panes } from '../panes.js';

const fileUrl = (p) => native.fileSrc(p); // Tauri's asset protocol (films and site media folders only)

// The form used both by the capture shortcut and by clicking a card.
export function openFeatureModal({ slug, feature = null, initial = {}, onSaved }) {
  const project = app.project(slug);
  const threads = app.threads[slug] || [];
  const f = feature || { title: '', body: '', status: 'idea', priority: 'normal', source: null, thread: null, ...initial };

  const titleIn = h('input.input.big', { value: f.title, placeholder: 'What should the app be able to do?', autofocus: true });
  const bodyIn = h('textarea.input', { rows: 7, placeholder: 'Why it matters, how it could work, what you read that made you think of it…' }, f.body || '');
  const statusIn = h('select.input', STATUSES.map((s) => h('option', { value: s.key, selected: s.key === f.status }, s.label)));
  const prioIn = h('select.input', ['low', 'normal', 'high'].map((p) => h('option', { value: p, selected: p === (f.priority || 'normal') }, p)));
  const threadIn = h(
    'select.input',
    h('option', { value: '' }, '— no thread —'),
    threads.map((t) => h('option', { value: t.id, selected: t.id === f.thread }, t.title || 'Untitled'))
  );
  let source = f.source;
  const sourceBox = h('div.source-box');
  const renderSource = () => {
    clear(sourceBox);
    if (!source || !source.url) return sourceBox.append(h('span.muted', 'No source'));
    sourceBox.append(
      h('img.chip-fav', { src: `https://www.google.com/s2/favicons?sz=32&domain=${domainOf(source.url)}`, onerror: (e) => e.target.remove() }),
      h('a.link', { href: '#', onclick: (e) => { e.preventDefault(); panes.openTab(source.url); } }, source.title || source.url),
      iconBtn('x', 'Remove source', () => { source = null; renderSource(); })
    );
  };
  renderSource();

  const extra = [];
  if (feature) {
    if (feature.version) extra.push(h('div.kv', h('span', 'Version'), h('b', feature.version)));
    if (feature.commit) extra.push(h('div.kv', h('span', 'Commit'), h('code', feature.commit)));
    if (feature.videoLocal) extra.push(h('video.feature-video', { controls: true, preload: 'metadata', src: fileUrl(feature.videoLocal) }));
    if (feature.summary) extra.push(h('details.summary', h('summary', 'What Claude built'), h('p', feature.summary)));
  }

  const save = async (close) => {
    const data = {
      title: titleIn.value.trim() || 'Untitled feature',
      body: bodyIn.value.trim(),
      status: statusIn.value,
      priority: prioIn.value,
      thread: threadIn.value || null,
      source,
    };
    try {
      const saved = feature ? await api.features.update(slug, feature.id, data) : await api.features.add(slug, data);
      close();
      toast(feature ? `${saved.id} saved` : `${saved.id} added to the ${project?.name || ''} feature store`, { kind: 'ok' });
      await app.loadProjects();
      app.loadPublish();
      onSaved && onSaved(saved);
      app.emit('features', slug);
    } catch (e) {
      toast(e.message, { kind: 'error' });
    }
  };

  const actions = [];
  if (feature)
    actions.push({
      label: 'Delete',
      danger: true,
      run: async (close) => {
        if (!(await confirmBox(`Delete ${feature.id} “${feature.title}”?`, { ok: 'Delete', danger: true }))) return;
        await api.features.delete(slug, feature.id);
        close();
        await app.loadProjects();
        app.emit('features', slug);
        onSaved && onSaved(null);
      },
    });
  actions.push({ label: 'Cancel', run: (c) => c() }, { label: feature ? 'Save' : 'Add to feature store', primary: true, run: save });

  modal({
    title: feature ? `${feature.id} · ${project?.name || ''}` : `New feature · ${project?.name || ''}`,
    width: 620,
    body: h(
      'div.form',
      titleIn,
      bodyIn,
      h('div.form-grid', h('label', 'Status', statusIn), h('label', 'Priority', prioIn), h('label.span2', 'Thread', threadIn)),
      h('div.form-row', h('span.form-label', 'Source'), sourceBox),
      extra,
      h('div.hint', 'Ctrl+Enter to save · Esc to cancel')
    ),
    actions,
  });
}

export async function renderFeatures(center, { slug }) {
  const project = app.project(slug);
  if (!project) return center.append(h('div.empty', 'No such project.'));
  let mode = (app.uiState && app.uiState.featureMode) || 'board';
  let filter = '';
  const body = h('div.features-body');

  const header = h(
    'div.db-header',
    h('div.db-title', icon('bulb', 26), h('h1', 'Feature store')),
    h('p.db-sub', 'Everything the app could do, caught while you read. Claude picks from here when it plans a version.'),
    h(
      'div.db-toolbar',
      h('div.seg', ['board', 'table'].map((m) => h(`button.seg-btn${m === mode ? '.on' : ''}`, { type: 'button', onclick: () => { mode = m; api.state.ui({ featureMode: m }); app.uiState.featureMode = m; draw(); header.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('on', b.textContent.toLowerCase().includes(m))); } }, icon(m === 'board' ? 'board' : 'list', 14), m === 'board' ? 'Board' : 'Table'))),
      h('div.search-box', icon('search', 14), h('input', { placeholder: 'Filter…', oninput: (e) => { filter = e.target.value.toLowerCase(); draw(); } })),
      h('span.grow'),
      h('button.btn.primary', { type: 'button', onclick: () => openFeatureModal({ slug, onSaved: draw }) }, icon('plus', 15), 'New')
    )
  );

  async function draw() {
    const all = await api.features.list(slug);
    const list = all.filter((f) => !filter || `${f.id} ${f.title} ${f.body}`.toLowerCase().includes(filter));
    clear(body);
    if (!all.length) {
      body.append(
        h(
          'div.empty-big',
          icon('bulb', 36),
          h('h3', 'No features yet'),
          h('p', 'While reading in a thread, select text and press ', h('kbd', 'Ctrl+Shift+F'), '. From any other app, copy text and press ', h('kbd', 'Ctrl+Alt+F'), '.'),
          h('button.btn.primary', { type: 'button', onclick: () => openFeatureModal({ slug, onSaved: draw }) }, 'Add the first one')
        )
      );
      return;
    }
    if (mode === 'board') body.append(board(list));
    else body.append(table(list));
  }

  function card(f) {
    const threadTitle = (app.threads[slug] || []).find((t) => t.id === f.thread)?.title;
    const c = h(
      'div.card',
      { draggable: 'true', tabindex: '0', 'data-nav': `feature:${f.id}`, onclick: () => app.go({ view: 'feature', slug, id: f.id }) },
      h('div.card-top', h('span.feature-id', f.id), f.priority === 'high' ? h('span.badge.s-high', 'high') : null, f.video || f.videoLocal ? h('span.badge.s-film', icon('film', 11), 'film') : null),
      h('div.card-title', f.title),
      f.body ? h('div.card-body', f.body.length > 140 ? f.body.slice(0, 140) + '…' : f.body) : null,
      h(
        'div.card-meta',
        f.source && f.source.url ? h('span.meta-chip', icon('link', 11), domainOf(f.source.url)) : null,
        threadTitle ? h('span.meta-chip', icon('threads', 11), threadTitle.length > 28 ? threadTitle.slice(0, 26) + '…' : threadTitle) : null,
        f.version ? h('span.meta-chip.strong', f.version) : null
      )
    );
    c.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/feature', f.id);
      c.classList.add('dragging');
    });
    c.addEventListener('dragend', () => c.classList.remove('dragging'));
    return c;
  }

  function board(list) {
    return h(
      'div.board',
      STATUSES.map((s) => {
        const items = list.filter((f) => (f.status || 'idea') === s.key);
        const col = h(
          `div.col.col-${s.key}`,
          h('div.col-head', h(`span.badge.s-${s.key}`, s.label), h('span.muted', items.length)),
          items.map(card),
          s.key === 'idea' || s.key === 'next' ? h('button.col-add', { type: 'button', onclick: () => openFeatureModal({ slug, initial: { status: s.key }, onSaved: draw }) }, icon('plus', 14), 'New') : null
        );
        col.addEventListener('dragover', (e) => {
          e.preventDefault();
          col.classList.add('drop');
        });
        col.addEventListener('dragleave', () => col.classList.remove('drop'));
        col.addEventListener('drop', async (e) => {
          e.preventDefault();
          col.classList.remove('drop');
          const id = e.dataTransfer.getData('text/feature');
          if (!id) return;
          await api.features.update(slug, id, { status: s.key });
          app.loadPublish();
          draw();
        });
        return col;
      })
    );
  }

  function table(list) {
    return h(
      'table.db-table',
      h('thead', h('tr', ['ID', 'Feature', 'Status', 'Priority', 'Source', 'Thread', 'Version', 'Added'].map((t) => h('th', t)))),
      h(
        'tbody',
        list.map((f) =>
          h(
            'tr',
            { onclick: () => app.go({ view: 'feature', slug, id: f.id }) },
            h('td.mono', f.id),
            h('td.strong', f.title),
            h('td', h(`span.badge.s-${f.status}`, STATUSES.find((s) => s.key === f.status)?.label || f.status)),
            h('td', f.priority || 'normal'),
            h('td', f.source && f.source.url ? domainOf(f.source.url) : ''),
            h('td', (app.threads[slug] || []).find((t) => t.id === f.thread)?.title || ''),
            h('td', f.version || ''),
            h('td.muted', ago(f.created))
          )
        )
      )
    );
  }

  center.append(h('div.page-scroll.wide', h('div.db', header, body)));
  draw();
  const off = app.on((what, s) => what === 'features' && s === slug && draw());
  return off;
}
