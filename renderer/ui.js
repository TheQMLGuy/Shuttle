// Tiny UI kit: h() builds elements, plus icons, modals, toasts and menus.

// Views pass arrays and conditional nulls straight to el.append(...). The native method would print
// them as "[object HTMLButtonElement]" or "null", so append flattens arrays and skips empty values.
const nativeAppend = Element.prototype.append;
Element.prototype.append = function (...nodes) {
  return nativeAppend.apply(this, nodes.flat(Infinity).filter((n) => n !== null && n !== undefined && n !== false));
};

// h('div.card#id', { onclick, style, ...attrs }, ...children)
export function h(tag, props, ...children) {
  if (props == null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) {
    if (props != null) children.unshift(props);
    props = {};
  }
  const [, name = 'div', rest = ''] = /^([a-z0-9-]*)(.*)$/i.exec(tag);
  const el = document.createElement(name || 'div');
  for (const part of rest.match(/[.#][^.#]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'class') el.className += ' ' + v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}
export const clear = (el) => {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
};

// ---------- icons (lucide shapes, MIT) ----------
const P = {
  database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  columns: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 3v18"/>',
  book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  rows: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 12h18"/>',
  file: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  subthread: '<polyline points="15 10 20 15 15 20"/><path d="M4 4v7a4 4 0 0 0 4 4h12"/>',
  calendar: '<rect width="18" height="18" x="3" y="4" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/>',
  page: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
  threads: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/>',
  bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
  flask: '<path d="M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2"/><path d="M8.5 2h7"/><path d="M7 16h10"/>',
  sliders: '<line x1="4" x2="4" y1="21" y2="14"/><line x1="4" x2="4" y1="10" y2="3"/><line x1="12" x2="12" y1="21" y2="12"/><line x1="12" x2="12" y1="8" y2="3"/><line x1="20" x2="20" y1="21" y2="16"/><line x1="20" x2="20" y1="12" y2="3"/><line x1="2" x2="6" y1="14" y2="14"/><line x1="10" x2="14" y1="8" y2="8"/><line x1="18" x2="22" y1="16" y2="16"/>',
  upload: '<path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="M12 12v9"/><path d="m16 16-4-4-4 4"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  forward: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  reload: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  bookmark: '<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  panelLeft: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>',
  panelRight: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/>',
  sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  branch: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18"/><path d="M3 7.5h4"/><path d="M3 12h18"/><path d="M3 16.5h4"/><path d="M17 3v18"/><path d="M17 7.5h4"/><path d="M17 16.5h4"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  home: '<path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/>',
  board: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  list: '<path d="M3 12h18"/><path d="M3 6h18"/><path d="M3 18h18"/>',
  tree: '<rect x="2" y="9" width="6" height="6" rx="1"/><rect x="16" y="2" width="6" height="6" rx="1"/><rect x="16" y="16" width="6" height="6" rx="1"/><path d="M8 12h3a2 2 0 0 0 2-2V7a2 2 0 0 1 2-2h1"/><path d="M11 12a2 2 0 0 1 2 2v3a2 2 0 0 0 2 2h1"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  pen: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>',
  quote: '<path d="M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/><path d="M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  stop: '<rect width="14" height="14" x="5" y="5" rx="2"/>',
  spool: '<ellipse cx="12" cy="5" rx="7" ry="2.5"/><ellipse cx="12" cy="19" rx="7" ry="2.5"/><path d="M6 7.5c3 1 9 1 12 0M6 10.5c3 1 9 1 12 0M6 13.5c3 1 9 1 12 0M6 16.5c3 1 9 1 12 0"/><path d="M19 5c2 2 3 6 1 10"/>',
};
// The same icons as markup, for places that take an SVG string (the editor's slash menu).
export const iconSvg = (name) => `<svg class="spool-ic" viewBox="0 0 24 24" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || P.page}</svg>`;
export function icon(name, size = 16, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', size);
  s.setAttribute('height', size);
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('class', 'icon ' + cls);
  s.innerHTML = P[name] || P.page;
  return s;
}

export const iconBtn = (name, title, onclick, cls = '') => h('button.icon-btn', { title, onclick, class: cls, type: 'button' }, icon(name, 16));

// A file on this computer as a URL the web pane can open (C:\\a b\\x.pdf → file:///C:/a%20b/x.pdf).
export function fileUrl(path) {
  const p = String(path || '').replace(/\\/g, '/');
  return 'file:///' + p.split('/').map((s, i) => (i === 0 && /^[A-Za-z]:$/.test(s) ? s : encodeURIComponent(s))).join('/');
}

// ---------- a little Markdown, read-only ----------
// For short notes shown as text (a feature's content, a note): paragraphs, "> " quotes, "- " and "1."
// lists, # headings, | tables |, ``` code, **bold**, *italic*, `code` and [links](url). Built as elements,
// never as HTML, so nothing in the text can run.
export function mdLite(text, { onLink } = {}) {
  const inline = (s) => {
    const out = [];
    const re = /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`|(?<![*\w])\*([^*\s][^*]*)\*(?!\*)/g;
    let at = 0;
    for (let m; (m = re.exec(s)); ) {
      if (m.index > at) out.push(s.slice(at, m.index));
      if (m[1]) {
        const url = m[2];
        out.push(h('a.link', { href: url, title: url, onclick: (e) => { e.preventDefault(); onLink && onLink(url); } }, m[1]));
      } else if (m[3]) out.push(h('b', m[3]));
      else if (m[4]) out.push(h('code', m[4]));
      else out.push(h('i', m[5]));
      at = re.lastIndex;
    }
    if (at < s.length) out.push(s.slice(at));
    return out;
  };
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; ) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const take = (test) => { const got = []; while (i < lines.length && test(lines[i])) got.push(lines[i++]); return got; };
    const cells = (x) => x.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
    if (/^\s*>/.test(l)) {
      const q = take((x) => /^\s*>/.test(x)).map((x) => x.replace(/^\s*>\s?/, ''));
      blocks.push(h('blockquote', mdLite(q.join('\n'), { onLink })));
    } else if (/^\s*```/.test(l)) {
      i++;
      const code = take((x) => !/^\s*```/.test(x));
      i++;
      blocks.push(h('pre.md-code', h('code', code.join('\n'))));
    } else if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows = take((x) => /^\s*\|.*\|\s*$/.test(x)).filter((x) => !/^\s*\|[\s:|-]+\|\s*$/.test(x)).map(cells);
      const [head, ...body] = rows;
      blocks.push(h('div.md-table', h('table', h('thead', h('tr', head.map((c) => h('th', inline(c))))), h('tbody', body.map((r) => h('tr', r.map((c) => h('td', inline(c)))))))));
    } else if (/^#{1,6}\s/.test(l)) {
      i++;
      blocks.push(h('p.md-h', h('b', inline(l.replace(/^#+\s+/, '')))));
    } else if (/^\s*[-*]\s+/.test(l)) {
      blocks.push(h('ul', take((x) => /^\s*[-*]\s+/.test(x)).map((x) => h('li', inline(x.replace(/^\s*[-*]\s+/, ''))))));
    } else if (/^\s*\d+\.\s+/.test(l)) {
      blocks.push(h('ol', take((x) => /^\s*\d+\.\s+/.test(x)).map((x) => h('li', inline(x.replace(/^\s*\d+\.\s+/, ''))))));
    } else {
      const p = take((x) => x.trim() && !/^\s*(>|[-*]\s+|\d+\.\s+|```|#{1,6}\s)/.test(x) && !/^\s*\|.*\|\s*$/.test(x));
      if (!p.length) p.push(lines[i++]); // never stall on a line no rule takes
      blocks.push(h('p', p.flatMap((x, k) => (k ? [h('br'), ...inline(x)] : inline(x)))));
    }
  }
  return blocks;
}

// ---------- toasts ----------
// A Team thread's middle column is a native Notion view that would cover toasts: there they sit on its
// bar, one at a time. `fresh`: a new toast is coming, so an older one on the bar makes way.
export function placeToasts(fresh = false) {
  const box = document.getElementById('toasts');
  if (!box) return;
  const bar = document.querySelector('#center .team-bar');
  box.classList.toggle('on-bar', !!bar);
  if (!bar) return void (box.style.top = '');
  box.style.top = bar.getBoundingClientRect().top + 4 + 'px';
  if (fresh) box.replaceChildren();
  else while (box.children.length > 1) box.firstChild.remove();
}

export function toast(message, { kind = 'info', ms = 3200, action } = {}) {
  let box = document.getElementById('toasts');
  if (!box) document.body.appendChild((box = h('div#toasts')));
  // Over the page's middle column: the Claude and web panes are native views that would cover a toast.
  const c = document.getElementById('center');
  if (c) {
    const r = c.getBoundingClientRect();
    box.style.left = r.left + r.width / 2 + 'px';
    box.style.maxWidth = Math.max(260, r.width - 24) + 'px';
  }
  placeToasts(true);
  const t = h(`div.toast.${kind}`, { title: message }, h('span', message), action && h('button.toast-action', { onclick: () => { action.run(); t.remove(); } }, action.label));
  box.appendChild(t);
  setTimeout(() => t.classList.add('out'), ms);
  setTimeout(() => t.remove(), ms + 400);
}

// ---------- modal ----------
export function modal({ title, body, actions = [], width = 560, onClose }) {
  const back = h('div.modal-back');
  const card = h('div.modal', { style: { width: width + 'px' } });
  let close = () => {
    back.remove();
    document.removeEventListener('keydown', onKey, true);
    onClose && onClose();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      const primary = actions.find((a) => a.primary);
      if (primary) {
        e.preventDefault();
        primary.run(close);
      }
    }
  };
  document.addEventListener('keydown', onKey, true);
  back.addEventListener('mousedown', (e) => e.target === back && close());
  // Centred over the page between the panes (they are native views that would cover it), as wide as that
  // page allows; a pane only steps aside if the dialog still has to reach into it.
  const place = () => {
    const c = document.getElementById('center');
    const r = c && c.offsetWidth ? c.getBoundingClientRect() : { left: 0, right: innerWidth, width: innerWidth };
    back.style.paddingLeft = r.left + 'px';
    back.style.paddingRight = innerWidth - r.right + 'px';
    card.style.maxWidth = Math.max(380, r.width - 32) + 'px';
  };
  place();
  window.addEventListener('resize', place);
  const close0 = close;
  close = () => {
    window.removeEventListener('resize', place);
    close0();
  };
  card.append(
    title ? h('div.modal-head', h('div.modal-title', title), iconBtn('x', 'Close (Esc)', close)) : null,
    h('div.modal-body', body),
    actions.length
      ? h(
          'div.modal-foot',
          actions.map((a) => h(`button.btn${a.primary ? '.primary' : ''}${a.danger ? '.danger' : ''}`, { type: 'button', onclick: () => a.run(close), disabled: a.disabled }, a.label))
        )
      : null
  );
  back.appendChild(card);
  document.body.appendChild(back);
  setTimeout(() => {
    const f = card.querySelector('[autofocus]') || card.querySelector('input,textarea,select');
    f && f.focus();
  }, 30);
  return { close, card };
}

export function confirmBox(message, { ok = 'OK', danger = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    modal({
      title: 'Are you sure?',
      body: h('p', message),
      width: 420,
      onClose: () => !done && resolve(false),
      actions: [
        { label: 'Cancel', run: (c) => { done = true; resolve(false); c(); } },
        { label: ok, primary: true, danger, run: (c) => { done = true; resolve(true); c(); } },
      ],
    });
  });
}

export function promptBox(title, { value = '', placeholder = '', ok = 'Create', multiline = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const input = multiline ? h('textarea.input', { placeholder, rows: 3 }, value) : h('input.input', { value, placeholder, autofocus: true });
    if (!multiline) input.addEventListener('keydown', (e) => e.key === 'Enter' && (done = true, resolve(input.value.trim()), m.close()));
    const m = modal({
      title,
      body: input,
      width: 440,
      onClose: () => !done && resolve(null),
      actions: [
        { label: 'Cancel', run: (c) => { done = true; resolve(null); c(); } },
        { label: ok, primary: true, run: (c) => { done = true; resolve(input.value.trim()); c(); } },
      ],
    });
  });
}

// ---------- context menu ----------
export function menu(x, y, items) {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  // opened from the keyboard (Enter on a button): no mouse position, so under the button
  const at = document.activeElement;
  if (!x && !y && at && at !== document.body) {
    const b = at.getBoundingClientRect();
    x = b.left;
    y = b.bottom + 4;
  }
  const m = h(
    'div.ctx-menu',
    { style: { left: x + 'px', top: y + 'px' } },
    items.filter(Boolean).map((it) =>
      it === '-' ? h('div.ctx-sep') : h(`button.ctx-item${it.danger ? '.danger' : ''}`, { type: 'button', onclick: () => { m.remove(); it.run(); } }, it.icon ? icon(it.icon, 15) : null, h('span', it.label))
    )
  );
  document.body.appendChild(m);
  // Kept inside the column it was opened from (the sidebar or the page): the Claude and web panes are
  // native views that draw over anything reaching into them.
  const col = ['sidebar', 'center'].map((id) => document.getElementById(id)).find((c) => c && c.offsetWidth && (({ left, right }) => x >= left && x <= right)(c.getBoundingClientRect()));
  const bounds = col ? col.getBoundingClientRect() : { left: 0, right: innerWidth };
  const r = m.getBoundingClientRect();
  if (r.right > bounds.right - 8) m.style.left = Math.max(bounds.left + 8, bounds.right - 8 - r.width) + 'px';
  if (r.bottom > innerHeight) m.style.top = Math.max(8, innerHeight - r.height - 8) + 'px';
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }), 0);
}

// ---------- misc ----------
export const debounce = (fn, ms) => {
  let t;
  const d = (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
  d.flush = (...a) => {
    clearTimeout(t);
    return fn(...a);
  };
  return d;
};
export const domainOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
export function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
export const STATUSES = [
  { key: 'idea', label: 'Idea' },
  { key: 'next', label: 'Next up' },
  { key: 'building', label: 'Building' },
  { key: 'shipped', label: 'Shipped' },
];
