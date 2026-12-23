// A page of a Team project: its middle column is the team's Notion instead of Shuttle's own page. That is the
// project's page and each of its threads. The AI pane, the web pane, the tree, features and sources work
// as anywhere; the writing happens in Notion, where your team sees it. Each page keeps one Notion page:
// open (or make) it in Notion, then "Use this page". Switching the project back to Solo shows Shuttle's own
// pages again, untouched.
// Notion is the Notion app on this computer when it is installed (it keeps its own sign-in and works
// offline; notionapp.rs), else Notion on the web. The app does not tell Shuttle which page it shows, so
// with the app "Use this page" asks it for the page's link.
// The bar has no menus: anything drawn over the Notion view would make it step aside.
import { h, icon, iconBtn, clear, toast, domainOf, placeToasts } from '../ui.js';
import { app, api } from '../app.js';
import { panes, notionId } from '../panes.js';
import { openFeatureModal } from './features.js';

const pageName = (title) => String(title || '').replace(/\s*[|–-]\s*Notion\s*$/i, '').trim();

// `id` is the thread's id, or '' for the project's own page
export function renderTeam(center, { slug, id, thread }) {
  const isThread = !!id;
  const whose = isThread ? 'this thread’s' : 'this project’s';
  let sources = thread.sources || [];
  const address = h('input.address.team-address', { spellcheck: 'false', placeholder: 'Paste a Notion page link…', title: 'The Notion page shown here. Paste a link to go to another.' });
  const state = h('span.team-state');
  const mark = h('span.team-mark', icon('page', 15), h('span', 'Notion'));
  const host = h('div.pane-host.notion-host', h('div.pane-placeholder', icon('page', 22), h('span', 'Notion')));
  const bar = h(
    'div.pane-bar.team-bar',
    mark,
    iconBtn('back', 'Back', () => panes.notionDo('back')),
    iconBtn('reload', 'Reload', () => panes.notionDo('reload')),
    address,
    state,
    iconBtn('external', 'Open this page in your browser', async () => {
      const url = await panes.notionPageUrl();
      if (url) api.shell.open(url);
    }),
    h('button.btn.subtle.small.team-feature', { type: 'button', title: isThread ? 'Add a feature from this thread' : 'Add a feature to this project', onclick: () => openFeatureModal({ slug, initial: isThread ? { thread: id } : {} }) }, icon('bulb', 14), h('span', 'Add feature'))
  );
  center.append(h('div.team', bar, host));
  placeToasts(); // one shown a moment ago would be under Notion

  const link = async () => {
    const url = await panes.notionPageUrl();
    if (!url || !notionId(url)) {
      toast('Shuttle could not read this page’s link. In Notion press Ctrl+L, then paste the link into the box here and press Enter.', { kind: 'error', ms: 7000 });
      return;
    }
    panes.setNotionPage(slug, id, url);
    toast(`“${pageName(panes.notion.title) || 'This page'}” is now ${whose} page`, { kind: 'ok', ms: 2200 });
  };
  const unlink = () => {
    panes.setNotionPage(slug, id, null);
    toast(`${isThread ? 'This thread' : 'This project'} has no Notion page now. The page itself stays in Notion.`, { ms: 2600 });
  };
  function paint() {
    const n = panes.notion;
    const mine = panes.notionPage(slug, id);
    mark.lastChild.textContent = n.app ? 'Notion app' : 'Notion';
    mark.title = `Team project: ${whose} page is in ${n.app ? 'the Notion app on this computer' : 'Notion on the web'}. Switch to Solo in the top bar for Shuttle’s own page; Settings → The panes picks the app or the web.`;
    if (document.activeElement !== address) address.value = pageName(n.title) || (n.app ? '' : n.url || '');
    clear(state);
    // the app does not say which page it shows, so there it is always yours to say
    if (n.app) {
      state.append(h('button.btn.small.primary', { type: 'button', title: `Opening ${whose} page will open the page Notion shows now`, onclick: link }, mine ? 'Use this page instead' : 'Use this page'));
      if (mine) state.append(h('button.btn.subtle.small', { type: 'button', onclick: () => panes.notionGo(mine) }, `Back to ${whose} page`), iconBtn('x', `Stop using a Notion page for ${isThread ? 'this thread' : 'this project'} (the page stays in Notion)`, unlink, 'team-unlink'));
      return;
    }
    const hereId = notionId(n.url || '');
    const mineId = mine && notionId(mine);
    if (mineId && hereId === mineId) {
      state.append(h('span.team-chip', { title: `Opening ${whose} page opens this page.` }, icon('check', 12), isThread ? 'This thread’s page' : 'This project’s page'), iconBtn('x', `Stop using this page for ${isThread ? 'this thread' : 'this project'} (the page stays in Notion)`, unlink, 'team-unlink'));
      return;
    }
    if (hereId) state.append(h('button.btn.small.primary', { type: 'button', title: `Opening ${whose} page will open this page`, onclick: link }, mine ? 'Use this page instead' : 'Use this page'));
    if (mine) state.append(h('button.btn.subtle.small', { type: 'button', onclick: () => panes.notionGo(mine) }, `Back to ${whose} page`));
    else if (!hereId) state.append(h('span.team-hint', `Open or make ${whose} page in Notion, then use it here`));
  }

  address.addEventListener('focus', () => {
    address.value = panes.notion.app ? '' : panes.notion.url || '';
    address.select();
  });
  address.addEventListener('blur', paint);
  address.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') return address.blur();
    if (e.key !== 'Enter') return;
    const s = address.value.trim();
    if (!s) return;
    const url = /^[a-z]+:\/\//i.test(s) ? s : 'https://' + s;
    if (notionId(url) || /(^|\.)notion\.(so|site|com)$/i.test(domainOf(url))) panes.notionGo(url);
    else {
      panes.openTab(url); // not Notion: it is reading, so the web pane
      toast('Not a Notion page, so it opened in the web pane.', { ms: 2400 });
    }
    address.blur();
  });

  const off = app.on((what) => what === 'notion' && paint());
  paint();
  panes.showNotion(host, panes.notionStart(slug, id));

  // what the capture shortcuts talk to (a thread only: the project's page has no sources of its own)
  if (isThread) {
    app.thread = {
      slug,
      id,
      team: true,
      flush: async () => {},
      title: () => thread.title || '',
      // Notion is the team's page: Shuttle does not type into it. The quote goes on the clipboard, in Markdown,
      // which Notion turns into blocks when you paste; where it goes is your call.
      appendQuote(md) {
        api.clipboard.write(md.trim() + '\n');
        panes.notionDo('focus');
        return 'Copied for Notion: click where it goes in the page, then press Ctrl+V';
      },
      async addSource(src) {
        if (!src || !src.url || sources.some((s) => s.url === src.url)) return false;
        sources = await api.threads.addSource(slug, id, src);
        app.loadPublish();
        return true;
      },
      refreshFeatures: () => {},
    };
  }

  return () => {
    off();
    panes.hideNotion();
    if (isThread) app.thread = null;
  };
}
