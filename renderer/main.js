import './bridge.js'; // first: everything below reads window.spool
import './style.css';
import { h, icon, iconBtn, clear, modal, toast, menu, domainOf, confirmBox, fileUrl } from './ui.js';
import { app, api } from './app.js';
import { panes } from './panes.js';
import { renderThread } from './views/thread.js';
import { renderFeatures, openFeatureModal } from './views/features.js';
import { renderReferences } from './views/references.js';
import { renderCodebase } from './views/codebase.js';
import { renderDescription } from './views/description.js';
import { renderUnderstanding } from './views/understanding.js';
import { renderWorkbench } from './views/workbench.js';
import { renderExperiments, renderExperiment, onCopiedPython } from './views/experiments.js';
import { renderData } from './views/data.js';
import { renderFeature } from './views/feature.js';
import { renderRuns } from './views/runs.js';
import { renderSettings } from './views/settings.js';
import { renderHome, renderProject, renderThreads, newProject, newThread, projectMenu, createSubthread } from './views/pages.js';
import { mountSelectionBar } from './select.js';
import { startBackgroundRefs, bgRefs, tick as refsTick, storeCount, loadRefs } from './refs.js';

const VIEWS = {
  home: renderHome,
  project: renderProject,
  threads: renderThreads,
  thread: renderThread,
  features: renderFeatures,
  references: renderReferences,
  codebase: renderCodebase,
  description: renderDescription,
  understanding: renderUnderstanding,
  workbench: renderWorkbench,
  experiments: renderExperiments,
  experiment: renderExperiment,
  data: renderData,
  feature: renderFeature,
  runs: renderRuns,
  settings: renderSettings,
};

// ---------- layout ----------
const sidebar = h('aside#sidebar');
const crumbs = h('div.crumbs');
const topActions = h('div.top-actions');
// Window buttons in the Windows 11 style; the bar itself drags the window (double-click maximises).
const winBtn = (cls, glyph, title, run) => h(`button.win-btn.${cls}`, { type: 'button', title, onclick: run }, glyph);
const maxBtn = winBtn('max', '\uE922', 'Maximise', () => api.win.toggleMaximize().then(setMaxGlyph));
const setMaxGlyph = (max) => { maxBtn.textContent = max ? '\uE923' : '\uE922'; maxBtn.title = max ? 'Restore' : 'Maximise'; };
const winControls = h('div.win-controls', winBtn('min', '\uE921', 'Minimise', () => api.win.minimize()), maxBtn, winBtn('close', '\uE8BB', 'Close', () => api.win.close()));
const topbar = h('header#topbar', { 'data-tauri-drag-region': 'deep' }, iconBtn('panelLeft', 'Toggle sidebar (Ctrl+\\)', () => toggleSidebar(), 'sidebar-toggle'), crumbs, h('span.grow'), topActions, winControls);
const center = h('section#center');
const workspace = h('div#workspace');
const main = h('div#main', topbar, workspace);
document.getElementById('app').append(sidebar, main);

let cleanup = null;
let renderToken = 0;

async function renderRoute() {
  const token = ++renderToken;
  if (cleanup) {
    try {
      await cleanup();
    } catch {}
    cleanup = null;
  }
  clear(center);
  const r = app.route;
  panes.applyFor(r);
  const fn = VIEWS[r.view] || renderHome;
  const c = await fn(center, r);
  if (token !== renderToken) {
    c && c();
    return;
  }
  cleanup = c || null;
  renderTop();
  renderSidebar();
  markNav();
}

// ---------- arrow keys ----------
// Left: up to the page above (a subthread → its thread → Threads → the project → Home). Up/Down: pick a
// page in the list on screen (projects, threads, subthreads, experiments, features). Right or Enter: open
// it. Never while you type: Esc leaves the page text first.
const navKey = (r) => (r.view === 'thread' || r.view === 'experiment' || r.view === 'feature' ? `${r.view}:${r.id}` : r.view === 'data' && r.table ? `table:${r.table}` : r.view === 'project' ? `project:${r.slug}` : r.view);
function upRoute(r) {
  if (r.view === 'thread') {
    const t = (app.threads[r.slug] || []).find((x) => x.id === r.id);
    const parent = t && t.parent && (app.threads[r.slug] || []).find((x) => x.id === t.parent);
    return parent ? { view: 'thread', slug: r.slug, id: parent.id } : { view: 'threads', slug: r.slug };
  }
  if (r.view === 'experiment') return { view: 'experiments', slug: r.slug };
  if (r.view === 'feature') return { view: 'features', slug: r.slug };
  if (r.view === 'understanding' || r.view === 'workbench') return { view: 'codebase', slug: r.slug };
  if (r.slug && r.view !== 'project') return { view: 'project', slug: r.slug };
  if (r.view === 'project' || r.view === 'runs' || r.view === 'settings') return { view: 'home' };
  return null;
}
const navRows = () => [...center.querySelectorAll('[data-nav]')].filter((x) => x.offsetParent !== null);
function pickRow(row) {
  center.querySelectorAll('.nav-on').forEach((x) => x.classList.remove('nav-on'));
  if (!row) return;
  row.classList.add('nav-on');
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest' });
}
// After going up, the page you came from is the one picked.
function markNav() {
  const from = app.navFrom;
  app.navFrom = null;
  if (from) pickRow(navRows().find((x) => x.dataset.nav === from));
}
document.addEventListener('keydown', (e) => {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
  const a = document.activeElement;
  if (a && a.closest && a.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, #sidebar')) return;
  if (document.querySelector('.modal-back, .ctx-menu')) return;
  if (e.key === 'ArrowLeft') {
    const up = upRoute(app.route);
    if (!up) return;
    e.preventDefault();
    app.navFrom = navKey(app.route);
    app.go(up);
    return;
  }
  const rows = navRows();
  if (!rows.length) return;
  const at = rows.findIndex((x) => x.classList.contains('nav-on'));
  if (e.key === 'ArrowRight') {
    if (at < 0) return;
    e.preventDefault();
    rows[at].click();
    return;
  }
  e.preventDefault();
  const down = e.key === 'ArrowDown';
  pickRow(rows[at < 0 ? (down ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + (down ? 1 : -1)))]);
});
// the mouse picks too, so the keys carry on from where you clicked
document.addEventListener('mousedown', (e) => {
  const row = e.target.closest && e.target.closest('#center [data-nav]');
  center.querySelectorAll('.nav-on').forEach((x) => x !== row && x.classList.remove('nav-on'));
});

