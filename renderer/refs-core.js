// Background references, the part with no screen: which blocks a page has and the key each one is
// kept under. Claude Code finds the references themselves (jobs.rs, "refs"). Pure, so tests run in node.
//
// A block's references are kept under a key made from its words (blockKey), not its place on the page:
// the same paragraph finds its references in any thread, after a rename, and once it is edited it is
// simply a new block, looked up again the next time you are away.

// ---------- blocks ----------
export const normalize = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export function blockKey(text) {
  const n = normalize(text);
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < n.length; i++) {
    h ^= n.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36) + '.' + n.length.toString(36);
}

// What a line of Markdown reads as on the page (links by their words; images, math and escapes gone),
// so a page that is not open gives the same keys the editor gives when it is.
const inlinePlain = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/\$[^$\n]+\$/g, ' ')
    .replace(/\\([\\`*_{}[\]()#+\-.!|>~$])/g, '$1')
    .replace(/\*+|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// The text blocks of a Markdown page: paragraphs, headings and list items (quoted ones too), not
// code, math, tables or HTML. [{ kind: 'p' | 'h', text }]
export function blocksOfMarkdown(md) {
  const out = [];
  let para = [];
  let fence = null;
  let math = false;
  let quotedBefore = false;
  const flush = () => {
    if (para.length) out.push({ kind: 'p', text: inlinePlain(para.join(' ')) });
    para = [];
  };
  for (const raw of String(md || '').replace(/\r/g, '').split('\n')) {
    let line = raw;
    if (fence) {
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    if (math) {
      if (line.trim() === '$$') math = false;
      continue;
    }
    let quoted = false;
    while (/^\s*>\s?/.test(line)) {
      line = line.replace(/^\s*>\s?/, '');
      quoted = true;
    }
    if (quoted !== quotedBefore) flush();
    quotedBefore = quoted;
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) {
      flush();
      fence = f[1];
      continue;
    }
    if (line.trim() === '$$') {
      flush();
      math = true;
      continue;
    }
    if (!line.trim() || /^\s*[|<]/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      continue;
    }
    const hd = /^\s*#{1,6}\s+(.*)$/.exec(line);
    if (hd) {
      flush();
      out.push({ kind: 'h', text: inlinePlain(hd[1].replace(/\s+#+\s*$/, '')) });
      continue;
    }
    const li = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (li) {
      flush();
      para.push(li[1]);
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return out.filter((b) => b.text);
}

// The same blocks from the editor's document (a ProseMirror node), with where each one ends.
export function blocksOfDoc(doc) {
  const out = [];
  doc.descendants((node, pos) => {
    const t = node.type.name;
    if (t === 'table' || t === 'code_block' || t === 'html') return false;
    if (node.isTextblock) {
      out.push({ kind: t === 'heading' ? 'h' : 'p', text: node.textBetween(0, node.content.size, ' ', ' '), pos, end: pos + node.nodeSize });
      return false;
    }
    return true;
  });
  return out;
}

// ---------- which blocks are worth a look ----------
// Claude Code decides what fits (and says "nothing" for a to-do); this only keeps out the lines too
// short to be about anything: fewer than six words, or a heading under three.
export function worth(text, kind = 'p') {
  const words = normalize(text).split(' ').filter((w) => w.length > 1);
  return words.length >= (kind === 'h' ? 3 : 6);
}
