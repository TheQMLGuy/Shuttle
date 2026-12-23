// The Notion-style page editor: Milkdown Crepe (slash menu, block handles, tables, LaTeX, code).
// Markdown is the source of truth, so threads stay plain .md files that GitHub and Astro read as they are.
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx, commandsCtx } from '@milkdown/kit/core';
import { insertPos, insert, $prose } from '@milkdown/kit/utils';
import { clearTextInCurrentBlockCommand, setBlockTypeCommand, codeBlockSchema } from '@milkdown/kit/preset/commonmark';
import { TextSelection, Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { blocksOfDoc, blockKey, worth } from './refs-core.js';
import { iconSvg } from './ui.js';
import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/frame.css';

// `blocks`: Shuttle's own entries for the slash menu, after Crepe's: { key, label, icon (svg markup),
// run(tools) }. The typed "/..." is cleared first; tools.insert(md, inline) puts Markdown at the cursor.
// `references(filter, inline)`: the "Reference" group, asked for each time the menu draws. It opens with
// "/" at the start of a line (with the editor's blocks) and after a space mid-sentence (alone; see
// vite.config.mjs). Each item is { key, label, icon } plus one of: text + href (a link), pick() → a promise
// of { text, href } or null (a picker first), or block() → a promise of Markdown for a block of its own.
// The typed "/..." is replaced by the result; the menu filters items by label as you type.
// `refs`: background references ({ lookup(text) → { refs } or null, open(text, chip) }): a chip at the
// end of each block that has some. A decoration, so it is never part of the Markdown.
export async function createEditor(root, markdown, { onChange, placeholder = 'Write, or press / for blocks…', blocks = [], references = null, refs = null } = {}) {
  let crepe = null;
  const tools = (ctx) => ({
    insert: (md, inline = false) => {
      crepe.editor.action(insert(md, inline));
      onChange && onChange(crepe.getMarkdown());
    },
    codeBlock: (language) => ctx.get(commandsCtx).call(setBlockTypeCommand.key, { nodeType: codeBlockSchema.type(ctx), attrs: { language } }),
    focus: () => crepe.editor.action((c) => c.get(editorViewCtx).focus()),
  });
  crepe = new Crepe({
    root,
    defaultValue: markdown || '',
    features: { [Crepe.Feature.AI]: false, [Crepe.Feature.TopBar]: false },
    featureConfigs: {
      [Crepe.Feature.Placeholder]: { text: placeholder, mode: 'block' },
      [Crepe.Feature.BlockEdit]: {
        buildMenu: (builder) => {
          const st = globalThis.__spoolSlash || {};
          if (st.inline) builder.clear(); // mid-sentence: references only
          if (!st.inline && blocks.length) {
            const group = builder.addGroup('spool', 'Shuttle');
            for (const b of blocks) {
              group.addItem(b.key, {
                label: b.label,
                icon: b.icon,
                onRun: (ctx) => {
                  ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key);
                  Promise.resolve(b.run(tools(ctx))).catch((e) => console.error(e));
                },
              });
            }
          }
          let refs = [];
          try {
            refs = references ? references(st.filter || '', !!st.inline) : [];
          } catch (e) {
            console.error(e);
          }
          if (!refs.length) return;
          const group = builder.addGroup('reference', 'Reference');
          for (const r of refs) group.addItem(r.key, { label: r.label, icon: r.icon, onRun: (ctx) => runReference(ctx, r) });
        },
      },
    },
  });
  // The "/..." you typed, just before the cursor: what a reference replaces.
  function slashRange(state) {
    const sel = state.selection;
    const $from = sel.$from;
    const text = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
    const m = /(?:^|\s)(\/[^/\n]{0,30})$/.exec(text) || /^(\/.*)$/.exec(text);
    return m ? { from: sel.from - m[1].length, to: sel.from, text: m[1] } : { from: sel.from, to: sel.from, text: '' };
  }
  function runReference(ctx, r) {
    const range = slashRange(ctx.get(editorViewCtx).state);
    const done = (fn) =>
      crepe.editor.action((c) => {
        const view = c.get(editorViewCtx);
        const { state } = view;
        // the typed "/..." is still where it was (a picker may have been open meanwhile)
        const here = range.text && range.to <= state.doc.content.size && state.doc.textBetween(range.from, range.to) === range.text;
        const from = here ? range.from : state.selection.from;
        const to = here ? range.to : state.selection.from;
        fn(view, from, to);
        view.focus();
      });
    const asLink = (link) =>
      done((view, from, to) => {
        const { state } = view;
        const mark = state.schema.marks.link.create({ href: link.href });
        const end = from + link.text.length;
        const tr = state.tr.replaceWith(from, to, state.schema.text(link.text, [mark])).insert(end, state.schema.text(' '));
        view.dispatch(tr.setSelection(TextSelection.create(tr.doc, end + 1)).removeStoredMark(mark.type).scrollIntoView());
      });
    const asBlock = (md) => {
      done((view, from, to) => view.dispatch(view.state.tr.delete(from, to)));
      crepe.editor.action(insert(md));
    };
    const finish = () => onChange && onChange(crepe.getMarkdown());
    (async () => {
      if (r.block) {
        const md = await r.block();
        if (md) asBlock(md);
      } else {
        const link = r.pick ? await r.pick() : { text: r.text, href: r.href };
        if (link && link.text && link.href) {
          asLink(link);
          r.after && r.after(link);
        }
      }
      finish();
    })().catch((e) => console.error(e));
  }

  if (refs) crepe.editor.use(refsPlugin(refs));

  let ready = false;
  crepe.on((l) => {
    l.markdownUpdated((_ctx, md, prev) => {
      if (ready && md !== prev) onChange && onChange(md);
    });
  });
  await crepe.create();
  ready = true;

  return {
    getMarkdown: () => crepe.getMarkdown(),
    // Appends Markdown at the end of the page (used by "quote into thread").
    append(md) {
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        insertPos('\n' + md, view.state.doc.content.size)(ctx);
      });
      onChange && onChange(crepe.getMarkdown());
    },
    focus() {
      crepe.editor.action((ctx) => ctx.get(editorViewCtx).focus());
    },
    // the page's blocks as you see them now (saved or not), for background references
    refBlocks: () => crepe.editor.action((ctx) => blocksOfDoc(ctx.get(editorViewCtx).state.doc)),
    // redraw the chips (references arrived, or one was dismissed)
    refreshRefs() {
      if (!refs) return;
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        view.dispatch(view.state.tr.setMeta(refsKey, true).setMeta('addToHistory', false));
      });
    },
    destroy: () => crepe.destroy(),
  };
}