// ---------- sidebar ----------
function toggleSidebar() {
  document.body.classList.toggle('no-sidebar');
  api.state.ui({ sidebarHidden: document.body.classList.contains('no-sidebar') });
}

function renderSidebar() {
  const r = app.route;
  const expanded = (app.uiState.expanded = app.uiState.expanded || {});
  const setExpanded = (key, on) => {
    expanded[key] = on;
    api.state.ui({ expanded });
    renderSidebar();
  };
  const item = (opts) => {
    const { label, iconName, active, depth = 0, onclick, count, caret, onCaret, actions = [], muted } = opts;
    return h(
      `div.side-item${active ? '.active' : ''}${muted ? '.muted' : ''}`,
      { style: { paddingLeft: 8 + depth * 14 + 'px' }, onclick, oncontextmenu: opts.oncontextmenu },
      caret !== undefined
        ? h('button.caret', { type: 'button', onclick: (e) => { e.stopPropagation(); onCaret(); } }, icon(caret ? 'chevronDown' : 'chevronRight', 13))
        : h('span.caret-space'),
      icon(iconName, 15, 'side-icon'),
      h('span.side-label', label),
      count !== undefined && count !== null && count !== '' ? h('span.side-count', count) : null,
      actions.length ? h('span.side-actions', actions.map((a) => h('button.side-act', { type: 'button', title: a.title, onclick: (e) => { e.stopPropagation(); a.run(e); } }, icon(a.icon, 13)))) : null
    );
  };

  // the project's threads as a tree, without the subthreads of a thread you folded
  const visibleTree = (slug) => {
    const folded = new Set();
    return app.threadTree(slug).filter((t) => {
      if (t.parent && folded.has(t.parent)) {
        folded.add(t.id);
        return false;
      }
      if (t.kids && expanded[`${slug}/t/${t.id}`] === false) folded.add(t.id);
      return true;
    });
  };
  const running = app.jobs.filter((j) => j.status === 'running').length;
  const changes = (app.publish.files || []).length;
  clear(sidebar).append(
    h('div.side-head', { 'data-tauri-drag-region': 'deep' }, icon('spool', 20), h('b', 'Shuttle'), h('span.grow')),
    // a copy started on throwaway data (tests) says so, so it is never mistaken for your own Shuttle
    app.testCopy ? h('div.test-banner', { title: 'This window runs on test data in a temporary folder. Your own Shuttle and your projects are untouched.' }, 'Test copy · throwaway data') : null,
    h(
      'div.side-scroll',
      item({ label: 'Search', iconName: 'search', onclick: openSwitcher, count: 'Ctrl+K' }),
      item({ label: 'Home', iconName: 'home', active: r.view === 'home', onclick: () => app.go({ view: 'home' }) }),
      h('div.side-section', h('span', 'Projects'), h('button.side-act', { type: 'button', title: 'New project', onclick: newProject }, icon('plus', 13))),
      app.projects.map((p) => {
        const open = expanded[p.slug] !== false;
        const tOpen = expanded[`${p.slug}/threads`] !== false;
        const threads = app.threads[p.slug] || [];
        return h(
          'div.side-group',
          item({
            label: p.name,
            iconName: 'spool',
            active: r.view === 'project' && r.slug === p.slug,
            caret: open,
            onCaret: () => setExpanded(p.slug, !open),
            onclick: () => app.go({ view: 'project', slug: p.slug }),
            oncontextmenu: (e) => {
              e.preventDefault();
              projectMenu(p.slug, e.clientX, e.clientY);
            },
            actions: [{ icon: 'plus', title: 'New thread', run: () => newThread(p.slug) }],
          }),
          open
            ? [
                item({ label: 'Description', iconName: 'page', depth: 1, active: r.view === 'description' && r.slug === p.slug, onclick: () => app.go({ view: 'description', slug: p.slug }) }),
                item({
                  label: 'Threads',
                  iconName: 'threads',
                  depth: 1,
                  active: r.view === 'threads' && r.slug === p.slug,
                  caret: tOpen,
                  onCaret: () => setExpanded(`${p.slug}/threads`, !tOpen),
                  onclick: () => app.go({ view: 'threads', slug: p.slug }),
                  count: threads.length || '',
                  actions: [{ icon: 'plus', title: 'New thread (Ctrl+N)', run: () => newThread(p.slug) }],
                }),
                tOpen
                  ? visibleTree(p.slug).map((t) =>
                      item({
                        label: t.title || 'Untitled',
                        iconName: t.depth ? 'subthread' : 'page',
                        depth: 2 + t.depth,
                        muted: !t.title,
                        active: r.view === 'thread' && r.slug === p.slug && r.id === t.id,
                        caret: t.kids ? expanded[`${p.slug}/t/${t.id}`] !== false : undefined,
                        onCaret: () => setExpanded(`${p.slug}/t/${t.id}`, expanded[`${p.slug}/t/${t.id}`] === false),
                        onclick: () => app.go({ view: 'thread', slug: p.slug, id: t.id }),
                        actions: [{ icon: 'plus', title: 'New subthread', run: () => createSubthread(p.slug, t.id) }],
                        oncontextmenu: (e) => {
                          e.preventDefault();
                          menu(e.clientX, e.clientY, [
                            { label: 'Open', icon: 'page', run: () => app.go({ view: 'thread', slug: p.slug, id: t.id }) },
                            { label: 'New subthread', icon: 'subthread', run: () => createSubthread(p.slug, t.id) },
                            { label: 'Delete', icon: 'trash', danger: true, run: async () => { if (await confirmBox(`Delete “${t.title || 'Untitled'}”?`, { ok: 'Delete', danger: true })) { await api.threads.delete(p.slug, t.id); if (r.id === t.id) app.go({ view: 'threads', slug: p.slug }); await app.loadThreads(p.slug); } } },
                          ]);
                        },
                      })
                    )
                  : null,
                item({ label: 'Feature store', iconName: 'bulb', depth: 1, active: r.view === 'features' && r.slug === p.slug, onclick: () => app.go({ view: 'features', slug: p.slug }), count: p.openFeatures || '' }),
                (() => {
                  const c = storeCount(p.slug);
                  return item({ label: 'References', iconName: 'book', depth: 1, active: r.view === 'references' && r.slug === p.slug, onclick: () => app.go({ view: 'references', slug: p.slug }), count: c.fresh ? `${c.fresh} new` : c.total || '' });
                })(),
                item({ label: 'Experiments', iconName: 'flask', depth: 1, active: (r.view === 'experiments' || r.view === 'experiment') && r.slug === p.slug, onclick: () => app.go({ view: 'experiments', slug: p.slug }), count: p.experimentCount || '' }),
                item({ label: 'Data', iconName: 'database', depth: 1, active: r.view === 'data' && r.slug === p.slug, onclick: () => app.go({ view: 'data', slug: p.slug }) }),
                item({ label: 'Codebase', iconName: 'code', depth: 1, active: (r.view === 'codebase' || r.view === 'understanding' || r.view === 'workbench') && r.slug === p.slug, onclick: () => app.go({ view: 'codebase', slug: p.slug }), count: p.latestVersion || '' }),
              ]
            : null
        );
      }),
      item({ label: 'New project', iconName: 'plus', muted: true, onclick: newProject })
    ),
    h(
      'div.side-foot',
      item({ label: 'Runs', iconName: 'activity', active: r.view === 'runs', onclick: () => app.go({ view: 'runs' }), count: running ? `${running} running` : '' }),
      item({ label: 'Publish', iconName: 'upload', onclick: openPublish, count: changes ? `${changes}` : app.publish.ahead ? `${app.publish.ahead}↑` : '' }),
      item({ label: 'Settings', iconName: 'sliders', active: r.view === 'settings', onclick: () => app.go({ view: 'settings' }) })
    )
  );
  const act = sidebar.querySelector('.side-item.active');
  act && act.scrollIntoView({ block: 'nearest' });
}

