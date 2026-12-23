// A project's database: its tables in a grid, SQL to work on them, and references into them. The same
// SQLite file is what experiments read and write with pandas (`from shuttle import table, save`).
// A reference in your notes opens this page at its table, column (?col=) or row (?row=, the rowid).
import { h, icon, iconBtn, clear, toast, confirmBox, menu } from '../ui.js';
import { app, api } from '../app.js';
import { dataHref } from '../links.js';

const PAGE = 200;
const mdText = (s) => String(s ?? '').replace(/([[\]\\])/g, '\\$1');

export async function renderData(center, r) {
  const slug = r.slug;
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));

  let tables = await api.data.tables(slug).catch((e) => (toast(String(e), { kind: 'error' }), []));
  const table = tables.find((t) => t.name === r.table) || tables[0] || null;
  const tabs = h('div.data-tabs');
  const gridBox = h('div.data-grid-box');
  const status = h('div.data-status.muted');
  const sqlIn = h('textarea.input.data-sql', { rows: 3, spellcheck: false, placeholder: table ? `SELECT * FROM "${table.name}" LIMIT 20` : 'CREATE TABLE notes (title TEXT, year INTEGER)' });
  const sqlOut = h('div.data-sql-out');
  const sqlBox = h(
    'div.data-sqlbox',
    { hidden: true },
    sqlIn,
    h('div.db-toolbar', h('span.muted.small', 'Ctrl+Enter runs it. Anything SQLite understands: SELECT, CREATE, INSERT, UPDATE, DELETE…'), h('span.grow'), h('button.btn.primary', { type: 'button', onclick: runSql }, icon('play', 14), 'Run')),
    sqlOut
  );
  sqlIn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      runSql();
    }
  });

  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page.data-page',
        h(
          'div.db-header',
          h('div.db-title', icon('database', 26), h('h1', 'Data')),
          h(
            'p.db-sub',
            'This project’s own database, kept on this computer (never published). In an experiment, ',
            h('code', 'from shuttle import table, save'),
            ': ',
            h('code', 'df = table("name")'),
            ' is a pandas DataFrame, and ',
            h('code', 'save(df, "name")'),
            ' writes one back. Type / in a page to refer to a table, a column or a row.'
          ),
          h(
            'div.db-toolbar',
            h('button.btn', { type: 'button', onclick: importCsv }, icon('upload', 15), 'Import CSV'),
            h('button.btn', { type: 'button', onclick: () => ((sqlBox.hidden = !sqlBox.hidden), !sqlBox.hidden && sqlIn.focus()) }, icon('code', 15), 'SQL'),
            h('span.grow'),
            table ? h('button.btn', { type: 'button', title: 'A Python experiment that opens this table with pandas', onclick: () => newExperiment(table) }, icon('flask', 15), 'Experiment with it') : null,
            table ? iconBtn('more', 'More', (e) => tableMenu(e, table)) : null
          )
        ),
        sqlBox,
        tabs,
        status,
        gridBox,
        h('div.page-bottom-gap')
      )
    )
  );

  if (!table) {
    gridBox.append(
      h(
        'div.empty-big',
        icon('database', 36),
        h('h3', 'No tables yet'),
        h('p', 'Import a CSV file, create one with SQL, or save a DataFrame from an experiment: save(df, "papers").'),
        h('button.btn.primary', { type: 'button', onclick: importCsv }, icon('upload', 15), 'Import CSV')
      )
    );
    return;
  }

  tabs.append(
    tables.map((t) =>
      h(
        `button.data-tab${t.name === table.name ? '.on' : ''}`,
        { type: 'button', 'data-nav': `table:${t.name}`, onclick: () => t.name !== table.name && app.go({ view: 'data', slug, table: t.name }) },
        icon('database', 13),
        h('span', t.name),
        h('span.muted', t.rows.toLocaleString())
      )
    )
  );

  // ---------- the grid ----------
  const cols = table.columns.map((c) => c.name);
  const colIndex = r.col !== undefined ? cols.indexOf(r.col) : -1;
  let first = 0; // offset of the first row shown
  let shown = 0;
  const tbody = h('tbody');
  const head = h(
    'tr',
    h('th.rowid', '#'),
    table.columns.map((c, i) =>
      h(
        'th',
        {
          title: `${c.name}${c.type ? ` (${c.type})` : ''}: click to highlight, right-click for its reference`,
          onclick: () => highlightCol(i, false),
          oncontextmenu: (e) => {
            e.preventDefault();
            menu(e.clientX, e.clientY, [
              { label: 'Copy its reference', icon: 'link', run: () => copyRef(`${table.name}.${c.name}`, dataHref(slug, table.name, { col: c.name })) },
              { label: 'Highlight', icon: 'columns', run: () => highlightCol(i, false) },
            ]);
          },
        },
        h('span', c.name),
        c.type ? h('small', c.type.toLowerCase()) : null
      )
    )
  );
  const grid = h('table.data-grid', h('thead', head), tbody);
  const more = h('div.data-more');
  gridBox.append(grid);
  gridBox.after(more);

  const cellOf = (v) => {
    if (v === null || v === undefined) return h('td.null', '∅');
    const s = String(v);
    return h(typeof v === 'number' ? 'td.num' : 'td', { title: s.length > 40 ? s : null }, s);
  };
  const rowEl = (row) => {
    const id = row[0];
    return h(
      'tr',
      { 'data-rowid': id },
      h(
        'td.rowid',
        {
          title: 'Click to highlight, right-click for its reference',
          onclick: (e) => highlightRow(e.currentTarget.parentElement, false),
          oncontextmenu: (e) => {
            e.preventDefault();
            const hint = row.slice(1).find((v) => typeof v === 'string' && v.trim());
            menu(e.clientX, e.clientY, [
              { label: 'Copy its reference', icon: 'link', run: () => copyRef(`${table.name} row ${id}${hint ? ` (${String(hint).slice(0, 40)})` : ''}`, dataHref(slug, table.name, { row: id })) },
              { label: 'Highlight', icon: 'rows', run: () => highlightRow(e.target.closest('tr'), false) },
            ]);
          },
        },
        id
      ),
      row.slice(1).map(cellOf)
    );
  };
  async function load(offset, { before = false } = {}) {
    const res = await api.data.rows(slug, table.name, offset, PAGE);
    const els = res.rows.map(rowEl);
    if (before) {
      tbody.prepend(...els);
      first = offset;
    } else tbody.append(...els);
    shown += els.length;
    if (colIndex >= 0) paintCol(colIndex);
    drawMore(res.total);
    return res;
  }
  function drawMore(total) {
    const last = first + shown;
    status.textContent = total ? `Rows ${(first + 1).toLocaleString()}–${last.toLocaleString()} of ${total.toLocaleString()}` : 'No rows yet.';
    clear(more);
    if (first > 0) {
      gridBox.querySelector('.data-earlier') ||
        gridBox.prepend(
          h('button.btn.subtle.small.data-earlier', { type: 'button', onclick: (e) => (e.currentTarget.remove(), load(Math.max(0, first - PAGE), { before: true })) }, `Show the ${Math.min(PAGE, first)} rows before`)
        );
    }
    if (last < total) more.append(h('button.btn.subtle.small', { type: 'button', onclick: () => load(last) }, `Show ${Math.min(PAGE, total - last)} more`));
  }

  // ---------- highlighting (what a reference points at) ----------
  function paintCol(i) {
    grid.querySelectorAll('.col-on').forEach((x) => x.classList.remove('col-on'));
    if (i < 0) return;
    grid.querySelectorAll(`tr > :nth-child(${i + 2})`).forEach((x) => x.classList.add('col-on'));
  }
  function highlightCol(i, scroll = true) {
    paintCol(i);
    const th = head.children[i + 1];
    if (scroll && th) th.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
  function highlightRow(tr, scroll = true) {
    tbody.querySelectorAll('tr.row-on').forEach((x) => x.classList.remove('row-on'));
    if (!tr) return;
    tr.classList.add('row-on');
    if (scroll) tr.scrollIntoView({ block: 'center', inline: 'nearest' });
  }

  if (r.row !== undefined && !Number.isNaN(r.row)) {
    const place = await api.data.rowPlace(slug, table.name, r.row).catch(() => null);
    if (place === null) {
      toast(`Row ${r.row} is no longer in ${table.name}.`, { kind: 'error' });
      await load(0);
    } else {
      first = Math.max(0, place - 20);
      await load(first);
      highlightRow(tbody.querySelector(`tr[data-rowid="${r.row}"]`));
    }
  } else await load(0);
  if (r.col !== undefined) {
    if (colIndex < 0) toast(`${table.name} has no column “${r.col}” now.`, { kind: 'error' });
    else highlightCol(colIndex);
  }

  // ---------- actions ----------
  async function copyRef(text, href) {
    await api.clipboard.write(`[${mdText(text)}](${href})`);
    toast('Reference copied: paste it into a page (or type / there to pick it).', { kind: 'ok', ms: 2600 });
  }
  function tableMenu(e, t) {
    menu(e.clientX, e.clientY, [
      { label: 'Copy its reference', icon: 'link', run: () => copyRef(t.name, dataHref(slug, t.name)) },
      '-',
      {
        label: `Delete ${t.name}`,
        icon: 'trash',
        danger: true,
        run: async () => {
          if (!(await confirmBox(`Delete the table “${t.name}” and its ${t.rows.toLocaleString()} rows? This cannot be undone.`, { ok: 'Delete', danger: true }))) return;
          await api.data.drop(slug, t.name).then(() => toast(`Deleted ${t.name}`), (er) => toast(String(er), { kind: 'error' }));
          app.go({ view: 'data', slug });
        },
      },
    ]);
  }
  async function newExperiment(t) {
    const name = JSON.stringify(t.name);
    const code = `from shuttle import table, save\n\ndf = table(${name})\nprint(df.shape)\nprint(df.head())\n\n# change it with pandas, then keep the result as a table:\n# save(df, ${JSON.stringify(t.name + '_new')})\n`;
    const id = await api.experiments.create(slug, { title: `Explore ${t.name}`, code });
    app.go({ view: 'experiment', slug, id });
  }
  async function runSql() {
    const sql = sqlIn.value.trim();
    if (!sql) return sqlIn.focus();
    clear(sqlOut).append(h('p.muted.small', 'Running…'));
    try {
      const res = await api.data.query(slug, sql);
      clear(sqlOut);
      if (res.columns) {
        sqlOut.append(
          h('div.data-grid-box.small', h('table.data-grid', h('thead', h('tr', res.columns.map((c) => h('th', h('span', c.name))))), h('tbody', res.rows.map((row) => h('tr', row.map(cellOf)))))),
          h('p.muted.small', `${res.rows.length.toLocaleString()} row${res.rows.length === 1 ? '' : 's'}${res.more ? ' (the first 1,000)' : ''}`)
        );
      } else {
        sqlOut.append(h('p.small', `Done: ${res.changes} row${res.changes === 1 ? '' : 's'} changed.`));
        tables = await api.data.tables(slug);
        if (!tables.some((t) => t.name === table.name) || tables.length !== tabs.children.length || res.changes) app.go({ view: 'data', slug, table: tables.some((t) => t.name === table.name) ? table.name : undefined });
      }
    } catch (er) {
      clear(sqlOut).append(h('p.error-text', String(er)));
    }
  }
  async function importCsv() {
    const path = await api.data.pickCsv();
    if (!path) return;
    try {
      const res = await api.data.import(slug, path, '');
      toast(`Imported ${res.rows.toLocaleString()} rows into “${res.table}”`, { kind: 'ok' });
      app.go({ view: 'data', slug, table: res.table });
    } catch (er) {
      toast(String(er), { kind: 'error' });
    }
  }
}
