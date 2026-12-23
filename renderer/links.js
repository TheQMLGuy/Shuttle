// Where a link in your notes goes when you click it. References open inside Shuttle: a thread, a feature,
// a table (at a column or a row); web links and documents open in the project's web pane, a document you
// downloaded from your saved copy. Returns false for a link it does not know.
import { app, api } from './app.js';
import { panes } from './panes.js';
import { toast } from './ui.js';

export const threadHref = (slug, id) => `/projects/${slug}/threads/${id}/`;
export const featureHref = (slug, id) => `/projects/${slug}/#${id}`;
export function dataHref(slug, table, { col, row } = {}) {
  const base = `/projects/${slug}/data/${encodeURIComponent(table)}/`;
  if (col !== undefined && col !== null && col !== '') return `${base}?col=${encodeURIComponent(col)}`;
  if (row !== undefined && row !== null && row !== '') return `${base}?row=${encodeURIComponent(row)}`;
  return base;
}

export function openHref(href) {
  href = String(href || '');
  let m;
  if ((m = href.match(/^\/projects\/([^/]+)\/threads\/([^/?#]+)\/?$/))) {
    app.go({ view: 'thread', slug: m[1], id: decodeURIComponent(m[2]) });
    return true;
  }
  if ((m = href.match(/^\/projects\/([^/]+)\/data\/([^/?#]+)\/?(?:\?(col|row)=([^&#]*))?$/))) {
    const r = { view: 'data', slug: m[1], table: decodeURIComponent(m[2]) };
    if (m[3] === 'col') r.col = decodeURIComponent(m[4]);
    if (m[3] === 'row') r.row = Number(decodeURIComponent(m[4]));
    app.go(r);
    return true;
  }
  if ((m = href.match(/^\/projects\/([^/]+)\/#(F-\d+)$/))) {
    const [, slug, id] = m;
    api.features.list(slug).then((list) => {
      if (!list.some((x) => x.id === id)) return toast(`${id} is no longer in the feature store.`, { kind: 'error' });
      app.go({ view: 'feature', slug, id });
    });
    return true;
  }
  if (/^(https?|file):/i.test(href)) {
    panes.openLink(href);
    return true;
  }
  return false;
}
