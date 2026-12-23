// Selecting text on Shuttle's own pages (a thread, an experiment, a feature) shows a small bar: ask the AI
// about it, add it as a note to a feature, or search the web for it. The panes have the same bar inside them (see SELECT_JS in panes.rs),
// so every place sends to the other two: notes → AI / web, AI → notes / web, web → AI / notes.
import { h } from './ui.js';
import { panes } from './panes.js';

const ACTIONS = [
  ['ask', 'Ask AI', 'Ctrl+Shift+A'],
  ['featurenote', 'To a feature', ''],
  ['|', 'Search:', ''],
  ['search', 'Web', 'Ctrl+Shift+E'],
  ['wiki', 'Wikipedia', ''],
  ['paper', 'Paper', ''],
  ['github', 'GitHub', ''],
  ['youtube', 'YouTube', ''],
  ['books', 'Books', ''],
];

export function mountSelectionBar(send) {
  let bar = null;

  const hide = () => {
    if (bar) bar.remove();
    bar = null;
  };
  const selected = () => {
    const s = window.getSelection();
    return s && !s.isCollapsed && s.rangeCount ? s : null;
  };
  // Only the page's middle column, and not form fields or dialogs: there a selection is for editing. A
  // page's title and one-line summary count as its text, so a title can go to the AI or the web too.
  const eligible = (s) => {
    const n = s.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    if (!el || !el.closest('#center') || el.closest('input, textarea, .modal')) return false;
    return !!panes.project; // the AI and the browser belong to a project
  };
  const show = () => {
    const s = selected();
    const text = s ? String(s).trim() : '';
    if (!text || !eligible(s)) return hide();
    const r = s.getRangeAt(s.rangeCount - 1).getBoundingClientRect();
    if (!r.width && !r.height) return hide();
    hide();
    bar = h(
      'div.sel-bar',
      ACTIONS.map(([kind, label, keys]) =>
        kind === '|'
          ? h('span.sel-lbl', label)
          : h(
          'button.sel-btn',
          {
            type: 'button',
            title: `${kind === 'ask' ? `Ask ${panes.aiName()}` : label}${keys ? ` (${keys})` : ''}`,
            onmousedown: (e) => e.preventDefault(), // keep the selection
            onclick: (e) => {
              e.preventDefault();
              const t = String(window.getSelection() || '').trim();
              hide();
              if (t) send(kind, t);
            },
          },
          label
        )
      )
    );
    // Below the selection (an editor's own toolbar sits above it), and never past the middle column:
    // the panes are native views drawn over the page and would hide anything that strays under them.
    // A narrow column wraps the bar onto two lines instead.
    const c = document.getElementById('center').getBoundingClientRect();
    bar.style.maxWidth = Math.max(160, Math.min(520, c.width - 12)) + 'px';
    document.body.appendChild(bar);
    const w = bar.offsetWidth;
    const hgt = bar.offsetHeight;
    let y = r.bottom + 8;
    if (y + hgt > c.bottom - 6) y = r.top - hgt - 8;
    bar.style.left = Math.max(c.left + 6, Math.min(c.right - w - 6, r.left + r.width / 2 - w / 2)) + 'px';
    bar.style.top = Math.max(c.top + 6, y) + 'px';
  };

  const ours = (e) => bar && bar.contains(e.target);
  document.addEventListener('mousedown', (e) => !ours(e) && hide(), true);
  document.addEventListener('mouseup', (e) => !ours(e) && setTimeout(show, 0));
  document.addEventListener('keyup', (e) => e.key === 'Shift' && setTimeout(show, 0));
  document.addEventListener('selectionchange', () => !selected() && hide());
  document.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
  return hide;
}
