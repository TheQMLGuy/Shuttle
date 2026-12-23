// Shuttle's PDF reader. Every PDF the web pane opens comes here (src-tauri/src/reader.rs): Mozilla's PDF.js
// draws the pages with their text as real, selectable text, so the selection bar (Ask AI, To notes,
// AI + notes...) works on a paper as on any page. Shuttle fetches the PDF itself (/file?url=...), because this
// page may not fetch from arxiv.org. Each PDF remembers its page and zoom.
import './pdf-global.js';
import { PDFViewer, EventBus, PDFLinkService, PDFFindController, LinkTarget } from 'pdfjs-dist/web/pdf_viewer.mjs';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import './reader.css';

const pdfjsLib = globalThis.pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const $ = (id) => document.getElementById(id);
const ICONS = {
  prev: '<path d="m15 18-6-6 6-6"/>',
  next: '<path d="m9 18 6-6-6-6"/>',
  zoomOut: '<path d="M5 12h14"/>',
  zoomIn: '<path d="M5 12h14"/><path d="M12 5v14"/>',
};
for (const [id, d] of Object.entries(ICONS)) $(id).innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

const src = new URLSearchParams(location.search).get('url') || '';
const fileName = (() => {
  try {
    const u = new URL(src);
    return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
  } catch {
    return 'PDF';
  }
})();
document.title = fileName;
$('name').textContent = fileName;
$('name').title = src;

// Edge's own viewer, for saving or printing: the same address, marked so Shuttle leaves it there
$('native').onclick = () => {
  location.href = src + (src.includes('#') ? '&' : '#') + 'spool-native';
};

const state = (msg, actions = []) => {
  const box = $('state');
  box.replaceChildren();
  box.hidden = !msg;
  if (!msg) return;
  const p = document.createElement('p');
  p.textContent = msg;
  box.append(p);
  for (const [label, run] of actions) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.onclick = run;
    box.append(b);
  }
};

const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer' });
const findController = new PDFFindController({ eventBus, linkService });
const viewer = new PDFViewer({ container: $('view'), viewer: $('viewer'), eventBus, linkService, findController });
linkService.setViewer(viewer);

// ---------- where you were in this PDF ----------
const posKey = 'spool-pdf:' + src.replace(/#.*$/, '');
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem(posKey) || 'null');
  } catch {
    return null;
  }
})();
let saveTimer = 0;
const remember = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      localStorage.setItem(posKey, JSON.stringify({ page: viewer.currentPageNumber, scale: viewer.currentScaleValue }));
    } catch {}
  }, 400);
};

// ---------- the bar ----------
const pageBox = $('page');
eventBus.on('pagechanging', ({ pageNumber }) => {
  if (document.activeElement !== pageBox) pageBox.value = String(pageNumber);
  remember();
});
eventBus.on('scalechanging', ({ scale }) => {
  $('zoom').textContent = Math.round(scale * 100) + '%';
  remember();
});
pageBox.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const n = parseInt(pageBox.value, 10);
  if (n >= 1 && n <= viewer.pagesCount) viewer.currentPageNumber = n;
  pageBox.value = String(viewer.currentPageNumber);
  pageBox.blur();
});
pageBox.addEventListener('focus', () => pageBox.select());
pageBox.addEventListener('blur', () => (pageBox.value = String(viewer.currentPageNumber || 1)));
$('prev').onclick = () => viewer.previousPage();
$('next').onclick = () => viewer.nextPage();
const zoomBy = (f) => {
  viewer.currentScale = Math.max(0.25, Math.min(5, Math.round(viewer.currentScale * f * 100) / 100));
};
$('zoomIn').onclick = () => zoomBy(1.1);
$('zoomOut').onclick = () => zoomBy(1 / 1.1);
$('zoom').onclick = () => (viewer.currentScaleValue = 'page-width');

// Ctrl+wheel and Ctrl+=/− zoom the PDF (sharp), not the page around it
$('view').addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  },
  { passive: false }
);

// ---------- find ----------
const findBox = $('find');
const find = (again, previous = false) =>
  eventBus.dispatch('find', { source: null, type: again ? 'again' : '', query: findBox.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: previous, matchDiacritics: false });