// ---------- background references: a chip at the end of a block ----------
const refsKey = new PluginKey('spool-refs');
function refChip(entry, text, open) {
  const n = entry.refs.length;
  const el = document.createElement('span');
  el.className = 'ref-chip';
  el.contentEditable = 'false';
  el.setAttribute('role', 'button');
  el.title = `${n} reference${n === 1 ? '' : 's'} Claude Code found for this block`;
  el.innerHTML = iconSvg('book') + `<span>${n}</span>`;
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  el.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    open(text, el);
  });
  return el;
}
function refsPlugin(refs) {
  const build = (doc) => {
    const decos = [];
    for (const b of blocksOfDoc(doc)) {
      if (!worth(b.text, b.kind)) continue;
      const entry = refs.lookup(b.text);
      if (!entry || !entry.refs || !entry.refs.length) continue;
      const spec = { side: 1, ignoreSelection: true, stopEvent: () => true, key: `ref:${blockKey(b.text)}:${entry.refs.length}` };
      decos.push(Decoration.widget(b.end - 1, () => refChip(entry, b.text, refs.open), spec));
    }
    return DecorationSet.create(doc, decos);
  };
  return $prose(
    () =>
      new Plugin({
        key: refsKey,
        state: {
          init: (_config, state) => build(state.doc),
          // while you type, the chips just move along; they are worked out again once you pause
          apply: (tr, set, _old, state) => (tr.getMeta(refsKey) ? build(state.doc) : tr.docChanged ? set.map(tr.mapping, tr.doc) : set),
        },
        props: { decorations: (state) => refsKey.getState(state) },
        view: () => {
          let timer = null;
          return {
            update(view, prev) {
              if (view.state.doc === prev.doc) return;
              clearTimeout(timer);
              timer = setTimeout(() => !view.isDestroyed && view.dispatch(view.state.tr.setMeta(refsKey, true).setMeta('addToHistory', false)), 800);
            },
            destroy: () => clearTimeout(timer),
          };
        },
      })
  );
}