// ---------- top bar ----------
function renderTop() {
  const r = app.route;
  const p = r.slug && app.project(r.slug);
  const parts = [];
  const crumb = (label, route) => h('button.crumb', { type: 'button', onclick: route ? () => app.go(route) : null }, label);
  if (p) parts.push(crumb(p.name, { view: 'project', slug: p.slug }));
  if (r.view === 'thread' || r.view === 'threads') parts.push(crumb('Threads', { view: 'threads', slug: r.slug }));
  if (r.view === 'thread') {
    for (const a of app.threadAncestors(r.slug, r.id)) parts.push(crumb(a.title || 'Untitled', { view: 'thread', slug: r.slug, id: a.id }));
    parts.push(crumb((app.threads[r.slug] || []).find((t) => t.id === r.id)?.title || 'Untitled'));
  }
  if (r.view === 'features') parts.push(crumb('Feature store'));
  if (r.view === 'references') parts.push(crumb('References'));
  if (r.view === 'experiments' || r.view === 'experiment') parts.push(crumb('Experiments', { view: 'experiments', slug: r.slug }));
  if (r.view === 'experiment') parts.push(crumb(r.id));
  if (r.view === 'feature') parts.push(crumb('Feature store', { view: 'features', slug: r.slug }), crumb(r.id));
  if (r.view === 'data') parts.push(crumb('Data', r.table ? { view: 'data', slug: r.slug } : null));
  if (r.view === 'data' && r.table) parts.push(crumb(r.table));
  if (r.view === 'codebase') parts.push(crumb('Codebase'));
  if (r.view === 'understanding' || r.view === 'workbench') parts.push(crumb('Codebase', { view: 'codebase', slug: r.slug }));
  if (r.view === 'understanding') parts.push(crumb(`Your understanding of ${r.version || ''}`));
  if (r.view === 'workbench') parts.push(crumb(r.file ? `Workbench · ${r.file}` : 'Workbench'));
  if (r.view === 'description') parts.push(crumb('Description'));
  if (r.view === 'runs') parts.push(crumb('Runs'));
  if (r.view === 'settings') parts.push(crumb('Settings'));
  if (r.view === 'home') parts.push(crumb('Home'));
  clear(crumbs).append(...parts.flatMap((x, i) => (i ? [h('span.crumb-sep', '/'), x] : [x])));
  const changes = (app.publish.files || []).length;
  clear(topActions).append(
    // Solo: your own notes, in Shuttle. Team: the team's Notion, in the middle column. Per project.
    !p ? null : notesSwitch(p),
    // the Claude and Web panes belong to a project: no toggles outside one
    !app.route.slug ? null : h(`button.pane-toggle${panes.visible.claude ? '.on' : ''}`, { type: 'button', title: 'AI pane: Claude, Indus or Claude Code (Ctrl+Shift+1)', onclick: () => panes.toggle('claude') }, icon('sparkles', 15), panes.aiName()),
    // a thread's note can be put away, so the AI and the web share the window (read and ask at once)
    r.view !== 'thread' ? null : h(`button.pane-toggle.note-toggle${panes.noteHidden() ? '' : '.on'}`, { type: 'button', title: panes.noteHidden() ? 'Show the note again (Ctrl+Shift+3)' : 'Hide the note: the AI and the web share the window (Ctrl+Shift+3)', onclick: () => panes.toggleNote() }, icon('page', 15), 'Note'),
    !app.route.slug ? null : h(`button.pane-toggle${panes.visible.web ? '.on' : ''}`, { type: 'button', title: 'Web pane (Ctrl+Shift+2)', onclick: () => panes.toggle('web') }, icon('globe', 15), 'Web'),
    h('span.top-sep'),
    h(`button.publish-btn${changes ? '.has' : ''}`, { type: 'button', title: 'Publish to GitHub (Ctrl+Shift+P)', onclick: openPublish }, icon('upload', 15), changes ? `Publish · ${changes}` : 'Publish')
  );
}

