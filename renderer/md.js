// A small Markdown renderer for text Shuttle did not write itself, such as what Claude Code says in a run.
// It handles headings, lists (nested), quotes, tables, code blocks, rules, and inline code, bold, italics,
// strikethrough and links. Everything is escaped first, so nothing in the text can become HTML of its own;
// links become <a class="md-link">, and the page that shows them decides where a click opens.
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const link = (url, label) => `<a class="md-link" href="${esc(url)}" title="${esc(url)}">${label}</a>`;

// One line's (or one paragraph's) inline Markdown. Code spans and links are set aside first, so that
// nothing inside them is read as bold or italics.
function inline(raw) {
  const kept = [];
  const hold = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  const s = String(raw)
    .replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${esc(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text, url) => hold(link(url, esc(text))))
    .replace(/https?:\/\/[^\s<>()\u0000]*[^\s<>().,;:!?'"\u0000]/g, (url) => hold(link(url, esc(url))));
  return esc(s)
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_\n]+)__/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*\n]*)\*(?!\w)/g, '$1<i>$2</i>')
    .replace(/(^|[^\w])_([^_\s][^_\n]*)_(?!\w)/g, '$1<i>$2</i>')
    .replace(/~~([^~\n]+)~~/g, '<s>$1</s>')
    .replace(/\u0000(\d+)\u0000/g, (_, n) => kept[n]);
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

// A run of list lines, nested by indentation. Returns the HTML and the index of the first line after it.
function list(lines, i) {
  const items = [];
  while (i < lines.length) {
    const m = lines[i].match(LIST_ITEM);
    if (m) {
      items.push({ indent: m[1].replace(/\t/g, '  ').length, tag: /\d/.test(m[2]) ? 'ol' : 'ul', text: m[3] });
    } else if (items.length && lines[i].trim() && /^\s{2,}/.test(lines[i])) {
      items[items.length - 1].text += '\n' + lines[i].trim(); // an item that goes on over a second line
    } else break;
    i++;
  }
  let html = '';
  const open = [];
  for (const it of items) {
    while (open.length > 1 && it.indent < open[open.length - 1].indent) html += `</li></${open.pop().tag}>`;
    const top = open[open.length - 1];
    if (!top || it.indent > top.indent) {
      open.push(it);
      html += `<${it.tag}><li>`;
    } else if (it.tag !== top.tag) {
      // bullets that turn into numbers (or back) at the same depth are a new list
      html += `</li></${open.pop().tag}><${it.tag}><li>`;
      open.push(it);
    } else html += '</li><li>';
    html += inline(it.text).replace(/\n/g, '<br>');
  }
  while (open.length) html += `</li></${open.pop().tag}>`;
  return [html, i];
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));

export function mdToHtml(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
    para.length = 0;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = line.match(/^\s*(```|~~~)/))) {
      flush();
      const body = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(m[1]); i++) body.push(lines[i]);
      i++; // the closing fence
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
    } else if (!line.trim()) {
      flush();
      i++;
    } else if ((m = line.match(/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      flush();
      const level = Math.min(m[1].length + 2, 6); // a log's # is a small heading, not a page title
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      i++;
    } else if (/^\s*>/.test(line)) {
      flush();
      const quoted = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quoted.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${mdToHtml(quoted.join('\n'))}</blockquote>`);
    } else if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      flush();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && TABLE_ROW.test(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (LIST_ITEM.test(line)) {
      flush();
      const [html, next] = list(lines, i);
      out.push(html);
      i = next;
    } else {
      para.push(line.trim());
      i++;
    }
  }
  flush();
  return out.join('');
}

// The Markdown as an element, ready to put in a page.
export function mdElement(text, className = 'md') {
  const el = document.createElement('div');
  el.className = className;
  el.innerHTML = mdToHtml(text);
  return el;
}
