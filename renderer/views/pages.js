// Home, a project's overview, and its list of threads.
import { h, icon, iconBtn, clear, ago, toast, promptBox, modal, menu } from '../ui.js';
import { app, api } from '../app.js';
import { threadTreeView } from './tree.js';
import { renderTeam } from './team.js';

export async function newProject() {
  const name = await promptBox('New project', { placeholder: 'e.g. Paper reader' });
  if (!name) return;
  try {
    const slug = await api.projects.create({ name });
    await app.loadProjects();
    app.go({ view: 'project', slug });
  } catch (e) {
    toast(e.message, { kind: 'error' });
  }
}

// Deleting a project: what goes, what stays, and its name typed to confirm.
export function deleteProject(slug) {
  const p = app.project(slug);
  if (!p) return;
  const input = h('input.input', { placeholder: p.name, autofocus: true });
  const n = (x, one, many) => `${x} ${x === 1 ? one : many}`;
  const m = modal({
    title: `Delete ${p.name}?`,
    width: 520,
    body: h(
      'div.form',
      h('p', 'Deleted from your site folder: ', h('b', n(p.threadCount || 0, 'thread', 'threads')), ', ', h('b', n(p.featureCount || 0, 'feature', 'features')), ', ', h('b', n(p.experimentCount || 0, 'experiment', 'experiments')), ', its versions and its films.'),
      h('p.muted', 'Your next Publish takes it off ', app.settings.siteUrl || 'your site', '. Git history keeps a copy until then and after.'),
      p.codebase ? h('p.muted', 'Your code in ', h('code', p.codebase), ' is not touched.') : null,
      h('label', 'Type the project’s name to confirm', input)
    ),
    actions: [
      { label: 'Cancel', run: (close) => close() },
      {
        label: 'Delete project',
        primary: true,
        danger: true,
        run: async (close) => {
          if (input.value.trim() !== p.name) return toast(`Type “${p.name}” to confirm.`, { kind: 'error' });
          try {
            await api.projects.delete(slug);
          } catch (e) {
            return toast(e.message, { kind: 'error' });
          }
          close();
          // its panes (tabs and chats) go too
          const ui = (app.uiState = app.uiState || {});
          if (ui.projectPanes && ui.projectPanes[slug]) {
            delete ui.projectPanes[slug];
            api.state.ui({ projectPanes: ui.projectPanes });
          }
          if (app.route.slug === slug) app.go({ view: 'home' });
          await app.loadProjects();
          app.loadPublish();
          toast(`${p.name} deleted. Publish to take it off the site.`, { kind: 'ok' });
        },
      },
    ],
  });
  input.addEventListener('keydown', (e) => e.key === 'Enter' && input.value.trim() === p.name && m.card.querySelector('.modal-foot .btn.primary').click());
}

export function projectMenu(slug, x, y) {
  menu(x, y, [
    { label: 'Open', icon: 'spool', run: () => app.go({ view: 'project', slug }) },
    { label: 'New thread', icon: 'plus', run: () => newThread(slug) },
    { label: 'Open the published page', icon: 'globe', run: () => api.shell.open(`${app.settings.siteUrl}/projects/${slug}/`) },
    '-',
    { label: 'Delete project', icon: 'trash', danger: true, run: () => deleteProject(slug) },
  ]);
}

// A thread under another one: asks for its question, so its id (and links to it) never change.
export async function createSubthread(slug, parent, { open = true } = {}) {
  const title = await promptBox('New subthread', { placeholder: 'What do you want to follow from here?', ok: 'Create' });
  if (!title) return null;
  const id = await api.threads.create(slug, title, parent);
  await app.loadThreads(slug);
  if (open) app.go({ view: 'thread', slug, id });
  return { id, title };
}

export async function newThread(slug) {
  slug = slug || app.currentSlug();
  if (!slug) return newProject();
  const id = await api.threads.create(slug, '');
  await app.loadThreads(slug);
  app.go({ view: 'thread', slug, id });
}

