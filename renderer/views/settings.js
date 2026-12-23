// Settings: where things live, how Claude runs, and its prompts (plan, implement, film, references).
import { h, icon, toast } from '../ui.js';
import { app, api } from '../app.js';
import { panes } from '../panes.js';

export async function renderSettings(center) {
  await app.loadSettings();
  const s = app.settings;
  const field = (label, key, { hint, type = 'text', pick } = {}) => {
    const input = h('input.input', { type, value: s[key] ?? '' });
    input.addEventListener('change', async () => {
      await app.saveSettings({ [key]: type === 'number' ? Number(input.value) : input.value.trim() });
      toast('Saved', { kind: 'ok', ms: 1200 });
      if (key === 'siteRepo') {
        await app.loadProjects();
        app.loadPublish();
      }
    });
    return h(
      'label.setting',
      h('span.setting-label', label),
      h('div.row', input, pick ? h('button.btn', { type: 'button', onclick: async () => { const d = await api.codebase.pick(); if (d) { input.value = d; input.dispatchEvent(new Event('change')); } } }, icon('folder', 14), 'Choose') : null),
      hint ? h('span.hint', hint) : null
    );
  };
  const check = (label, key, hint) => {
    const input = h('input', { type: 'checkbox', checked: !!s[key] });
    input.addEventListener('change', () => app.saveSettings({ [key]: input.checked }));
    return h('label.setting.check', input, h('span', h('span.setting-label', label), hint ? h('span.hint', hint) : null));
  };
  const select = (label, key, options, hint) => {
    const input = h('select.input', options.map(([v, l]) => h('option', { value: v, selected: s[key] === v }, l)));
    input.addEventListener('change', () => app.saveSettings({ [key]: input.value }));
    return h('label.setting', h('span.setting-label', label), input, hint ? h('span.hint', hint) : null);
  };
  // Team pages: the Notion app on this computer (it works offline, signed in on its own) or Notion on the web
  const notionWhich = () => {
    const input = h('select.input', [['app', 'The Notion app on this computer'], ['web', 'Notion on the web, inside Shuttle']].map(([v, l]) => h('option', { value: v, selected: (s.notionApp || 'app') === v }, l)));
    const hint = h('span.hint', 'Team pages show Notion in the middle column. The app keeps its own sign-in and works offline; Shuttle falls back to the web when the app is not installed or does not open.');
    input.addEventListener('change', async () => {
      await app.saveSettings({ notionApp: input.value });
      panes.resetNotion();
    });
    api.notionApp.status().then((st) => {
      if (!st.installed) hint.append(' The Notion app is not installed on this computer, so Team pages use the web.');
    }).catch(() => {});
    return h('label.setting', h('span.setting-label', 'Team pages show'), input, hint);
  };
  const promptBox = (name, label, vars) => {
    const ta = h('textarea.input.mono', { rows: 12 }, (s.prompts && s.prompts[name]) || s.defaultPrompts[name]);
    const save = async () => {
      const v = ta.value.trim() === s.defaultPrompts[name].trim() ? '' : ta.value;
      await app.saveSettings({ prompts: { ...app.settings.prompts, [name]: v } });
      toast('Prompt saved', { kind: 'ok', ms: 1200 });
    };
    ta.addEventListener('change', save);
    return h(
      'div.setting',
      h('div.row', h('span.setting-label', label), h('span.grow'), h('button.btn.subtle.small', { type: 'button', onclick: async () => { ta.value = s.defaultPrompts[name]; await save(); } }, 'Reset to default')),
      ta,
      h('span.hint', 'Placeholders: ', vars.map((v) => h('code', `{${v}}`)), '')
    );
  };

  center.append(
    h(
      'div.page-scroll',
      h(
        'div.page.settings',
        h('div.db-title', icon('sliders', 26), h('h1', 'Settings')),
        h('h2.section-title', 'Where things live'),
        field('Site repo (your <you>.github.io clone)', 'siteRepo', { pick: true, hint: 'Threads, the feature store and versions are written to projects/<project>/ here; films to public/projects/<project>/videos/. Publish commits only those paths and pushes.' }),
        field('Site address', 'siteUrl'),
        field('Films workspace', 'filmsRoot', { pick: true, hint: 'One folder per project, where the story-film skill builds its world and renders.' }),
        h('h2.section-title', 'The panes'),
        field('Claude pane opens', 'claudeUrl', { hint: 'Your logged-in claude.ai. Each project remembers its own chat.' }),
        field('Notion opens', 'notionUrl', { hint: 'For Team projects (switch Solo / Team in the top bar): where a page with no Notion page of its own opens. Your team’s space, or notion.so.' }),
        notionWhich(),
        field('Indus pane opens', 'indusUrl', { hint: 'Indus by Sarvam, for when Claude runs out: switch with Claude | Indus in the AI pane.' }),
        field('New web tabs open', 'webHome'),
        field('Search with', 'searchUrl', { hint: 'What “Web” searches (the address bar and selections), e.g. https://scholar.google.com/scholar?q= or https://duckduckgo.com/?q=' }),
        field('Book search', 'bookSearchUrl', { hint: 'The search link of the book site you use: what “Books” searches. Put %s where the words go, or leave it off and they go at the end, e.g. https://openlibrary.org/search?q=%s' }),
        h('h2.section-title', 'Experiments'),
        field('Python for experiments', 'pythonPath', { hint: 'The command or full path of python.exe that runs experiments. Plain “python” uses the one on your PATH.' }),
        field('Experiment time limit (seconds)', 'experimentTimeout', { type: 'number', hint: 'A run that takes longer is stopped. Its output so far is kept.' }),
        h('h2.section-title', 'Claude Code runs (plan, implement, film)'),
        field('Claude Code CLI', 'claudeCli', { hint: 'Leave empty to find `claude` on PATH.' }),
        field('Model', 'model', { hint: 'Empty = your Claude Code default. Or opus / sonnet / haiku (Shuttle asks for the current model of each, even from an older Claude Code), or a full model id.' }),
        select('Permission mode', 'permissionMode', [['acceptEdits', 'acceptEdits: edits allowed, commands only from the list below'], ['default', 'default: only the tools listed below'], ['bypassPermissions', 'bypassPermissions: everything, no checks (your call)']], 'Headless runs cannot ask you, so anything not allowed is refused and Claude works around it.'),
        field('Allowed tools', 'allowedTools', { hint: 'Space-separated, e.g. Bash(git:*) Bash(python:*) Edit.' }),
        check('Make a teaching film for every feature', 'makeVideos', 'Uses the story-film skill and its teaching_prompt.md.'),
        field('Film length (minutes)', 'videoMinutes', { type: 'number' }),
        check('Push the code and publish the site when a version is built', 'pushAfterRelease'),
        check('Connectors in runs: let Claude Code use your claude.ai connectors', 'runConnectors', 'Off keeps every run small: the connectors’ tools (Canva, Gmail, Notion…) add about 400,000 tokens, several dollars a run on Opus. No Shuttle run needs them.'),
        check('Hooks in runs: run your Claude Code hooks (most come with plugins)', 'runHooks', 'Off makes each run about a minute faster: the hooks start a dozen checks before every run and wait on more after it.'),
        h('h2.section-title', 'Background references'),
        select('Background references', 'bgRefs', [['on', 'On: while you are away, Claude Code finds references for what you wrote'], ['off', 'Off']], 'Each block of your threads and features gets up to three Wikipedia articles, three papers (arXiv, NeurIPS, ICML, ICLR, ACL and other venues), two GitHub repositories, two YouTube videos and two university courses, shown as a chip at its end and kept in the project’s References page. GitHub, YouTube and course links are checked with the site first. A run looks up a dozen blocks and is on the Runs page.'),
        select('Go further', 'bgExplore', [['on', 'On: when every block has its references, Claude Code adds what the project still lacks'], ['off', 'Off']], 'Foundations the references build on, newer work, code, lectures and university courses (MIT OpenCourseWare, NPTEL, Harvard, Stanford...), up to 8 a run, into the project’s References page. At most once an hour while you are away, 8 times a day per project.'),
        field('Away for (seconds)', 'bgRefsIdle', { type: 'number', hint: 'How long without typing, clicking or scrolling in Shuttle (its panes too) before it starts. Coming back does not stop a run, it only keeps the next one from starting.' }),
        field('Model for references', 'refsModel', { hint: 'sonnet is plenty for this and spares your usage. Empty = the model below.' }),
        field('Model for the Code chat', 'chatModel', { hint: 'The AI pane’s “Code”: Claude Code on your computer, in the project’s folder. Empty = the model below.' }),
        field('Model for Shift+Enter', 'commentModel', { hint: 'Writes the code for the comment you are on in a code editor. A fast one: haiku.' }),
        h('h2.section-title', 'Prompts'),
        promptBox('plan', 'Plan the next version', ['project', 'projectSummary', 'versions', 'features', 'lastVersion']),
        promptBox('implement', 'Implement one feature', ['project', 'version', 'versionTitle', 'featureId', 'featureTitle', 'featureBody', 'featureSource', 'threadContext', 'otherFeatures', 'codebase']),
        promptBox('video', 'Make its film', ['project', 'version', 'featureId', 'featureTitle', 'featureBody', 'codebase', 'commit', 'minutes', 'output']),
        promptBox('v0', 'Version 0', ['project', 'projectSummary', 'title', 'threads', 'features', 'codebase']),
        promptBox('v0Film', 'Version 0 film', ['skill', 'project', 'projectSummary', 'title', 'codebase', 'commit', 'minutes', 'output']),
        promptBox('refs', 'Find references (background)', ['project', 'projectSummary', 'blocks']),
        promptBox('explore', 'Go further (background)', ['project', 'projectSummary', 'pages', 'known']),
        h('h2.section-title', 'Shortcuts'),
        h(
          'table.shortcuts',
          [
            ['Ctrl+Shift+F', 'Selected text (web, Claude or a PDF) → feature store'],
            ['Ctrl+Alt+F', 'From any app: copied text → feature store'],
            ['Ctrl+Shift+Q', 'Quote the selection into the open thread (or your last one), with its source'],
            ['Ctrl+Shift+A', 'Ask the AI about the selection: it waits in the message box for your question'],
            ['Ctrl+Shift+E', 'Search the web for the selection, in a new tab'],
            ['Ctrl+Shift+S', 'Save the current web page as a thread source'],
            ['Ctrl+N', 'New thread'],
            ['Ctrl+K', 'Quick switcher'],
            ['Ctrl+Shift+P', 'Publish to GitHub'],
            ['Ctrl+\\', 'Toggle the sidebar'],
            ['Ctrl+Shift+1 / 2', 'Toggle the Claude / web pane'],
            ['Ctrl+T / Ctrl+W / Ctrl+L', 'New web tab / close it / address bar'],
          ].map(([k, v]) => h('tr', h('td', h('kbd', k)), h('td', v)))
        ),
        h('div.page-bottom-gap')
      )
    )
  );
}
