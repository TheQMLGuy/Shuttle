// Background references. When you have been away from Shuttle for a minute (Settings → Background
// references), Claude Code looks up the blocks you wrote that have none yet: the open page first, then
// every thread and feature of the project, a dozen blocks a run (jobs.rs, "refs"; each run is on the
// Runs page). What it finds shows as a chip at the end of its block (editor.js); the chip opens the
// list, and a reference opens in the web pane. Coming back does not stop a run, it only keeps the next
// one from starting.
// When every block has its references, it goes further (jobs.rs, "explore"): Claude Code reads the project
// as a whole and adds what it still lacks to the reference store (views/references.js), at most once an
// hour while you are away and 8 times a day per project. Everything found stays in that store, even when
// the block it was found for changes.
import { app, api } from './app.js';
import { panes } from './panes.js';
import { h, icon, toast, ago, clear } from './ui.js';
import { blockKey, blocksOfMarkdown, worth } from './refs-core.js';

const stores = new Map(); // slug -> { blocks: { key: { refs, dismissed, at } } }
const loading = new Map();

export const bgRefs = {
  lastActive: Date.now(),
  job: null, // the run under way: { id, slug, keys, left, explore }
  doneAt: -1, // lastActive when a pass found nothing left: no new pass until you have been back
  failedAt: 0,
  warned: false,
  busy: false,
};

// ---------- what is known ----------
export function loadRefs(slug, fresh = false) {
  if (!fresh && stores.has(slug)) return Promise.resolve(stores.get(slug));
  if (!fresh && loading.has(slug)) return loading.get(slug);
  const p = api.refs
    .load(slug)
    .catch(() => ({ blocks: {} }))
    .then((d) => {
      stores.set(slug, d);
      loading.delete(slug);
      app.emit('refs', { slug });
      return d;
    });
  loading.set(slug, p);
  return p;
}
// the store's size, and what came since you last opened it (for the sidebar; what is loaded so far)
export function storeCount(slug) {
  const s = stores.get(slug);
  const all = (s && s.store) || [];
  const seen = app.uiState?.refsSeen?.[slug] || '';
  return { total: all.length, fresh: seen ? all.filter((r) => r.found > seen).length : 0 };
}
// what the editor asks for each block it draws (synchronous: what is loaded so far)
export function refsFor(slug, text) {
  const s = stores.get(slug);
  return (s && s.blocks[blockKey(text)]) || null;
}

// ---------- being away ----------
const enabled = () => ((app.settings && app.settings.bgRefs) || 'on') !== 'off';
const exploring = () => ((app.settings && app.settings.bgExplore) || 'on') !== 'off';
const EXPLORE_GAP = 60 * 60 * 1000;
const EXPLORE_PER_DAY = 8;
// how many times Shuttle went further today, per project
function exploredToday(slug) {
  const day = new Date().toISOString().slice(0, 10);
  const e = app.uiState?.exploreCount?.[slug];
  return e && e.day === day ? e.n : 0;
}
function countExplore(slug) {
  const day = new Date().toISOString().slice(0, 10);
  const ui = (app.uiState = app.uiState || {});
  ui.exploreCount = { ...(ui.exploreCount || {}), [slug]: { day, n: exploredToday(slug) + 1 } };
  api.state.ui({ exploreCount: ui.exploreCount });
}
export function canExplore(slug, store) {
  const last = store && store.explored ? Date.parse(store.explored) : 0;
  return exploring() && Date.now() - last > EXPLORE_GAP && exploredToday(slug) < EXPLORE_PER_DAY;
}
const idleMs = () => Math.max(3, Number(app.settings && app.settings.bgRefsIdle) || 60) * 1000;
const mark = () => {
  bgRefs.lastActive = Date.now();
};

// Typing in the Claude or web pane does not reach this page, so the window's own answer counts too:
// Shuttle in front with a key pressed or the mouse moved anywhere a moment ago is not "away".
async function away() {
  const ui = Date.now() - bgRefs.lastActive;
  if (ui < idleMs()) return false;
  const w = await api.app.idle().catch(() => null);
  if (w && w.focused && w.idleMs < idleMs()) {
    bgRefs.lastActive = Date.now() - w.idleMs;
    return false;
  }
  return true;
}

const currentProject = () => {
  const slug = (app.route && app.route.slug) || panes.project;
  return slug && app.projects.some((p) => p.slug === slug) ? slug : null;
};