findBox.addEventListener('input', () => find(false));
findBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    find(true, e.shiftKey);
  }
  if (e.key === 'Escape') {
    findBox.value = '';
    find(false);
    findBox.blur();
  }
});
const showCount = ({ matchesCount: m } = {}) => {
  $('found').textContent = findBox.value && m ? (m.total ? `${m.current} of ${m.total}` : 'none') : '';
};
eventBus.on('updatefindmatchescount', showCount);
eventBus.on('updatefindcontrolstate', showCount);

document.addEventListener('keydown', (e) => {
  const inBox = e.target instanceof HTMLInputElement;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    findBox.focus();
    findBox.select();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+' || e.key === '-')) {
    e.preventDefault();
    zoomBy(e.key === '-' ? 1 / 1.1 : 1.1);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === '0') {
    e.preventDefault();
    viewer.currentScaleValue = 'page-width';
    return;
  }
  if (inBox || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key === 'ArrowRight' || e.key === 'PageDown') viewer.nextPage() && e.preventDefault();
  if (e.key === 'ArrowLeft' || e.key === 'PageUp') viewer.previousPage() && e.preventDefault();
});

// The pane can change size, or get its real size only after the PDF opened (a pane is laid out while
// hidden): a page fitted to the width fits again, instead of staying as small as it first was.
let refit = 0;
addEventListener('resize', () => {
  clearTimeout(refit);
  refit = setTimeout(() => {
    const v = viewer.currentScaleValue;
    if (v === 'page-width' || v === 'page-fit' || v === 'auto') viewer.currentScaleValue = v;
  }, 120);
});

// ---------- the PDF ----------
eventBus.on('pagesinit', () => {
  viewer.currentScaleValue = (saved && saved.scale) || 'page-width';
  // a link to a place in the PDF (#page=3) goes there; else where you left it
  const hash = src.includes('#') ? src.slice(src.indexOf('#') + 1) : '';
  if (hash && !/^spool-native/.test(hash)) linkService.setHash(hash);
  else if (saved && saved.page > 1) viewer.currentPageNumber = Math.min(saved.page, viewer.pagesCount);
});

async function open() {
  if (!src) return state('No PDF was given.');
  state('Loading the PDF…');
  const task = pdfjsLib.getDocument({
    url: './file?url=' + encodeURIComponent(src.replace(/#.*$/, '')),
    cMapUrl: './pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: './pdfjs/standard_fonts/',
    wasmUrl: './pdfjs/wasm/',
    iccUrl: './pdfjs/iccs/',
    isEvalSupported: false,
  });
  task.onProgress = ({ loaded }) => loaded > 200000 && state(`Loading the PDF… ${(loaded / 1048576).toFixed(1)} MB`);
  try {
    const doc = await task.promise;
    state('');
    viewer.setDocument(doc);
    linkService.setDocument(doc);
    $('pages').textContent = `of ${doc.numPages}`;
    const meta = await doc.getMetadata().catch(() => null);
    const title = meta && meta.info && String(meta.info.Title || '').trim();
    // arXiv PDFs often carry no title, or a placeholder one
    if (title && title.length > 3 && !/^(untitled|microsoft word|title)/i.test(title)) {
      document.title = title;
      $('name').textContent = title;
    }
  } catch (e) {
    // Shuttle's message when the site gave no PDF (a sign-in page, a 404), else PDF.js's own
    const msg = (e && e.message) || String(e);
    state(/Unexpected server response|Missing PDF|Invalid PDF/i.test(msg) ? `This PDF did not load. ${await reason()}` : `This PDF did not load: ${msg}`, [
      ['Try again', open],
      ["Open in Edge's viewer", () => $('native').click()],
    ]);
  }
}

// What Shuttle's fetch said about it (the site's answer, or "not a PDF")
async function reason() {
  try {
    const r = await fetch('./file?url=' + encodeURIComponent(src.replace(/#.*$/, '')));
    if (!r.ok) return await r.text();
  } catch {}
  return '';
}

open();
