// Shuttle's code editors: an experiment's Python and the workbench's files. CodeMirror 6, the same
// packages Milkdown already ships for its code blocks (one copy of each, which CodeMirror needs).
//
// With `comments: true`, Shift+Enter on a comment line asks Claude for the code that comment describes
// (chat.rs `complete`: Claude Code headless, a fast model, no tools). While it writes, a line under the
// comment says so (Esc stops it); its code then lands right below the comment in one edit, so a single
// Ctrl+Z takes it back. Shift+Enter anywhere else is an ordinary new line.
import { EditorState, StateField, StateEffect, Compartment, Prec } from '@codemirror/state';
import { EditorView, Decoration, WidgetType, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection, placeholder as placeholderText } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, insertNewlineAndIndent, undo, isolateHistory } from '@codemirror/commands';
import { indentOnInput, bracketMatching, syntaxHighlighting, defaultHighlightStyle, indentUnit, foldGutter, foldKeymap } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search';
import { python } from '@codemirror/lang-python';
import { api } from './app.js';
import { h, toast } from './ui.js';

const theme = EditorView.theme({
  '&': { fontSize: '13px', border: '1px solid var(--line-strong)', borderRadius: 'var(--radius)', background: '#fff' },
  '&.cm-focused': { outline: 'none', borderColor: 'var(--accent)', boxShadow: '0 0 0 3px var(--accent-soft)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55', minHeight: '180px', maxHeight: '62vh' },
  '.cm-gutters': { background: '#fafaf9', borderRight: '1px solid var(--line)', color: '#b4b3b0', borderRadius: 'var(--radius) 0 0 var(--radius)' },
  '.cm-activeLine': { background: '#f7f9fc' },
  '.cm-activeLineGutter': { background: '#f1f4f8' },
  '.cm-placeholder': { color: '#b4b3b0' },
  // the comment Claude is writing code for, and the line under it while it writes
  '.cm-line.cm-claude-asking': { background: 'var(--accent-soft)' },
  '.cm-claude-wait': { display: 'flex', alignItems: 'center', gap: '8px', padding: '3px 0 5px', color: 'var(--muted)', fontSize: '12.5px', lineHeight: '1.4' },
  '.cm-claude-wait .spinner': { width: '12px', height: '12px', flex: '0 0 12px' },
  '.cm-claude-text': { fontFamily: 'var(--font)' },
  '.cm-claude-stop': { border: '0', background: 'none', padding: '1px 6px', borderRadius: '4px', cursor: 'pointer', color: 'var(--muted)', font: '12px var(--font)' },
  '.cm-claude-stop:hover': { background: 'var(--hover)', color: 'var(--text)' },
  '.cm-claude-stop kbd': { fontSize: '11px' },
});

// ---------- which lines are comments ----------
// Python and shell: #. The C family (and Rust, Go, JSON): // and /*, since # starts code there
// (#include, #[derive]) and so does -- (--i). Anything else: any of the usual comment marks.
const MARKS = { Python: ['#'], Shell: ['#'], CSS: ['/*'], HTML: ['<!--'] };
for (const l of ['JavaScript', 'TypeScript', 'Rust', 'C', 'C++', 'Java', 'Go', 'JSON']) MARKS[l] = ['//', '/*'];
const ANY = ['#', '//', '--', '/*', '<!--'];
const marksOf = (lang) => MARKS[lang] || MARKS[Object.keys(MARKS).find((k) => k.toLowerCase() === String(lang || '').toLowerCase())] || ANY;

/** What a comment line says (without its marks), or '' when the line is not a comment. */
export function commentText(line, lang) {
  const t = String(line || '').trim();
  if (t.startsWith('#!')) return ''; // a shebang
  const mark = marksOf(lang).find((m) => t.startsWith(m));
  return mark ? t.slice(mark.length).replace(/(\*\/|-->)\s*$/, '').trim() : '';
}
/** The comment mark to show in hints for a language: # or // ... */
export const commentMark = (lang) => marksOf(lang)[0];