// Every block of the project worth a look, the open page first; `want` are those with nothing yet.
async function collect(slug) {
  const store = await loadRefs(slug);
  const live = new Set();
  const want = [];
  const pages = []; // [{ title, text }]: the project as a whole, for going further
  let complete = true;
  const add = (blocks, page) => {
    for (const b of blocks) {
      if (!worth(b.text, b.kind)) continue;
      const key = blockKey(b.text);
      if (live.has(key)) continue;
      live.add(key);
      if (!store.blocks[key]) want.push({ key, page, text: b.text });
    }
  };
  const open = app.thread && app.thread.slug === slug && app.thread.refBlocks ? app.thread : null;
  if (open) add(open.refBlocks(), open.title());
  for (const t of app.threads[slug] || []) {
    try {
      const th = await api.threads.read(slug, t.id);
      add(blocksOfMarkdown(th.body), th.title || t.title || 'Untitled');
      pages.push({ title: th.title || t.title || 'Untitled', text: th.body || '' });
    } catch {
      complete = false;
    }
  }
  try {
    for (const f of await api.features.list(slug)) {
      add(blocksOfMarkdown(f.body || ''), `${f.id} ${f.title}`);
      pages.push({ title: `Feature ${f.id}: ${f.title}`, text: f.body || f.title || '' });
    }
  } catch {
    complete = false;
  }
  return { want, live, complete, pages, store };
}

async function start(slug, batch, left) {
  const id = await api.refs.find(slug, batch);
  bgRefs.job = { id, slug, keys: batch.map((b) => b.key), left };
  showStatus();
}
// Going further: the whole project, for what it still lacks (also the References page's button).
export async function goFurther(slug, pages) {
  if (bgRefs.job) throw new Error('Claude Code is already finding references for you.');
  if (!pages) pages = (await collect(slug)).pages;
  const id = await api.refs.explore(slug, pages);
  countExplore(slug);
  bgRefs.job = { id, slug, keys: [], left: 0, explore: true };
  showStatus();
  return id;
}

export async function tick() {
  if (!enabled() || bgRefs.job || bgRefs.busy) return;
  if (bgRefs.doneAt === bgRefs.lastActive) return; // nothing new since you were last here
  if (Date.now() - bgRefs.failedAt < 10 * 60 * 1000) return;
  const slug = currentProject();
  if (!slug) return;
  bgRefs.busy = true;
  try {
    if (!(await away())) return;
    const { want, live, complete, pages, store } = await collect(slug);
    if (!want.length) {
      if (complete) {
        const gone = await api.refs.prune(slug, [...live]).catch(() => 0);
        if (gone) await loadRefs(slug, true);
      }
      // every block has its references: go further, now and then
      if (complete && pages.some((p) => p.text.trim()) && canExplore(slug, store)) return void (await goFurther(slug, pages));
      bgRefs.doneAt = bgRefs.lastActive;
      return;
    }
    await start(slug, want.slice(0, 12), want.length);
  } catch (e) {
    failed(e.message || String(e));
  } finally {
    bgRefs.busy = false;
  }
}

function failed(msg) {
  bgRefs.failedAt = Date.now();
  if (bgRefs.warned) return;
  bgRefs.warned = true;
  toast(`Background references stopped for now: ${msg}`, { kind: 'error', ms: 9000, action: { label: 'Runs', run: () => app.go({ view: 'runs' }) } });
}

// "Look again": this block now, whatever you are doing (you asked).
async function lookAgain(slug, key, text, page) {
  if (bgRefs.job) return toast('Claude Code is already finding references. This block can go next.', { ms: 4000 });
  const e = (stores.get(slug) || { blocks: {} }).blocks[key];
  try {
    await start(slug, [{ key, page, text, skip: (e && e.dismissed) || [] }], 1);
    toast('Claude Code is looking again', { ms: 2500 });
  } catch (err) {
    toast(err.message || String(err), { kind: 'error' });
  }
}

// ---------- the run's progress, bottom right of the page ----------
let pill = null;
function showStatus() {
  const center = document.getElementById('center');
  if (!center || !bgRefs.job) return hideStatus();
  if (!pill)
    pill = h('button.refs-status', { type: 'button', title: 'Open its log', onclick: () => bgRefs.job && app.go({ view: 'runs', id: bgRefs.job.id }) });
  const n = bgRefs.job.keys.length;
  const more = bgRefs.job.left - n;
  const what = bgRefs.job.explore ? 'Claude Code is going further: what the project still lacks' : `Claude Code is finding references · ${n} block${n === 1 ? '' : 's'}${more > 0 ? ` (${more} more after)` : ''}`;
  pill.replaceChildren(h('span.dot'), h('span', what));
  if (pill.parentNode !== center) center.append(pill);
}
function hideStatus() {
  pill && pill.remove();
}

// ---------- the list a chip opens ----------
let pop = null;
let popOff = null;
export function closeRefs() {
  pop && pop.remove();
  pop = null;
  popOff && popOff();
  popOff = null;
}
// Four kinds: a paper is a paper wherever it is (arXiv, NeurIPS, the ACL Anthology...), and its line
// under the title says where. References kept before papers were one kind say "arxiv".
export const LABEL = { wikipedia: 'Wikipedia', paper: 'Paper', github: 'GitHub', youtube: 'YouTube', course: 'Course' };
export const kind = (r) => (r.src === 'arxiv' ? 'paper' : r.src);
export function byline(r) {
  const venue = r.venue || (r.src === 'arxiv' ? 'arXiv' : '');
  if (kind(r) === 'course') return r.by && venue && venue !== 'YouTube' && venue !== 'University' && !r.by.toLowerCase().includes(venue.toLowerCase()) ? `${r.by} · ${venue}` : r.by || (venue !== 'University' ? venue : '');
  if (kind(r) !== 'paper' || !venue) return r.by || '';
  if (!r.by) return venue;
  return r.by.toLowerCase().includes(venue.toLowerCase()) ? r.by : `${r.by} · ${venue}`;
}
export function thumb(r) {
  if (r.thumb) return r.thumb; // a course playlist: its picture, as YouTube gave it
  const m = (r.src === 'youtube' || r.src === 'course') && /[?&]v=([\w-]{11})/.exec(r.url || '');
  return m ? `https://i.ytimg.com/vi/${m[1]}/mqdefault.jpg` : '';
}