function notesSwitch(p) {
  const mode = p.notes === 'team' ? 'team' : 'solo';
  const set = async (m) => {
    if (m === mode) return;
    if (app.thread && app.thread.flush) await app.thread.flush();
    await api.projects.setLocal(p.slug, { notes: m });
    p.notes = m;
    app.emit('projects');
    // the project page and its threads are the pages that move to Notion
    if (app.route.view === 'thread' || app.route.view === 'project') app.go(app.route);
    toast(m === 'team' ? `${p.name} is a Team project: its pages are in Notion.` : `${p.name} is Solo again: its pages are Shuttle’s.`, { kind: 'ok', ms: 3200 });
  };
  const btn = (m, label, title) => h(`button.seg-btn${m === mode ? '.on' : ''}`, { type: 'button', 'data-notes': m, title, onclick: () => set(m) }, label);
  return h(
    'div.seg.notes-switch',
    { title: 'Where this project’s threads are written' },
    btn('solo', 'Solo', 'Solo: your own notes, as Shuttle pages (for your own projects)'),
    btn('team', 'Team', 'Team: your team’s Notion pages, in the middle column (for team projects)')
  );
}

// ---------- capture (shortcuts, context menus, toolbar buttons) ----------
const AI_NAMES = { claude: 'Claude', indus: 'Indus' }; // captures from the AI pane name the AI, not a web page
async function handleCapture(c) {
  if (c.from === 'app') {
    // The shortcut fired while focus was in Shuttle itself (editor, toolbar): use the web pane.
    if (c.kind === 'source') {
      const t = panes.activeTab();
      Object.assign(c, { url: t ? t.url : '', title: t ? t.title : '', from: 'web' });
    } else {
      const sel = String(window.getSelection() || '').trim();
      if (sel) Object.assign(c, { text: sel, from: 'notes', title: pageTitle() });
      else Object.assign(c, await panes.selectionFromPanes());
    }
  }
  if (c.kind === 'ask') return sendToAI(c);
  // "AI + notes": quoted into the note and put in the AI's message box, in one go
  if (c.kind === 'both') {
    const said = await handleCapture({ ...c, kind: 'quote', quiet: true });
    if (said === false) return;
    return sendToAI(c, said);
  }
  if (c.kind === 'featurenote') return addToFeature(c);
  if (['search', 'wiki', 'paper', 'github', 'youtube', 'books', 'arxiv'].includes(c.kind)) return searchWeb(c, c.kind === 'search' ? 'web' : c.kind);
  const slug = app.route.slug || app.currentSlug();
  if (!slug) return toast('Create a project first.', { kind: 'error' });
  const source = c.from === 'clipboard' ? null : c.url && /^https?:/i.test(c.url) ? { title: c.title || domainOf(c.url), url: c.url } : null;

  if (c.kind === 'feature') {
    const text = (c.text || '').trim();
    const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || '';
    openFeatureModal({
      slug,
      initial: {
        title: firstLine.length > 90 ? firstLine.slice(0, 88).replace(/\s+\S*$/, '') + '…' : firstLine,
        body: text ? text.split(/\r?\n/).map((l) => '> ' + l).join('\n') + '\n\n' : '',
        source: source && (AI_NAMES[c.from] ? { ...source, title: `${AI_NAMES[c.from]}: ${source.title || 'chat'}` } : source),
        thread: app.route.view === 'thread' ? app.thread?.id : null,
      },
      onSaved: () => app.thread && app.thread.refreshFeatures && app.thread.refreshFeatures(),
    });
    return;
  }
  if (c.kind === 'quote') {
    if (c.from === 'notion') return toast('That is in Notion already.', { ms: 1800 });
    const text = (c.text || '').trim();
    if (!text) return toast('Select some text first.', { kind: 'error' }), false;
    const label = AI_NAMES[c.from] || (c.title || domainOf(c.url) || 'source').replace(/[\[\]]/g, '');
    // the selection's own shape (a table, a list, code) when the pane could read it; else its text
    const body = (c.md || '').trim() || text;
    const quote = body.split(/\r?\n/).map((l) => (l ? '> ' + l : '>')).join('\n') + (c.url ? `\n>\n> — [${label}](${c.url})` : '') + '\n';
    if (!app.thread) return quoteIntoLatest(slug, quote, c.from === 'web' ? source : null, 'Quoted into', null, c.quiet);
    const said = app.thread.appendQuote(quote); // a Team thread says where it went
    if (c.from === 'web' && panes.isSourceUrl(c.url)) await app.thread.addSource(source);
    if (c.quiet) return said || 'Quoted into the thread';
    toast(said || 'Quoted into the thread', { kind: 'ok', ms: said ? 4200 : 1600 });
    return;
  }
  if (!app.thread) return toast('Open a thread first: sources belong to a thread.', { kind: 'error' });
  if (c.kind === 'source') {
    if (!panes.isSourceUrl(c.url)) return toast('Open a page in the web pane first.', { kind: 'error' });
    const added = await app.thread.addSource(source);
    toast(added ? `Saved as a source: ${source.title}` : 'Already a source of this thread', { kind: added ? 'ok' : 'info', ms: 1800 });
  }
}

