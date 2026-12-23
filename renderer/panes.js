// The two panes of a thread: the AI on the left (your logged-in claude.ai, or Indus) and the web on the
// right. Every thread has its own chat and its own tabs, so each line of research keeps its conversation
// and its reading together; the other pages of a project (feature store, data, experiments...) show the
// panes of the thread you were last in. Home and the pages outside a project show neither.
// Each page is a native WebView2 laid over a placeholder in this layout: the page reserves the space, the
// layout engine below keeps the native view on top of it. The Claude view lives for the whole session, so
// a login survives switching pages.
import { h, icon, iconBtn, clear, domainOf, debounce, toast, fileUrl } from './ui.js';
import { app, api } from './app.js';
import { native } from './bridge.js';
import { createCodeChat } from './codechat.js';

// Where a search goes. Every one goes through your search engine (Settings → The panes; Google unless
// you changed it), as it would in any browser: Wiki, Paper, GitHub and YouTube only narrow it to those
// sites. Shuttle never uses a site's own search page; Wikipedia, for one, turns apps away there ("Too many
// requests"). A paper is a paper wherever it is, so Paper looks in arXiv and the venues at once. Books
// goes to the book site whose search link you put in Settings.
const PAPER_SITES = ['arxiv.org', 'proceedings.neurips.cc', 'openreview.net', 'aclanthology.org', 'proceedings.mlr.press', 'openaccess.thecvf.com', 'jmlr.org', 'dl.acm.org'];
const webSearch = () => (app.settings && app.settings.searchUrl) || 'https://www.google.com/search?q=';
export const ENGINES = {
  web: { label: 'Web', title: 'Search the web', url: webSearch },
  wiki: { label: 'Wiki', title: 'Search Wikipedia', url: webSearch, sites: ['en.wikipedia.org'] },
  paper: { label: 'Paper', title: 'Search papers: arXiv, NeurIPS, ICML, ICLR, ACL, CVPR and more, at once', url: webSearch, sites: PAPER_SITES },
  github: { label: 'GitHub', title: 'Search code on GitHub', url: webSearch, sites: ['github.com'] },
  youtube: { label: 'YouTube', title: 'Search videos on YouTube', url: webSearch, sites: ['youtube.com'] },
  books: { label: 'Books', title: 'Search your book site (set in Settings)', url: () => ((app.settings && app.settings.bookSearchUrl) || '').trim() },
};
// before papers were one kind, "arXiv" was a choice of its own
export const engineKey = (k) => (k === 'arxiv' ? 'paper' : ENGINES[k] ? k : 'web');
const within = (sites) => (sites.length === 1 ? `site:${sites[0]}` : `(${sites.map((s) => `site:${s}`).join(' OR ')})`);
// A search link takes the words where it has %s (or {q}), otherwise at its end. Null when the engine has
// no link yet (Books before you set one). Search engines read about 32 words, the sites' names included.
export function searchUrl(q, engine = 'web') {
  const e = ENGINES[engineKey(engine)];
  const base = e.url();
  if (!base) return null;
  const room = 32 - (e.sites ? e.sites.length * 2 - 1 : 0);
  const query = q.trim().split(/\s+/).slice(0, room).join(' ');
  const words = encodeURIComponent(e.sites ? `${query} ${within(e.sites)}` : query);
  return /%s|\{q\}/.test(base) ? base.replace(/%s|\{q\}/g, words) : base + words;
}
export function needBookLink() {
  toast('Set your book search link in Settings first: Settings → The panes → Book search.', { kind: 'error', ms: 5200, action: { label: 'Settings', run: () => app.go({ view: 'settings' }) } });
}
const currentEngine = () => engineKey(app.uiState && app.uiState.searchEngine);
const SEARCH = (q) => searchUrl(q, currentEngine()) || searchUrl(q, 'web');
const NOT_SOURCES = /(google\.[a-z.]+\/search|bing\.com\/search|duckduckgo\.com|about:blank|scholar\.google\.[a-z.]+\/scholar\?)/i;
// The AI pane shows Claude or Indus (Sarvam), for when Claude's usage runs out. Each runs in its own view,
// so switching keeps both logins and pages; each project remembers its chat with each.
const AIS = {
  claude: { name: 'Claude', home: () => app.settings.claudeUrl || 'https://claude.ai/new' },
  indus: { name: 'Indus', home: () => app.settings.indusUrl || 'https://indus.sarvam.ai/' },
};
const isAI = (label) => Object.hasOwn(AIS, label);
// The third choice is Claude Code on your own computer: no web page, Shuttle draws that chat itself (codechat.js).
const CODE = 'code';
const CHOICES = [...Object.entries(AIS).map(([id, a]) => [id, a.name, `Use ${a.name}`]), [CODE, 'Code', 'Use Claude Code on your computer: it works in this project’s folder, on your notes and experiments']];

