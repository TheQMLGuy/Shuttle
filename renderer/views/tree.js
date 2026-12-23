// The threads of a project as a tree, left to right: the project, its threads, their subthreads. Every
// card opens its thread; "+" on a card starts a subthread under it; a branch folds away behind its count.
// Cards are laid out as a tidy tree (leaves one under another, each parent centred on its children) and
// joined by curves drawn underneath.
import { h, icon, clear, menu, confirmBox, ago } from '../ui.js';
import { app, api } from '../app.js';

const RW = 160; // the project's card
const H = 62; // card height
const GX = 44; // gap between generations
const GY = 12; // gap between siblings
const PAD = 18;
const NS = 'http://www.w3.org/2000/svg';

export function threadTreeView(slug, { createSubthread, newThread }) {
  const ui = (app.uiState = app.uiState || {});
  const folded = new Set((ui.treeFolded && ui.treeFolded[slug]) || []);
  const featureCount = new Map(); // thread id -> features it gave
  const box = h('div.tree-box');
  let W = 220; // a thread's card: as wide as the room allows, 170-240px
  let drawnFor = 0;

  const saveFolds = () => {
    ui.treeFolded = { ...(ui.treeFolded || {}), [slug]: [...folded] };
    api.state.ui({ treeFolded: ui.treeFolded });
  };

  function draw() {
    // a redraw keeps the card the arrow keys picked, and the one with focus
    const picked = box.querySelector('.tree-node.nav-on')?.dataset.nav;
    const focused = box.contains(document.activeElement) ? document.activeElement.dataset?.nav : null;
    const list = app.threads[slug] || [];
    const project = app.project(slug);
    const ids = new Set(list.map((t) => t.id));
    const kids = new Map();
    for (const t of list) {
      const p = t.parent && t.parent !== t.id && ids.has(t.parent) ? t.parent : '';
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(t);
    }
    const all = (id, seen = new Set()) => (kids.get(id) || []).reduce((n, c) => (seen.has(c.id) ? n : (seen.add(c.id), n + 1 + all(c.id, seen))), 0);

    // tidy layout: a leaf takes the next row, a parent sits midway between its first and last child
    const nodes = [];
    const seen = new Set();
    let rows = 0;
    let depthMax = 0;
    const place = (t, depth) => {
      const id = t ? t.id : '';
      const children = (kids.get(id) || []).filter((c) => !seen.has(c.id));
      children.forEach((c) => seen.add(c.id));
      const node = { t, depth, kids: [], hiddenCount: 0, y: 0 };
      nodes.push(node); // pre-order: the DOM (and the arrow keys) follow the tree
      depthMax = Math.max(depthMax, depth);
      if (children.length && (!t || !folded.has(id))) {
        node.kids = children.map((c) => place(c, depth + 1));
        node.y = (node.kids[0].y + node.kids[node.kids.length - 1].y) / 2;
      } else {
        node.y = rows++ * (H + GY);
        if (children.length) node.hiddenCount = all(id);
      }
      node.childCount = children.length;
      return node;
    };
    place(null, 0);

    const room = box.clientWidth;
    if (room) W = Math.max(170, Math.min(240, Math.floor((room - 2 * PAD - RW - depthMax * GX) / Math.max(1, depthMax))));
    drawnFor = room;
    const x = (n) => (n.depth ? PAD + RW + GX + (n.depth - 1) * (W + GX) : PAD);
    const wOf = (n) => (n.depth ? W : RW);
    const y = (n) => PAD + n.y;
    const width = PAD * 2 + RW + depthMax * (GX + W);
    const height = PAD * 2 + Math.max(1, rows) * (H + GY) - GY;

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'tree-lines');
    svg.setAttribute('width', width);
    svg.setAttribute('height', height);
    for (const n of nodes)
      for (const c of n.kids) {
        const x1 = x(n) + wOf(n), y1 = y(n) + H / 2, x2 = x(c), y2 = y(c) + H / 2;
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', `M${x1} ${y1} C${x1 + GX / 2} ${y1}, ${x2 - GX / 2} ${y2}, ${x2} ${y2}`);
        svg.appendChild(path);
      }

    const here = ui.lastThread && ui.lastThread[slug];
    const canvas = h('div.tree-canvas', { style: { width: width + 'px', height: height + 'px' } }, svg);
    for (const n of nodes) {
      const pos = { left: x(n) + 'px', top: y(n) + 'px', width: wOf(n) + 'px', height: H + 'px' };
      if (!n.t) {
        canvas.append(
          h(
            'div.tree-node.tree-root',
            { style: pos },
            h('div.tree-title', icon('threads', 15), project ? project.name : slug),
            h('div.tree-meta', `${list.length} thread${list.length === 1 ? '' : 's'}`),
            h('button.tree-add', { type: 'button', title: 'New thread', onclick: (e) => (e.stopPropagation(), newThread(slug)) }, icon('plus', 13))
          )
        );
        continue;
      }
      const t = n.t;
      const f = featureCount.get(t.id) || 0;
      const meta = [n.childCount ? `${n.childCount} sub` : '', f ? `${f} feature${f === 1 ? '' : 's'}` : '', t.updated ? ago(t.updated) : ''].filter(Boolean).join(' · ');
      const open = () => app.go({ view: 'thread', slug, id: t.id });
      const addSub = async () => {
        const made = await createSubthread(slug, t.id, { open: false });
        if (!made) return;
        folded.delete(t.id);
        saveFolds();
        draw();
      };
      canvas.append(
        h(
          `div.tree-node${t.id === here ? '.here' : ''}`,
          {
            style: pos,
            tabindex: '0',
            'data-nav': `thread:${t.id}`,
            title: t.title || 'Untitled',
            onclick: open,
            onkeydown: (e) => e.key === 'Enter' && open(),
            oncontextmenu: (e) => {
              e.preventDefault();
              menu(e.clientX, e.clientY, [
                { label: 'Open', icon: 'page', run: open },
                { label: 'New subthread', icon: 'plus', run: addSub },
                '-',
                {
                  label: 'Delete',
                  icon: 'trash',
                  danger: true,
                  run: async () => {
                    if (!(await confirmBox(`Delete “${t.title || 'Untitled'}”?${n.childCount ? ' Its subthreads stay, one level up.' : ''}`, { ok: 'Delete', danger: true }))) return;
                    await api.threads.delete(slug, t.id);
                    await app.loadThreads(slug);
                    draw();
                  },
                },
              ]);
            },
          },
          h('div.tree-title', t.title || 'Untitled'),
          h('div.tree-meta', meta),
          h('button.tree-add', { type: 'button', title: 'New subthread', onclick: (e) => (e.stopPropagation(), addSub()) }, icon('plus', 13)),
          n.childCount
            ? h(
                `button.tree-fold${n.hiddenCount ? '.folded' : ''}`,
                {
                  type: 'button',
                  title: n.hiddenCount ? `Show ${n.hiddenCount} subthread${n.hiddenCount === 1 ? '' : 's'}` : 'Fold this branch',
                  onclick: (e) => {
                    e.stopPropagation();
                    if (folded.has(t.id)) folded.delete(t.id);
                    else folded.add(t.id);
                    saveFolds();
                    draw();
                  },
                },
                n.hiddenCount ? `+${n.hiddenCount}` : '−'
              )
            : null
        )
      );
    }
    clear(box).append(canvas);
    if (picked) canvas.querySelector(`[data-nav="${CSS.escape(picked)}"]`)?.classList.add('nav-on');
    if (focused) canvas.querySelector(`[data-nav="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }

  draw();
  // laid out again for the room it has (the panes and the window change it)
  new ResizeObserver(() => box.isConnected && Math.abs(box.clientWidth - drawnFor) > 12 && draw()).observe(box);
  // how many features each thread gave, filled in when the feature store has answered
  api.features
    .list(slug)
    .then((fs) => {
      for (const f of fs) if (f.thread) featureCount.set(f.thread, (featureCount.get(f.thread) || 0) + 1);
      if (fs.some((f) => f.thread) && box.isConnected) draw();
    })
    .catch(() => {});
  return box;
}