// "To a feature": the selection becomes a note on the feature you pick (or a new feature from it).
async function addToFeature(c) {
  const text = (c.text || '').trim();
  if (!text) return toast('Select some text first.', { kind: 'error' });
  const slug = panes.project || app.route.slug || app.currentSlug();
  if (!slug) return toast('Open a project first.', { kind: 'error' });
  const threadId = app.route.view === 'thread' ? app.route.id : null;
  const list = await api.features.list(slug);
  const pick = await pickFeature(slug, text, list, threadId);
  if (!pick) return;
  const isWeb = c.from === 'web' && /^https?:/i.test(c.url || '');
  if (pick === 'new') {
    const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || '';
    openFeatureModal({
      slug,
      initial: {
        title: firstLine.length > 90 ? firstLine.slice(0, 88).replace(/\s+\S*$/, '') + '…' : firstLine,
        body: text.split(/\r?\n/).map((l) => '> ' + l).join('\n') + '\n\n',
        source: isWeb ? { title: c.title || domainOf(c.url), url: c.url } : null,
        thread: threadId,
      },
    });
    return;
  }
  const note = { text: (c.md || '').trim() || text, from: c.from === 'app' ? 'notes' : c.from || 'notes', url: /^https?:/i.test(c.url || '') ? c.url : '', title: c.title || '', thread: c.from === 'notes' || c.from === 'app' ? threadId || '' : '' };
  const feature = await api.features.addNote(slug, pick.id, note);
  app.emit('featureNote', { slug, id: pick.id, feature });
  app.emit('features', slug);
  app.loadPublish();
  toast(`Added to ${pick.id} · ${pick.title}`, { kind: 'ok', ms: 3600, action: { label: 'Open', run: () => app.go({ view: 'feature', slug, id: pick.id }) } });
}