const isPython = (lang) => String(lang || '').toLowerCase() === 'python';
const languageOf = (lang) => (isPython(lang) ? python() : []);

// Indentation as the file already does it (tabs, two or four spaces); four spaces for a new file.
function guessIndent(text) {
  let tabs = 0;
  let spaces = 0;
  let prev = 0;
  const steps = { 2: 0, 4: 0 };
  for (const l of String(text || '').split('\n', 3000)) {
    if (!l.trim()) continue;
    const lead = /^[ \t]*/.exec(l)[0];
    if (lead.startsWith('\t')) {
      tabs++;
      continue;
    }
    if (lead.length) spaces++;
    const d = Math.abs(lead.length - prev);
    if (d === 2 || d === 4) steps[d]++;
    prev = lead.length;
  }
  if (tabs > spaces) return '\t';
  return steps[2] > steps[4] ? '  ' : '    ';
}
// how far a line is indented, in columns (a tab is four)
const columns = (text) => [.../^[ \t]*/.exec(text)[0]].reduce((n, c) => (c === '\t' ? n + 4 - (n % 4) : n + 1), 0);

// ---------- the "Claude is writing" line under the comment ----------
class WaitWidget extends WidgetType {
  constructor(indent, stop) {
    super();
    this.indent = indent;
    this.stop = stop;
  }
  eq(other) {
    return other.indent === this.indent; // the same line: keep it (and its spinner) as it is
  }
  toDOM() {
    return h(
      'div.cm-claude-wait',
      { style: { paddingLeft: `calc(${this.indent}ch + 6px)` } },
      h('span.spinner'),
      h('span.cm-claude-text', 'Writing the code for this comment…'),
      h('button.cm-claude-stop', { type: 'button', title: 'Stop (Esc)', onmousedown: (e) => e.preventDefault(), onclick: () => this.stop() }, h('kbd', 'Esc'), ' to stop')
    );
  }
}

