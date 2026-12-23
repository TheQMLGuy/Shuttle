// Experiments: you ask Claude or Indus to test something, Shuttle runs the Python it wrote, and the page keeps
// the question, the code, what it printed and what you make of it. Code copied anywhere in Shuttle whose first
// line is "# python" lands here on its own (see onCopiedPython).
import { h, icon, iconBtn, clear, debounce, toast, confirmBox, menu, ago } from '../ui.js';
import { native } from '../bridge.js';
import { app, api } from '../app.js';
import { createEditor } from '../editor.js';
import { createCodeEditor } from '../code.js';

// What to ask the AI for, so its code comes back tagged and runnable here.
export const AI_PROMPT = [
  'Write this experiment as one self-contained Python 3 script I can run as it is.',
  'Put it in a single code block whose very first line is exactly: # python',
  'Make the second line a comment with a short title for the experiment.',
  'Print the results clearly, with labels. If you make a plot, save it with plt.savefig("result.png") instead of plt.show().',
  'Use only the standard library, numpy, pandas, scipy, scikit-learn, matplotlib or torch.',
].join('\n');

const copyPrompt = () => navigator.clipboard.writeText(AI_PROMPT).then(() => toast('Copied: paste it to Claude or Indus with your question', { kind: 'ok' }));

const seconds = (ms) => (ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} min ${Math.round((ms % 60000) / 1000)} s`);

function runBadge(run, running) {
  if (running) return h('span.badge.s-building', 'running');
  if (!run) return h('span.badge.s-idea', 'not run');
  if (run.stopped) return h('span.badge.s-idea', 'stopped');
  if (run.timedOut) return h('span.badge.s-dropped', 'timed out');
  return run.exitCode === 0 ? h('span.badge.s-shipped', 'ran') : h('span.badge.s-dropped', `failed · ${run.exitCode ?? '?'}`);
}

// ---------- the list ----------
export async function renderExperiments(center, { slug }) {
  const p = app.project(slug);
  if (!p) return center.append(h('div.empty', 'No such project.'));
  const list = h('div.list');
  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page',
        h(
          'div.db-header',
          h('div.db-title', icon('flask', 26), h('h1', 'Experiments')),
          h(
            'p.db-sub',
            'Ask Claude or Indus to test an idea in Python. When its code starts with a ',
            h('code', '# python'),
            ' line, copying it anywhere in Shuttle brings it here, ready to run. Keep what it printed and what you make of it.'
          ),
          h(
            'div.db-toolbar',
            h('button.btn', { type: 'button', title: 'What to ask the AI for, so its code comes back ready to run here', onclick: copyPrompt }, icon('sparkles', 15), 'Copy prompt for the AI'),
            h('span.grow'),
            h('button.btn.primary', { type: 'button', onclick: () => newExperiment(slug) }, icon('plus', 15), 'New')
          )
        ),
        list,
        h('div.page-bottom-gap')
      )
    )
  );
  const all = await api.experiments.list(slug);
  if (!all.length) {
    list.append(
      h(
        'div.empty-big',
        icon('flask', 36),
        h('h3', 'No experiments yet'),
        h('p', 'Click “Copy prompt for the AI”, paste it to Claude or Indus with what you want tested, then copy the code it writes. It opens here.'),
        h('button.btn.primary', { type: 'button', onclick: () => newExperiment(slug) }, 'Start one by hand')
      )
    );
    return;
  }
  list.append(
    all.map((e) =>
      h(
        'button.list-row.exp-row',
        { type: 'button', 'data-nav': `experiment:${e.id}`, onclick: () => app.go({ view: 'experiment', slug, id: e.id }) },
        icon('flask', 16),
        h('span.feature-id', e.id),
        h('span.exp-row-text', h('span.list-title', e.title || 'Untitled experiment'), e.inference ? h('span.exp-row-sub', e.inference) : e.question ? h('span.exp-row-sub', e.question) : null),
        h('span.grow'),
        runBadge(e.run, e.running),
        h('span.muted', ago(e.updated))
      )
    )
  );
}

export async function newExperiment(slug, init = {}) {
  const id = await api.experiments.create(slug, init);
  await app.loadProjects();
  app.loadPublish();
  app.go({ view: 'experiment', slug, id });
  return id;
}

// Python copied inside Shuttle with a python tag on its first line (the tag is already stripped).
export async function onCopiedPython(code) {
  const page = app.experiment;
  if (page) {
    page.setCode(code);
    toast(`Pasted into ${page.id}. Ctrl+Z brings the old code back.`, { kind: 'ok', ms: 6000, action: { label: 'New experiment instead', run: () => page.undoAndMove(code) } });
    return;
  }
  const slug = app.route.slug || app.currentSlug();
  if (!slug) return toast('Python copied: create a project to keep experiments.', { kind: 'error' });
  const from = app.route.view === 'thread' ? app.route : null;
  const id = await newExperiment(slug, { code });
  toast(`New experiment ${id} from the code you copied`, { kind: 'ok', ms: 6000, action: from ? { label: 'Back to the thread', run: () => app.go(from) } : undefined });
}

// ---------- one experiment ----------
export async function renderExperiment(center, { slug, id }) {
  let x;
  try {
    x = await api.experiments.read(slug, id);
  } catch {
    center.append(h('div.empty', 'This experiment no longer exists.'));
    return;
  }
  const key = `${slug}/${id}`;
  let code = null;
  let inference = null;
  let deleted = false;
  let running = !!x.running;
  let joinedMidRun = running; // its output so far is only on disk once it ends
  let ranCode = x.run ? x.code : null; // the code the shown result came from
  let lastSaved = { title: x.title, question: x.question, code: x.code, inference: null };

  const title = h('div.page-title', { contenteditable: 'plaintext-only', 'data-placeholder': 'Untitled experiment', spellcheck: 'true' }, x.title);
  const question = h('textarea.input.exp-question', { rows: 2, placeholder: 'What are you testing? What do you expect to see?' }, x.question);
  const saved = h('span.save-state');
  const runBtn = h('button.btn.primary', { type: 'button', title: 'Run (Ctrl+Enter)', onclick: () => run() });
  const meta = h('div.page-meta');
  const pyLabel = h('span.muted');
  const codeRoot = h('div.exp-code');
  const codeHint = h('div.hint', { style: { marginTop: '4px' } }, 'Shift+Enter on a ', h('code', '#'), ' comment: Claude writes the code for it.');
  const status = h('div.exp-status');
  const stale = h('div.exp-stale', { hidden: true }, icon('reload', 13), 'The code changed since this run.');
  const out = h('pre.exp-output');
  const images = h('div.exp-images');
  const inferenceRoot = h('div.editor-root.exp-inference');

  const snapshot = () => ({
    title: title.textContent.trim(),
    question: question.value,
    code: code ? code.get() : lastSaved.code,
    inference: inference ? inference.getMarkdown() : lastSaved.inference,
  });
  // Milkdown reports edits late, so "anything to save?" compares with what is on disk.
  const changed = () => Object.entries(snapshot()).some(([k, v]) => lastSaved[k] !== null && v !== lastSaved[k]);
  const save = debounce(async () => {
    if (deleted) return;
    const now = snapshot();
    const patch = {};
    for (const [k, v] of Object.entries(now)) if (lastSaved[k] !== null && v !== lastSaved[k]) patch[k] = v;
    if (!Object.keys(patch).length) return;
    try {
      await api.experiments.save(slug, id, patch);
      lastSaved = { ...lastSaved, ...patch };
      saved.textContent = 'Saved';
      if ('title' in patch) app.emit('experiments', slug);
      app.loadPublish();
    } catch (e) {
      saved.textContent = 'Not saved';
      toast(`Could not save: ${e.message}`, { kind: 'error' });
    }
  }, 700);
  const touch = () => {
    saved.textContent = 'Editing…';
    save();
    stale.hidden = ranCode === null || !code || code.get() === ranCode;
  };
  const flush = () => (changed() ? save.flush() : Promise.resolve());

  title.addEventListener('input', touch);
  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      question.focus();
    }
  });
  const grow = () => {
    question.style.height = 'auto';
    question.style.height = question.scrollHeight + 2 + 'px';
  };
  question.addEventListener('input', () => (grow(), touch()));

  // ---- result ----
  let shown = 0;
  const SHOW_MAX = 200000;
  function append(stream, text) {
    if (shown >= SHOW_MAX) return;
    shown += text.length;
    const last = out.lastChild;
    if (last && last.dataset.stream === stream) last.textContent += text;
    else out.append(h(`span${stream === 'err' ? '.err' : ''}`, { 'data-stream': stream }, text));
    out.scrollTop = out.scrollHeight;
  }
  function showStatus(run) {
    clear(status);
    if (running) {
      status.append(h('span.spinner'), h('span', 'Running…'));
      return;
    }
    if (!run) {
      status.append(h('span.muted', 'Not run yet. Ctrl+Enter runs it.'));
      return;
    }
    status.append(
      runBadge(run, false),
      run.timedOut ? h('span', `stopped at the ${run.limit} s limit`) : run.stopped ? h('span', 'you stopped it') : h('span', `exit code ${run.exitCode ?? '?'}`),
      h('span.dot', '·'),
      h('span', seconds(run.ms)),
      h('span.dot', '·'),
      h('span', { title: new Date(run.at).toLocaleString() }, ago(run.at))
    );
  }
  function showImages(list) {
    clear(images);
    const v = Date.now(); // a re-run writes the same file names
    (list || []).forEach((p) => images.append(h('img', { src: `${native.fileSrc(p)}?v=${v}`, alt: p.split(/[\\/]/).pop(), title: p.split(/[\\/]/).pop() })));
  }
  let armedAt = 0;
  function setRunning(on) {
    running = on;
    clear(runBtn).append(icon(on ? 'stop' : 'play', 14), on ? 'Stop' : 'Run');
    runBtn.classList.toggle('danger', on);
    // Run turns into Stop in place: the second click of a double-click on Run must not stop the run
    armedAt = on ? Date.now() + 600 : 0;
    runBtn.onclick = on ? () => Date.now() >= armedAt && api.experiments.stop(slug, id) : () => run();
  }

  let starting = false; // set at once, so a second Run while the first is being saved starts nothing
  async function run() {
    if (running || starting || !code) return;
    if (!code.get().trim()) return toast('There is no code to run yet.', { kind: 'error' });
    starting = true;
    try {
      await flush();
    } finally {
      starting = false;
    }
    clear(out);
    showImages([]); // the last run's pictures belong to the last run's code
    shown = 0;
    joinedMidRun = false;
    setRunning(true);
    showStatus(null);
    try {
      await api.experiments.run(slug, id, code.get());
      ranCode = code.get();
      stale.hidden = true;
    } catch (e) {
      if (/already running/.test(e.message)) {
        joinedMidRun = true; // a run started elsewhere: show its output when it ends
        return;
      }
      setRunning(false);
      append('err', e.message);
      showStatus(x.run);
    }
  }

  const offs = [
    api.on.expOutput((m) => m.key === key && append(m.stream, m.text)),
    api.on.expDone(async (m) => {
      if (m.key !== key) return;
      setRunning(false);
      x.run = m.run;
      if (joinedMidRun) {
        const fresh = await api.experiments.read(slug, id);
        clear(out).append(fresh.output);
        joinedMidRun = false;
      }
      if (!out.textContent) out.append(h('span.muted', '(nothing printed)'));
      showStatus(m.run);
      showImages(m.images);
      if (m.error) toast(`The run's record was not saved: ${m.error}`, { kind: 'error' });
      app.loadPublish();
      app.emit('experiments', slug);
    }),
  ];

  async function remove() {
    if (running) return toast('Stop the run first.', { kind: 'error' });
    if (!(await confirmBox(`Delete ${id} “${title.textContent || 'Untitled experiment'}”, with its code, output and plots? Once published it stays in git history.`, { ok: 'Delete', danger: true }))) return;
    deleted = true;
    await api.experiments.delete(slug, id);
    await app.loadProjects();
    app.loadPublish();
    app.go({ view: 'experiments', slug });
  }

  clear(meta).append(
    h('span.feature-id', id),
    h('span.dot', '·'),
    h('span', `Started ${ago(x.created)}`),
    h('span.grow'),
    saved,
    runBtn,
    iconBtn('more', 'More', (e) =>
      menu(e.clientX, e.clientY, [
        { label: 'Copy prompt for the AI', icon: 'sparkles', run: copyPrompt },
        { label: 'Copy the code', icon: 'code', run: () => navigator.clipboard.writeText(code.get()).then(() => toast('Copied')) },
        { label: 'Open its folder', icon: 'folder', run: () => api.shell.open(x.folder) },
        '-',
        { label: 'Delete experiment', icon: 'trash', danger: true, run: remove },
      ])
    )
  );

  const page = h(
    'div.page.exp-page',
    h('div.page-top-gap'),
    title,
    meta,
    h('div.section-label', icon('quote', 14), 'Question'),
    question,
    h('div.section-label', icon('code', 14), 'Code', pyLabel),
    codeRoot,
    codeHint,
    h('div.section-label', icon('activity', 14), 'Result'),
    status,
    stale,
    out,
    images,
    h('div.section-label', icon('pen', 14), 'What I make of it'),
    inferenceRoot,
    h('div.page-bottom-gap')
  );
  // Ctrl+Enter runs from anywhere on the page, not only inside the code
  page.addEventListener('keydown', (e) => {
    // the code editor handles its own Ctrl+Enter (and marks it handled)
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.defaultPrevented) {
      e.preventDefault();
      run();
    }
  });
  center.append(h('div.page-scroll', page));

  setRunning(running);
  showStatus(x.run);
  if (x.output) out.append(x.output);
  else if (x.run) out.append(h('span.muted', '(nothing printed)'));
  showImages(x.images);
  requestAnimationFrame(grow);

  code = createCodeEditor(codeRoot, x.code, { onChange: touch, onRun: run, comments: true, lang: 'Python', placeholder: 'Copy code from Claude or Indus whose first line is “# python”, or write it here.' });
  inference = await createEditor(inferenceRoot, x.inference, { onChange: touch, placeholder: 'Did it answer the question? What surprised you? What would you test next?' });
  lastSaved.inference = inference.getMarkdown(); // as Milkdown writes it, so opening the page is not an edit
  if (!x.title) title.focus();

  api.experiments.python().then((v) => {
    pyLabel.textContent = v.ok ? `· ${v.version}` : '· Python not found: set its path in Settings';
    pyLabel.classList.toggle('bad', !v.ok);
  });

  // what the copy watcher and the window-close flush talk to
  let before = ''; // this page's code before the latest paste
  app.experiment = {
    slug,
    id,
    flush,
    setCode(c) {
      before = code.get();
      code.set(c);
      code.focus();
      touch();
    },
    // the toast's "New experiment instead": put this page's code back and open a new one with the copy
    async undoAndMove(c) {
      code.set(before);
      touch();
      await flush();
      await newExperiment(slug, { code: c });
    },
  };

  return () => {
    offs.forEach((off) => off());
    if (!deleted && changed()) save.flush();
    code && code.destroy();
    inference && inference.destroy();
    app.experiment = null;
  };
}