// Which feature the note belongs to: this thread's features first, then the rest, newest first. Typing
// filters; Enter takes the first; the last line makes a new feature from the selection instead.
function pickFeature(slug, text, list, threadId) {
  return new Promise((resolve) => {
    let done = false;
    const order = [...list].sort((a, b) => (b.thread === threadId) - (a.thread === threadId) || (b.updated || b.created || '').localeCompare(a.updated || a.created || ''));
    const input = h('input.input.big', { placeholder: 'Which feature? Type to filter…', autofocus: true });
    const listBox = h('div.switch-list');
    const finish = (x) => {
      done = true;
      resolve(x);
      m.close();
    };
    const draw = () => {
      const q = input.value.toLowerCase().trim();
      const items = order.filter((f) => !q || `${f.id} ${f.title}`.toLowerCase().includes(q)).slice(0, 12);
      clear(listBox).append(
        items.map((f) =>
          h(
            'button.switch-item',
            { type: 'button', onclick: () => finish(f) },
            icon('bulb', 15),
            h('span.feature-id', f.id),
            h('span.grow-text', f.title),
            h(`span.badge.s-${f.status}`, f.status),
            f.notes && f.notes.length ? h('span.muted.small', `${f.notes.length} note${f.notes.length === 1 ? '' : 's'}`) : null
          )
        ),
        h('button.switch-item', { type: 'button', onclick: () => finish('new') }, icon('plus', 15), h('span', 'New feature from this…'))
      );
    };
    input.addEventListener('input', draw);
    input.addEventListener('keydown', (e) => e.key === 'Enter' && listBox.querySelector('button')?.click());
    const preview = text.length > 220 ? text.slice(0, 218) + '…' : text;
    const m = modal({ title: 'Add as a note to a feature', body: h('div.switcher', h('blockquote.note-preview', preview), input, listBox), width: 560, onClose: () => !done && resolve(null) });
    draw();
  });
}

// The title of the page you are on (a thread, an experiment...), for "from my notes on ...".
function pageTitle() {
  const t = document.querySelector('#center .page-title, #center .exp-title');
  return t ? (t.value || t.textContent || '').trim() : '';
}

// What the AI gets: the passage as a quote under a line saying where it is from. The question is yours:
// the text waits in the message box, unsent, with the cursor after it.
function forAI(c) {
  const quoted = c.text.trim().split(/\r?\n/).map((l) => '> ' + l).join('\n');
  let from = '';
  if (c.from === 'web' && c.url) from = `From ${c.title || domainOf(c.url)} (${c.url}):`;
  else if (c.from === 'notes') from = c.title ? `From my notes on "${c.title}":` : 'From my notes:';
  return (from ? from + '\n' : '') + quoted + '\n\n';
}

// `noted`: what "AI + notes" said about the quote, said in the same toast
async function sendToAI(c, noted = '') {
  if (!(c.text || '').trim()) return toast('Select some text first.', { kind: 'error' });
  if (!panes.project) return toast('Open a project first: its AI and browser live there.', { kind: 'error' });
  const body = forAI(c);
  const first = noted ? `${noted.replace(/\.$/, '')}. ` : '';
  if (await panes.toAI(body)) return toast(`${first}In ${panes.aiName()}'s message box: add your question and send.`, { kind: 'ok', ms: noted ? 4200 : 2600 });
  await api.clipboard.write(body);
  toast(`${first}${panes.aiName()}'s message box did not turn up, so it is copied: paste it there.`, { kind: 'info', ms: 4500 });
}

function searchWeb(c, engine = 'web') {
  if (!(c.text || '').trim()) return toast('Select some text first.', { kind: 'error' });
  if (!panes.project) return toast('Open a project first: its AI and browser live there.', { kind: 'error' });
  panes.search(c.text, engine);
}

// No thread open (an experiment, the feature store...): the quote goes to the thread you wrote in last.
async function quoteIntoLatest(slug, quote, source, said = 'Quoted into', open = null, quiet = false) {
  const list = await api.threads.list(slug);
  // the thread whose AI and web panes are on screen, else the one written in last
  const own = panes.project === slug && panes.thread && list.find((t) => t.id === panes.thread);
  const last = own || [...list].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))[0];
  let id = last && last.id;
  let title = (last && last.title) || 'Untitled';
  if (!id) {
    title = 'Notes';
    id = await api.threads.create(slug, title);
  }
  const t = await api.threads.read(slug, id);
  const body = (t.body || '').replace(/\s+$/, '');
  id = await api.threads.save(slug, id, { body: (body ? body + '\n\n' : '') + quote });
  if (source && panes.isSourceUrl(source.url)) await api.threads.addSource(slug, id, source).catch(() => {});
  await app.loadThreads(slug);
  if (quiet) return `${said} “${title}”`;
  toast(`${said} “${title}”`, { kind: 'ok', ms: 4200, action: open || { label: 'Open', run: () => app.go({ view: 'thread', slug, id }) } });
}

// A file you downloaded in the web or AI pane: Shuttle keeps it (~/.spool/downloads) and puts a link to it
// in your notes, in the page you have open, else the thread you wrote in last. The link is the address
// it came from, so it also works on your site; in Shuttle a click opens your saved copy in the web pane.
async function saveDownload(d) {
  if (!d) return;
  if (!d.ok) return toast(`The download of ${d.name || 'a file'} did not finish.`, { kind: 'error' });
  const open = { label: 'Open', run: () => panes.openTab(fileUrl(d.path)) };
  const slug = panes.project || app.route.slug;
  if (!slug) return toast(`Saved ${d.name} in Shuttle’s downloads`, { kind: 'ok', action: open });
  const tab = panes.activeTab();
  const fromTab = tab && tab.url === d.url && tab.title && !/^(https?|file):|\.(pdf|zip|csv)$/i.test(tab.title) ? tab.title : '';
  const name = (fromTab || d.name).replace(/([\[\]\\])/g, '\\$1');
  const md = `📄 [${name}](${/^https?:/i.test(d.url) ? d.url : fileUrl(d.path)})`;
  if (app.thread && app.thread.slug === slug) {
    const said = app.thread.appendQuote(md + '\n');
    toast(said ? `Saved “${d.name}”. ${said}` : `Saved “${d.name}” into this page`, { kind: 'ok', ms: 4200, action: open });
    return;
  }
  await quoteIntoLatest(slug, md + '\n', null, `Saved “${d.name}” into`, open);
}