export function renderHome(center) {
  const s = app.settings;
  const page = h('div.page');
  center.append(h('div.page-scroll', page));
  page.append(h('div.page-top-gap'), h('div.hero-title', icon('spool', 40), h('h1', 'Shuttle')), h('p.lede', 'Follow threads with Claude and the web, catch features while you read, then let Claude build them version by version, with a teaching film for every feature.'));
  if (!s.siteRepo) {
    page.append(
      h(
        'div.callout',
        h('h3', 'Where is your site repo?'),
        h('p', 'Shuttle keeps every project inside your GitHub Pages site repo, a local clone of <you>.github.io (projects/<name>/), so publishing is one push.'),
        h('button.btn.primary', { type: 'button', onclick: async () => { const d = await api.codebase.pick(); if (d) { await app.saveSettings({ siteRepo: d }); await app.loadProjects(); app.go({ view: 'home' }); } } }, icon('folder', 15), 'Choose the folder')
      )
    );
    return;
  }
  page.append(
    h('div.row', h('h2.section-title', 'Projects'), h('span.grow'), h('button.btn', { type: 'button', onclick: newProject }, icon('plus', 15), 'New project')),
    app.projects.length
      ? h(
          'div.cards',
          app.projects.map((p) =>
            h(
              'button.proj-card',
              { type: 'button', 'data-nav': `project:${p.slug}`, onclick: () => app.go({ view: 'project', slug: p.slug }) },
              h('div.proj-name', p.name),
              p.summary ? h('div.muted', p.summary) : null,
              h('div.proj-stats', h('span', icon('threads', 13), `${p.threadCount} threads`), h('span', icon('bulb', 13), `${p.openFeatures} open features`), h('span', icon('code', 13), p.latestVersion || 'no version yet'))
            )
          )
        )
      : h('div.empty-big', icon('spool', 36), h('h3', 'Start with a project'), h('p', 'A project holds threads, a feature store and a codebase.'), h('button.btn.primary', { type: 'button', onclick: newProject }, 'New project')),
    h('h2.section-title', 'How it flows'),
    h(
      'ol.flow',
      h('li', h('b', 'Threads.'), ' Every question becomes a page. Claude sits on the left and the web on the right: one chat and one browser per project, shared by all its threads.'),
      h('li', h('b', 'Catch.'), ' Select text anywhere and press ', h('kbd', 'Ctrl+Shift+F'), ' for a feature, or ', h('kbd', 'Ctrl+Shift+Q'), ' to quote it into the thread with its source. Selecting text also shows a small bar: from the web, ask the AI or quote it to your notes; from the AI, quote it or search the web; from your notes, ask the AI or search the web.'),
      h('li', h('b', 'Plan.'), ' On the Codebase page Claude reads the feature store and decides what the next version holds.'),
      h('li', h('b', 'Build.'), ' Claude Code implements each feature, then makes a film about it with your teaching prompt, tags the version and publishes it.'),
      h('li', h('b', 'Publish.'), ' ', h('kbd', 'Ctrl+Shift+P'), ' pushes threads, features, versions and films to ', h('a.link', { href: '#', onclick: (e) => { e.preventDefault(); api.shell.open(`${s.siteUrl}/projects/`); } }, `${s.siteUrl.replace(/^https?:\/\//, '')}/projects/`), '.')
    )
  );
}

