// Shared app state and the router. Views subscribe with app.on(fn).
export const api = window.spool;

export const app = {
  settings: null,
  projects: [],
  threads: {}, // slug -> [{id,title,created,updated}]
  jobs: [],
  publish: { files: [], ahead: 0 },
  route: { view: 'home' },
  thread: null, // the open thread's controller: { slug, id, appendQuote, flush }
  subs: new Set(),

  on(fn) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  },
  emit(what, data) {
    for (const fn of [...this.subs]) {
      try {
        fn(what, data);
      } catch (e) {
        console.error(e);
      }
    }
  },

  async loadSettings() {
    this.settings = await api.settings.get();
    this.emit('settings');
  },
  async saveSettings(patch) {
    await api.settings.set(patch);
    await this.loadSettings();
  },
  async loadProjects() {
    this.projects = await api.projects.list();
    await Promise.all(this.projects.map(async (p) => (this.threads[p.slug] = await api.threads.list(p.slug))));
    this.emit('projects');
  },
  // A project's threads as a tree, in reading order: each with its depth and how many subthreads it has.
  threadTree(slug) {
    const list = this.threads[slug] || [];
    const ids = new Set(list.map((t) => t.id));
    const kids = new Map();
    for (const t of list) {
      const p = t.parent && t.parent !== t.id && ids.has(t.parent) ? t.parent : '';
      if (!kids.has(p)) kids.set(p, []);
      kids.get(p).push(t);
    }
    const out = [];
    const seen = new Set();
    const walk = (p, depth) => {
      for (const t of kids.get(p) || []) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        out.push({ ...t, depth, kids: (kids.get(t.id) || []).length });
        walk(t.id, depth + 1);
      }
    };
    walk('', 0);
    for (const t of list) if (!seen.has(t.id)) out.push({ ...t, depth: 0, kids: 0 }); // parents in a loop: shown flat
    return out;
  },
  // The threads above this one, outermost first.
  threadAncestors(slug, id) {
    const list = this.threads[slug] || [];
    const out = [];
    let t = list.find((x) => x.id === id);
    while (t && t.parent && out.length < 20) {
      t = list.find((x) => x.id === t.parent);
      if (!t || out.some((x) => x.id === t.id)) break;
      out.unshift(t);
    }
    return out;
  },
  async loadThreads(slug) {
    this.threads[slug] = await api.threads.list(slug);
    this.projects = await api.projects.list();
    this.emit('projects');
  },
  async loadJobs() {
    this.jobs = await api.jobs.list();
    this.emit('jobs');
  },
  // The publish badge comes from `git status`, and starting git is slow on Windows (half a second to two
  // a process here). So refreshes coalesce: one at a time, and the burst of saves while you type costs
  // one refresh once you pause, not one per save. `now` is for when you are looking at the result.
  loadPublish({ now = false } = {}) {
    this._pubWant = true;
    if (!this._pubWait) this._pubWait = new Promise((resolve) => (this._pubDone = resolve));
    const wait = this._pubWait;
    clearTimeout(this._pubTimer);
    this._pubTimer = setTimeout(() => this._pubRun(), now ? 0 : 2500);
    return wait;
  },
  async _pubRun() {
    if (this._pubBusy) return; // the refresh under way runs once more when it ends
    this._pubBusy = true;
    while (this._pubWant) {
      this._pubWant = false;
      const done = this._pubDone;
      this._pubWait = this._pubDone = null;
      try {
        const s = await api.publish.status();
        this.publish = s.ok ? s : { files: [], ahead: 0, error: s.message };
      } catch (e) {
        this.publish = { files: [], ahead: 0, error: e.message };
      }
      this._pubAt = Date.now();
      this.emit('publish');
      done && done();
    }
    this._pubBusy = false;
  },
  project(slug) {
    return this.projects.find((p) => p.slug === slug);
  },
  currentSlug() {
    return this.route.slug || (this.projects[0] && this.projects[0].slug) || null;
  },

  // go({ view, slug, id }); silent = update the route without re-rendering (a thread renamed itself)
  go(route, { silent = false } = {}) {
    if (!silent && this.thread && this.thread.flush) this.thread.flush();
    this.route = route;
    api.state.ui({ route });
    this.emit(silent ? 'route-silent' : 'route', route);
  },
};
