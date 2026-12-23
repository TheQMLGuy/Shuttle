import { defineConfig } from 'vite';
import fs from 'node:fs';
import { resolve } from 'node:path';

// The page editor's "/" menu (Milkdown Crepe) only opens when a line starts with "/", with the cursor at
// its end. Shuttle also opens it after a space in the middle of a sentence, for references (pages,
// features, tables, documents): there the menu shows only Shuttle's Reference group, because the editor's
// own blocks (Heading, List...) replace the whole line. Crepe has no option for this, so the build changes
// those few lines; if a Crepe update changes them, the build stops here instead of shipping a broken menu.
// The editor reads `globalThis.__spoolSlash` = { inline, filter } to know which menu to build.
function inlineSlashMenu() {
  const swaps = [
    // in a list the menu was off; it now opens for references there
    [/if \(typeof pos !== "number" && isInList\(view2\.state\.selection\)\)\s*return false;/, ''],
    [
      /if \(!isSelectionAtEndOfNode\(view2\.state\.selection\)\) \{\s*return false;\s*\}/,
      String.raw`const spoolList = typeof pos !== "number" && isInList(view2.state.selection);
        const spoolInline = typeof pos !== "number" && (spoolList || !currentText.startsWith("/")) ? /(?:^|\s)\/([^\/\n]{0,30})$/.exec(currentText) : null;
        if (spoolList && !spoolInline) return false;
        if (!spoolInline && !isSelectionAtEndOfNode(view2.state.selection)) {
          return false;
        }`,
    ],
    [/\} else if \(!currentText\.startsWith\("\/"\)\) return false;/, '} else if (!currentText.startsWith("/") && !spoolInline) return false;'],
    [
      /filter\.value = currentText\.startsWith\("\/"\) \? currentText\.slice\(1\) : currentText;/,
      String.raw`globalThis.__spoolSlash = { inline: !!spoolInline, filter: spoolInline ? spoolInline[1] : currentText.startsWith("/") ? currentText.slice(1) : currentText };
        filter.value = globalThis.__spoolSlash.filter;`,
    ],
  ];
  const target = /@milkdown[\\/]crepe[\\/]lib[\\/]esm[\\/](?:index|feature[\\/]block-edit[\\/]index)\.js$/;
  return {
    name: 'spool-inline-slash-menu',
    enforce: 'pre',
    transform(code, id) {
      if (!target.test(id.split('?')[0])) return null;
      let out = code;
      for (const [re, to] of swaps) {
        if (!re.test(out)) throw new Error(`Shuttle's "/" menu patch no longer fits @milkdown/crepe (${id}): ${re}`);
        out = out.replace(re, () => to);
      }
      return { code: out, map: null };
    },
  };
}

// The PDF reader (reader.html) asks PDF.js for its character maps, standard fonts, image decoders (wasm)
// and colour profiles at ./pdfjs/...; they are plain data files, copied from the package as they are.
function pdfjsData() {
  const parts = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
  return {
    name: 'spool-pdfjs-data',
    apply: 'build',
    writeBundle(opts) {
      const out = opts.dir || resolve('dist');
      for (const p of parts) {
        const from = resolve('node_modules/pdfjs-dist', p);
        if (!fs.existsSync(from)) throw new Error(`pdfjs-dist has no ${p}/ folder: the PDF reader needs it`);
        fs.cpSync(from, resolve(out, 'pdfjs', p), { recursive: true });
      }
    },
  };
}

// The renderer is a plain ES-module app; Tauri embeds dist/ as built here, so paths stay relative.
// Two pages: the app (index.html) and the PDF reader the web pane opens (reader.html).
export default defineConfig({
  root: 'renderer',
  base: './',
  plugins: [inlineSlashMenu(), pdfjsData()],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'chrome130',
    chunkSizeWarningLimit: 4000,
    rollupOptions: { input: { index: resolve('renderer/index.html'), reader: resolve('renderer/reader.html') } },
  },
  server: { port: 5199, strictPort: true },
});