export function openRefs(slug, text, anchor, page = () => '') {
  closeRefs();
  const key = blockKey(text);
  const entry = refsFor(slug, text);
  if (!entry) return;
  const list = h('div.ref-list');
  const row = (r) =>
    h(
      'div.ref-row',
      {
        role: 'button',
        tabindex: 0,
        title: r.url,
        onclick: () => {
          closeRefs();
          panes.openLink(r.url);
        },
        onkeydown: (ev) => ev.key === 'Enter' && ev.currentTarget.click(),
      },
      h(`span.ref-src.${kind(r)}`, LABEL[kind(r)] || 'Link'),
      h(
        'div.ref-main' + (thumb(r) ? '.has-thumb' : ''),
        thumb(r) ? h('img.ref-thumb', { src: thumb(r), alt: '', loading: 'lazy', onerror: (ev) => ev.currentTarget.remove() }) : null,
        h('div.ref-text', h('div.ref-title', r.title), byline(r) ? h('div.ref-by', byline(r)) : null, r.why ? h('div.ref-why', r.why) : null)
      ),
      h(
        'button.ref-x',
        {
          type: 'button',
          title: 'Not relevant: remove it from this block',
          onclick: async (ev) => {
            ev.stopPropagation();
            const e = await api.refs.dismiss(slug, key, r.url);
            if (e && stores.get(slug)) stores.get(slug).blocks[key] = e;
            draw(e || { refs: [] });
            app.emit('refs', { slug });
          },
        },
        icon('x', 13)
      )
    );
  const draw = (e) => clear(list).append(...(e.refs && e.refs.length ? e.refs.map(row) : [h('div.ref-empty', 'Nothing left for this block.')]));
  pop = h(
    'div.ref-pop',
    { role: 'dialog', 'aria-label': 'References for this block' },
    h('div.ref-pop-head', icon('book', 14), h('span', 'References'), h('span.grow'), h('span.ref-pop-when', `found by Claude Code ${ago(entry.at)}`)),
    list,
    h(
      'div.ref-pop-foot',
      h('span.grow.ref-pop-tip', 'Click one to open it in the web pane.'),
      h('button.btn.subtle.small', { type: 'button', onclick: () => { closeRefs(); lookAgain(slug, key, text, page()); } }, icon('reload', 13), 'Look again')
    )
  );
  draw(entry);
  document.body.append(pop);
  // under the chip, inside the page's column (the panes are native views and would cover it)
  const c = (document.getElementById('center') || document.body).getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  if (pop.offsetWidth > c.width - 16) pop.style.width = Math.max(240, c.width - 16) + 'px';
  const r = pop.getBoundingClientRect();
  pop.style.left = Math.round(Math.min(Math.max(c.left + 8, a.left - 14), c.right - 8 - r.width)) + 'px';
  let top = a.bottom + 6;
  if (top + r.height > innerHeight - 8) top = Math.max(c.top + 8, a.top - 6 - r.height);
  pop.style.top = Math.round(top) + 'px';
  const outside = (ev) => pop && !pop.contains(ev.target) && !anchor.contains(ev.target) && closeRefs();
  const key2 = (ev) => ev.key === 'Escape' && closeRefs();
  const scroll = (ev) => pop && !pop.contains(ev.target) && closeRefs();
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  document.addEventListener('keydown', key2, true);
  document.addEventListener('scroll', scroll, true);
  popOff = () => {
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', key2, true);
    document.removeEventListener('scroll', scroll, true);
  };
}

// ---------- start ----------
export function startBackgroundRefs() {
  for (const ev of ['keydown', 'mousedown', 'wheel', 'touchstart', 'pointermove']) addEventListener(ev, mark, { capture: true, passive: true });
  api.on.jobUpdate((j) => {
    if ((j.kind !== 'refs' && j.kind !== 'explore') || j.status === 'running') return;
    if (bgRefs.job && j.id === bgRefs.job.id) {
      const { slug } = bgRefs.job;
      bgRefs.job = null;
      hideStatus();
      if (j.status === 'done') loadRefs(slug, true); // the next dozen at the next tick, if you are still away
      if (j.status === 'done') app.emit('refs-store', { slug, added: j.result && j.result.added });
      else failed(j.status === 'cancelled' ? 'you cancelled the run.' : j.error || 'the run failed (its log is on the Runs page).');
    }
  });
  setInterval(() => {
    if (bgRefs.job) showStatus(); // the page may have been redrawn
    tick();
  }, 5000);
}