// ---------- quick switcher ----------
function openSwitcher() {
  const input = h('input.input.big', { placeholder: 'Jump to a thread, feature store, codebase…', autofocus: true });
  const list = h('div.switch-list');
  const all = [];
  for (const p of app.projects) {
    all.push({ label: p.name, sub: 'Project', icon: 'spool', route: { view: 'project', slug: p.slug } });
    all.push({ label: `${p.name} · Feature store`, sub: `${p.openFeatures} open`, icon: 'bulb', route: { view: 'features', slug: p.slug } });
    all.push({ label: `${p.name} · References`, sub: 'What Claude Code found', icon: 'book', route: { view: 'references', slug: p.slug } });
    all.push({ label: `${p.name} · Codebase`, sub: p.latestVersion || '', icon: 'code', route: { view: 'codebase', slug: p.slug } });
    for (const t of app.threads[p.slug] || []) all.push({ label: t.title || 'Untitled', sub: p.name, icon: 'page', route: { view: 'thread', slug: p.slug, id: t.id } });
  }
  all.push({ label: 'Runs', icon: 'activity', route: { view: 'runs' } }, { label: 'Settings', icon: 'sliders', route: { view: 'settings' } });
  let sel = 0;
  let shown = [];
  const m = modal({ body: h('div.switcher', input, list), width: 600 });
  const draw = () => {
    const q = input.value.toLowerCase().trim();
    shown = all.filter((x) => !q || `${x.label} ${x.sub || ''}`.toLowerCase().includes(q)).slice(0, 12);
    sel = Math.min(sel, Math.max(0, shown.length - 1));
    clear(list).append(shown.map((x, i) => h(`button.switch-item${i === sel ? '.on' : ''}`, { type: 'button', onclick: () => go(x) }, icon(x.icon, 15), h('span', x.label), h('span.grow'), h('span.muted', x.sub || ''))));
  };
  const go = (x) => {
    m.close();
    app.go(x.route);
  };
  input.addEventListener('input', () => ((sel = 0), draw()));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') (sel = Math.min(shown.length - 1, sel + 1)), draw(), e.preventDefault();
    if (e.key === 'ArrowUp') (sel = Math.max(0, sel - 1)), draw(), e.preventDefault();
    if (e.key === 'Enter' && shown[sel]) go(shown[sel]);
  });
  draw();
}

// ---------- publish ----------
async function openPublish() {
  if (app.thread) await app.thread.flush();
  if (app.experiment) await app.experiment.flush();
  if (app.workbench) await app.workbench.flush();
  if (app.docPage) await app.docPage.flush();
  await app.loadPublish({ now: true });
  const s = app.publish;
  const names = [...new Set((s.files || []).map((f) => f.file.split('/')[1]).filter(Boolean))].map((slug) => app.project(slug)?.name || slug);
  const msg = h('input.input', { value: `spool: update ${names.join(', ') || 'projects'}` });
  const out = h('div.publish-out');
  const fileList = (s.files || []).length
    ? h('div.file-list', s.files.slice(0, 200).map((f) => h('div.file', h(`span.fcode.c-${f.code.replace('?', 'n')}`, f.code === '??' ? 'new' : f.code === 'M' ? 'edit' : f.code === 'D' ? 'del' : f.code), h('span.mono', f.file))))
    : h('p.muted', s.ahead ? `Nothing new to commit; ${s.ahead} commit(s) are waiting to be pushed.` : 'Everything is already published. (The first publish also adds the Projects pages to your site.)');
  modal({
    title: 'Publish to GitHub',
    width: 640,
    body: h(
      'div.form',
      s.error ? h('div.callout.warn', s.error) : null,
      h('p', 'Commits your projects to ', h('b', s.site || app.settings.siteRepo), ' (only projects/, public/projects/ and the Projects pages) and pushes, so ', h('b', `${app.settings.siteUrl}/projects/`), ' updates.'),
      fileList,
      h('label', 'Commit message', msg),
      out
    ),
    actions: [
      { label: 'Cancel', run: (c) => c() },
      {
        label: 'Commit and push',
        primary: true,
        run: async (close) => {
          clear(out).append(h('div.row', h('span.spinner'), 'Pushing…'));
          try {
            const r = await api.publish.run(msg.value.trim());
            clear(out).append(h(`div.callout.${r.ok ? 'ok' : 'warn'}`, r.message));
            await app.loadPublish({ now: true });
            if (r.ok) {
              toast(r.message, { kind: 'ok', ms: 6000, action: { label: 'Open site', run: () => api.shell.open(`${app.settings.siteUrl}/projects/`) } });
              close();
            }
          } catch (e) {
            clear(out).append(h('div.callout.warn', e.message));
          }
        },
      },
    ],
  });
}