// Team projects write in Notion: the middle column of a thread shows the team's Notion (you sign in there
// once, like claude.ai) instead of Shuttle's own page. One view serves every thread, as the AI pane does:
// each thread remembers its Notion page, and the view goes to it when you open the thread.
export const NOTION = 'notion';
export const notionHome = () => (app.settings && app.settings.notionUrl) || 'https://www.notion.so/';
// A Notion page's id: the 32 hex digits its address ends with (notion.so/Title-<id>, notion.so/<id>,
// <team>.notion.site/..., or a page peeked open with ?p=<id>). Null for anything else.
export function notionId(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)notion\.(so|site|com)$/i.test(u.hostname)) return null;
    const peek = (u.searchParams.get('p') || '').replace(/-/g, '');
    if (/^[0-9a-f]{32}$/i.test(peek)) return peek.toLowerCase();
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '').replace(/-/g, '');
    const m = last.match(/([0-9a-f]{32})$/i);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

// A PDF opens in Shuttle's own reader (src-tauri/src/reader.rs), where its text can be selected. The reader's
// address stands for the PDF's: that is the one the address box shows, a tab keeps and a quote cites.
const READER = 'http://spoolpdf.localhost/view?';
export function realUrl(url) {
  if (!url || !url.startsWith(READER)) return url;
  return new URLSearchParams(url.slice(READER.length)).get('url') || url;
}

// Native views stay this far from the window's edges, so the window can still be resized there.
const EDGE = 5;
// The page between the panes never gets narrower than this; the panes give way first, down to MIN_PANE.
const MIN_CENTER = 520;
const MIN_PANE = 280;

function normalizeUrl(input) {
  const s = input.trim();
  if (!s) return null;
  if (/^[a-z]+:\/\//i.test(s) || s.startsWith('about:')) return s;
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(s) || s.startsWith('localhost')) return 'https://' + s;
  return SEARCH(s);
}

// ---------- the layout engine: native views follow their placeholders ----------
const views = new Map(); // label -> { label, host, created: Promise, sent: { shown, key } }
let frame = 0;

function schedule() {
  if (!frame) frame = requestAnimationFrame(sync);
}
function measure(host) {
  const r = host.getBoundingClientRect();
  const x = Math.max(Math.round(r.left), EDGE);
  const y = Math.round(r.top);
  const right = Math.min(Math.round(r.right), window.innerWidth - EDGE);
  const bottom = Math.min(Math.round(r.bottom), window.innerHeight - EDGE);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}
// Native views always draw above this page. A menu or dialog that reaches into a pane would vanish under
// it, so that pane (and only that one) steps aside while the menu or dialog is open.
function overlays() {
  return [...document.querySelectorAll('.modal, .ctx-menu')].map((e) => e.getBoundingClientRect()).filter((o) => o.width > 0 && o.height > 0);
}
const overlaps = (r, o) => r.x < o.right && r.x + r.w > o.left && r.y < o.bottom && r.y + r.h > o.top;
function sync() {
  frame = 0;
  const over = overlays();
  for (const v of views.values()) {
    const r = measure(v.host);
    const shown = panes.wants(v.label) && r.w > 20 && r.h > 20 && !over.some((o) => overlaps(r, o));
    const key = `${r.x},${r.y},${r.w},${r.h}`;
    if (shown && key !== v.sent.key) {
      v.sent.key = key;
      v.created.then(() => native.pane('bounds', v.label, r)).catch(() => {});
    }
    if (shown !== v.sent.shown) {
      v.sent.shown = shown;
      v.created.then(() => native.pane(shown ? 'show' : 'hide', v.label)).catch(() => {});
    }
  }
}
function ensureView(label, url, host) {
  let v = views.get(label);
  if (v) return v;
  const r = measure(host);
  v = { label, host, sent: { shown: false, key: '' } };
  v.created = native.pane('open', label, { url, ...r, visible: false }).catch((e) => console.error('pane', label, e));
  views.set(label, v);
  schedule();
  return v;
}
function closeView(label) {
  const v = views.get(label);
  if (!v) return;
  views.delete(label);
  return v.created.then(() => native.pane('close', label)).catch(() => {});
}
function call(label, op, args) {
  const v = views.get(label);
  return v ? v.created.then(() => native.pane(op, label, args)) : Promise.resolve(null);
}

// Views the page has forgotten are closed (a reload of this page forgets every view it made). The AI views
// have fixed names, so after a reload the page simply takes them over again.
function prune() {
  native.pane('prune', '*', { keep: [...new Set([...views.keys(), ...Object.keys(AIS)])] }).catch(() => {});
}

const tabLabel = (t) => `web-${t.id}`;
// How many threads besides the open one keep their web pages alive (hidden) for an instant switch back.
const KEEP_ALIVE = 2;

