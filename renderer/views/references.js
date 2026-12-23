// The reference store: everything Claude Code has found for a project while you were away, kept even when
// the block it was found for changes or goes. It grows on its own: blocks get their references (jobs.rs,
// "refs"), and once every block has them, Shuttle goes further (jobs.rs, "explore") for what the project
// still lacks: foundations, newer work, code, lectures and courses. Found where: the pages it was found
// for, or "going further" and the idea it extends. Newest first, by day, with what came since your last
// visit marked new.
import { h, icon, iconBtn, clear, toast, ago } from '../ui.js';
import { app, api } from '../app.js';
import { panes } from '../panes.js';
import { LABEL, kind, byline, thumb, goFurther, bgRefs, loadRefs } from '../refs.js';

const KINDS = ['wikipedia', 'paper', 'github', 'youtube', 'course'];
const PLURAL = { wikipedia: 'Wikipedia', paper: 'Papers', github: 'GitHub', youtube: 'YouTube', course: 'Courses' };

function dayOf(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Earlier';
  const today = new Date();
  const days = Math.floor((new Date(today.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString('en-GB', { weekday: days < 7 ? 'long' : undefined, day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

export async function renderReferences(center, { slug }) {
  const project = app.project(slug);
  if (!project) return center.append(h('div.empty', 'No such project.'));
  const ui = (app.uiState = app.uiState || {});
  const seen = ui.refsSeen?.[slug] || ''; // what was there when you last looked: the rest is new
  let filter = ui.refsFilter || 'all';
  let sort = ui.refsSort || 'new';
  let query = '';
  let data = { store: [] };

  const body = h('div.refstore-body');
  const counts = h('div.seg.refstore-kinds');
  const status = h('div.refstore-status');
  const further = h('button.btn.primary', { type: 'button', title: 'Claude Code reads the whole project and adds what it still lacks (up to 8 references)', onclick: furtherNow }, icon('sparkles', 15), 'Go further now');
  const header = h(
    'div.db-header',
    h('div.db-title', icon('book', 26), h('h1', 'References')),
    h(
      'p.db-sub',
      'Everything Claude Code has found for this project while you were away, kept even when the block it was found for changes. When every block has its references, it goes further on its own: the foundations, newer work, code, lectures and university courses your notes do not have yet.'
    ),
    h(
      'div.db-toolbar.refstore-toolbar',
      counts,
      h('div.search-box', icon('search', 14), h('input', { placeholder: 'Filter…', oninput: (e) => { query = e.target.value.toLowerCase(); draw(); } })),
      h('span.grow'),
      h(
        'div.seg',
        [['new', 'Newest'], ['hits', 'Most found']].map(([k, label]) =>
          h(`button.seg-btn${k === sort ? '.on' : ''}`, { type: 'button', 'data-sort': k, title: k === 'hits' ? 'Found for the most pages first: what the project keeps coming back to' : 'Newest first, by day', onclick: (e) => { sort = k; api.state.ui({ refsSort: k }); ui.refsSort = k; e.currentTarget.parentNode.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.sort === k)); draw(); } }, label)
        )
      ),
      further
    ),
    status
  );
  center.append(h('div.page-scroll.wide', h('div.db.refstore', header, body)));

  // which page a reference was found for: a thread (by its title) or a feature ("F12 ..." / "Feature F12: ...")
  function openPage(name) {
    const f = /^(?:Feature )?(F\d+)\b/.exec(name);
    if (f) return app.go({ view: 'feature', slug, id: f[1] });
    const t = (app.threads[slug] || []).find((x) => (x.title || 'Untitled') === name);
    if (t) return app.go({ view: 'thread', slug, id: t.id });
    toast('That page is not there any more.', { ms: 2000 });
  }

  async function keep(e, r) {
    e.stopPropagation();
    r.kept = !r.kept;
    await api.refs.keep(slug, r.url, r.kept);
    draw();
  }
  async function remove(e, r) {
    e.stopPropagation();
    await api.refs.remove(slug, r.url);
    data.store = data.store.filter((x) => x.url !== r.url);
    loadRefs(slug, true); // its chips go too
    draw();
    toast(`Removed “${r.title}”. It will not be brought back for this project.`, { ms: 3000 });
  }

  function row(r) {
    const k = kind(r);
    const pic = thumb(r);
    const fresh = seen && r.found > seen;
    const pages = r.pages || [];
    const where = r.explored
      ? h('span.refstore-where', icon('sparkles', 11), 'Going further', r.about ? h('span', `: ${r.about}`) : null)
      : pages.length
        ? h('span.refstore-where', 'for ', pages.slice(0, 3).map((p, i) => [i ? ', ' : '', h('button.refstore-page', { type: 'button', title: `Open ${p}`, onclick: (e) => { e.stopPropagation(); openPage(p); } }, p)]), pages.length > 3 ? ` and ${pages.length - 3} more` : '')
        : null;
    return h(
      `div.ref-row.refstore-row${r.kept ? '.kept' : ''}`,
      { role: 'button', tabindex: 0, title: r.url, onclick: () => panes.openLink(r.url), onkeydown: (ev) => ev.key === 'Enter' && ev.currentTarget.click() },
      h(`span.ref-src.${k}`, LABEL[k] || 'Link'),
      h(
        `div.ref-main${pic ? '.has-thumb' : ''}`,
        pic ? h('img.ref-thumb', { src: pic, loading: 'lazy', alt: '', onerror: (e) => e.target.remove() }) : null,
        h(
          'div.ref-text',
          h('div.ref-title', r.title, fresh ? h('span.refstore-new', 'new') : null),
          byline(r) ? h('div.ref-by', byline(r)) : null,
          r.why ? h('div.ref-why', r.why) : null,
          h('div.refstore-meta', where, h('span.refstore-when', ago(r.found)), (r.hits || 1) > 1 ? h('span.refstore-hits', { title: 'How many times it was found' }, `found ${r.hits}×`) : null)
        )
      ),
      h(
        'div.refstore-acts',
        iconBtn('bookmark', r.kept ? 'Kept: click to stop keeping it on top' : 'Keep it on top', (e) => keep(e, r), `refstore-keep${r.kept ? ' on' : ''}`),
        iconBtn('external', 'Open in your browser', (e) => { e.stopPropagation(); api.shell.open(r.url); }),
        iconBtn('trash', 'Remove it (not brought back for this project)', (e) => remove(e, r), 'refstore-remove')
      )
    );
  }

  function drawStatus() {
    const running = bgRefs.job && bgRefs.job.slug === slug;
    further.disabled = !!bgRefs.job;
    const last = data.explored ? `Last went further ${ago(data.explored)}.` : 'Has not gone further yet.';
    const on = ((app.settings && app.settings.bgExplore) || 'on') !== 'off';
    clear(status).append(
      running
        ? h('span.refstore-live', h('span.dot'), bgRefs.job.explore ? 'Claude Code is going further right now…' : 'Claude Code is finding references for your blocks right now…')
        : h('span', last, ' ', on ? 'It goes further again when you are away (at most once an hour).' : 'Going further on its own is off (Settings → Background references).')
    );
  }

  function draw() {
    const all = data.store || [];
    const n = (k) => all.filter((r) => kind(r) === k).length;
    clear(counts).append(
      [['all', `All ${all.length}`], ...KINDS.filter((k) => n(k)).map((k) => [k, `${PLURAL[k]} ${n(k)}`]), ...(all.some((r) => r.kept) ? [['kept', `Kept ${all.filter((r) => r.kept).length}`]] : [])].map(([k, label]) =>
        h(`button.seg-btn${k === filter ? '.on' : ''}`, { type: 'button', 'data-kind': k, onclick: () => { filter = k; ui.refsFilter = k; api.state.ui({ refsFilter: k }); draw(); } }, label)
      )
    );
    drawStatus();
    let list = all.filter((r) => (filter === 'all' ? true : filter === 'kept' ? r.kept : kind(r) === filter));
    if (query) list = list.filter((r) => `${r.title} ${r.by} ${r.why} ${r.about || ''} ${(r.pages || []).join(' ')} ${r.venue}`.toLowerCase().includes(query));
    list = [...list].sort((a, b) => (sort === 'hits' ? (b.hits || 1) - (a.hits || 1) || String(b.found).localeCompare(String(a.found)) : String(b.found).localeCompare(String(a.found))));
    clear(body);
    if (!all.length) {
      body.append(
        h(
          'div.empty-big',
          icon('book', 36),
          h('h3', 'Nothing found yet'),
          h('p', 'Write in a thread, then leave Shuttle for a minute: Claude Code finds Wikipedia articles, papers, code, videos and courses for what you wrote, and they gather here.')
        )
      );
      return;
    }
    if (!list.length) return body.append(h('p.muted.pad', 'Nothing matches.'));
    const kept = sort === 'new' && filter !== 'kept' ? list.filter((r) => r.kept) : [];
    if (kept.length) body.append(h('div.section-label', icon('bookmark', 14), 'Kept'), h('div.list', kept.map(row)));
    const rest = kept.length ? list.filter((r) => !r.kept) : list;
    if (sort === 'hits') return body.append(h('div.list', rest.map(row)));
    let day = null;
    let group = null;
    for (const r of rest) {
      const d = dayOf(r.found);
      if (d !== day) {
        day = d;
        group = h('div.list');
        body.append(h('div.section-label', d), group);
      }
      group.append(row(r));
    }
  }

  async function load() {
    data = await api.refs.store(slug).catch(() => ({ store: [] }));
    draw();
  }
  async function furtherNow() {
    try {
      await goFurther(slug);
      drawStatus();
      toast('Claude Code is going further for this project. What it finds shows up here.', { ms: 3200 });
    } catch (e) {
      toast(e.message || String(e), { kind: 'error' });
    }
  }

  const off = app.on((what, d) => {
    if ((what === 'refs-store' || what === 'refs') && d && d.slug === slug) load();
    if (what === 'jobs') drawStatus();
  });
  await load();
  // what is here now is seen: new no more (on the next visit, nor in the sidebar's count)
  const seenNow = () => {
    ui.refsSeen = { ...(ui.refsSeen || {}), [slug]: new Date().toISOString() };
    api.state.ui({ refsSeen: ui.refsSeen });
  };
  seenNow();
  return () => {
    off();
    seenNow(); // and what arrived while you were here
    app.emit('refs', { slug });
  };
}