export async function renderProject(center, { slug }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));
  // a Team project lives in the team's Notion: its page there takes the middle column
  if (p.notes === 'team') return renderTeam(center, { slug, id: '', thread: { title: p.name, sources: [] } });
  const nameEl = h('div.page-title', { contenteditable: 'plaintext-only', 'data-placeholder': 'Project name' }, p.name);
  const summaryEl = h('div.page-summary', { contenteditable: 'plaintext-only', 'data-placeholder': 'One line: what is this project?' }, p.summary || '');
  const saveMeta = async () => {
    await api.projects.update(slug, { name: nameEl.textContent.trim() || p.name, summary: summaryEl.textContent.trim() });
    await app.loadProjects();
    app.loadPublish();
  };
  nameEl.addEventListener('blur', saveMeta);
  summaryEl.addEventListener('blur', saveMeta);
  [nameEl, summaryEl].forEach((el) => el.addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), el.blur())));
  const threads = app.threads[slug] || [];
  const recent = [...threads].sort((a, b) => (b.updated || '').localeCompare(a.updated || '')).slice(0, 6);
  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page',
        h('div.page-top-gap'),
        nameEl,
        summaryEl,
        h('div.page-meta', h('span', `Started ${ago(p.created)}`), h('span.grow'), iconBtn('more', 'More', (e) => projectMenu(slug, e.clientX, e.clientY))),
        h(
          'div.cards.three',
          h('button.big-card', { type: 'button', 'data-nav': 'threads', onclick: () => app.go({ view: 'threads', slug }) }, icon('threads', 22), h('b', 'Threads'), h('span.figure', threads.length), h('span.muted', 'questions followed')),
          h('button.big-card', { type: 'button', 'data-nav': 'features', onclick: () => app.go({ view: 'features', slug }) }, icon('bulb', 22), h('b', 'Feature store'), h('span.figure', p.openFeatures), h('span.muted', `open of ${p.featureCount}`)),
          h('button.big-card', { type: 'button', 'data-nav': 'codebase', onclick: () => app.go({ view: 'codebase', slug }) }, icon('code', 22), h('b', 'Codebase'), h('span.figure', p.latestVersion || '—'), h('span.muted', p.codebase ? 'latest version' : 'not linked yet')),
          h('button.big-card', { type: 'button', 'data-nav': 'data', onclick: () => app.go({ view: 'data', slug }) }, icon('database', 22), h('b', 'Data'), h('span.figure', '▦'), h('span.muted', 'tables for pandas'))
        ),
        h('div.row', h('h2.section-title', 'Recent threads'), h('span.grow'), h('button.btn', { type: 'button', onclick: () => newThread(slug) }, icon('plus', 15), 'New thread')),
        recent.length ? h('div.list', recent.map((t) => threadRow(slug, t))) : h('p.muted', 'No threads yet. Press Ctrl+N.'),
        h('h2.section-title', 'On your site'),
        h('p', h('a.link', { href: '#', onclick: (e) => { e.preventDefault(); api.shell.open(`${app.settings.siteUrl}/projects/${slug}/`); } }, `${app.settings.siteUrl.replace(/^https?:\/\//, '')}/projects/${slug}/`), h('span.muted', '  (after you publish)'))
      )
    )
  );
}

export function threadRow(slug, t, depth = 0) {
  return h(
    'button.list-row',
    { type: 'button', 'data-nav': `thread:${t.id}`, style: depth ? { paddingLeft: 10 + depth * 22 + 'px' } : null, onclick: () => app.go({ view: 'thread', slug, id: t.id }) },
    icon(depth ? 'subthread' : 'page', 16),
    h('span.list-title', t.title || 'Untitled'),
    h('span.grow'),
    h('span.muted', ago(t.updated))
  );
}

// A project's threads: as a tree (the project, its threads, their subthreads, left to right) or a list.
export function renderThreads(center, { slug }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));
  const threads = app.threads[slug] || [];
  const ui = (app.uiState = app.uiState || {});
  let mode = ui.threadsMode === 'list' ? 'list' : 'tree';
  const body = h('div.threads-body');
  const seg = h(
    'div.seg',
    ['tree', 'list'].map((m) =>
      h(
        `button.seg-btn${m === mode ? '.on' : ''}`,
        {
          type: 'button',
          'data-m': m,
          onclick: () => {
            mode = m;
            ui.threadsMode = m;
            api.state.ui({ threadsMode: m });
            seg.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
            draw();
          },
        },
        icon(m === 'tree' ? 'tree' : 'list', 14),
        m === 'tree' ? 'Tree' : 'List'
      )
    )
  );
  const draw = () => {
    clear(body);
    body.className = `threads-body ${mode}`;
    if (!threads.length) return body.append(h('div.empty-big', icon('threads', 36), h('h3', 'No threads yet'), h('p', 'Start one with Ctrl+N.')));
    body.append(mode === 'tree' ? threadTreeView(slug, { createSubthread, newThread }) : h('div.list', app.threadTree(slug).map((t) => threadRow(slug, t, t.depth))));
  };
  center.append(
    h(
      'div.page-scroll.threads-scroll',
      h(
        'div.page',
        h('div.page-top-gap'),
        h('div.db-title', icon('threads', 26), h('h1', `Threads (${p.name})`)),
        h('p.db-sub', 'Each thread is a question you follow, with its own AI chat on the left and its own web tabs on the right. A subthread follows something from its thread.'),
        h('div.row', threads.length ? seg : null, h('span.grow'), h('button.btn.primary', { type: 'button', onclick: () => newThread(slug) }, icon('plus', 15), 'New thread'))
      ),
      body
    )
  );
  draw();
}