export const panes = {
  root: null,
  claude: { el: null, host: null, status: null, sw: null }, // the AI pane (Claude or Indus)
  ai: 'claude', // which AI the pane shows
  chat: { claude: '', indus: '' }, // the page each AI view is on
  web: { el: null, tabs: [], active: null, strip: null, address: null, host: null, loading: null },
  project: null, // the project the panes belong to (none outside a project: then they are hidden)
  thread: null, // the thread whose chat and tabs they are (on a project's other pages: the last one you were in)
  ctxKey: null, // "<project>/<thread>"
  kept: new Map(), // ctxKey -> { tabs, active }: the last few threads' pages stay alive, so going back is instant
  switchedAt: 0,
  aiTarget: {}, // the chat each AI view was last sent to
  widths: { claude: 420, web: 560 },
  visible: { claude: true, web: true },
  // On a thread page the note (the page between the panes) can be put away, so the AI and the web share
  // the window: read a paper at a readable size and ask about it at once. Its text stays where it was.
  noteOff: false,
  onThread: false,
  // the middle column of a Team page; `app`: the Notion app on this computer serves it, not the web view
  notion: { host: null, want: false, url: '', title: '', loading: false, ro: null, app: false },

  mount(workspace, center) {
    const ui = app.uiState || {};
    Object.assign(this.widths, ui.widths || {});
    if (isAI(ui.ai) || ui.ai === CODE) this.ai = ui.ai;
    this.noteOff = !!ui.noteOff;
    this.claude.el = this.buildClaude();
    this.web.el = this.buildWeb();
    const s1 = this.splitter('claude');
    const s2 = this.splitter('web');
    workspace.append(this.claude.el, s1, center, s2, this.web.el);
    this.applyWidths();

    prune();
    new ResizeObserver(() => this.applyWidths()).observe(workspace);
    new ResizeObserver(schedule).observe(this.claude.host);
    new ResizeObserver(schedule).observe(this.web.host);
    // a menu or dialog opening or closing: re-check which panes it reaches into
    new MutationObserver(schedule).observe(document.body, { childList: true });
    native.onPane((e) => this.onState(e));
    app.on((what, r) => what === 'route-silent' && r && this.renamed(r));
  },

  // Should this native view be on screen now?
  wants(label) {
    if (!this.project) return false;
    if (label === NOTION) return this.notion.want;
    if (isAI(label)) return label === this.ai && this.visible.claude;
    return this.visible.web && label === (this.activeTab() && tabLabel(this.activeTab()));
  },

  onState({ label, url, title, loading, favicon }) {
    if (label === NOTION) {
      const n = this.notion;
      const e = arguments[0];
      // the Notion app would not open: the web view took its place
      if (e.fallback) {
        n.app = false;
        toast(`The Notion app did not open (${e.fallback}) Using Notion on the web.`, { ms: 6000 });
      }
      // the app closed its window: the view is gone until a Team page asks for it again
      if (e.gone) {
        n.app = false;
        closeView(NOTION);
        if (n.want) toast('The Notion app closed. Open the page again to bring it back.', { ms: 5000 });
      }
      if (url && !url.startsWith('about:')) n.url = url;
      if (title !== undefined) n.title = title;
      if (loading !== undefined) n.loading = loading;
      app.emit('notion');
      return;
    }
    if (isAI(label)) {
      if (url) {
        // just after a switch, a late report from the chat being left must not stick to the new thread
        if (Date.now() - this.switchedAt < 2500 && isConversation(url, label) && url !== this.aiTarget[label]) return;
        this.chat[label] = url;
        if (isConversation(url, label)) this.persistTabs();
      }
      if (loading !== undefined && label === this.ai) this.claude.status.classList.toggle('loading', loading);
      return;
    }
    const t = this.web.tabs.find((x) => tabLabel(x) === label);
    if (!t) return;
    if (url && !url.startsWith('about:')) t.url = realUrl(url);
    if (title !== undefined) t.title = title;
    if (favicon !== undefined) t.favicon = favicon;
    if (t.id === this.web.active) {
      if (url) this.address(t.url);
      if (loading !== undefined) this.web.loading.classList.toggle('on', loading);
    }
    if (title !== undefined || favicon !== undefined) this.renderStrip();
    this.persistTabs();
  },

  // ---------- Claude ----------
  buildClaude() {
    const status = h('span.pane-status');
    this.codeChat = createCodeChat();
    const host = h('div.pane-host.claude-host', h('div.pane-placeholder', icon('sparkles', 22), h('span', 'AI')), this.codeChat.el);
    const sw = h(
      'div.seg.ai-switch',
      CHOICES.map(([id, name, title]) => h(`button.seg-btn${id === this.ai ? '.on' : ''}`, { type: 'button', 'data-ai': id, title, onclick: () => this.switchAI(id) }, name))
    );
    Object.assign(this.claude, { status, host, sw });
    return h(
      `section.pane.pane-claude${this.ai === CODE ? '.code-on' : ''}`,
      h(
        'div.pane-bar',
        h('span.pane-title', icon('sparkles', 15), sw, status),
        (this.claude.ctx = h('button.pane-ctx', { type: 'button', hidden: true, onclick: () => this.thread && app.go({ view: 'thread', slug: this.project, id: this.thread }) })),
        h('span.grow'),
        iconBtn('back', 'Back', () => call(this.ai, 'back'), 'web-ai'),
        iconBtn('reload', 'Reload', () => call(this.ai, 'reload'), 'web-ai'),
        iconBtn('pen', 'New chat for this thread', () => {
          if (this.ai === CODE) return this.codeChat.reset();
          const saved = this.ctxKey && app.uiState?.threadPanes?.[this.ctxKey];
          if (saved) saved.chats = { ...(saved.chats || {}), [this.ai]: null };
          this.loadAI(this.ai, AIS[this.ai].home());
          this.persistTabs();
        }),
        iconBtn('external', 'Open this chat in your browser', () => this.chat[this.ai] && api.shell.open(this.chat[this.ai]), 'web-ai')
      ),
      host
    );
  },
  // Points an AI view at a page; a view that does not exist yet opens there when it is first shown.
  loadAI(id, url) {
    this.aiTarget[id] = url;
    if (views.has(id)) {
      if (url !== this.chat[id]) call(id, 'navigate', { url });
    } else if (id === this.ai && this.visible.claude && this.project) {
      ensureView(id, url, this.claude.host);
    }
    this.chat[id] = url;
  },
  switchAI(id) {
    if ((!isAI(id) && id !== CODE) || id === this.ai) return;
    this.ai = id;
    this.claude.el.classList.toggle('code-on', id === CODE);
    (app.uiState = app.uiState || {}).ai = id;
    api.state.ui({ ai: id });
    this.claude.sw.querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.ai === id));
    this.claude.status.classList.remove('loading');
    this.wake();
    schedule();
    app.emit('panes');
  },
  aiName() {
    return this.ai === CODE ? 'Claude Code' : AIS[this.ai].name;
  },
  // Puts text in the AI's message box, opening the AI pane if it is closed. False if no box turned up.
  async toAI(text) {
    if (!this.project) return false;
    if (!this.visible.claude) this.show('claude', true);
    else this.wake();
    if (this.ai === CODE) return this.codeChat.insert(text);
    return !!(await call(this.ai, 'insert', { text }).catch(() => false));
  },
  // A search for the text (or the page, if it is an address) in a new tab, opening the web pane:
  // engine is one of ENGINES.
  search(q, engine = 'web') {
    if (!this.project) return;
    const s = q.trim().replace(/\s+/g, ' ');
    const url = /^https?:\/\/\S+$/i.test(s) ? s : searchUrl(s, engine);
    if (!url) return needBookLink();
    this.openTab(url);
    if (!this.visible.web) this.show('web', true);
  },

  // ---------- Web ----------
  buildWeb() {
    const strip = h('div.tab-strip', { role: 'tablist', 'aria-orientation': 'vertical' });
    const placeholder = () => ({ web: 'Search the web or paste a link…', wiki: 'Search Wikipedia…', paper: 'Search papers…', github: 'Search GitHub…', youtube: 'Search YouTube…', books: 'Search books…' })[currentEngine()];
    const address = h('input.address', { placeholder: placeholder(), spellcheck: 'false' });
    // Web · Wiki · Paper · GitHub · YouTube · Books: what typing in the box searches (a link still just
    // opens). A narrow pane shows the same choice as a short menu, so the address box keeps its room.
    const pick = (k) => {
      if (k === 'books' && !ENGINES.books.url()) {
        menu.value = currentEngine();
        return needBookLink();
      }
      app.uiState.searchEngine = k;
      api.state.ui({ searchEngine: k });
      engines.querySelectorAll('.engine-btn').forEach((b) => b.classList.toggle('on', b.dataset.engine === k));
      menu.value = k;
      address.placeholder = placeholder();
      const typed = address.value.trim();
      const t = this.activeTab();
      // a query typed but not sent yet goes to the place you just picked
      if (typed && (!t || typed !== t.url) && !/^[a-z]+:\/\//i.test(typed)) address.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      else {
        address.value = '';
        address.focus();
      }
    };
    const engines = h(
      'div.engine-seg',
      Object.entries(ENGINES).map(([k, e]) =>
        h(`button.engine-btn${k === currentEngine() ? '.on' : ''}`, { type: 'button', 'data-engine': k, title: `${e.title} from this box`, onclick: () => pick(k) }, e.label)
      )
    );
    const menu = h(
      'select.engine-pick',
      { title: 'What the box searches', onchange: () => pick(menu.value) },
      Object.entries(ENGINES).map(([k, e]) => h('option', { value: k }, e.label))
    );
    menu.value = currentEngine();
    address.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const url = normalizeUrl(address.value);
        if (!url) return;
        const t = this.activeTab();
        if (t) this.navigate(t, url);
        else this.openTab(url);
        address.blur();
        const a = this.activeTab();
        a && call(tabLabel(a), 'focus');
      }
      if (e.key === 'Escape') {
        address.value = this.activeTab()?.url || '';
        address.blur();
      }
    });
    address.addEventListener('focus', () => address.select());
    const host = h('div.pane-host.web-host', h('div.pane-placeholder', icon('globe', 22), h('span', 'Web')));
    const loading = h('div.web-loading');
    // The tabs run down the right of the page, beside the native view (never under it): full titles, or
    // just favicons when you fold the column to give the page more room.
    const ui = (app.uiState = app.uiState || {});
    const column = h(`aside.web-tabs${ui.webTabsSlim ? '.slim' : ''}`);
    const fold = iconBtn(ui.webTabsSlim ? 'chevronLeft' : 'chevronRight', ui.webTabsSlim ? 'Show tab titles' : 'Only icons (more room for the page)', () => {
      ui.webTabsSlim = !ui.webTabsSlim;
      api.state.ui({ webTabsSlim: ui.webTabsSlim });
      column.classList.toggle('slim', ui.webTabsSlim);
      clear(fold).append(icon(ui.webTabsSlim ? 'chevronLeft' : 'chevronRight', 16));
      fold.title = ui.webTabsSlim ? 'Show tab titles' : 'Only icons (more room for the page)';
      schedule(); // the page beside it changed width
    });
    column.append(
      h('div.web-tabs-head', iconBtn('plus', 'New tab (Ctrl+T)', () => this.openTab(app.settings.webHome || 'https://www.google.com')), h('span.web-tabs-count'), fold),
      strip
    );
    Object.assign(this.web, { strip, address, host, loading, column });
    return h(
      'section.pane.pane-web',
      h(
        'div.pane-bar.web-nav',
        iconBtn('back', 'Back (Alt+←)', () => this.history('back')),
        iconBtn('forward', 'Forward (Alt+→)', () => this.history('forward')),
        iconBtn('reload', 'Reload (F5)', () => this.reloadActive()),
        engines,
        menu,
        address,
        iconBtn('bookmark', 'Save this page as a thread source (Ctrl+Shift+S)', () => window.dispatchEvent(new CustomEvent('spool-capture', { detail: { kind: 'source' } }))),
        iconBtn('bulb', 'Selection to feature store (Ctrl+Shift+F)', () => window.dispatchEvent(new CustomEvent('spool-capture', { detail: { kind: 'feature' } })), 'opt'),
        iconBtn('quote', 'Quote selection into the thread (Ctrl+Shift+Q)', () => window.dispatchEvent(new CustomEvent('spool-capture', { detail: { kind: 'quote' } })), 'opt'),
        iconBtn('external', 'Open in your browser', () => this.activeTab() && api.shell.open(this.activeTab().url))
      ),
      loading,
      h('div.web-body', host, column)
    );
  },

  newTabRecord(url, title = '') {
    return { id: Math.random().toString(36).slice(2, 10), url, title, favicon: '' };
  },
  openTab(url, { background = false } = {}) {
    const t = this.newTabRecord(url);
    const i = this.web.tabs.findIndex((x) => x.id === this.web.active);
    this.web.tabs.splice(i + 1, 0, t);
    if (!background || !this.web.active) this.activate(t.id);
    else this.renderStrip();
    this.show('web', true);
    this.persistTabs();
    return t;
  },
  // A link from your notes, in a new web tab. A document you downloaded opens from your saved copy.
  async openLink(url) {
    if (!this.project) return toast('Open a project first: its browser lives there.', { kind: 'error' });
    let target = url;
    if (/^(https?|blob|data):/i.test(url)) {
      const saved = await api.downloads.find(url).catch(() => null);
      if (saved) target = fileUrl(saved);
    }
    return this.openTab(target);
  },
  closeTab(id) {
    const i = this.web.tabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    const [t] = this.web.tabs.splice(i, 1);
    closeView(tabLabel(t));
    if (this.web.active === id) {
      const next = this.web.tabs[i] || this.web.tabs[i - 1];
      this.web.active = null;
      if (next) this.activate(next.id);
      else this.address('');
    }
    this.renderStrip();
    this.persistTabs();
    schedule();
  },
  activate(id) {
    this.web.active = id;
    const t = this.activeTab();
    if (t && this.visible.web) ensureView(tabLabel(t), t.url, this.web.host);
    this.address(t ? t.url : '');
    this.web.loading.classList.remove('on');
    this.renderStrip();
    this.persistTabs();
    schedule();
  },
  navigate(t, url) {
    t.url = url;
    if (views.has(tabLabel(t))) call(tabLabel(t), 'navigate', { url });
    else this.activate(t.id);
    this.address(url);
  },
  reloadActive() {
    const t = this.activeTab();
    t && call(tabLabel(t), 'reload');
  },
  history(dir) {
    const t = this.activeTab();
    t && call(tabLabel(t), dir);
  },
  address(v) {
    if (document.activeElement !== this.web.address) this.web.address.value = v || '';
  },
  renderStrip() {
    clear(this.web.strip);
    for (const t of this.web.tabs) {
      const fav = t.favicon ? h('img.tab-fav', { src: t.favicon, onerror: (e) => e.target.replaceWith(icon('globe', 13, 'tab-fav')) }) : icon('globe', 13, 'tab-fav');
      const tab = h(
        `div.tab${t.id === this.web.active ? '.active' : ''}`,
        { title: `${t.title}\n${t.url}`, onmousedown: (e) => { if (e.button === 1) { e.preventDefault(); this.closeTab(t.id); } } },
        fav,
        h('span.tab-title', t.title || domainOf(t.url) || 'New tab'),
        h('button.tab-x', { type: 'button', title: 'Close (Ctrl+W)', onclick: (e) => { e.stopPropagation(); this.closeTab(t.id); } }, icon('x', 12))
      );
      tab.addEventListener('click', () => this.activate(t.id));
      this.web.strip.appendChild(tab);
    }
    const a = this.web.strip.querySelector('.tab.active');
    a && a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.renderCtx();
  },
  activeTab() {
    return this.web.tabs.find((t) => t.id === this.web.active) || null;
  },
  persistTabs: debounce(function () {
    const self = panes;
    if (!self.ctxKey) return;
    const ui = (app.uiState = app.uiState || {});
    const all = (ui.threadPanes = ui.threadPanes || {});
    const prev = all[self.ctxKey] || {};
    all[self.ctxKey] = {
      tabs: self.web.tabs.map((t) => ({ url: t.url, title: t.title })),
      active: Math.max(0, self.web.tabs.findIndex((t) => t.id === self.web.active)),
      chats: Object.fromEntries(Object.keys(AIS).map((id) => [id, isConversation(self.chat[id], id) ? self.chat[id] : (prev.chats && prev.chats[id]) || null])),
      notion: prev.notion || null,
    };
    return api.state.ui({ threadPanes: all });
  }, 500),

  // ---------- per-thread context ----------
  // Which thread's panes a page shows: a thread page its own; the project's other pages the thread you
  // were last in there (else the one written in last).
  threadFor(route) {
    if (route.view === 'thread' && route.id) return route.id;
    const list = app.threads[route.slug] || [];
    const last = app.uiState?.lastThread?.[route.slug];
    if (last && list.some((t) => t.id === last)) return last;
    if (this.project === route.slug && this.thread && list.some((t) => t.id === this.thread)) return this.thread;
    const recent = [...list].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))[0];
    return recent ? recent.id : null;
  },
  // What a thread's panes start with the first time: its saved chat and tabs; for a project's threads from
  // before the panes were per thread, the project's old chat and tabs go to the thread written in last; a
  // new subthread opens on the page its parent shows; anything else starts with a new chat.
  savedFor(slug, thread) {
    const ui = (app.uiState = app.uiState || {});
    const all = (ui.threadPanes = ui.threadPanes || {});
    const key = `${slug}/${thread || ''}`;
    if (all[key]) return all[key];
    const list = app.threads[slug] || [];
    const old = ui.projectPanes && ui.projectPanes[slug];
    const recent = [...list].sort((a, b) => (b.updated || '').localeCompare(a.updated || ''))[0];
    if (old && !old.taken && (!recent || recent.id === thread)) {
      old.taken = true;
      api.state.ui({ projectPanes: ui.projectPanes });
      return { tabs: old.tabs || [], active: old.active || 0, chats: old.chats || { claude: old.claudeUrl || null } };
    }
    const t = list.find((x) => x.id === thread);
    const parent = t && t.parent && all[`${slug}/${t.parent}`];
    if (parent && parent.tabs && parent.tabs.length) return { tabs: [parent.tabs[Math.min(parent.active || 0, parent.tabs.length - 1)]], active: 0, chats: {} };
    return { tabs: [], active: 0, chats: {} };
  },
  useContext(slug, thread) {
    this.project = slug;
    const key = `${slug}/${thread || ''}`;
    if (key === this.ctxKey) return;
    if (this.ctxKey) {
      this.persistTabs.flush();
      this.kept.delete(this.ctxKey);
      this.kept.set(this.ctxKey, { tabs: this.web.tabs, active: this.web.active });
      while (this.kept.size > KEEP_ALIVE) {
        const [k, gone] = this.kept.entries().next().value;
        this.kept.delete(k);
        for (const t of gone.tabs) closeView(tabLabel(t));
      }
    }
    this.ctxKey = key;
    this.thread = thread;
    this.codeChat.use(slug, thread || 'project');
    this.switchedAt = Date.now();
    const saved = this.savedFor(slug, thread);
    const chats = saved.chats || {};
    for (const id of Object.keys(AIS)) this.loadAI(id, chats[id] || AIS[id].home());
    const alive = this.kept.get(key);
    this.kept.delete(key);
    this.web.tabs = alive ? alive.tabs : (saved.tabs || []).filter((t) => t && t.url).map((t) => this.newTabRecord(t.url, t.title));
    this.web.active = null;
    const first = alive ? alive.tabs.find((t) => t.id === alive.active) || alive.tabs[0] : this.web.tabs[Math.min(saved.active || 0, this.web.tabs.length - 1)];
    if (first) this.activate(first.id);
    else {
      this.renderStrip();
      this.address('');
    }
    if (!alive) this.persistTabs();
  },
  // A thread renames itself (its id is its title): its panes go with it.
  renamed(route) {
    if (route.view !== 'thread' || route.slug !== this.project || !route.id || route.id === this.thread) return;
    const ui = (app.uiState = app.uiState || {});
    const all = (ui.threadPanes = ui.threadPanes || {});
    const oldKey = this.ctxKey;
    const key = `${route.slug}/${route.id}`;
    if (all[oldKey]) {
      all[key] = all[oldKey];
      delete all[oldKey];
    }
    this.ctxKey = key;
    this.thread = route.id;
    this.codeChat.use(route.slug, route.id);
    ui.lastThread = { ...(ui.lastThread || {}), [route.slug]: route.id };
    api.state.ui({ threadPanes: all, lastThread: ui.lastThread });
    this.renderCtx(route);
  },
  // Away from the thread whose panes these are, a small label says whose they are (a click goes there).
  renderCtx(route = app.route) {
    const t = this.thread && (app.threads[this.project] || []).find((x) => x.id === this.thread);
    const away = !!(this.project && t && !(route.view === 'thread' && route.id === this.thread));
    const name = t ? t.title || 'Untitled' : '';
    if (this.claude.ctx) {
      this.claude.ctx.hidden = !away;
      this.claude.ctx.textContent = name;
      this.claude.ctx.title = `This is the chat of “${name}”. Click to open that thread.`;
    }
    const head = this.web.column && this.web.column.querySelector('.web-tabs-count');
    if (head) {
      head.classList.toggle('away', away);
      head.title = away ? `These tabs belong to “${name}”. Click to open that thread.` : '';
      head.onclick = away ? () => app.go({ view: 'thread', slug: this.project, id: this.thread }) : null;
      head.textContent = away ? name : this.web.tabs.length > 1 ? `${this.web.tabs.length} tabs` : '';
    }
  },

  // ---------- layout ----------
  show(which, on) {
    if (!this.project) return; // Home and the pages outside a project have no panes
    this.visible[which] = on;
    this.wake();
    this.applyWidths();
    app.emit('panes');
    // One choice for every project page: a pane you close stays closed until you open it again.
    const ui = (app.uiState = app.uiState || {});
    ui.panes = { ...this.visible };
    api.state.ui({ panes: ui.panes });
  },
  toggle(which) {
    this.show(which, !this.visible[which]);
  },
  // Is the note put away now? Only on a thread page, and never with both panes closed (nothing would be left).
  noteHidden() {
    return !!this.project && this.onThread && this.noteOff && (this.visible.claude || this.visible.web);
  },
  toggleNote(on = !this.noteOff) {
    if (!this.project || !this.onThread) return;
    // putting it away with both panes closed opens the web pane, where the reading is
    if (on && !this.visible.claude && !this.visible.web) this.visible.web = true;
    // The panes keep the widths you see. If the window had squeezed them to make room for the note, those
    // become their widths: else the AI pane would jump wider as the note goes (the web pane gaining less than
    // the note's room), and bringing the note back gives the same layout as before.
    if (on && !this.noteOff) Object.assign(this.widths, this.fitted());
    this.noteOff = on;
    (app.uiState = app.uiState || {}).noteOff = on;
    api.state.ui({ noteOff: on, panes: { ...this.visible }, widths: this.widths });
    this.wake();
    this.applyWidths();
    app.emit('panes');
  },
  // Every page change: a thread shows its own panes, the project's other pages those of the thread you
  // were last in; pages outside a project show none (their pages stay alive, hidden, for coming back).
  applyFor(route) {
    prune();
    if (!route.slug) {
      if (this.project) this.persistTabs.flush(); // the last change of tabs must not be lost on the way out
      this.project = null;
      this.applyWidths();
      this.renderCtx(route);
      app.emit('panes');
      return;
    }
    this.onThread = route.view === 'thread';
    const saved = app.uiState?.panes;
    this.visible = saved && typeof saved.claude === 'boolean' ? { claude: saved.claude, web: !!saved.web } : { claude: true, web: true };
    if (route.view === 'thread' && route.id) {
      const ui = (app.uiState = app.uiState || {});
      if (ui.lastThread?.[route.slug] !== route.id) {
        ui.lastThread = { ...(ui.lastThread || {}), [route.slug]: route.id };
        api.state.ui({ lastThread: ui.lastThread });
      }
    }
    this.useContext(route.slug, this.threadFor(route));
    this.renderCtx(route);
    this.wake();
    this.applyWidths();
    app.emit('panes');
  },
  // Open panes get their live pages (made lazily, so a closed pane costs nothing).
  wake() {
    if (!this.project) return;
    if (this.visible.claude && isAI(this.ai) && !views.has(this.ai)) ensureView(this.ai, this.chat[this.ai] || AIS[this.ai].home(), this.claude.host);
    if (!this.visible.web) return;
    if (!this.web.tabs.length) return void this.openTab(app.settings.webHome || 'https://www.google.com');
    const t = this.activeTab() || this.web.tabs[0];
    if (!views.has(tabLabel(t))) this.activate(t.id);
  },
  // The widths the panes get: the ones you dragged them to, made narrower when the window cannot also fit
  // a readable page between them (the page's content would otherwise slide under the panes).
  fitted() {
    const open = ['claude', 'web'].filter((k) => this.project && this.visible[k]);
    const out = { ...this.widths };
    const all = this.root ? this.root.clientWidth : window.innerWidth;
    // the note put away: the web pane takes the rest of the window, so only the AI pane has a width (and the
    // web keeps at least its minimum beside it)
    if (this.noteHidden()) {
      if (this.visible.web) out.claude = Math.max(MIN_PANE, Math.min(this.widths.claude, all - MIN_PANE));
      return out;
    }
    const room = all - MIN_CENTER;
    const total = open.reduce((s, k) => s + this.widths[k], 0);
    if (open.length && total > room) for (const k of open) out[k] = Math.max(MIN_PANE, Math.floor((this.widths[k] * room) / total));
    return out;
  },
  applyWidths() {
    const fit = this.fitted();
    const off = this.noteHidden();
    if (this.root) {
      this.root.classList.toggle('note-off', off);
      this.root.classList.toggle('fill-web', off && this.visible.web);
      this.root.classList.toggle('fill-claude', off && !this.visible.web);
    }
    for (const k of ['claude', 'web']) {
      const el = this[k].el;
      if (!el) continue;
      el.style.width = fit[k] + 'px';
      const on = !!this.project && this.visible[k];
      el.classList.toggle('collapsed', !on);
      const sp = this.root && this.root.querySelector(`.splitter[data-for="${k}"]`);
      if (sp) sp.classList.toggle('collapsed', !on);
    }
    schedule();
  },
  splitter(which) {
    const sp = h('div.splitter', { 'data-for': which });
    sp.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const startX = e.clientX;
      const start = this.fitted()[which];
      const other = which === 'claude' ? 'web' : 'claude';
      document.body.classList.add('resizing');
      const move = (ev) => {
        const dx = ev.clientX - startX;
        // as wide as you like, as long as the page between the panes keeps its minimum width
        const otherW = this.visible[other] ? this.fitted()[other] : 0;
        const all = this.root ? this.root.clientWidth : window.innerWidth;
        const max = this.noteHidden() ? Math.max(MIN_PANE, all - MIN_PANE) : Math.max(MIN_PANE, all - MIN_CENTER - otherW);
        this.widths[which] = Math.max(MIN_PANE, Math.min(max, which === 'claude' ? start + dx : start - dx));
        this.applyWidths();
      };
      const up = () => {
        document.body.classList.remove('resizing');
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        api.state.ui({ widths: this.widths });
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    return sp;
  },

  // ---------- Notion (the middle column of a Team thread) ----------
  // The page a thread keeps in Notion (null until you pick one).
  notionPage(slug, thread) {
    const e = app.uiState?.threadPanes?.[`${slug}/${thread || ''}`];
    return (e && e.notion) || null;
  },
  // Where a thread's Notion opens: its page; else the page last used in this project (most likely the
  // team's space); else your Notion home.
  notionStart(slug, thread) {
    return this.notionPage(slug, thread) || app.uiState?.notionLast?.[slug] || notionHome();
  },
  setNotionPage(slug, thread, url) {
    const ui = (app.uiState = app.uiState || {});
    const all = (ui.threadPanes = ui.threadPanes || {});
    const key = `${slug}/${thread || ''}`;
    all[key] = { ...(all[key] || { tabs: [], active: 0, chats: {} }), notion: url || null };
    const patch = { threadPanes: all };
    if (url) patch.notionLast = ui.notionLast = { ...(ui.notionLast || {}), [slug]: url };
    api.state.ui(patch);
    app.emit('notion');
  },
  // The Notion view takes the space of `host` (the thread's middle column) and goes to `url`.
  showNotion(host, url) {
    const n = this.notion;
    n.want = true;
    n.host = host;
    if (n.ro) n.ro.disconnect();
    n.ro = new ResizeObserver(schedule);
    n.ro.observe(host);
    const v = views.get(NOTION);
    if (v) {
      v.host = host;
      v.sent.key = '';
      if (url && url !== n.url) this.notionGo(url);
    } else {
      n.url = url;
      const made = ensureView(NOTION, url, host);
      made.created.then((r) => {
        n.app = !!(r && r.app);
        app.emit('notion');
      });
    }
    schedule();
  },
  // Settings changed between the Notion app and the web: let the view go (the app's window goes back to
  // the desktop) and open the other one where the Notion view is wanted.
  async resetNotion() {
    const n = this.notion;
    await closeView(NOTION); // closed first: a late close must not let go of the view opened next
    n.app = false;
    if (n.want && n.host) this.showNotion(n.host, n.url || notionHome());
    app.emit('notion');
  },
  // The link of the page Notion shows. The app does not report its address: it is asked for it.
  async notionPageUrl() {
    if (!this.notion.app) return this.notion.url || null;
    try {
      return await call(NOTION, 'pageurl');
    } catch {
      return null;
    }
  },
  hideNotion() {
    const n = this.notion;
    n.want = false;
    if (n.ro) n.ro.disconnect();
    n.ro = null;
    n.host = null;
    schedule();
  },
  notionGo(url) {
    this.notion.url = url;
    return call(NOTION, 'navigate', { url });
  },
  notionDo(op) {
    return call(NOTION, op);
  },

  // Which page the user means when the shortcut fired from inside Shuttle itself (editor, toolbar buttons).
  async selectionFromPanes() {
    const t = this.activeTab();
    const candidates = [];
    if (t && views.has(tabLabel(t)) && this.visible.web) candidates.push([tabLabel(t), 'web']);
    if (views.has(this.ai) && this.visible.claude) candidates.push([this.ai, this.ai]);
    for (const [label, from] of candidates) {
      try {
        const r = await call(label, 'selection');
        if (r && r.text) return { ...r, from };
      } catch {}
    }
    return { text: '', url: t ? t.url : '', title: t ? t.title : '', from: 'web' };
  },
  isSourceUrl(url) {
    return url && /^https?:/i.test(url) && !NOT_SOURCES.test(url);
  },
};

// A chat's own address on that AI's site ends in its id (claude.ai/chat/<uuid>); home, login and new-chat
// pages do not. Those are the addresses worth remembering for a project.
function isConversation(url, id = 'claude') {
  try {
    const u = new URL(url);
    if (u.hostname !== new URL(AIS[id].home()).hostname) return false;
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    return last.length >= 8 && /\d/.test(last) && /^[\w-]+$/.test(last);
  } catch {
    return false;
  }
}
