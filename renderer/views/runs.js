// Every Claude Code run (plans and builds) with its live log. What Claude Code says is Markdown, so it is
// shown rendered: headings, lists, bold, code and links, as you would read it anywhere else.
import { h, icon, clear, ago } from '../ui.js';
import { app, api } from '../app.js';
import { mdElement } from '../md.js';

const prose = (text) => mdElement(text, 'le-prose md');

export async function renderRuns(center, route) {
  let selected = route.id || (app.jobs[0] && app.jobs[0].id);
  const listEl = h('div.runs-list');
  const logEl = h('div.run-log');
  // a link Claude Code gave opens in your browser, never in place of Shuttle's own page
  logEl.addEventListener('click', (e) => {
    const a = e.target.closest('a.md-link');
    if (!a) return;
    e.preventDefault();
    api.shell.open(a.getAttribute('href'));
  });
  const headEl = h('div.run-head');
  center.append(h('div.runs', h('div.runs-side', h('div.runs-side-head', icon('activity', 18), h('b', 'Runs')), listEl), h('div.runs-main', headEl, logEl)));

  function drawList() {
    clear(listEl);
    if (!app.jobs.length) listEl.append(h('p.muted.pad', 'No runs yet. Plan a version from a project’s Codebase page.'));
    for (const j of app.jobs) {
      listEl.append(
        h(
          `button.run-item${j.id === selected ? '.on' : ''}`,
          { type: 'button', onclick: () => { selected = j.id; drawList(); drawLog(); } },
          h(`span.run-dot.${j.status}`),
          h('div.run-item-text', h('div.run-item-title', j.title), h('div.muted', `${j.status === 'running' ? j.step || 'running' : j.status} · ${ago(j.started)}${j.cost ? ` · $${j.cost.toFixed(2)}` : ''}`))
        )
      );
    }
  }

  async function drawLog() {
    clear(logEl);
    clear(headEl);
    const j = app.jobs.find((x) => x.id === selected);
    if (!j) return;
    headEl.append(
      h('div', h('h2', j.title), h('div.muted', `${j.status}${j.step ? ' · ' + j.step : ''} · started ${ago(j.started)}${j.cost ? ` · $${j.cost.toFixed(2)}` : ''}`)),
      h('span.grow'),
      j.status === 'running' ? h('button.btn.danger', { type: 'button', onclick: () => api.jobs.cancel(j.id) }, icon('stop', 13), 'Stop') : null,
      j.project ? h('button.btn', { type: 'button', onclick: () => app.go({ view: 'codebase', slug: j.project }) }, 'Codebase') : null
    );
    const entries = await api.jobs.log(j.id);
    entries.forEach((e) => logEl.append(entry(e)));
    logEl.scrollTop = logEl.scrollHeight;
  }

  function entry(e) {
    const time = new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    switch (e.t) {
      case 'step':
        return h('div.le.le-step', h('span.le-time', time), e.text);
      case 'tool':
        return h('div.le.le-tool', h('span.le-time', time), h('b', e.name), ' ', h('span.mono', e.text || ''));
      case 'text':
        return h('div.le.le-text', h('span.le-time', time), prose(e.text));
      case 'error':
        return h('div.le.le-error', h('span.le-time', time), e.text);
      case 'result':
        return h('div.le.le-result', h('span.le-time', time), h('div', h('b', e.isError ? 'Run ended with an error' : 'Run finished'), ` · ${e.turns || '?'} turns · $${(e.cost || 0).toFixed(2)}`, e.text ? prose(e.text) : null));
      default:
        return h('div.le.le-info', h('span.le-time', time), e.text);
    }
  }

  drawList();
  drawLog();
  const offs = [
    api.on.jobLog(({ id, entry: e }) => {
      if (id !== selected) return;
      const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 80;
      logEl.append(entry(e));
      if (stick) logEl.scrollTop = logEl.scrollHeight;
    }),
    app.on((what, j) => {
      if (what !== 'job') return;
      drawList();
      if (j.id === selected) {
        const head = headEl.querySelector('.muted');
        if (head) head.textContent = `${j.status}${j.step ? ' · ' + j.step : ''} · started ${ago(j.started)}${j.cost ? ` · $${j.cost.toFixed(2)}` : ''}`;
      }
    }),
  ];
  return () => offs.forEach((o) => o());
}
