// The codebase: where versions get planned and built by Claude, each feature with its film.
import { h, icon, iconBtn, clear, modal, toast, confirmBox, ago } from '../ui.js';
import { native } from '../bridge.js';
import { app, api } from '../app.js';

const fileUrl = (p) => native.fileSrc(p); // Tauri's asset protocol (films and site media folders only)
const BACKGROUND = new Set(['refs', 'explore']);
const badgeOf = (status) => (status === 'released' ? 'shipped' : status === 'failed' || status === 'cancelled' ? 'dropped' : 'building');

export async function renderCodebase(center, { slug }) {
  const project = app.project(slug);
  if (!project) return center.append(h('div.empty', 'No such project.'));
  const root = h('div.db');
  center.append(h('div.page-scroll.wide', root));
  const offs = [];

  async function draw() {
    const p = app.project(slug);
    const [info, versions, features] = await Promise.all([api.codebase.info(p.codebase), api.versions.list(slug), api.features.list(slug)]);
    const byId = new Map(features.map((f) => [f.id, f]));
    const open = features.filter((f) => f.status !== 'shipped' && f.status !== 'dropped');
    const jobs = app.jobs.filter((j) => j.project === slug);
    // background references for the notes run on their own and are not this page's business
    const running = jobs.find((j) => j.status === 'running' && !BACKGROUND.has(j.kind));
    const lastPlan = jobs.find((j) => j.kind === 'plan');
    const lastBuild = jobs.find((j) => j.kind === 'build' || j.kind === 'v0'); // a plan made before a build is stale
    const planReady = lastPlan && lastPlan.status === 'done' && lastPlan.result && (!lastBuild || lastBuild.started < lastPlan.started);

    clear(root).append(
      h('div.db-header', h('div.db-title', icon('code', 26), h('h1', 'Codebase')), h('p.db-sub', 'Claude reads the feature store, decides what goes into the next version, builds each feature, makes a teaching film for it, then tags and publishes the version.'))
    );

    // ----- where the code lives -----
    if (!info.set || !info.exists) {
      const suggested = `${app.settings.siteRepo ? app.settings.siteRepo.replace(/[\\/][^\\/]+[\\/][^\\/]+$/, '') : 'C:\\Users'}\\projects\\${slug}`.replace(/\\web\\projects/, '\\projects');
      root.append(
        h(
          'div.callout',
          h('h3', info.set ? `The folder ${info.path} is missing.` : 'Where does this project’s code live?'),
          h('p', 'Pick an existing folder, or start a fresh one. It becomes a git repository, and every version is a tag in it.'),
          h(
            'div.row.wrap',
            h('button.btn.primary', { type: 'button', onclick: pick }, icon('folder', 15), 'Choose a folder'),
            h('button.btn', { type: 'button', title: suggested, onclick: () => startFresh(suggested) }, icon('plus', 15), 'Start a fresh folder')
          ),
          // a path can be longer than the page is wide: on its own line, wrapping
          h('div.path-hint', 'A fresh folder goes to ', h('code', suggested))
        )
      );
      return;
    }
    if (!info.isGit) {
      root.append(
        h('div.callout', h('h3', `${info.path} is not a git repository yet.`), h('p', 'Versions are git tags, so the folder needs git.'), h('div.row', h('button.btn.primary', { type: 'button', onclick: async () => { await api.codebase.init(info.path, p.name); draw(); } }, 'Initialise git here'), h('button.btn', { type: 'button', onclick: pick }, 'Choose another folder')))
      );
      return;
    }

    root.append(
      h(
        'div.repo-bar',
        h('span.repo-path', icon('folder', 15), info.path),
        h('span.meta-chip', icon('branch', 12), info.branch),
        info.dirty ? h('span.meta-chip.warn', `${info.dirty} uncommitted`) : null,
        info.remote ? h('a.meta-chip.link', { href: '#', onclick: (e) => { e.preventDefault(); api.shell.open(info.remote.replace(/\.git$/, '')); } }, icon('external', 12), info.remote.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '')) : h('button.btn.subtle.small', { type: 'button', onclick: () => githubRepo(info) }, icon('upload', 13), 'Create GitHub repo'),
        h('span.grow'),
        h('button.btn.subtle.small', { type: 'button', title: 'The workbench: write the code yourself, comment by comment', onclick: () => app.go({ view: 'workbench', slug }) }, icon('pen', 13), 'Workbench'),
        iconBtn('folder', 'Open folder', () => api.shell.open(info.path)),
        iconBtn('code', 'Open in VS Code', () => api.codebase.vscode(info.path)),
        iconBtn('sliders', 'Change folder', pick)
      )
    );

    // ----- version 0: before any version, Claude thinks the whole app through and builds it complete -----
    // (also after a version 0 that failed or was stopped, so it can be tried again)
    const v0 = versions.find((v) => v.version === 'v0');
    if (!running && !versions.some((v) => v.version !== 'v0' || v.status === 'released')) {
      root.append(
        h('h2.section-title', 'Version 0'),
        h(
          'div.plan-card.v0-card',
          h('div.plan-head', icon('sparkles', 16), h('b', 'Version 0'), v0 ? h(`span.badge.s-dropped`, v0.status === 'building' ? 'interrupted' : v0.status) : null),
          h('p', 'Claude thinks the whole app through (your threads, features and description), builds a complete first version, then makes a film that explains it.'),
          v0 && v0.error ? h('p.v0-error', `Last try: ${String(v0.error).split('\n')[0].slice(0, 300)}`) : null,
          h('button.btn.primary', { type: 'button', onclick: () => buildV0(v0) }, icon('sparkles', 15), v0 ? 'Build version 0 again…' : 'Build version 0…')
        )
      );
    }

    // ----- the next version -----
    const next = h('div.next-version');
    if (running) {
      next.append(progressCard(running));
    } else if (planReady) {
      const plan = lastPlan.result;
      next.append(
        h(
          'div.plan-card',
          h('div.plan-head', h('span.badge.s-next', 'Plan ready'), h('b', `${plan.version} · ${plan.title}`), h('span.grow'), h('span.muted', ago(lastPlan.ended))),
          h('p', plan.rationale),
          h('ul.plan-list', plan.features.map((f) => h('li', h('b', f.id), ' ', byId.get(f.id)?.title || '', h('div.muted', f.why)))),
          h('div.row', h('button.btn.primary', { type: 'button', onclick: () => reviewPlan(plan, features) }, icon('play', 14), `Review and build ${plan.version}`), h('button.btn', { type: 'button', onclick: planNext }, icon('reload', 14), 'Plan again'))
        )
      );
    } else {
      next.append(
        h(
          'div.plan-card.empty-plan',
          h('div', h('b', `${open.length} open feature${open.length === 1 ? '' : 's'}`), h('span.muted', ' in the feature store')),
          h('p.muted', 'Claude decides which of them make a coherent next version, and why the rest wait.'),
          h('button.btn.primary', { type: 'button', disabled: !open.length, onclick: planNext }, icon('sparkles', 15), 'Plan the next version')
        )
      );
    }
    root.append(h('h2.section-title', 'Next version'), next);

    // ----- versions -----
    root.append(h('h2.section-title', 'Versions'));
    if (!versions.length) root.append(h('p.muted', 'No versions yet.'));
    for (const v of [...versions].reverse()) {
      const job = app.jobs.find((j) => j.id === v.job);
      root.append(
        h(
          'div.version-card',
          h(
            'div.version-head',
            h('b.version-name', v.version),
            h('span.version-title', v.title),
            h(`span.badge.s-${badgeOf(v.status)}`, v.status),
            h('span.grow'),
            h('span.muted', ago(v.released || v.started)),
            v.commit ? h('span.meta-chip', { title: 'The commit Claude made for this version' }, icon('check', 11), h('code', String(v.commit).slice(0, 7))) : null,
            job ? h('button.btn.subtle.small', { type: 'button', onclick: () => app.go({ view: 'runs', id: job.id }) }, icon('activity', 13), 'Run log') : null
          ),
          v.rationale ? h('p.muted', v.rationale) : null,
          v.error && v.status !== 'released' ? h('p.v0-error', String(v.error).split('\n')[0].slice(0, 300)) : null,
          v.summary ? h('details.summary.version-summary', h('summary', 'What Claude says it built'), h('p', v.summary)) : null,
          h(
            'div.version-features',
            (v.features || []).map((id) => {
              const f = byId.get(id) || { id, title: '(deleted)' };
              return h(
                'div.vf',
                h('span.feature-id', f.id),
                h('span.vf-title', f.title),
                h('span.grow'),
                f.commit ? h('span.meta-chip', icon('check', 11), h('code', f.commit.slice(0, 7))) : h('span.meta-chip.muted', 'no commit'),
                f.videoLocal ? h('button.meta-chip.link', { type: 'button', onclick: () => playFilm(f) }, icon('film', 11), 'film') : app.settings.makeVideos ? h('span.meta-chip.muted', icon('film', 11), 'no film') : null
              );
            })
          ),
          h(
            'div.version-actions',
            v.videoLocal ? h('button.btn.small', { type: 'button', title: 'The film that explains this version', onclick: () => playFilm({ id: v.version, title: v.title || 'the film', videoLocal: v.videoLocal }) }, icon('film', 13), 'Watch the film') : null,
            h('button.btn.small', { type: 'button', title: 'Write, in your own words, what this version does and how it works', onclick: () => app.go({ view: 'understanding', slug, version: v.version }) }, icon('pen', 13), 'Your understanding'),
            h('button.btn.small.subtle', { type: 'button', title: 'Open the workbench and write code yourself', onclick: () => app.go({ view: 'workbench', slug }) }, icon('code', 13), 'Build it yourself')
          )
        )
      );
    }

    // ----- recent commits -----
    if (info.log && info.log.length) {
      root.append(
        h('h2.section-title', 'Recent commits'),
        h('div.commits', info.log.map((c) => h('div.commit', h('code', c.hash), h('span.commit-msg', c.subject), h('span.muted', c.when)))),
        info.tags.length ? h('p.muted', 'Tags: ', info.tags.join(', ')) : null
      );
    }
  }

  function progressCard(job) {
    const tail = h('div.log-tail');
    const box = h(
      'div.plan-card.running',
      h('div.plan-head', h('span.spinner'), h('b', job.title), h('span.grow'), h('button.btn.subtle.small', { type: 'button', onclick: () => app.go({ view: 'runs', id: job.id }) }, 'Open log'), h('button.btn.subtle.small.danger', { type: 'button', onclick: () => api.jobs.cancel(job.id) }, icon('stop', 12), 'Stop')),
      h('div.step', job.step || 'Starting…'),
      tail
    );
    api.jobs.log(job.id).then((entries) => entries.slice(-6).forEach((e) => addTail(tail, e)));
    offs.push(api.on.jobLog(({ id, entry }) => id === job.id && addTail(tail, entry)));
    return box;
  }
  function addTail(tail, e) {
    if (e.t === 'step') {
      const s = tail.parentElement && tail.parentElement.querySelector('.step');
      if (s) s.textContent = e.text;
      return;
    }
    const line = e.t === 'tool' ? `▸ ${e.name}  ${e.text || ''}` : e.t === 'result' ? `✓ done (${e.turns || '?'} turns, $${(e.cost || 0).toFixed(2)})` : (e.text || '').split('\n')[0];
    tail.append(h(`div.tail-line.t-${e.t}`, line.slice(0, 220)));
    while (tail.children.length > 6) tail.firstChild.remove();
  }

  async function planNext() {
    try {
      await api.jobs.plan(slug);
      await app.loadJobs();
      draw();
    } catch (e) {
      toast(e.message, { kind: 'error' });
    }
  }

  // Version 0: one long Claude Code run thinks the whole app through and builds it, then the film.
  function buildV0(prev) {
    const name = h('input.input', { value: (prev && prev.title) || 'First version' });
    const skill = h(
      'select.input',
      h('option', { value: 'story-film' }, 'Story film'),
      h('option', { value: 'story-film-fable' }, 'Story film (fable: a series told like a novel)')
    );
    const minutes = h('input.input.tiny', { type: 'number', min: 1, max: 60, value: app.settings.videoMinutes || 6 });
    const film = h('input', { type: 'checkbox', checked: true });
    const push = h('input', { type: 'checkbox', checked: false });
    const skillLabel = h('label', 'Film skill', skill);
    const syncFilm = () => {
      skill.disabled = minutes.disabled = !film.checked;
      skillLabel.classList.toggle('off', !film.checked);
    };
    film.addEventListener('change', syncFilm);
    let sending = false;
    modal({
      title: 'Build version 0',
      width: 600,
      body: h(
        'div.form',
        h('div.form-grid', h('label', 'Name', name), skillLabel),
        h('div.row.wrap', h('label.check', film, ' Make the explainer film, about ', minutes, ' min'), h('label.check', push, ' Push the code and publish the site when done')),
        h(
          'p.hint',
          'Claude Code (opus, thinking as hard as it can) reads every thread, the feature store, the Description page and the codebase, then designs and builds a complete first version: tested, with a README, committed as v0. Then a second run makes the film that explains it, with the skill you pick. It can take an hour or more; you can keep working meanwhile.'
        )
      ),
      actions: [
        { label: 'Cancel', run: (c) => c() },
        {
          label: 'Build version 0',
          primary: true,
          run: async (close) => {
            if (sending) return; // a double click starts one build
            sending = true;
            const opts = { title: name.value.trim() || 'First version', skill: skill.value, minutes: parseInt(minutes.value, 10) || 6, film: film.checked, push: push.checked };
            try {
              await api.jobs.v0(slug, opts);
              close();
              await app.loadJobs();
              await app.loadProjects();
              draw();
            } catch (e) {
              toast(e.message, { kind: 'error', ms: 8000 });
            } finally {
              sending = false;
            }
          },
        },
      ],
    });
  }

  function reviewPlan(plan, features) {
    const open = features.filter((f) => f.status !== 'shipped' && f.status !== 'dropped');
    const chosen = new Set(plan.features.map((f) => f.id));
    const why = Object.fromEntries([...(plan.features || []), ...(plan.deferred || [])].map((f) => [f.id, f.why]));
    const versionIn = h('input.input', { value: plan.version });
    const titleIn = h('input.input', { value: plan.title });
    const rationaleIn = h('textarea.input', { rows: 3 }, plan.rationale || '');
    const films = h('input', { type: 'checkbox', checked: app.settings.makeVideos });
    const minutes = h('input.input.tiny', { type: 'number', min: 1, max: 45, value: app.settings.videoMinutes || 6 });
    const push = h('input', { type: 'checkbox', checked: app.settings.pushAfterRelease });
    const rows = open.map((f) => {
      const cb = h('input', { type: 'checkbox', checked: chosen.has(f.id), onchange: (e) => (e.target.checked ? chosen.add(f.id) : chosen.delete(f.id)) });
      return h(`label.plan-row${chosen.has(f.id) ? '.in' : ''}`, cb, h('div', h('div', h('b', f.id), ' ', f.title), why[f.id] ? h('div.muted', why[f.id]) : null));
    });
    modal({
      title: 'Build this version?',
      width: 680,
      body: h(
        'div.form',
        h('div.form-grid', h('label', 'Version', versionIn), h('label', 'Name', titleIn)),
        h('label', 'Why this version', rationaleIn),
        h('div.form-label', 'Features (in build order; untick to leave one for later)'),
        h('div.plan-rows', rows),
        h('div.row.wrap', h('label.check', films, ' Make a teaching film for each feature (story-film skill), about ', minutes, ' min'), h('label.check', push, ' Push the code and publish the site when done')),
        h('p.hint', 'Each feature is one Claude Code run in the codebase (implement, test, commit), then one run in the films folder. Films can take a long time; you can keep working meanwhile.')
      ),
      actions: [
        { label: 'Cancel', run: (c) => c() },
        {
          label: 'Build it',
          primary: true,
          run: async (close) => {
            const ids = plan.features.map((f) => f.id).filter((id) => chosen.has(id)).concat([...chosen].filter((id) => !plan.features.some((f) => f.id === id)));
            if (!ids.length) return toast('Pick at least one feature.', { kind: 'error' });
            await app.saveSettings({ makeVideos: films.checked, videoMinutes: parseInt(minutes.value, 10) || 6, pushAfterRelease: push.checked });
            try {
              await api.jobs.build(slug, { version: versionIn.value.trim(), title: titleIn.value.trim(), rationale: rationaleIn.value.trim(), features: ids.map((id) => ({ id, why: why[id] || '' })) });
              close();
              await app.loadJobs();
              await app.loadProjects();
              draw();
            } catch (e) {
              toast(e.message, { kind: 'error' });
            }
          },
        },
      ],
    });
  }

  function playFilm(f) {
    modal({ title: `${f.id} · ${f.title}`, width: 900, body: h('video.film-player', { controls: true, autoplay: true, src: fileUrl(f.videoLocal) }) });
  }

  async function pick() {
    const dir = await api.codebase.pick();
    if (!dir) return;
    await api.projects.setCodebase(slug, dir);
    await app.loadProjects();
    draw();
  }
  async function startFresh(dir) {
    await api.codebase.init(dir, project.name);
    await api.projects.setCodebase(slug, dir);
    await app.loadProjects();
    toast(`Started ${dir}`, { kind: 'ok' });
    draw();
  }
  async function githubRepo(info) {
    const vis = h('select.input', h('option', { value: 'private' }, 'Private'), h('option', { value: 'public' }, 'Public'));
    const name = h('input.input', { value: project.slug });
    modal({
      title: 'Create a GitHub repository',
      width: 460,
      body: h('div.form', h('label', 'Name', name), h('label', 'Visibility', vis), h('p.hint', 'Uses the GitHub CLI (gh) you are signed in to, adds it as origin and pushes the code.')),
      actions: [
        { label: 'Cancel', run: (c) => c() },
        {
          label: 'Create and push',
          primary: true,
          run: async (close) => {
            try {
              const r = await api.codebase.github(info.path, name.value.trim(), vis.value);
              await api.projects.update(slug, { repo: r.remote.replace(/\.git$/, '') });
              close();
              toast('Repository created and pushed', { kind: 'ok' });
              draw();
            } catch (e) {
              toast(e.message, { kind: 'error', ms: 8000 });
            }
          },
        },
      ],
    });
  }

  await draw();
  offs.push(
    app.on((what, j) => {
      if (what !== 'job' || j.project !== slug || BACKGROUND.has(j.kind)) return;
      if (j.status !== 'running') draw();
      if (j.status === 'running' && !root.querySelector('.plan-card.running')) draw();
    })
  );
  return () => offs.forEach((o) => o());
}