export function createCodeEditor(parent, doc, { onChange, onRun, onSave, placeholder = '', lang = 'Python', comments = false } = {}) {
  let currentLang = lang || 'plain text';
  let pending = null; // the comment Claude is writing code for: { id, comment }
  let destroyed = false;
  const language = new Compartment();

  // where the comment is ({ from: its line's start, indent }), mapped through every edit while Claude writes
  const setWait = StateEffect.define();
  const waitField = StateField.define({
    create: () => null,
    update(v, tr) {
      if (v && tr.docChanged) v = { ...v, from: tr.changes.mapPos(v.from, -1) };
      for (const e of tr.effects) if (e.is(setWait)) v = e.value;
      return v;
    },
    provide: (f) =>
      EditorView.decorations.compute([f], (state) => {
        const v = state.field(f);
        if (!v) return Decoration.none;
        const line = state.doc.lineAt(Math.min(v.from, state.doc.length));
        return Decoration.set(
          [Decoration.line({ class: 'cm-claude-asking' }).range(line.from), Decoration.widget({ widget: new WaitWidget(v.indent, () => stop()), block: true, side: 1 }).range(line.to)],
          true
        );
      }),
  });
  const hideWait = () => !destroyed && view.dispatch({ effects: setWait.of(null) });

  function ask(line) {
    const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    pending = { id, comment: line.text.trim() };
    view.dispatch({ effects: setWait.of({ from: line.from, indent: columns(line.text) }) });
    api.code.complete({ id, code: view.state.doc.toString(), line: line.number, lang: currentLang }).then(
      (r) => wrote(id, r),
      (e) => failed(id, e)
    );
  }

  // The comment's line now: where it was, or (if that line is no longer a comment) the same comment nearest to it.
  function commentLine(at, comment) {
    const d = view.state.doc;
    const here = d.lineAt(Math.min(at, d.length));
    if (commentText(here.text, currentLang)) return here;
    let best = null;
    for (let n = 1; n <= d.lines; n++) {
      const l = d.line(n);
      if (l.text.trim() === comment && (!best || Math.abs(l.from - at) < Math.abs(best.from - at))) best = l;
    }
    return best;
  }

  function wrote(id, r) {
    if (destroyed || !pending || pending.id !== id) return; // stopped, or the page is gone
    const { comment } = pending;
    pending = null;
    const at = view.state.field(waitField);
    const code = String((r && r.code) || '').replace(/\r\n?/g, '\n');
    if (!code.trim()) {
      hideWait();
      toast('Claude had nothing to write for that comment.');
      return;
    }
    const line = at && commentLine(at.from, comment);
    if (!line) {
      hideWait();
      navigator.clipboard.writeText(code).catch(() => {});
      toast('Your comment changed while Claude was writing, so its code is on the clipboard instead.', { ms: 7000 });
      return;
    }
    const insert = '\n' + code;
    view.dispatch({
      changes: { from: line.to, insert },
      selection: { anchor: line.to + insert.length },
      scrollIntoView: true,
      userEvent: 'input.complete',
      annotations: isolateHistory.of('full'), // never merged with typing before or after: one Ctrl+Z takes it back
      effects: setWait.of(null),
    });
    toast('Claude wrote the code for your comment. Ctrl+Z takes it back.', {
      kind: 'ok',
      ms: 7000,
      action: { label: 'Undo', run: () => !destroyed && (undo(view), view.focus()) },
    });
  }

  function failed(id, e) {
    if (destroyed || !pending || pending.id !== id) return;
    pending = null;
    hideWait();
    const msg = ((e && e.message) || String(e || '')).trim();
    if (msg !== 'cancelled') toast(msg || 'Claude could not write the code.', { kind: 'error', ms: 7000 });
  }

  // Esc, or the line's "Esc to stop"
  function stop({ quiet = false } = {}) {
    if (!pending) return false;
    const { id } = pending;
    pending = null;
    api.code.cancel(id).catch(() => {});
    hideWait();
    if (!quiet) toast('Stopped');
    return true;
  }

  function shiftEnter(v) {
    if (!comments) return insertNewlineAndIndent(v);
    const sel = v.state.selection;
    if (sel.ranges.length !== 1 || !sel.main.empty) return insertNewlineAndIndent(v);
    const line = v.state.doc.lineAt(sel.main.head);
    if (!commentText(line.text, currentLang)) return insertNewlineAndIndent(v);
    if (pending) {
      toast('Claude is still writing the code for another comment. Esc stops it.');
      return true;
    }
    ask(line);
    return true;
  }

  const keys = [
    { key: 'Shift-Enter', run: shiftEnter },
    { key: 'Escape', run: () => stop() },
  ];
  if (onSave) keys.push({ key: 'Mod-s', preventDefault: true, run: () => (onSave(), true) });

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: doc || '',
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        indentUnit.of(guessIndent(doc)),
        EditorState.tabSize.of(4),
        language.of(languageOf(currentLang)),
        placeholderText(placeholder),
        waitField,
        Prec.highest(keymap.of(keys)),
        // first, so Ctrl+Enter runs the code instead of inserting a blank line
        keymap.of([...(onRun ? [{ key: 'Mod-Enter', run: () => (onRun(), true) }] : []), ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => u.docChanged && onChange && onChange()),
        theme,
      ],
    }),
  });

  return {
    get: () => view.state.doc.toString(),
    // the whole code in one edit, so Ctrl+Z brings the old code back
    set(code) {
      stop({ quiet: true }); // its comment is gone with the old code
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: code }, selection: { anchor: 0 }, scrollIntoView: true });
    },
    setLang(l) {
      currentLang = l || 'plain text';
      view.dispatch({ effects: language.reconfigure(languageOf(currentLang)) });
    },
    focus: () => view.focus(),
    destroy() {
      if (pending) stop({ quiet: true });
      destroyed = true;
      view.destroy();
    },
  };
}