// ---------- commands from the menu accelerators ----------
const COMMANDS = {
  'new-thread': () => newThread(app.route.slug),
  switcher: openSwitcher,
  publish: openPublish,
  settings: () => app.go({ view: 'settings' }),
  'toggle-sidebar': toggleSidebar,
  'toggle-claude': () => panes.toggle('claude'),
  'toggle-web': () => panes.toggle('web'),
  'toggle-note': () => panes.toggleNote(),
  'web-new-tab': () => {
    panes.openTab(app.settings.webHome || 'https://www.google.com');
    setTimeout(() => panes.web.address.focus(), 50);
  },
  'web-close-tab': () => panes.web.active && panes.closeTab(panes.web.active),
  'web-address': () => {
    panes.show('web', true);
    panes.web.address.focus();
  },
  'reload-pane': () => panes.reloadActive(),
  back: () => panes.history('back'),
  forward: () => panes.history('forward'),
};

// ---------- boot ----------
async function boot() {
  const state = await api.state.get();
  app.uiState = state.ui || {};
  if (app.uiState.sidebarHidden) document.body.classList.add('no-sidebar');
  await app.loadSettings();
  panes.root = workspace;
  panes.mount(workspace, center);
  await Promise.all([app.loadProjects().catch((e) => toast(e.message, { kind: 'error' })), app.loadJobs()]);
  app.loadPublish({ now: true });

  app.on((what) => {
    if (what === 'route') renderRoute();
    if (what === 'route' && app.route.slug) loadRefs(app.route.slug); // the sidebar's count of references
    if (what === 'route-silent' || what === 'projects' || what === 'jobs' || what === 'publish' || what === 'refs') {
      renderSidebar();
      renderTop();
    }
    if (what === 'panes') renderTop();
  });
  api.on.cmd((name) => COMMANDS[name] && COMMANDS[name]());
  api.on.capture((c) => handleCapture(c).catch((e) => toast(e.message, { kind: 'error' })));
  window.addEventListener('spool-capture', (e) => handleCapture({ ...e.detail, from: 'app', text: '', url: '', title: '' }).catch((err) => toast(err.message, { kind: 'error' })));
  api.on.webOpen(({ url, background }) => panes.openTab(url, { background }));
  api.on.download((d) => saveDownload(d).catch((e) => toast(e.message || String(e), { kind: 'error' })));
  api.app
    .info()
    .then((i) => {
      app.testCopy = !!(i && i.test);
      if (app.testCopy) {
        renderSidebar();
        window.__spool = { app, panes, refs: { state: bgRefs, tick: refsTick } }; // for the scripted tests; only in the test copy
      }
    })
    .catch(() => {});
  startBackgroundRefs();
  mountSelectionBar((kind, text) => handleCapture({ kind, text, url: '', title: pageTitle(), from: 'notes' }).catch((e) => toast(e.message, { kind: 'error' })));
  api.on.jobUpdate(async (j) => {
    const i = app.jobs.findIndex((x) => x.id === j.id);
    const before = i >= 0 ? app.jobs[i].status : null;
    if (i >= 0) app.jobs[i] = j;
    else app.jobs.unshift(j);
    app.emit('job', j);
    app.emit('jobs');
    if (j.kind === 'refs') return; // background references keep to themselves (refs.js)
    if (before === 'running' && j.status !== 'running') {
      if (j.kind === 'plan' && j.status === 'done') toast(`Plan ready: ${j.result.version} · ${j.result.title}`, { kind: 'ok', ms: 8000, action: { label: 'Review', run: () => app.go({ view: 'codebase', slug: j.project }) } });
      else if (j.kind === 'build' && j.status === 'done') toast(`${j.result?.version || 'Version'} built`, { kind: 'ok', ms: 8000 });
      else if (j.kind === 'v0' && j.status === 'done') toast('Version 0 is built. Watch its film, then write your understanding of it.', { kind: 'ok', ms: 9000, action: { label: 'Open', run: () => app.go({ view: 'codebase', slug: j.project }) } });
      else if (j.status === 'failed') toast(`${j.title} failed`, { kind: 'error', ms: 8000, action: { label: 'Log', run: () => app.go({ view: 'runs', id: j.id }) } });
      await app.loadProjects();
      app.loadPublish();
    }
  });
  // back in Shuttle after another app (files may have changed outside): refresh, but not on every click
  // from a pane back into the page, which also counts as focus
  window.addEventListener('focus', () => Date.now() - (app._pubAt || 0) > 20000 && app.loadPublish());
  api.on.maximized(setMaxGlyph);
  api.on.expClip(({ code }) => onCopiedPython(code).catch((e) => toast(e.message, { kind: 'error' })));
  api.win.isMaximized().then(setMaxGlyph).catch(() => {});
  // Closing the window: save the open thread or experiment and the web tabs first, then let Shuttle quit.
  api.on.flush(async () => {
    try {
      if (app.thread) await app.thread.flush();
      if (app.experiment) await app.experiment.flush();
      if (app.workbench) await app.workbench.flush();
      if (app.docPage) await app.docPage.flush();
      await panes.persistTabs.flush();
    } catch {}
    api.app.quit();
  });

  const saved = app.uiState.route;
  const valid = saved && (!saved.slug || app.project(saved.slug)) && (saved.view !== 'thread' || (app.threads[saved.slug] || []).some((t) => t.id === saved.id));
  app.route = valid ? saved : { view: app.projects.length ? 'project' : 'home', slug: app.projects[0]?.slug };
  renderRoute();
}

boot();
